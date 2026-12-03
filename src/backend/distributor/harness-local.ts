/**
 * harness-local.ts — Harness reconcile for the co-located host, through the
 * shared pinned-tool path (pin-local.ts). Already on the pin when
 * ~/.local/bin/claude is a symlink to <host-home>/.local/share/claude/
 * versions/<pin> and that file is executable.
 */
import path from "path";
import {
  HARNESS_INSTALL_TIMEOUT_S,
  HARNESS_RECONCILE_SCRIPT,
  HARNESS_RESULT_PREFIX,
} from "./harness-script.js";
import {
  defaultLocalPinDeps,
  linksTo,
  runLocalPinReconcile,
  type LocalPinDeps,
  type LocalPinnedTool,
} from "./pin-local.js";

export { escapeForSystemdExec } from "./pin-local.js";
export type LocalHarnessDeps = LocalPinDeps;
export const defaultLocalHarnessDeps = defaultLocalPinDeps;

export const LOCAL_HARNESS_TOOL: LocalPinnedTool = {
  resultPrefix: HARNESS_RESULT_PREFIX,
  script: HARNESS_RECONCILE_SCRIPT,
  installTimeoutS: HARNESS_INSTALL_TIMEOUT_S,
  workDir: "skynet-harness",
  description: (pin) => `Fleet harness pin reconcile (${pin})`,
  alreadyOnPin: (pin, d) => {
    const rel = path.join(".local", "share", "claude", "versions", pin);
    return linksTo(
      path.join(d.localHomeRoot, ".local", "bin", "claude"),
      path.join(d.hostHomeRoot, rel),
      path.join(d.localHomeRoot, rel),
      d,
    );
  },
};

export function runLocalHarnessReconcile(
  pin: string,
  d: LocalHarnessDeps = defaultLocalHarnessDeps(),
): Promise<string> {
  return runLocalPinReconcile(LOCAL_HARNESS_TOOL, pin, d);
}
