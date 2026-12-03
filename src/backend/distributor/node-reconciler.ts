/**
 * node-reconciler.ts — Keeps every substrate host's agent user on the pinned
 * Node version (node-pin.ts), using the shared pinned-tool reconciler
 * (pin-reconciler.ts — backoff, deadline, alert and convergence rules live
 * there). Runs as its own job beside the harness reconciler: neither ever
 * waits on the other.
 *
 * LOG TAGS:
 *   fleet_substrate_node_result            — one per attempt that produced a result
 *   fleet_substrate_node_persistent_failure — once per host per uptime at threshold
 */
import { NODE_PIN } from "./node-pin.js";
import {
  NODE_INSTALL_TIMEOUT_S,
  buildRemoteNodeCommand,
  parseNodeResult,
} from "./node-script.js";
import {
  createPinReconciler,
  type PinHost,
  type PinReconciler,
  type PinReconcilerDeps,
  type PinnedTool,
} from "./pin-reconciler.js";

export const NODE_ATTEMPT_TIMEOUT_MS = (NODE_INSTALL_TIMEOUT_S + 300) * 1000;

export const NODE_TOOL: PinnedTool = {
  key: "node",
  label: "Node",
  pin: NODE_PIN,
  attemptTimeoutMs: NODE_ATTEMPT_TIMEOUT_MS,
  buildRemoteCommand: buildRemoteNodeCommand,
  parseResult: parseNodeResult,
};

export function createNodeReconciler<H extends PinHost>(
  deps: PinReconcilerDeps<H>,
): PinReconciler<H> {
  return createPinReconciler(NODE_TOOL, deps);
}
