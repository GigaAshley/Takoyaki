/**
 * pin-reconciler.ts — Keeps every substrate host on one pinned version of a
 * tool. One reconciler per tool (Claude Code harness: harness-reconciler.ts,
 * Node: node-reconciler.ts); each keeps its own per-host state, so a slow
 * install of one tool never holds up the other.
 *
 * Runs ALONGSIDE the substrate sweep, never inside it: the orchestrator calls
 * `queue(host)` after each host's sweep and on every retry tick, and the
 * reconciler fires its own fire-and-forget attempt. A multi-minute install on
 * one host therefore never delays that host's substrate sweep, the serial
 * startup pass, or any other host.
 *
 * PER-HOST STATE (dies with the process, like the orchestrator's own):
 *   - converged: the host reported none / relinked / installed / skipped this
 *     uptime → never re-checked until the server restarts. Every pin change
 *     ships with a deploy, and a deploy restarts the server, so the whole
 *     fleet is re-checked exactly when the pin can have moved.
 *   - inFlight: one attempt at a time per host.
 *   - failures + nextAttemptAt: a FAILED attempt backs off exponentially
 *     (base 2 min, doubling, capped at 1 h) so a host stuck failing (e.g. low
 *     disk) doesn't re-download every 30 s tick.
 *   - Unreachable host (channel acquire returns null) is NOT an attempt: no
 *     backoff bump, no failure count — it just retries on the next tick, same
 *     as the substrate sweep. The substrate sweep owns reachability alerts.
 *     (A channel that is acquired but whose exec then fails — e.g. a dead
 *     cached SSH client — IS an attempt: it surfaces as reason=no-result.)
 *   - Every attempt has a deadline (install ceiling + margin). A stalled
 *     exec is abandoned as reason=timeout so the host is never stuck
 *     in-flight for the rest of the uptime; the host-side lock makes any
 *     still-running orphan answer reason=busy until it finishes.
 *   - After `persistentFailureThreshold` consecutive failed attempts, one
 *     loud alert per uptime (reset on the next success).
 *
 * NEVER-THROW: queue() is synchronous and never throws; the attempt body
 * catches everything.
 *
 * LOG TAGS (<key> = the tool's key, e.g. harness / node):
 *   fleet_substrate_<key>_result            — one per attempt that produced a result
 *   fleet_substrate_<key>_persistent_failure — once per host per uptime at threshold
 *   fleet_substrate_<key>_bad_pin           — once per uptime when the pin is malformed
 */
import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";
import { systemLogger } from "../utils/logger.js";
import { PIN_PATTERN, type PinResult } from "./pin-result.js";

export interface PinHost {
  id: string;
  name: string;
}

/** What makes a reconciler about one particular tool. */
export interface PinnedTool {
  /** Log-tag key: `fleet_substrate_<key>_result`. */
  key: string;
  /** Start of human log lines ("Harness", "Node"). */
  label: string;
  /** The exact version every host should run. */
  pin: string;
  /** Default per-attempt deadline (ms). */
  attemptTimeoutMs: number;
  /** One-line remote command that runs the tool's host script for `pin`. */
  buildRemoteCommand(pin: string): string;
  /** Parse the script's output (null when there is no result line). */
  parseResult(output: string | null): PinResult | null;
}

export interface PinReconcilerDeps<H extends PinHost = PinHost> {
  /** Open the substrate SSH channel for a remote host; null when unreachable. */
  acquireChannel(host: H): Promise<SshChannel | null>;
  releaseChannel(host: H, channel: SshChannel): void;
  /** True for the co-located host (the server's own box) — no SSH-to-self. */
  isLocalHost(host: H): boolean;
  /** Run the reconcile on the co-located host; returns the script's output
   *  (or null when it could not be run at all). */
  runLocal(pin: string): Promise<string | null>;
  now(): number;
  /** Override the pin (tests). Defaults to the tool's pin. */
  pin?: string;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  persistentFailureThreshold?: number;
  /** Abandon an attempt after this long (ms). Defaults to the tool's. */
  attemptTimeoutMs?: number;
}

export interface PinReconciler<H extends PinHost = PinHost> {
  /** Fire an attempt for this host if it isn't converged, in flight, or
   *  backing off. Fire-and-forget; never throws. */
  queue(host: H): void;
  /** Drop all state; later queue() calls are no-ops. */
  stop(): void;
}

export const PIN_BACKOFF_BASE_MS = 2 * 60 * 1000;
export const PIN_BACKOFF_CAP_MS = 60 * 60 * 1000;

class AttemptTimeout extends Error {}

/** Race `p` against a deadline; the timer never keeps the process alive. */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AttemptTimeout()), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

export function createPinReconciler<H extends PinHost>(
  tool: PinnedTool,
  deps: PinReconcilerDeps<H>,
): PinReconciler<H> {
  const pin = deps.pin ?? tool.pin;
  const backoffBaseMs = deps.backoffBaseMs ?? PIN_BACKOFF_BASE_MS;
  const backoffCapMs = deps.backoffCapMs ?? PIN_BACKOFF_CAP_MS;
  const threshold = deps.persistentFailureThreshold ?? 3;
  const attemptTimeoutMs = deps.attemptTimeoutMs ?? tool.attemptTimeoutMs;
  const pinValid = PIN_PATTERN.test(pin);
  const { key, label } = tool;

  const converged = new Set<string>();
  const inFlight = new Set<string>();
  const failures = new Map<string, number>();
  const nextAttemptAt = new Map<string, number>();
  const alertFired = new Set<string>();
  let stopped = false;
  let pinWarned = false;

  function recordResult(host: H, result: PinResult): void {
    const ok = result.action !== "failed";
    const payload = {
      operation: `fleet_substrate_${key}_result`,
      fleetHostId: host.id,
      hostName: host.name,
      action: result.action,
      wanted: result.wanted,
      found: result.found,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.pruned ? { pruned: result.pruned.join(",") } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
    };

    if (ok) {
      converged.add(host.id);
      failures.delete(host.id);
      nextAttemptAt.delete(host.id);
      alertFired.delete(host.id);
      systemLogger.info(
        `${label} ${result.action} on ${host.name} (wanted ${result.wanted}, found ${result.found}${result.reason ? `, ${result.reason}` : ""})`,
        payload,
      );
      return;
    }

    const n = (failures.get(host.id) ?? 0) + 1;
    failures.set(host.id, n);
    const delay = Math.min(backoffBaseMs * 2 ** (n - 1), backoffCapMs);
    nextAttemptAt.set(host.id, deps.now() + delay);
    systemLogger.warn(
      `${label} install failed on ${host.name}: ${result.reason ?? "unknown"} (attempt ${n}, retry in ${Math.round(delay / 1000)}s)`,
      { ...payload, consecutiveFailures: n, retryInMs: delay },
    );
    if (n >= threshold && !alertFired.has(host.id)) {
      alertFired.add(host.id);
      systemLogger.warn(
        `${label} persistent failure: ${host.name} has failed ${n} consecutive ${key} installs`,
        {
          operation: `fleet_substrate_${key}_persistent_failure`,
          fleetHostId: host.id,
          hostName: host.name,
          consecutiveFailures: n,
          wanted: pin,
          ...(result.reason ? { reason: result.reason } : {}),
        },
      );
    }
  }

  /** Runs the reconcile; resolves undefined when the host was unreachable. */
  async function runOnce(host: H): Promise<string | null | undefined> {
    if (deps.isLocalHost(host)) return deps.runLocal(pin);
    const channel = await deps.acquireChannel(host);
    if (channel === null) return undefined; // unreachable — not an attempt
    try {
      // The substrate channel's default per-exec ceiling (5 min) is shorter
      // than an install; pass the full attempt budget so the exec isn't cut
      // off mid-install, while still closing the channel if it wedges.
      return await channel.exec(tool.buildRemoteCommand(pin), undefined, {
        timeoutMs: attemptTimeoutMs,
      });
    } finally {
      try {
        deps.releaseChannel(host, channel);
      } catch {
        /* release cannot throw into the reconciler */
      }
    }
  }

  async function attempt(host: H): Promise<void> {
    try {
      const output = await withDeadline(runOnce(host), attemptTimeoutMs);
      if (output === undefined || stopped) return;
      const parsed = tool.parseResult(output);
      recordResult(
        host,
        parsed ?? {
          action: "failed",
          wanted: pin,
          found: "unknown",
          reason: "no-result",
          detail: (output ?? "no output").slice(0, 300),
        },
      );
    } catch (err) {
      if (stopped) return;
      const timedOut = err instanceof AttemptTimeout;
      recordResult(host, {
        action: "failed",
        wanted: pin,
        found: "unknown",
        reason: timedOut ? "timeout" : "exception",
        detail: timedOut
          ? `no result after ${Math.round(attemptTimeoutMs / 1000)}s`
          : (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    } finally {
      inFlight.delete(host.id);
    }
  }

  return {
    queue(host: H): void {
      if (stopped) return;
      if (!pinValid) {
        if (!pinWarned) {
          pinWarned = true;
          systemLogger.warn(`${label} pin "${pin}" is not an exact version — ${key} reconcile disabled`, {
            operation: `fleet_substrate_${key}_bad_pin`,
            pin,
          });
        }
        return;
      }
      if (converged.has(host.id) || inFlight.has(host.id)) return;
      const next = nextAttemptAt.get(host.id);
      if (next !== undefined && deps.now() < next) return;

      inFlight.add(host.id);
      queueMicrotask(() => {
        void attempt(host);
      });
    },

    stop(): void {
      stopped = true;
      converged.clear();
      inFlight.clear();
      failures.clear();
      nextAttemptAt.clear();
      alertFired.clear();
    },
  };
}

/** One reconciler that queues/stops several (one per pinned tool). Each
 *  keeps its own state, so the tools never wait on each other. */
export function combinePinReconcilers<H extends PinHost>(
  reconcilers: PinReconciler<H>[],
): PinReconciler<H> {
  return {
    queue(host: H): void {
      for (const r of reconcilers) r.queue(host);
    },
    stop(): void {
      for (const r of reconcilers) r.stop();
    },
  };
}
