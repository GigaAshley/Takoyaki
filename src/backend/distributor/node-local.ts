/**
 * node-local.ts — Node reconcile for the co-located host, through the shared
 * pinned-tool path (pin-local.ts). Already on the pin when ~/.local/bin/node,
 * npm and npx all link to <host-home>/.local/share/node/versions/<pin>/bin/…
 * (and are executable) and that build's npm config points global installs at
 * <host-home>/.local.
 */
import path from "path";
import {
  NODE_INSTALL_TIMEOUT_S,
  NODE_RECONCILE_SCRIPT,
  NODE_RESULT_PREFIX,
} from "./node-script.js";
import {
  defaultLocalPinDeps,
  linksTo,
  runLocalPinReconcile,
  type LocalPinDeps,
  type LocalPinnedTool,
} from "./pin-local.js";

export const LOCAL_NODE_TOOL: LocalPinnedTool = {
  resultPrefix: NODE_RESULT_PREFIX,
  script: NODE_RECONCILE_SCRIPT,
  installTimeoutS: NODE_INSTALL_TIMEOUT_S,
  workDir: "fleet-node",
  description: (pin) => `Fleet Node pin reconcile (${pin})`,
  alreadyOnPin: async (pin, d) => {
    const rel = path.join(".local", "share", "node", "versions", pin, "bin");
    for (const t of ["node", "npm", "npx"]) {
      const ok = await linksTo(
        path.join(d.localHomeRoot, ".local", "bin", t),
        path.join(d.hostHomeRoot, rel, t),
        path.join(d.localHomeRoot, rel, t),
        d,
      );
      if (!ok) return false;
    }
    try {
      const npmrc = await d.readFile(
        path.join(d.localHomeRoot, ".local", "share", "node", "versions", pin, "lib", "node_modules", "npm", "npmrc"),
      );
      return npmrc.split("\n").includes(`prefix=${path.join(d.hostHomeRoot, ".local")}`);
    } catch {
      return false;
    }
  },
};

export function runLocalNodeReconcile(
  pin: string,
  d: LocalPinDeps = defaultLocalPinDeps(),
): Promise<string> {
  return runLocalPinReconcile(LOCAL_NODE_TOOL, pin, d);
}
