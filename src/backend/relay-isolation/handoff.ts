/**
 * relay-isolation/handoff.ts — keeps the relay's reach list current.
 *
 * Every few seconds Takoyaki works the list out again from its records and
 * hands it to the relay when it differs from what the relay last confirmed;
 * it also hands the whole list over at start and every few minutes regardless,
 * so a missed change catches up on its own. Changes Takoyaki makes itself
 * (an agent born, the admin placing existing agents) ask for an immediate pass.
 *
 * The relay keeps the last list through restarts and treats everyone as
 * isolated before its first one. Only the relay admin account can hand a
 * list over. What the relay has confirmed is kept here so admins can see
 * whether a change is in effect yet.
 */
import { createHash } from "crypto";
import { getMatrixAdminCreds } from "../matrix/matrix-admin-creds-store.js";
import { systemLogger } from "../utils/logger.js";
import { computeReachList, type ReachList } from "./reach.js";

export const REACH_PATH = "/_synapse/client/takoyaki/reach";
export const CHECK_INTERVAL_MS = 5_000;
export const FULL_RESEND_MS = 3 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export interface HandoffDeps {
  gatherInputs(): Promise<Parameters<typeof computeReachList>[0]>;
  send(list: ReachList & { version: number }): Promise<{ ok: true; version: number } | { ok: false; error: string }>;
  now(): number;
}

export interface RelayIsolationStatus {
  /** The relay has confirmed the list as Takoyaki works it out right now. */
  inEffect: boolean;
  /** When the relay last confirmed a list (ms), or null if it never has. */
  confirmedAt: number | null;
  /** The last hand-off failure, cleared by the next success. */
  lastError: string | null;
  /** When the current run of failures started (ms), or null while hand-offs succeed. */
  failingSince: number | null;
}

interface State {
  confirmedHash: string | null;
  confirmedAt: number | null;
  currentHash: string | null;
  lastError: string | null;
  failingSince: number | null;
  lastVersion: number;
  /** The list as Takoyaki last worked it out, whether or not the relay has it yet. */
  currentList: ReachList | null;
}

export function hashList(list: ReachList): string {
  return createHash("sha256").update(JSON.stringify(list)).digest("hex");
}

export function createHandoff(deps: HandoffDeps) {
  const state: State = {
    confirmedHash: null,
    confirmedAt: null,
    currentHash: null,
    lastError: null,
    failingSince: null,
    lastVersion: 0,
    currentList: null,
  };

  function fail(error: string, version?: number): void {
    if (error !== state.lastError) {
      systemLogger.warn("relay isolation: reach list hand-off failed; retrying", {
        operation: "relay_isolation_handoff_failed",
        version,
        error,
      });
    }
    state.lastError = error;
    state.failingSince ??= deps.now();
  }
  // Bumped by markChanged: a pass that gathered its inputs before the change
  // must not report the old list as the current one.
  let changes = 0;
  let running: Promise<void> | null = null;
  let again = false;
  // Set by confirmAgain: hand the list over even if the relay already has it.
  let confirmNow = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let soon: ReturnType<typeof setTimeout> | null = null;

  async function pass(): Promise<void> {
    const seen = changes;
    const list = computeReachList(await deps.gatherInputs());
    if (seen !== changes) {
      // Something changed while this pass was gathering; the re-run picks it up.
      again = true;
      return;
    }
    const hash = hashList(list);
    state.currentHash = hash;
    state.currentList = list;
    const now = deps.now();
    const due =
      confirmNow ||
      hash !== state.confirmedHash ||
      state.confirmedAt === null ||
      now - state.confirmedAt >= FULL_RESEND_MS;
    confirmNow = false;
    if (!due) return;

    const version = Math.max(now, state.lastVersion + 1);
    state.lastVersion = version;
    const result = await deps.send({ version, ...list });
    if (result.ok === false) {
      fail(result.error, version);
    } else if (result.version === version) {
      const changed = hash !== state.confirmedHash;
      state.confirmedHash = hash;
      state.confirmedAt = deps.now();
      state.lastError = null;
      state.failingSince = null;
      if (changed) {
        systemLogger.info("relay isolation: reach list in effect", {
          operation: "relay_isolation_handoff_ok",
          version,
          accounts: Object.keys(list.reach).length,
          openAll: list.open_all,
        });
      }
    } else {
      fail(`relay confirmed version ${result.version}, expected ${version}`, version);
    }
  }

  function run(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await pass();
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          if (error !== state.lastError) {
            systemLogger.warn("relay isolation: reach list pass failed", { operation: "relay_isolation_pass_failed", error });
          }
          state.lastError = error;
          state.failingSince ??= deps.now();
        }
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  function requestSoon(): void {
    if (soon) return;
    soon = setTimeout(() => {
      soon = null;
      void run();
    }, 250);
    soon.unref?.();
  }

  return {
    start(): void {
      if (timer) return;
      void run();
      timer = setInterval(() => void run(), CHECK_INTERVAL_MS);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      if (soon) clearTimeout(soon);
      timer = null;
      soon = null;
    },
    /** Ask for a pass right away (debounced), e.g. after an agent is born. */
    requestSoon,
    /**
     * Takoyaki changed something that feeds the list: not in effect until the
     * next pass has worked the list out again and the relay has confirmed it.
     */
    markChanged(): void {
      changes++;
      state.currentHash = null;
      requestSoon();
    },
    runOnce: run,
    /**
     * The relay just refused something as frozen: have it confirm the list
     * again now, so a refusal made under older rules is outlived within
     * moments rather than at the next full resend.
     */
    confirmAgain(): void {
      confirmNow = true;
      requestSoon();
    },
    /** The latest list Takoyaki worked out, or null before the first pass. */
    currentList(): ReachList | null {
      return state.currentList;
    },
    status(): RelayIsolationStatus {
      return {
        inEffect: state.currentHash !== null && state.currentHash === state.confirmedHash,
        confirmedAt: state.confirmedAt,
        lastError: state.lastError,
        failingSince: state.failingSince,
      };
    },
  };
}

export type Handoff = ReturnType<typeof createHandoff>;

export async function sendToRelay(
  list: ReachList & { version: number },
): Promise<{ ok: true; version: number } | { ok: false; error: string }> {
  const creds = await getMatrixAdminCreds();
  if (!creds) return { ok: false, error: "relay admin login not set up" };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${creds.homeserverBase}${REACH_PATH}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${creds.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(list),
      signal: controller.signal,
    });
    if (response.status === 404) return { ok: false, error: "the relay has no isolation add-on (404)" };
    if (!response.ok) return { ok: false, error: `relay answered ${response.status}` };
    const body = (await response.json()) as { version?: unknown };
    return typeof body.version === "number"
      ? { ok: true, version: body.version }
      : { ok: false, error: "relay answered without a version" };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") return { ok: false, error: "relay timed out" };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timeout);
  }
}
