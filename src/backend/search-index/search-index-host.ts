/**
 * Conversation search's per-host index (shape-search-index).
 *
 * Each host keeps a small index of the words its conversations show
 * (substrate/scripts/search-index.py). The host does the mechanical part —
 * how far it has read in each transcript, reading only what was appended,
 * dropping lines that can never be a bubble. This side decides which of the
 * rest really are bubbles and what words they show, with the conversation's
 * own pipeline (search-line-judge.ts), and hands the words back. The bubble
 * rules exist only here.
 *
 * A catch-up is scan → judge → apply, repeated until the host has nothing
 * left to read. Catch-ups for one host run one at a time from this server; a
 * search that arrives mid-catch-up waits for it, then runs its own (usually
 * empty). Overlap from elsewhere (another Takoyaki, another user's timer) is
 * safe: the host applies a file's words only if the file is still where its
 * scan started.
 *
 * Nothing is installed on the host: the script's source travels on stdin
 * every run, ahead of the request, the same way skynet-hostd does — so it
 * always matches this server, and a brand-new host needs nothing.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSearchLineJudge,
  type SearchLineJudgeState,
  type SearchSpeaker,
} from "../claude-session/search-line-judge.js";
import { systemLogger } from "../utils/logger.js";

/**
 * Fingerprint of the bubble rules the index is built under: a hash of the line
 * judge's code and every module it pulls in (logging aside — it never changes
 * what counts). Any change to that code changes the fingerprint, and every
 * host's index then empties and rebuilds itself on its next catch-up — so no
 * one has to remember to bump anything.
 */
const RULES_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../claude-session/search-line-judge");
const RULES_SKIP = /[/\\]utils[/\\](logger|console-forward-[a-z-]+)\.(js|ts)$/;
const IMPORT_RE = /(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

function resolveModule(base: string): string | null {
  const stem = base.replace(/\.(js|ts|tsx)$/, "");
  for (const c of [`${stem}.js`, `${stem}.ts`, `${stem}.tsx`]) {
    try {
      readFileSync(c);
      return c;
    } catch {
      /* next */
    }
  }
  return null;
}

/** The files the bubble rules are made of, in a stable order. */
export function rulesFiles(): string[] {
  const entry = resolveModule(RULES_ENTRY);
  if (entry === null) throw new Error("search-index: bubble rules not found");
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (seen.has(f) || RULES_SKIP.test(f)) continue;
    seen.add(f);
    for (const m of readFileSync(f, "utf8").matchAll(IMPORT_RE)) {
      const dep = resolveModule(path.resolve(path.dirname(f), m[1]));
      if (dep !== null) stack.push(dep);
    }
  }
  return [...seen].sort();
}

let cachedVersion: string | null = null;

/** Version the index records — changes whenever the bubble rules do. */
export function searchRulesVersion(): string {
  if (cachedVersion) return cachedVersion;
  const h = createHash("sha256");
  const root = path.dirname(rulesFiles()[0]);
  for (const f of rulesFiles()) {
    h.update(path.relative(root, f));
    h.update("\0");
    h.update(readFileSync(f));
    h.update("\0");
  }
  cachedVersion = h.digest("hex").slice(0, 16);
  return cachedVersion;
}

/** Possible-bubble bytes one scan hands over before the server judges them. */
const SCAN_BUDGET_BYTES = 16 * 1024 * 1024;
/** Safety stop for one catch-up: 4 GB of possible bubbles at the budget above. */
const MAX_ROUNDS = 256;

/** Runs a command on the host with a body on stdin; resolves stdout. */
export type IndexExec = (command: string, stdin: Buffer) => Promise<string>;

const SOURCE_CANDIDATES = [
  "/app/fleet-substrate/scripts/search-index.py",
  // Source tree (dev, tests), then a built tree (dist/backend/backend/…).
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../substrate/scripts/search-index.py"),
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../substrate/scripts/search-index.py"),
];

/** Reads `<byte length>\n<source>` from stdin and runs it; the request follows. */
const LOADER =
  'import sys;b=sys.stdin.buffer;n=int(b.readline());' +
  'exec(compile(b.read(n),"search-index","exec"),{"__name__":"__main__"})';

export const SEARCH_INDEX_COMMAND = `python3 -c '${LOADER}'`;

let cachedFrame: Buffer | null = null;

function sourceFrame(): Buffer {
  if (cachedFrame) return cachedFrame;
  for (const p of SOURCE_CANDIDATES) {
    let src: Buffer;
    try {
      src = readFileSync(p);
    } catch {
      continue;
    }
    cachedFrame = Buffer.concat([Buffer.from(`${src.length}\n`), src]);
    return cachedFrame;
  }
  throw new Error("search-index: indexer source not found");
}

async function runIndexer(exec: IndexExec, request: Record<string, unknown>): Promise<string> {
  const body = Buffer.concat([
    sourceFrame(),
    Buffer.from(JSON.stringify({ ...request, version: searchRulesVersion() })),
  ]);
  return exec(SEARCH_INDEX_COMMAND, body);
}

/**
 * The indexer's JSON lines. Anything else on stdout (a login script that
 * echoes on a non-interactive shell) is skipped and logged, never fatal.
 */
function jsonLines(stdout: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let stray = 0;
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    if (!line.startsWith("{")) {
      stray += 1;
      continue;
    }
    out.push(JSON.parse(line) as Record<string, unknown>);
  }
  if (stray > 0) {
    systemLogger.warn("search-index: host printed lines that aren't the indexer's — ignored", {
      operation: "search_index_stray_output",
      lines: stray,
    });
  }
  return out;
}

const yieldToServer = () => new Promise<void>((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Catch-up
// ---------------------------------------------------------------------------

interface ScannedFile {
  path: string;
  startBytes: number;
  endBytes: number;
  endLines: number;
  mtime: number;
  judgeState: string | null;
}

export interface IndexEntry {
  path: string;
  line: number;
  speaker: SearchSpeaker;
  text: string;
  relayFrom?: string | null;
  relayTo?: string | null;
  relayRoom?: string | null;
  /** The transcript line carries a message id — the cancelled-message check
   *  can only ask about lines that do. */
  hasUuid: boolean;
}

/** Judge one scan's possible bubbles, a file at a time, carrying each file's
 *  dedup memory across scans. */
export async function judgeScan(
  files: ScannedFile[],
  candidates: Array<{ path: string; line: number; raw: string }>,
): Promise<{ files: ScannedFile[]; entries: IndexEntry[] }> {
  const byPath = new Map<string, Array<{ line: number; raw: string }>>();
  for (const c of candidates) {
    const list = byPath.get(c.path) ?? [];
    list.push({ line: c.line, raw: c.raw });
    byPath.set(c.path, list);
  }
  const entries: IndexEntry[] = [];
  const outFiles: ScannedFile[] = [];
  for (const f of files) {
    let from: SearchLineJudgeState | null = null;
    if (f.judgeState) {
      try {
        from = JSON.parse(f.judgeState) as SearchLineJudgeState;
      } catch {
        from = null;
      }
    }
    const judge = createSearchLineJudge(from);
    // A first build judges megabytes at a time: let the server breathe
    // between files and every few thousand lines.
    await yieldToServer();
    let sinceYield = 0;
    for (const c of byPath.get(f.path) ?? []) {
      if (++sinceYield >= 2000) {
        sinceYield = 0;
        await yieldToServer();
      }
      const judged = judge.judge(c.raw);
      if (judged === null) continue;
      entries.push({
        path: f.path,
        line: c.line,
        speaker: judged.speaker,
        text: judged.text,
        relayFrom: judged.relayFrom ?? null,
        relayTo: judged.relayTo ?? null,
        relayRoom: judged.relayRoom ?? null,
        hasUuid: c.raw.includes('"uuid":"'),
      });
    }
    outFiles.push({ ...f, judgeState: JSON.stringify(judge.state()) });
  }
  return { files: outFiles, entries };
}

async function runCatchUp(exec: IndexExec, machineKey: string, budget: number): Promise<void> {
  const t0 = Date.now();
  let rounds = 0;
  let bubbles = 0;
  let files = 0;
  let skipped = 0;
  let dropped = 0;
  for (;;) {
    rounds += 1;
    const lines = jsonLines(await runIndexer(exec, { op: "scan", budget }));
    const done = lines.find((l) => l.t === "done");
    if (!done) throw new Error("search-index: scan ended without a summary");
    dropped += Number(done.dropped ?? 0);
    const scanned = (done.files as ScannedFile[]) ?? [];
    if (scanned.length > 0) {
      const cands = lines
        .filter((l) => l.t === "cand")
        .map((l) => ({ path: l.path as string, line: l.line as number, raw: l.raw as string }));
      const judged = await judgeScan(scanned, cands);
      const res = jsonLines(
        await runIndexer(exec, { op: "apply", files: judged.files, entries: judged.entries }),
      )[0];
      files += Number(res?.applied ?? 0);
      skipped += Number(res?.skipped ?? 0);
      bubbles += judged.entries.length;
    }
    if (done.more !== true) break;
    if (rounds >= MAX_ROUNDS) {
      systemLogger.warn("search-index: catch-up stopped at its round limit — the rest waits for the next one", {
        operation: "search_index_round_limit",
        machine: machineKey,
        rounds,
      });
      break;
    }
  }
  const ms = Date.now() - t0;
  if (ms >= 2000 || bubbles > 0 || dropped > 0 || skipped > 0) {
    systemLogger.info("search-index: caught up", {
      operation: "search_index_caught_up",
      machine: machineKey,
      rounds,
      files,
      bubbles,
      skipped,
      dropped,
      ms,
    });
  }
}

const inFlight = new Map<string, Promise<void>>();

/**
 * Bring a host's index up to the moment. Runs after any catch-up already
 * going for the same machine from this server; never two at once. Throws on
 * failure — a host whose index couldn't catch up is not searched as if it had.
 */
export function catchUpHost(
  exec: IndexExec,
  machineKey: string,
  opts: { budgetBytes?: number } = {},
): Promise<void> {
  const budget = opts.budgetBytes ?? SCAN_BUDGET_BYTES;
  const prev = inFlight.get(machineKey) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => runCatchUp(exec, machineKey, budget));
  inFlight.set(machineKey, next);
  const clear = () => {
    if (inFlight.get(machineKey) === next) inFlight.delete(machineKey);
  };
  next.then(clear, clear);
  return next;
}

/** One host, many accounts and Takoyaki hosts rows: the index is per login. */
export function machineKeyFor(host: { ip?: unknown; port?: unknown; username?: unknown }): string {
  return `${String(host.username ?? "")}@${String(host.ip ?? "")}:${String(host.port ?? 22)}`;
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

export interface IndexHit {
  path: string;
  line: number;
  speaker: SearchSpeaker;
  text: string;
  relayFrom: string | null;
  relayTo: string | null;
  relayRoom: string | null;
  hasUuid: boolean;
  /** Agent whose conversation this is (its identity folder name). */
  agent: string;
  archived: boolean;
  /** Transcript mtime, seconds since epoch, as of the last catch-up. */
  mtime: number;
}

/** Bubbles whose words contain the query, up to `perFile` per conversation,
 *  in transcript order — each bubble's words trimmed to a wide window around
 *  the match. Throws when the reply is incomplete. */
export async function queryHost(exec: IndexExec, query: string, perFile: number): Promise<IndexHit[]> {
  const lines = jsonLines(await runIndexer(exec, { op: "query", q: query, perFile }));
  if (!lines.some((l) => l.t === "done")) throw new Error("search-index: query ended without a summary");
  return lines.filter((l) => l.t === "hit") as unknown as IndexHit[];
}
