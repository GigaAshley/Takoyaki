/**
 * instance-wide/limit-guard.ts — keeps a person's app-side change from pushing
 * a shared role or skill past the sync's limits.
 *
 * The sync refuses an item over MAX_ITEM_FILES / MAX_ITEM_BYTES, and an
 * over-limit item silently stops syncing on that machine. A change made in the
 * app is known exactly before it happens, so it is checked up front: the
 * folder as the sync counts it on that machine, with the change applied. A
 * change that would leave it over a limit AND larger (in bytes or files) than
 * it is now is refused; anything that doesn't grow it — deleting, trimming,
 * renaming — always goes through, so an item already over can be cleaned up.
 * The limit is the same for everyone, admins included.
 *
 * Only where the folder really is the shared copy (the item goes to the
 * machine whose synced home folder this host row reaches). If the folder
 * can't be measured, the change goes through and a warning is logged — a
 * sync hiccup must not block editing.
 */
import type { Response } from "express";
import { getInstanceWide, syncedMachineForHostRow } from "./production.js";
import { resolveHostById } from "../ssh/host-resolver.js";
import { MAX_ITEM_BYTES, MAX_ITEM_FILES, isConflictCopy, isIgnoredPath, type ItemKind } from "./model.js";
import { sshLogger } from "../utils/logger.js";

/** One change a request is about to make, with paths relative to the item folder. */
export type FolderChange =
  | { op: "write"; path: string; size: number }
  /** The file grows by at most this many bytes (an in-place edit read on the machine). */
  | { op: "grow"; path: string; bytes: number }
  | { op: "remove"; path: string }
  | { op: "rename"; from: string; to: string };

const PRUNED_SEGMENTS = new Set([".git", "node_modules", "__pycache__", ".cache"]);

function counted(p: string): boolean {
  if (p.split("/").some((seg) => PRUNED_SEGMENTS.has(seg))) return false;
  // The sync can't carry a name with a newline or backslash (its hashing
  // escapes them), so such files never count toward the limits.
  if (p.includes("\n") || p.includes("\\")) return false;
  return !isIgnoredPath(p) && !isConflictCopy(p);
}

function norm(p: string): string {
  return p.split("/").filter((s) => s !== "" && s !== ".").join("/");
}

function under(p: string, dir: string): boolean {
  return dir === "" || p === dir || p.startsWith(`${dir}/`);
}

/** The folder after the changes, as the sync would count it. */
export function applyChanges(sizes: Record<string, number>, changes: FolderChange[]): Record<string, number> {
  const next: Record<string, number> = { ...sizes };
  for (const c of changes) {
    if (c.op === "write") {
      next[norm(c.path)] = c.size;
    } else if (c.op === "grow") {
      next[norm(c.path)] = (next[norm(c.path)] ?? 0) + Math.max(0, c.bytes);
    } else if (c.op === "remove") {
      const dir = norm(c.path);
      for (const p of Object.keys(next)) if (under(p, dir)) delete next[p];
    } else {
      const from = norm(c.from);
      const to = norm(c.to);
      const moved: Record<string, number> = {};
      for (const p of Object.keys(next)) {
        if (!under(p, from)) continue;
        moved[to + p.slice(from.length)] = next[p];
        delete next[p];
      }
      Object.assign(next, moved);
    }
  }
  for (const p of Object.keys(next)) if (!counted(p)) delete next[p];
  return next;
}

function totals(sizes: Record<string, number>): { files: number; bytes: number } {
  let bytes = 0;
  for (const v of Object.values(sizes)) bytes += v;
  return { files: Object.keys(sizes).length, bytes };
}

function mb(bytes: number): string {
  const v = (bytes / 1024 / 1024).toFixed(1);
  return `${v.endsWith(".0") ? v.slice(0, -2) : v} MB`;
}

/**
 * The refusal message when the changes would grow the folder past a limit,
 * otherwise null. `before` is every file in the folder, skipped names
 * included, so a rename that turns a skipped file into a counted one counts.
 */
export function limitRefusal(
  kind: ItemKind,
  name: string,
  before: Record<string, number>,
  changes: FolderChange[],
): string | null {
  const now = totals(applyChanges(before, []));
  const after = totals(applyChanges(before, changes));
  const grows = after.bytes > now.bytes || after.files > now.files;
  if (!grows) return null;
  const what = `the shared ${kind} "${name}"`;
  if (after.bytes > MAX_ITEM_BYTES) {
    return `This would make ${what} ${mb(after.bytes)}; shared roles and skills must stay under ${mb(MAX_ITEM_BYTES)} to sync to other machines.`;
  }
  if (after.files > MAX_ITEM_FILES) {
    return `This would give ${what} ${after.files.toLocaleString("en-US")} files; shared roles and skills must stay under ${MAX_ITEM_FILES.toLocaleString("en-US")} files to sync to other machines.`;
  }
  return null;
}

/**
 * The refusal message when the changes would push a shared item on this host
 * past the limits; null otherwise (including when the item isn't shared here,
 * or the folder can't be measured).
 */
export async function sharedLimitRefusal(opts: {
  userId: string;
  hostId: number;
  kind: ItemKind;
  name: string;
  changes: FolderChange[];
}): Promise<string | null> {
  const { userId, hostId, kind, name, changes } = opts;
  if (changes.length === 0) return null;
  const engine = getInstanceWide();
  if (!engine || !Number.isInteger(hostId) || hostId <= 0) return null;
  try {
    if (!(await engine.isInstanceWide(kind, name))) return null;
    const machine = await syncedMachineForHostRow(hostId, async () => {
      const row = await resolveHostById(hostId, userId);
      return row ? (row as { username?: unknown }).username : undefined;
    });
    if (!machine || !(await engine.isSharedOn(kind, name, machine.machineId))) return null;
    const sizes = await engine.hostFolderSizes(kind, name, machine.machineId);
    if (!sizes) {
      sshLogger.warn("instance-wide limit guard: couldn't measure the folder, change allowed", {
        operation: "instance_wide_limit_unmeasured",
        userId,
        hostId,
        kind,
        name,
        machineId: machine.machineId,
      });
      return null;
    }
    const refusal = limitRefusal(kind, name, sizes, changes);
    if (refusal) {
      sshLogger.info("instance-wide limit guard: change refused, over the limit", {
        operation: "instance_wide_limit_refused",
        userId,
        hostId,
        kind,
        name,
        machineId: machine.machineId,
        changes: changes.length,
      });
    }
    return refusal;
  } catch (err) {
    sshLogger.warn("instance-wide limit guard: check failed, change allowed", {
      operation: "instance_wide_limit_check_failed",
      userId,
      hostId,
      kind,
      name,
      error: err instanceof Error ? err.message : "unknown",
    });
    return null;
  }
}

/**
 * Express helper: responds 413 and returns false when the changes would push
 * a shared item on this host past the limits; returns true otherwise.
 */
export async function guardSharedLimit(
  res: Response,
  opts: { userId: string; hostId: number; kind: ItemKind; name: string; changes: FolderChange[] },
): Promise<boolean> {
  const refusal = await sharedLimitRefusal(opts);
  if (!refusal) return true;
  res.status(413).json({ error: refusal, code: "shared_limit" });
  return false;
}
