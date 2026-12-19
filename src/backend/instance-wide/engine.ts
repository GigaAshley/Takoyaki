/**
 * instance-wide/engine.ts — keeps every fleet machine's copies of instance-wide
 * skills and roles in step with the master copy.
 *
 * Distribution is two-way:
 *   - every change made through the app is pushed out immediately
 *     (requestSync), and a catch-up pass runs every five minutes;
 *   - each item names the machines it goes to (every machine, or a fixed
 *     list) and the machines that write back; a machine taken off an item's
 *     list has its copy deleted at its next sync;
 *   - per machine and per item, merge.ts decides who wins: changes on one of
 *     the item's write-back machines flow back into the master (and from
 *     there to the item's other machines), changes anywhere else are put back;
 *   - a whole folder going missing is restored, never treated as a removal —
 *     removal only happens through removeItem(), which leaves tombstones so
 *     machines that were offline delete their copy when they return.
 *
 * Machines are physical boxes (hosts rows grouped by machineId), so a box that
 * several users have registered is synced once.
 *
 * Every store mutation and every per-machine sync runs under one lock, so
 * app edits interleave with a pass between machines but never mid-machine.
 */
import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";
import {
  type ItemKind,
  type ItemKey,
  type Manifest,
  type ItemTargets,
  WRITE_BACK_QUICK_CHECK_MS,
  CATCH_UP_INTERVAL_MS,
  MAX_ITEM_BYTES,
  MAX_ITEM_FILES,
  OFFLINE_AFTER_MS,
  CONFLICT_MARKER,
  SHARED_ROLES_LIST_DIR,
  SHARED_ROLES_LIST_FILE,
  SHARED_ITEMS_FILE,
  type SharedItemsList,
  hostRelDir,
  standinRelDir,
  isConflictCopy,
  isIgnoredPath,
  itemKey,
  manifestsEqual,
  parseItemKey,
  targetsInclude,
} from "./model.js";
import { planMerge, planIsNoop, type MergePlan } from "./merge.js";
import { InstanceWideStore, sha256, type SyncState, type MachineState, type ItemMeta } from "./store.js";
import * as hostOps from "./host-ops.js";
import { promises as fs } from "fs";
import { systemLogger } from "../utils/logger.js";
import { renderStandin } from "../utils/skill-standin.js";

export interface SyncMachine {
  /** Physical-machine id (hosts.machine_id). */
  machineId: string;
  hostName: string;
  /**
   * The machine's primary owner is an admin. Only used once, to give items
   * shared before per-item lists their write-back machines.
   */
  adminOwned: boolean;
  /** Every hosts row id that points at this machine (any user). */
  hostRowIds: string[];
}

export interface EngineDeps {
  store: InstanceWideStore;
  listMachines(): Promise<SyncMachine[]>;
  acquireChannel(machine: SyncMachine): Promise<SshChannel | null>;
  releaseChannel?(machine: SyncMachine, channel: SshChannel): void;
  now?(): number;
  setInterval?(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval?(h: ReturnType<typeof setInterval>): void;
  /** Debounce before an immediate sync starts (coalesces bursts of edits). */
  immediateDelayMs?: number;
  /**
   * Names the app's own standard files already use (e.g. the built-in skills
   * it distributes). Those can't be made instance-wide — the two would fight
   * over the same folder.
   */
  isReservedName?(kind: ItemKind, name: string): boolean;
}

export type HostSyncState = "current" | "behind" | "conflict" | "offline";

export interface ItemHostStatus {
  machineId: string;
  hostName: string;
  /** Every hosts row that reaches this machine. */
  hostRowIds: string[];
  state: HostSyncState;
  detail?: string;
  lastContactAt?: number;
  conflicts?: string[];
}

export interface ItemStatus {
  kind: ItemKind;
  name: string;
  updatedAt: number;
  behind: number;
  conflicts: number;
  /** One entry per machine the item goes to. */
  hosts: ItemHostStatus[];
  targets: ItemTargets;
  writeBack: string[];
}

/** An item's machine lists, as an admin sets them. */
export interface ItemMachines {
  targets: ItemTargets;
  writeBack: string[];
}

export class PromoteError extends Error {
  constructor(
    public readonly code:
      | "not_found"
      | "too_large"
      | "unreachable"
      | "exists"
      | "unsafe"
      | "reserved"
      | "bad_machines"
      | "unreadable",
    message: string,
  ) {
    super(message);
    this.name = "PromoteError";
  }
}

function conflictStamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/** Lists of an item made before per-item lists, until migrated: every machine, no write-back. */
function machinesOf(meta: ItemMeta | undefined): ItemMachines {
  return { targets: meta?.targets ?? "all", writeBack: meta?.writeBack ?? [] };
}

/**
 * The lists as shown and edited: only machines still in the fleet, and
 * write-back only among the targets. A machine that left stays in the stored
 * lists (harmless — nothing syncs to it) until the next save drops it.
 */
function listsAmong(lists: ItemMachines, machines: SyncMachine[]): ItemMachines {
  const known = new Set(machines.map((m) => m.machineId));
  const targets: ItemTargets = lists.targets === "all" ? "all" : lists.targets.filter((id) => known.has(id));
  return { targets, writeBack: lists.writeBack.filter((id) => known.has(id) && targetsInclude(targets, id)) };
}

function safeHostTag(hostName: string): string {
  return hostName.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) || "host";
}

export class InstanceWideEngine {
  private readonly store: InstanceWideStore;
  private readonly now: () => number;
  private lock: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private quickTimer: ReturnType<typeof setInterval> | null = null;
  private quickRunning = false;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private rerun = false;
  /**
   * `<machineId>|<itemKey>`: items on a machine whose next sync should treat
   * the machine's changes as an admin's. Per item, so an admin's app edit to
   * one item never lets the machine's own edits to other items write back.
   */
  private adminSourced = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: EngineDeps) {
    this.store = deps.store;
    this.now = deps.now ?? (() => Date.now());
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    const si = this.deps.setInterval ?? setInterval;
    this.timer = si(() => {
      this.requestSync();
    }, CATCH_UP_INTERVAL_MS);
    this.quickTimer = si(() => {
      void this.quickWriteBackCheck();
    }, WRITE_BACK_QUICK_CHECK_MS);
    this.requestSync();
  }

  /**
   * Between catch-ups, look only at machines that write back some item (the
   * only ones whose changes flow back). If one changed the master, a full pass
   * follows so the change reaches everyone. Skipped while a full pass is
   * running.
   */
  async quickWriteBackCheck(): Promise<void> {
    if (this.stopped || this.running || this.quickRunning) return;
    this.quickRunning = true;
    try {
      await this.quickWriteBackCheckInner();
    } finally {
      this.quickRunning = false;
    }
  }

  private async quickWriteBackCheckInner(): Promise<void> {
    let machines: SyncMachine[];
    try {
      const all = await this.deps.listMachines();
      await this.withLock(() => this.migrateLegacyItems(all));
      const state = await this.store.loadState();
      const writers = new Set<string>();
      for (const meta of Object.values(state.items)) {
        const { targets, writeBack } = machinesOf(meta);
        for (const id of writeBack) if (targetsInclude(targets, id)) writers.add(id);
      }
      machines = all.filter((m) => writers.has(m.machineId));
    } catch {
      return;
    }
    let masterChanged = false;
    for (const machine of machines) {
      if (this.stopped || this.running) return;
      let channel: SshChannel | null = null;
      try {
        channel = await this.deps.acquireChannel(machine);
      } catch {
        channel = null;
      }
      if (!channel) continue;
      if (await this.withLock(() => this.syncMachine(machine, channel))) masterChanged = true;
    }
    if (masterChanged) this.requestSync();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) (this.deps.clearInterval ?? clearInterval)(this.timer);
    if (this.quickTimer) (this.deps.clearInterval ?? clearInterval)(this.quickTimer);
    this.quickTimer = null;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.timer = null;
    this.pendingTimer = null;
  }

  /** Serialize a unit of work against every other store/sync operation. */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  /**
   * Mark an item on a machine before an admin's app-side write lands there,
   * so a sync that happens to probe mid-write already treats the change as an
   * admin's — it flows back even if the machine doesn't write the item back.
   */
  markAdminSourced(machineId: string, kind: ItemKind, name: string): void {
    this.adminSourced.add(`${machineId}|${itemKey(kind, name)}`);
  }

  /**
   * Ask for a sync pass soon. Bursts coalesce; a request during a pass makes
   * the pass run once more when it ends. `adminSourced` marks an item on a
   * machine whose pending change was made by an admin through the app.
   */
  requestSync(opts: { adminSourced?: { machineId: string; kind: ItemKind; name: string } } = {}): void {
    if (this.stopped) return;
    if (opts.adminSourced) this.markAdminSourced(opts.adminSourced.machineId, opts.adminSourced.kind, opts.adminSourced.name);
    if (this.running) {
      this.rerun = true;
      return;
    }
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      void this.syncNow();
    }, this.deps.immediateDelayMs ?? 1000);
  }

  /** Run a full pass now (or join the one already running). */
  syncNow(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        // Write-backs ask for another pass so earlier machines get the change;
        // cap it so a host whose files never stop changing can't spin us.
        let passes = 0;
        do {
          this.rerun = false;
          await this.passOverMachines();
          passes++;
        } while (this.rerun && !this.stopped && passes < 3);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  // -------------------------------------------------------------------------
  // Sync pass
  // -------------------------------------------------------------------------

  private async passOverMachines(): Promise<void> {
    let machines: SyncMachine[];
    try {
      machines = await this.deps.listMachines();
    } catch (err) {
      systemLogger.warn("Instance-wide: machine list failed", {
        operation: "instance_wide_machines_failed",
        error: err instanceof Error ? err.message : "unknown",
      });
      return;
    }
    try {
      await this.withLock(() => this.migrateLegacyItems(machines));
    } catch (err) {
      systemLogger.warn("Instance-wide: couldn't fill in machine lists of older items", {
        operation: "instance_wide_migrate_failed",
        error: err instanceof Error ? err.message : "unknown",
      });
      return;
    }
    let masterChanged = false;
    for (const machine of machines) {
      if (this.stopped) return;
      // Connect outside the lock: an unreachable machine can take seconds to
      // time out, and app edits should not wait on it.
      let channel: SshChannel | null = null;
      try {
        channel = await this.deps.acquireChannel(machine);
      } catch {
        channel = null;
      }
      const changed = await this.withLock(() => this.syncMachine(machine, channel));
      if (changed) masterChanged = true;
    }
    // A write-back changed the master: carry it to the machines visited earlier.
    if (masterChanged) this.rerun = true;
  }

  /**
   * Items shared before per-item lists go to every machine, and write back
   * from the machines admin-owned at the moment this first runs — what they
   * did before. Runs once per item; later machine changes never move them.
   */
  private async migrateLegacyItems(machines: SyncMachine[]): Promise<void> {
    const state = await this.store.loadState();
    const adminOwned = machines.filter((m) => m.adminOwned).map((m) => m.machineId);
    let changed = false;
    for (const item of await this.store.listItems()) {
      const key = itemKey(item.kind, item.name);
      const meta = state.items[key] ?? { createdAt: this.now(), updatedAt: this.now() };
      if (meta.writeBack !== undefined && meta.targets !== undefined) continue;
      meta.targets = meta.targets ?? "all";
      meta.writeBack = meta.writeBack ?? [...adminOwned];
      state.items[key] = meta;
      changed = true;
      systemLogger.info("Instance-wide: older item given machine lists", {
        operation: "instance_wide_item_migrated",
        item: key,
        targets: meta.targets === "all" ? "all" : meta.targets.join(","),
        writeBack: meta.writeBack.join(","),
      });
    }
    if (changed) await this.store.saveState(state);
  }

  /** Returns true when the master copy changed (write-back). */
  private async syncMachine(machine: SyncMachine, channel: SshChannel | null): Promise<boolean> {
    const state = await this.store.loadState();
    const ms = this.machineState(state, machine);
    const now = this.now();
    ms.lastAttemptAt = now;

    const adminSourced = (key: ItemKey) => this.adminSourced.has(`${machine.machineId}|${key}`);
    if (!channel) {
      ms.lastError = "unreachable";
      await this.store.saveState(state);
      systemLogger.info("Instance-wide: machine unreachable", {
        operation: "instance_wide_machine_unreachable",
        machineId: machine.machineId,
        hostName: machine.hostName,
      });
      return false;
    }

    let masterChanged = false;
    try {
      // An item made instance-wide before its name became one of the app's
      // built-in skills is left alone: the distributor owns that folder now,
      // and syncing both would flip the file back and forth.
      const allItems = (await this.store.listItems()).filter((i) => {
        if (!this.deps.isReservedName?.(i.kind, i.name)) return true;
        systemLogger.warn("Instance-wide: skipping item whose name is now built in", {
          operation: "instance_wide_item_reserved_skipped",
          machineId: machine.machineId,
          hostName: machine.hostName,
          item: itemKey(i.kind, i.name),
        });
        return false;
      });
      const targeted = (i: { kind: ItemKind; name: string }) =>
        targetsInclude(machinesOf(state.items[itemKey(i.kind, i.name)]).targets, machine.machineId);
      const items = allItems.filter(targeted);
      // Taken off this machine's list: its copy goes, the same way a removed
      // item's does. A copy never synced here was never ours to delete.
      const dropped = allItems
        .filter((i) => !targeted(i))
        .map((i) => itemKey(i.kind, i.name))
        .filter((key) => (ms.items[key]?.syncedAt ?? 0) > 0);
      const removals = [
        ...Object.entries(state.tombstones)
          .filter(([, t]) => t.pending.includes(machine.machineId))
          .map(([key]) => key),
        ...dropped,
      ];

      // Before anything that can fail the pass, so a stuck removal or probe
      // never leaves the machine with an old list.
      await this.writeSharedRolesList(channel, machine, items);
      await this.writeSharedItemsList(channel, machine, state, items);

      const dirs = [
        ...items.map((i) => hostRelDir(i.kind, i.name)),
        ...removals.map((k) => {
          const parsed = parseItemKey(k);
          return parsed ? hostRelDir(parsed.kind, parsed.name) : "";
        }).filter(Boolean),
      ];
      const probes = await hostOps.probeFolders(channel, dirs);
      ms.lastContactAt = now;
      delete ms.lastError;

      for (const key of removals) {
        const parsed = parseItemKey(key);
        if (!parsed) continue;
        await hostOps.removeFolder(channel, hostRelDir(parsed.kind, parsed.name));
        if (parsed.kind === "skill") await hostOps.removeStandin(channel, standinRelDir(parsed.name));
        const t = state.tombstones[key];
        if (t) {
          t.pending = t.pending.filter((id) => id !== machine.machineId);
          if (t.pending.length === 0) delete state.tombstones[key];
        }
        delete ms.items[key];
        systemLogger.info("Instance-wide: removed item from machine", {
          operation: "instance_wide_item_removed_from_machine",
          machineId: machine.machineId,
          hostName: machine.hostName,
          item: key,
          reason: t ? "removed_everywhere" : "machine_taken_off_list",
        });
      }

      for (const item of items) {
        const key = itemKey(item.kind, item.name);
        const dir = hostRelDir(item.kind, item.name);
        const probe = probes.get(dir);
        if (!probe) continue;
        try {
          const changed = await this.syncItem(
            channel,
            machine,
            ms,
            state,
            item.kind,
            item.name,
            probe,
            machinesOf(state.items[key]).writeBack.includes(machine.machineId) || adminSourced(key),
          );
          if (changed) masterChanged = true;
          // An admin's app-side edit is "consumed" once that item synced.
          this.adminSourced.delete(`${machine.machineId}|${key}`);
        } catch (err) {
          const prev = ms.items[key];
          ms.items[key] = {
            base: prev?.base ?? {},
            syncedAt: prev?.syncedAt ?? 0,
            conflicts: prev?.conflicts ?? [],
            error: err instanceof Error ? err.message : "sync failed",
          };
          systemLogger.warn("Instance-wide: item sync failed", {
            operation: "instance_wide_item_failed",
            machineId: machine.machineId,
            hostName: machine.hostName,
            item: key,
            error: err instanceof Error ? err.message : "unknown",
          });
        }
      }

      // Forget items that are gone from the master or no longer go to this
      // machine (their copies were deleted above).
      for (const key of Object.keys(ms.items)) {
        const parsed = parseItemKey(key);
        if (!parsed || !items.some((i) => i.kind === parsed.kind && i.name === parsed.name)) {
          delete ms.items[key];
        }
      }
    } catch (err) {
      ms.lastError = err instanceof Error ? err.message : "sync failed";
      systemLogger.warn("Instance-wide: machine sync failed", {
        operation: "instance_wide_machine_failed",
        machineId: machine.machineId,
        hostName: machine.hostName,
        error: ms.lastError,
      });
    } finally {
      if (this.deps.releaseChannel) {
        try {
          this.deps.releaseChannel(machine, channel);
        } catch {
          /* best-effort */
        }
      }
      await this.store.saveState(state);
    }
    return masterChanged;
  }

  /**
   * Every file in an item's folder on one machine right now, path → size —
   * skipped folders aren't walked, but skipped file names are kept (a rename
   * can turn one into a counted file; the caller filters). Null when the
   * machine can't be reached or the folder isn't safely inside its home.
   */
  async hostFolderSizes(kind: ItemKind, name: string, machineId: string): Promise<Record<string, number> | null> {
    const machine = (await this.deps.listMachines()).find((m) => m.machineId === machineId);
    if (!machine) return null;
    let channel: SshChannel | null = null;
    try {
      channel = await this.deps.acquireChannel(machine);
    } catch {
      channel = null;
    }
    if (!channel) return null;
    try {
      return await hostOps.folderSizes(channel, hostRelDir(kind, name));
    } finally {
      try {
        this.deps.releaseChannel?.(machine, channel);
      } catch {
        /* best-effort */
      }
    }
  }

  /**
   * The master's manifest, re-hashed only when one of its files changed (by
   * size or exact modified time) — the shared-items list needs it for every
   * machine that doesn't send the item back, on every pass.
   */
  private manifestCache = new Map<ItemKey, { signature: string; manifest: Manifest }>();
  private async cachedManifest(kind: ItemKind, name: string): Promise<Manifest> {
    const key = itemKey(kind, name);
    const parts: string[] = [];
    for (const rel of await this.store.listFiles(kind, name)) {
      try {
        const st = await fs.stat(this.store.absolutePath(kind, name, rel));
        parts.push(`${rel}\0${st.size}\0${st.mtimeMs}`);
      } catch {
        parts.push(`${rel}\0?`);
      }
    }
    const signature = parts.join("\n");
    const hit = this.manifestCache.get(key);
    if (hit && hit.signature === signature) return hit.manifest;
    const manifest = await this.store.manifest(kind, name);
    this.manifestCache.set(key, { signature, manifest });
    return manifest;
  }

  /**
   * Tell the machine everything shared to it — where each item lives, whether
   * this machine sends its changes back (and which machines do), the limits,
   * and, where it doesn't send back, the master's manifest — for the
   * machine's after-action shared-folder check. Written before the item syncs,
   * so a file the sync then puts back always matches the manifest the check
   * already has. Best-effort like the roles list: a failed write leaves the
   * last one.
   */
  private async writeSharedItemsList(
    ch: SshChannel,
    machine: SyncMachine,
    state: SyncState,
    items: { kind: ItemKind; name: string }[],
  ): Promise<void> {
    const hostNameOf = (id: string) => state.machines[id]?.hostName;
    let body = Buffer.alloc(0);
    try {
      if (items.length > 0) {
        const list: SharedItemsList = { limits: { files: MAX_ITEM_FILES, bytes: MAX_ITEM_BYTES }, items: [] };
        for (const i of [...items].sort((a, b) => itemKey(a.kind, a.name).localeCompare(itemKey(b.kind, b.name)))) {
          const key = itemKey(i.kind, i.name);
          const { writeBack } = machinesOf(state.items[key]);
          const sendsBack = writeBack.includes(machine.machineId);
          list.items.push({
            kind: i.kind,
            name: i.name,
            folder: hostRelDir(i.kind, i.name),
            sendsBack,
            sendBackHosts: writeBack
              .map(hostNameOf)
              .filter((n): n is string => typeof n === "string" && n.length > 0)
              .sort(),
            ...(sendsBack ? {} : { manifest: await this.cachedManifest(i.kind, i.name) }),
          });
        }
        body = Buffer.from(JSON.stringify(list), "utf-8");
      }
      if (await hostOps.writeFileIfChanged(ch, SHARED_ROLES_LIST_DIR, SHARED_ITEMS_FILE, body, 0o644)) {
        systemLogger.info("Instance-wide: shared items list updated", {
          operation: "instance_wide_shared_items_list_written",
          machineId: machine.machineId,
          hostName: machine.hostName,
          items: items.length,
        });
      }
    } catch (err) {
      systemLogger.warn("Instance-wide: shared items list not written", {
        operation: "instance_wide_shared_items_list_failed",
        machineId: machine.machineId,
        hostName: machine.hostName,
        error: err instanceof Error ? err.message : "unknown",
      });
    }
  }

  /**
   * Tell the machine which roles are shared to it, so its own fleet-change
   * refuses to archive them. Best-effort: a failed write leaves the last list.
   */
  private async writeSharedRolesList(
    ch: SshChannel,
    machine: SyncMachine,
    items: { kind: ItemKind; name: string }[],
  ): Promise<void> {
    const names = items.filter((i) => i.kind === "role").map((i) => i.name).sort();
    const body = Buffer.from(names.map((n) => `${n}\n`).join(""), "utf-8");
    try {
      if (await hostOps.writeFileIfChanged(ch, SHARED_ROLES_LIST_DIR, SHARED_ROLES_LIST_FILE, body, 0o644)) {
        systemLogger.info("Instance-wide: shared roles list updated", {
          operation: "instance_wide_shared_roles_list_written",
          machineId: machine.machineId,
          hostName: machine.hostName,
          roles: names,
        });
      }
    } catch (err) {
      systemLogger.warn("Instance-wide: shared roles list not written", {
        operation: "instance_wide_shared_roles_list_failed",
        machineId: machine.machineId,
        hostName: machine.hostName,
        error: err instanceof Error ? err.message : "unknown",
      });
    }
  }

  private async syncItem(
    ch: SshChannel,
    machine: SyncMachine,
    ms: MachineState,
    state: SyncState,
    kind: ItemKind,
    name: string,
    probe: hostOps.HostFolderProbe,
    mayWriteBack: boolean,
  ): Promise<boolean> {
    const key = itemKey(kind, name);
    const dir = hostRelDir(kind, name);
    if (probe.unsafe) {
      throw new Error("the folder on this host is a link or leaves the home folder — not synced");
    }
    const master = await this.store.manifest(kind, name);

    let host: Manifest | null = null;
    const conflictCopies: string[] = [];
    if (probe.manifest) {
      host = {};
      for (const [p, h] of Object.entries(probe.manifest)) {
        if (isConflictCopy(p)) conflictCopies.push(p);
        else if (!isIgnoredPath(p)) host[p] = h;
      }
    }

    const prev = ms.items[key];
    const base = prev && prev.base && prev.syncedAt > 0 ? prev.base : null;
    // An emptied folder, or one where every file vanished at once (a folder
    // being replaced mid-sync, a botched checkout), is treated like a missing
    // folder: restored, never spread as "delete everything".
    if (host && Object.keys(host).length === 0 && Object.keys(master).length > 0) host = null;
    let plan = planMerge(base, master, host, mayWriteBack);
    const masterCount = Object.keys(master).length;
    if (masterCount > 0 && plan.masterDeletes.length === masterCount) {
      plan = planMerge(base, master, null, mayWriteBack);
    }

    if (planIsNoop(plan)) {
      ms.items[key] = { base: master, syncedAt: this.now(), conflicts: conflictCopies.sort() };
      return false;
    }

    // Write-back must not grow the item past the promotion limits.
    if (plan.masterWrites.length > 0) {
      const files = Object.keys(plan.nextMaster);
      let bytes = 0;
      for (const p of files) {
        bytes += plan.masterWrites.includes(p)
          ? probe.sizes[p] ?? 0
          : (await this.store.statFile(kind, name, p))?.size ?? 0;
      }
      if (files.length > MAX_ITEM_FILES || bytes > MAX_ITEM_BYTES) {
        throw new Error(
          `changes on ${machine.hostName} would make it larger than ${MAX_ITEM_FILES} files / ${Math.round(MAX_ITEM_BYTES / 1024 / 1024)} MB`,
        );
      }
    }

    // 1. Changes flowing back into the master.
    if (plan.masterWrites.length > 0) {
      const bytes = await hostOps.readFiles(ch, dir, plan.masterWrites);
      for (const [p, buf] of bytes) {
        await this.store.writeFile(kind, name, p, buf, probe.modes[p]);
        // Record what was actually read, not what the probe saw a moment earlier.
        plan.nextMaster[p] = sha256(buf);
      }
    }
    for (const p of plan.masterDeletes) await this.store.deleteFile(kind, name, p);
    const masterChanged = plan.masterWrites.length > 0 || plan.masterDeletes.length > 0;
    if (masterChanged) {
      const meta = state.items[key] ?? { createdAt: this.now(), updatedAt: this.now() };
      meta.updatedAt = this.now();
      state.items[key] = meta;
    }

    // 2. Conflicting host versions are set aside before they are overwritten.
    const stamp = conflictStamp(this.now());
    for (const p of plan.conflicts) {
      const aside = `${p}${CONFLICT_MARKER}${safeHostTag(machine.hostName)}-${stamp}`;
      await hostOps.setAside(ch, dir, p, aside);
      conflictCopies.push(aside);
    }

    // 3. The master flowing down to the host.
    for (const p of plan.hostWrites) {
      const mode = (await this.store.statFile(kind, name, p))?.mode ?? 0o644;
      await hostOps.writeFile(ch, dir, p, await this.store.readFile(kind, name, p), mode);
    }
    if (plan.hostDeletes.length > 0) await hostOps.deleteFiles(ch, dir, plan.hostDeletes);
    if (plan.hostWrites.length > 0 || plan.conflicts.length > 0) {
      await hostOps.fixOwnership(ch, dir);
    }
    if (kind === "skill") await this.updateStandin(ch, machine, name, plan);

    ms.items[key] = {
      base: plan.nextMaster,
      syncedAt: this.now(),
      conflicts: conflictCopies.sort(),
    };

    systemLogger.info("Instance-wide: item synced", {
      operation: "instance_wide_item_synced",
      machineId: machine.machineId,
      hostName: machine.hostName,
      item: key,
      restored: host === null,
      toHost: plan.hostWrites.length,
      deletedOnHost: plan.hostDeletes.length,
      toMaster: plan.masterWrites.length,
      deletedFromMaster: plan.masterDeletes.length,
      conflicts: plan.conflicts.length,
    });
    return masterChanged;
  }

  /**
   * Bring a shared skill's stand-in in step once its SKILL.md changed on the
   * machine (either way): rendered from the SKILL.md now on both sides, or
   * removed when the skill has none. Best-effort — the machine's own sweep
   * (skill-standins) also corrects stand-ins.
   */
  private async updateStandin(
    ch: SshChannel,
    machine: SyncMachine,
    name: string,
    plan: MergePlan,
  ): Promise<void> {
    const touched = [plan.hostWrites, plan.hostDeletes, plan.masterWrites, plan.masterDeletes].some((ps) =>
      ps.includes("SKILL.md"),
    );
    if (!touched) return;
    try {
      if ("SKILL.md" in plan.nextMaster) {
        const real = (await this.store.readFile("skill", name, "SKILL.md")).toString("utf-8");
        // A real skill still sitting in the harness folder is the sweep's to set aside, not ours to overwrite.
        if (!(await hostOps.standinSlotFree(ch, standinRelDir(name)))) return;
        await hostOps.writeFileIfChanged(ch, standinRelDir(name), "SKILL.md", Buffer.from(renderStandin(name, real), "utf-8"), 0o644);
      } else {
        await hostOps.removeStandin(ch, standinRelDir(name));
      }
    } catch (err) {
      systemLogger.warn("Instance-wide: skill stand-in not updated", {
        operation: "instance_wide_standin_failed",
        machineId: machine.machineId,
        hostName: machine.hostName,
        item: itemKey("skill", name),
        error: err instanceof Error ? err.message : "unknown",
      });
    }
  }

  private machineState(state: SyncState, machine: SyncMachine): MachineState {
    const existing = state.machines[machine.machineId];
    if (existing) {
      existing.hostName = machine.hostName;
      return existing;
    }
    const fresh: MachineState = { hostName: machine.hostName, items: {} };
    state.machines[machine.machineId] = fresh;
    return fresh;
  }

  // -------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------

  async status(): Promise<ItemStatus[]> {
    const machines = await this.deps.listMachines().catch(() => [] as SyncMachine[]);
    const state = await this.store.loadState();
    const now = this.now();
    const out: ItemStatus[] = [];
    for (const item of await this.store.listItems()) {
      const key = itemKey(item.kind, item.name);
      const master = await this.store.manifest(item.kind, item.name);
      const lists = machinesOf(state.items[key]);
      const hosts: ItemHostStatus[] = machines.filter((m) => targetsInclude(lists.targets, m.machineId)).map((m) => {
        const ms = state.machines[m.machineId];
        const its = ms?.items[key];
        const base: ItemHostStatus = {
          machineId: m.machineId,
          hostName: m.hostName,
          hostRowIds: m.hostRowIds,
          state: "current",
          lastContactAt: ms?.lastContactAt,
        };
        if (!ms?.lastContactAt || now - ms.lastContactAt > OFFLINE_AFTER_MS) {
          return { ...base, state: "offline", detail: "not heard from recently" };
        }
        if (its?.conflicts && its.conflicts.length > 0) {
          return { ...base, state: "conflict", conflicts: its.conflicts, detail: `${its.conflicts.length} conflict copy(ies) on host` };
        }
        if (its?.error) return { ...base, state: "behind", detail: its.error };
        if (!its || its.syncedAt === 0 || !manifestsEqual(its.base, master)) {
          const detail =
            ms.lastError === "unreachable"
              ? `unreachable since ${new Date(ms.lastContactAt).toISOString()}`
              : ms.lastError ?? "waiting for next sync";
          return { ...base, state: "behind", detail };
        }
        return base;
      });
      out.push({
        kind: item.kind,
        name: item.name,
        updatedAt: state.items[key]?.updatedAt ?? 0,
        behind: hosts.filter((h) => h.state === "behind").length,
        conflicts: hosts.filter((h) => h.state === "conflict").length,
        hosts,
        ...listsAmong(lists, machines),
      });
    }
    return out;
  }

  /** Machines not heard from for a day (or ever). */
  async offlineMachineIds(): Promise<Set<string>> {
    const state = await this.store.loadState();
    const now = this.now();
    const out = new Set<string>();
    for (const m of await this.deps.listMachines()) {
      const last = state.machines[m.machineId]?.lastContactAt;
      if (!last || now - last > OFFLINE_AFTER_MS) out.add(m.machineId);
    }
    return out;
  }

  readMasterFile(kind: ItemKind, name: string, rel: string): Promise<Buffer> {
    return this.store.readFile(kind, name, rel);
  }

  /** Direct read access to the master copy (for the instance-wide skill editor). */
  get masterStore(): InstanceWideStore {
    return this.store;
  }

  async isInstanceWide(kind: ItemKind, name: string): Promise<boolean> {
    return this.store.hasItem(kind, name);
  }

  async listNames(kind: ItemKind): Promise<string[]> {
    return (await this.store.listItems()).filter((i) => i.kind === kind).map((i) => i.name);
  }

  /** Names of the items of this kind that go to this machine. */
  async namesOn(kind: ItemKind, machineId: string): Promise<string[]> {
    const state = await this.store.loadState();
    return (await this.store.listItems())
      .filter((i) => i.kind === kind)
      .filter((i) => targetsInclude(machinesOf(state.items[itemKey(i.kind, i.name)]).targets, machineId))
      .map((i) => i.name);
  }

  /** The item exists and goes to this machine. */
  async isSharedOn(kind: ItemKind, name: string, machineId: string): Promise<boolean> {
    if (!(await this.store.hasItem(kind, name))) return false;
    const state = await this.store.loadState();
    return targetsInclude(machinesOf(state.items[itemKey(kind, name)]).targets, machineId);
  }

  /** The item goes to this machine and this machine's edits flow back. */
  async writesBackFrom(kind: ItemKind, name: string, machineId: string): Promise<boolean> {
    if (!(await this.store.hasItem(kind, name))) return false;
    const { targets, writeBack } = machinesOf((await this.store.loadState()).items[itemKey(kind, name)]);
    return targetsInclude(targets, machineId) && writeBack.includes(machineId);
  }

  async machinesFor(kind: ItemKind, name: string): Promise<ItemMachines> {
    if (!(await this.store.hasItem(kind, name))) {
      throw new PromoteError("not_found", `${kind} "${name}" is not instance-wide`);
    }
    const lists = machinesOf((await this.store.loadState()).items[itemKey(kind, name)]);
    return listsAmong(lists, await this.deps.listMachines());
  }

  /**
   * Items whose copy on this machine is on its way out — removed everywhere,
   * or taken off this machine's list — and not yet deleted. Lists hide them so
   * the copy doesn't show as the host's own in the moments before the sync
   * reaches it.
   */
  async pendingRemovalNames(kind: ItemKind, machineId: string): Promise<string[]> {
    const state = await this.store.loadState();
    const names = new Set<string>();
    for (const [key, t] of Object.entries(state.tombstones)) {
      const parsed = parseItemKey(key);
      if (parsed && parsed.kind === kind && t.pending.includes(machineId)) names.add(parsed.name);
    }
    const ms = state.machines[machineId];
    for (const item of await this.store.listItems()) {
      if (item.kind !== kind) continue;
      const key = itemKey(item.kind, item.name);
      if (targetsInclude(machinesOf(state.items[key]).targets, machineId)) continue;
      if ((ms?.items[key]?.syncedAt ?? 0) > 0) names.add(item.name);
    }
    return [...names].sort();
  }

  // -------------------------------------------------------------------------
  // App-side mutations
  // -------------------------------------------------------------------------

  /** Edit the master copy (skills editor on the instance-wide section). */
  async editMaster<T>(kind: ItemKind, name: string, fn: (store: InstanceWideStore) => Promise<T>): Promise<T> {
    const result = await this.withLock(async () => {
      const r = await fn(this.store);
      const state = await this.store.loadState();
      const key = itemKey(kind, name);
      const meta = state.items[key] ?? { createdAt: this.now(), updatedAt: this.now() };
      meta.updatedAt = this.now();
      state.items[key] = meta;
      delete state.tombstones[key];
      await this.store.saveState(state);
      return r;
    });
    this.requestSync();
    return result;
  }

  /** Create a brand-new item from files (e.g. "new skill" in the instance-wide section). */
  async createItem(kind: ItemKind, name: string, files: Map<string, Buffer>): Promise<void> {
    this.assertNotReserved(kind, name);
    await this.withLock(async () => {
      if (await this.store.hasItem(kind, name)) {
        throw new PromoteError("exists", `${kind} "${name}" is already instance-wide`);
      }
      await this.store.putItem(kind, name, files);
      const state = await this.store.loadState();
      const key = itemKey(kind, name);
      state.items[key] = { createdAt: this.now(), updatedAt: this.now(), targets: "all", writeBack: [] };
      delete state.tombstones[key];
      await this.store.saveState(state);
    });
    this.requestSync();
  }

  private assertNotReserved(kind: ItemKind, name: string): void {
    if (this.deps.isReservedName?.(kind, name)) {
      throw new PromoteError(
        "reserved",
        `"${name}" is the name of one of the app's built-in ${kind}s — rename it first`,
      );
    }
  }

  /**
   * Machines (other than `exceptMachineId`, and only those `among` names when
   * given) that already have a folder with this name.
   */
  async findClashes(
    kind: ItemKind,
    name: string,
    exceptMachineId?: string,
    among?: ItemTargets,
  ): Promise<{ clashes: string[]; unreachable: string[] }> {
    const clashes: string[] = [];
    const unreachable: string[] = [];
    const dir = hostRelDir(kind, name);
    for (const m of await this.deps.listMachines()) {
      if (m.machineId === exceptMachineId) continue;
      if (among !== undefined && !targetsInclude(among, m.machineId)) continue;
      let ch: SshChannel | null = null;
      try {
        ch = await this.deps.acquireChannel(m);
        if (!ch) {
          unreachable.push(m.hostName);
          continue;
        }
        if ((await hostOps.existingFolders(ch, [dir])).has(dir)) clashes.push(m.hostName);
      } catch {
        unreachable.push(m.hostName);
      } finally {
        if (ch && this.deps.releaseChannel) this.deps.releaseChannel(m, ch);
      }
    }
    return { clashes, unreachable };
  }

  /** Size of a machine's folder, for the promote preview. */
  async inspectSource(
    kind: ItemKind,
    name: string,
    machine: SyncMachine,
  ): Promise<{ files: number; bytes: number; tooLarge: boolean }> {
    const ch = await this.deps.acquireChannel(machine);
    if (!ch) throw new PromoteError("unreachable", `${machine.hostName} is unreachable`);
    try {
      const dir = hostRelDir(kind, name);
      const probe = (await hostOps.probeFolders(ch, [dir])).get(dir);
      if (probe?.unsafe) throw new PromoteError("unsafe", `the ${kind} folder on ${machine.hostName} is a link or leaves the home folder`);
      if (!probe?.manifest) throw new PromoteError("not_found", `${kind} "${name}" not found on ${machine.hostName}`);
      const paths = Object.keys(probe.manifest).filter((p) => !isIgnoredPath(p));
      const bytes = paths.reduce((n, p) => n + (probe.sizes[p] ?? 0), 0);
      return {
        files: paths.length,
        bytes,
        tooLarge: paths.length > MAX_ITEM_FILES || bytes > MAX_ITEM_BYTES,
      };
    } finally {
      if (this.deps.releaseChannel) this.deps.releaseChannel(machine, ch);
    }
  }

  /**
   * Make a machine's skill or role folder instance-wide. The whole folder
   * becomes the master copy; the source machine's copy IS that master, so it is
   * recorded as already in step. Same-name folders elsewhere are replaced on
   * the next sync (the caller has confirmed the clash list).
   */
  async promote(
    kind: ItemKind,
    name: string,
    machine: SyncMachine,
    lists: ItemMachines = { targets: "all", writeBack: [] },
  ): Promise<{ files: number; bytes: number }> {
    this.assertNotReserved(kind, name);
    // The master is this machine's folder, so the machine always starts on
    // the list — otherwise sharing would delete the folder it was copied from.
    const targets: ItemTargets =
      lists.targets === "all" ? "all" : [...new Set([machine.machineId, ...lists.targets])];
    const checked = await this.checkLists({ targets, writeBack: lists.writeBack });
    const result = await this.withLock(async () => {
      if (await this.store.hasItem(kind, name)) {
        throw new PromoteError("exists", `${kind} "${name}" is already instance-wide`);
      }
      const ch = await this.deps.acquireChannel(machine);
      if (!ch) throw new PromoteError("unreachable", `${machine.hostName} is unreachable`);
      try {
        const dir = hostRelDir(kind, name);
        const probe = (await hostOps.probeFolders(ch, [dir])).get(dir);
        if (probe?.unsafe) {
          throw new PromoteError("unsafe", `the ${kind} folder on ${machine.hostName} is a link or leaves the home folder`);
        }
        if (!probe?.manifest) {
          throw new PromoteError("not_found", `${kind} "${name}" not found on ${machine.hostName}`);
        }
        const paths = Object.keys(probe.manifest).filter((p) => !isIgnoredPath(p)).sort();
        const bytes = paths.reduce((n, p) => n + (probe.sizes[p] ?? 0), 0);
        if (paths.length > MAX_ITEM_FILES || bytes > MAX_ITEM_BYTES) {
          throw new PromoteError(
            "too_large",
            `the folder has ${paths.length} files / ${(bytes / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_ITEM_FILES} files / ${Math.round(MAX_ITEM_BYTES / 1024 / 1024)} MB — clean it up first`,
          );
        }
        let files: Map<string, Buffer>;
        try {
          files = await hostOps.readFiles(ch, dir, paths);
        } catch (err) {
          const why = err instanceof Error ? err.message : "unknown error";
          systemLogger.warn("Instance-wide: couldn't read folder to promote", {
            operation: "instance_wide_promote_read_failed",
            item: itemKey(kind, name),
            sourceMachineId: machine.machineId,
            sourceHostName: machine.hostName,
            error: why,
          });
          throw new PromoteError("unreadable", `couldn't read the ${kind} folder on ${machine.hostName}: ${why}`);
        }
        await this.store.putItem(kind, name, files, probe.modes);
        const master = await this.store.manifest(kind, name);

        const state = await this.store.loadState();
        const key = itemKey(kind, name);
        const now = this.now();
        state.items[key] = { createdAt: now, updatedAt: now, ...checked };
        delete state.tombstones[key];
        const ms = this.machineState(state, machine);
        ms.lastContactAt = now;
        const conflicts = Object.keys(probe.manifest).filter(isConflictCopy).sort();
        ms.items[key] = { base: master, syncedAt: now, conflicts };
        await this.store.saveState(state);

        systemLogger.info("Instance-wide: item promoted", {
          operation: "instance_wide_item_promoted",
          item: key,
          sourceMachineId: machine.machineId,
          sourceHostName: machine.hostName,
          files: paths.length,
          bytes,
          targets: checked.targets === "all" ? "all" : checked.targets.join(","),
          writeBack: checked.writeBack.join(","),
        });
        return { files: paths.length, bytes };
      } finally {
        if (this.deps.releaseChannel) this.deps.releaseChannel(machine, ch);
      }
    });
    this.requestSync();
    return result;
  }

  /**
   * Validate an admin's lists against the machines in the fleet: a fixed list
   * names at least one known machine, write-back machines are known and among
   * the targets. Returns them de-duplicated and sorted.
   */
  private async checkLists(lists: ItemMachines): Promise<ItemMachines> {
    const known = new Set((await this.deps.listMachines()).map((m) => m.machineId));
    const unknown = (ids: string[]) => ids.filter((id) => !known.has(id));
    let targets: ItemTargets = "all";
    if (lists.targets !== "all") {
      const bad = Array.isArray(lists.targets) ? unknown(lists.targets) : [];
      if (bad.length > 0) throw new PromoteError("bad_machines", `unknown host: ${bad.join(", ")}`);
      const picked = Array.isArray(lists.targets) ? [...new Set(lists.targets)] : [];
      // Instance-wide means kept in step on more than one machine. To keep
      // it on one, stop sharing it instead (removeItem with keepOn).
      if (picked.length < 2) {
        throw new PromoteError("bad_machines", "pick at least two hosts, or every host");
      }
      targets = picked.sort((a, b) => Number(a) - Number(b));
    }
    const writeBack = [...new Set(lists.writeBack)].sort((a, b) => Number(a) - Number(b));
    const badWb = unknown(writeBack);
    if (badWb.length > 0) throw new PromoteError("bad_machines", `unknown host: ${badWb.join(", ")}`);
    const outside = writeBack.filter((id) => !targetsInclude(targets, id));
    if (outside.length > 0) {
      throw new PromoteError("bad_machines", "a host can only write back an item it gets");
    }
    return { targets, writeBack };
  }

  /**
   * Change which machines an item goes to and which write back. Machines
   * taken off lose their copy at their next sync (offline ones when they
   * return); machines added get it, replacing any same-named folder (the
   * caller has confirmed the clash list).
   */
  async setMachines(kind: ItemKind, name: string, lists: ItemMachines): Promise<ItemMachines> {
    const checked = await this.checkLists(lists);
    const result = await this.withLock(async () => {
      if (!(await this.store.hasItem(kind, name))) {
        throw new PromoteError("not_found", `${kind} "${name}" is not instance-wide`);
      }
      const state = await this.store.loadState();
      const key = itemKey(kind, name);
      const meta = state.items[key] ?? { createdAt: this.now(), updatedAt: this.now() };
      const before = machinesOf(meta);
      meta.targets = checked.targets;
      meta.writeBack = checked.writeBack;
      state.items[key] = meta;
      await this.store.saveState(state);
      systemLogger.info("Instance-wide: item machines changed", {
        operation: "instance_wide_item_machines_changed",
        item: key,
        targetsBefore: before.targets === "all" ? "all" : before.targets.join(","),
        targets: checked.targets === "all" ? "all" : checked.targets.join(","),
        writeBackBefore: before.writeBack.join(","),
        writeBack: checked.writeBack.join(","),
      });
      return checked;
    });
    this.requestSync();
    return result;
  }

  /**
   * Remove an item everywhere. Returns how many machines it is coming off.
   * Machines that had it but are offline delete it when they return.
   *
   * With `keepOn`, the item stops being instance-wide but that machine keeps
   * its copy as its own: every other machine loses it.
   */
  async removeItem(kind: ItemKind, name: string, opts: { keepOn?: string } = {}): Promise<{ hostCount: number }> {
    const result = await this.withLock(async () => {
      const key = itemKey(kind, name);
      if (!(await this.store.hasItem(kind, name))) {
        throw new PromoteError("not_found", `${kind} "${name}" is not instance-wide`);
      }
      const state = await this.store.loadState();
      const current = new Set((await this.deps.listMachines()).map((m) => m.machineId));
      if (opts.keepOn !== undefined) {
        if (!current.has(opts.keepOn)) throw new PromoteError("bad_machines", `unknown host: ${opts.keepOn}`);
        if (!targetsInclude(machinesOf(state.items[key]).targets, opts.keepOn)) {
          throw new PromoteError("bad_machines", "it can only stay on a host it goes to");
        }
      }
      const pending = Object.entries(state.machines)
        .filter(([id, ms]) => current.has(id) && key in ms.items && id !== opts.keepOn)
        .map(([id]) => id);
      await this.store.removeItem(kind, name);
      delete state.items[key];
      for (const ms of Object.values(state.machines)) delete ms.items[key];
      if (pending.length > 0) state.tombstones[key] = { removedAt: this.now(), pending };
      await this.store.saveState(state);
      systemLogger.info("Instance-wide: item removed", {
        operation: "instance_wide_item_removed",
        item: key,
        machines: pending.length,
        keptOn: opts.keepOn,
      });
      return { hostCount: pending.length };
    });
    this.requestSync();
    return result;
  }

  /** Machines the item currently sits on (for the remove confirmation). */
  async hostCount(kind: ItemKind, name: string, machines?: SyncMachine[]): Promise<number> {
    const state = await this.store.loadState();
    const key = itemKey(kind, name);
    const current = new Set((machines ?? (await this.deps.listMachines())).map((m) => m.machineId));
    return Object.entries(state.machines).filter(([id, ms]) => current.has(id) && key in ms.items).length;
  }
}

export type { ItemKey };
