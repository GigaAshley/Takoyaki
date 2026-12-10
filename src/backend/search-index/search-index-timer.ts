/**
 * Keeps every reachable host's search index fresh between searches
 * (shape-search-index): every 10 minutes, a catch-up on each host search
 * covers. A search catches up first anyway, so this only keeps that
 * catch-up small.
 *
 * Which hosts: the SSH+autoTmux hosts of every user whose stored host
 * details are unlocked (signed in since the server started) — the server can
 * only reach a host with those. A machine reached through several users or
 * hosts rows is caught up once per round.
 */

import { eq } from "drizzle-orm";
import { db } from "../database/db/index.js";
import { hosts, users } from "../database/db/schema.js";
import { SimpleDBOps } from "../utils/simple-db-ops.js";
import { systemLogger } from "../utils/logger.js";
import { resolveHostById } from "../ssh/host-resolver.js";
import { connectOneShot } from "../ssh/ssh-one-shot.js";
import { getHostSemaphore } from "../ssh/host-semaphore-registry.js";
import { execCommandWithStdin } from "../ssh/tmux-helper.js";
import { catchUpHost, machineKeyFor, type IndexExec } from "./search-index-host.js";

export const SEARCH_INDEX_INTERVAL_MS = 10 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 10_000;
/** One indexer run; a first build's rounds each stay well under this. */
const EXEC_TIMEOUT_MS = 5 * 60 * 1000;

/** The hosts conversation search covers for a user: SSH on, auto-tmux not off. */
export async function searchableHostRows(userId: string): Promise<Array<Record<string, unknown>>> {
  const rows = (await SimpleDBOps.select(
    db.select().from(hosts).where(eq(hosts.userId, userId)),
    "ssh_data",
    userId,
  )) as Array<Record<string, unknown>>;
  return rows.filter((h) => {
    if (!h.enableSsh) return false;
    let cfg: Record<string, unknown> = {};
    if (typeof h.terminalConfig === "string" && h.terminalConfig) {
      try {
        cfg = JSON.parse(h.terminalConfig as string);
      } catch {
        /* ignore */
      }
    } else if (h.terminalConfig && typeof h.terminalConfig === "object") {
      cfg = h.terminalConfig as Record<string, unknown>;
    }
    return cfg.autoTmux !== false;
  });
}

async function catchUpEverywhere(): Promise<void> {
  const done = new Set<string>();
  let failed = 0;
  const userRows = (await db.select({ id: users.id }).from(users)) as Array<{ id: string }>;
  for (const { id: userId } of userRows) {
    if (!SimpleDBOps.isUserDataUnlocked(userId)) continue;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = await searchableHostRows(userId);
    } catch {
      continue;
    }
    for (const h of rows) {
      const hostId = h.id as number;
      const resolved = await resolveHostById(hostId, userId).catch(() => null);
      if (!resolved) continue;
      const key = machineKeyFor(resolved);
      if (done.has(key)) continue;
      done.add(key);
      try {
        await getHostSemaphore(hostId).run(async () => {
          const conn = await connectOneShot(
            resolved as unknown as Parameters<typeof connectOneShot>[0],
            CONNECT_TIMEOUT_MS,
          );
          try {
            const exec: IndexExec = (command, stdin) =>
              execCommandWithStdin(
                conn as Parameters<typeof execCommandWithStdin>[0],
                command,
                stdin,
                { timeoutMs: EXEC_TIMEOUT_MS },
              );
            await catchUpHost(exec, key);
          } finally {
            try {
              (conn as { end?: () => void }).end?.();
            } catch {
              /* ignore */
            }
          }
        });
      } catch (e) {
        failed += 1;
        systemLogger.warn("search-index: catch-up failed", {
          operation: "search_index_catch_up_failed",
          hostId,
          machine: key,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }
  systemLogger.debug("search-index: round finished", {
    operation: "search_index_round",
    machines: done.size,
    failed,
  });
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Start the 10-minute catch-up. A round still running when the next is due is not doubled. */
export function startSearchIndexTimer(): void {
  if (timer) return;
  const tick = () => {
    if (running) return;
    running = true;
    catchUpEverywhere()
      .catch((e) =>
        systemLogger.warn("search-index: round failed", {
          operation: "search_index_round_failed",
          error: e instanceof Error ? e.message : String(e),
        }),
      )
      .finally(() => {
        running = false;
      });
  };
  timer = setInterval(tick, SEARCH_INDEX_INTERVAL_MS);
  timer.unref?.();
}
