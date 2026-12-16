/**
 * relay-isolation/handoff.ts — keeps the relay's reach list current.
 *
 * Every few seconds Takoyaki works the list out again from its records and
 * hands it to the relay when it differs from what the relay last confirmed;
 * it also hands the whole list over at start and every few minutes regardless,
 * so a missed change catches up on its own. Changes Takoyaki makes itself
 * (an agent born) ask for an immediate pass.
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
  /** Places pre-isolation agents; true when something was placed. */
  backfill(): Promise<boolean>;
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
}

interface State {
  confirmedHash: string | null;
  confirmedAt: number | null;
  currentHash: string | null;
  lastError: string | null;
  lastVersion: number;
}

export function hashList(list: ReachList): string {
  return createHash("sha256").update(JSON.stringify(list)).digest("hex");
}

export function createHandoff(deps: HandoffDeps) {
  const state: State = { confirmedHash: null, confirmedAt: null, currentHash: null, lastError: null, lastVersion: 0 };
  let running: Promise<void> | null = null;
  let again = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let soon: ReturnType<typeof setTimeout> | null = null;

  async function pass(): Promise<void> {
    try {
      await deps.backfill();
    } catch (err) {
      systemLogger.warn("relay isolation: backfill pass failed", {
        operation: "relay_isolation_backfill_failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const list = computeReachList(await deps.gatherInputs());
    const hash = hashList(list);
    state.currentHash = hash;
    const now = deps.now();
    const due =
      hash !== state.confirmedHash || state.confirmedAt === null || now - state.confirmedAt >= FULL_RESEND_MS;
    if (!due) return;

    const version = Math.max(now, state.lastVersion + 1);
    state.lastVersion = version;
    const result = await deps.send({ version, ...list });
    if (result.ok === false) {
      if (result.error !== state.lastError) {
        systemLogger.warn("relay isolation: reach list hand-off failed; retrying", {
          operation: "relay_isolation_handoff_failed",
          version,
          error: result.error,
        });
      }
      state.lastError = result.error;
    } else if (result.version === version) {
      const changed = hash !== state.confirmedHash;
      state.confirmedHash = hash;
      state.confirmedAt = deps.now();
      state.lastError = null;
      if (changed) {
        systemLogger.info("relay isolation: reach list in effect", {
          operation: "relay_isolation_handoff_ok",
          version,
          accounts: Object.keys(list.reach).length,
          openAll: list.open_all,
        });
      }
    } else {
      const error = `relay confirmed version ${result.version}, expected ${version}`;
      if (error !== state.lastError) {
        systemLogger.warn("relay isolation: reach list hand-off failed; retrying", {
          operation: "relay_isolation_handoff_failed",
          version,
          error,
        });
      }
      state.lastError = error;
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
        }
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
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
    requestSoon(): void {
      if (soon) return;
      soon = setTimeout(() => {
        soon = null;
        void run();
      }, 250);
      soon.unref?.();
    },
    runOnce: run,
    status(): RelayIsolationStatus {
      return {
        inEffect: state.currentHash !== null && state.currentHash === state.confirmedHash,
        confirmedAt: state.confirmedAt,
        lastError: state.lastError,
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
