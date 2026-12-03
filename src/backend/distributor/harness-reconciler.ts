/**
 * harness-reconciler.ts — Keeps every substrate host on the pinned Claude Code
 * harness version (harness-pin.ts), using the shared pinned-tool reconciler
 * (pin-reconciler.ts — backoff, deadline, alert and convergence rules live
 * there).
 *
 * LOG TAGS:
 *   fleet_substrate_harness_result            — one per attempt that produced a result
 *   fleet_substrate_harness_persistent_failure — once per host per uptime at threshold
 */
import { HARNESS_PIN } from "./harness-pin.js";
import {
  HARNESS_INSTALL_TIMEOUT_S,
  buildRemoteHarnessCommand,
  parseHarnessResult,
} from "./harness-script.js";
import {
  PIN_BACKOFF_BASE_MS,
  PIN_BACKOFF_CAP_MS,
  createPinReconciler,
  type PinHost,
  type PinReconciler,
  type PinReconcilerDeps,
  type PinnedTool,
} from "./pin-reconciler.js";

export type HarnessHost = PinHost;
export type HarnessReconcilerDeps<H extends HarnessHost = HarnessHost> = PinReconcilerDeps<H>;
export type HarnessReconciler<H extends HarnessHost = HarnessHost> = PinReconciler<H>;

export const HARNESS_BACKOFF_BASE_MS = PIN_BACKOFF_BASE_MS;
export const HARNESS_BACKOFF_CAP_MS = PIN_BACKOFF_CAP_MS;
export const HARNESS_ATTEMPT_TIMEOUT_MS = (HARNESS_INSTALL_TIMEOUT_S + 300) * 1000;

export const HARNESS_TOOL: PinnedTool = {
  key: "harness",
  label: "Harness",
  pin: HARNESS_PIN,
  attemptTimeoutMs: HARNESS_ATTEMPT_TIMEOUT_MS,
  buildRemoteCommand: buildRemoteHarnessCommand,
  parseResult: parseHarnessResult,
};

export function createHarnessReconciler<H extends HarnessHost>(
  deps: HarnessReconcilerDeps<H>,
): HarnessReconciler<H> {
  return createPinReconciler(HARNESS_TOOL, deps);
}
