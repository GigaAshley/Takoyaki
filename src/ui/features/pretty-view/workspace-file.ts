/**
 * Files from a Files tab (an agent's, role's or project's folder) as file
 * addresses.
 *
 * A Files-tab file gets an ordinary Skynet file address under a reserved
 * host segment, `/file/.workspace/<hostId>/<kind>/<key>/<path in folder>`,
 * so file panes (and their return after a reload or in another tab) work on
 * it unchanged; the server reads it through the Files tab's own checks.
 */

import type { WorkspaceTarget } from "@/api/workspace-api";

/** Host segment of a Files-tab file's address (matches the backend's). */
export const WORKSPACE_FILE_HOST = ".workspace";

/** Files tabs whose files can open in a pane (the admin whole-machine one can't). */
export type PaneableWorkspaceTarget = Exclude<WorkspaceTarget, { kind: "host" }>;

function keyOf(target: PaneableWorkspaceTarget): string {
  if (target.kind === "role") return target.roleSlug;
  if (target.kind === "project") return target.projectSlug;
  return target.identityKey;
}

/** Host segment + path of a Files-tab file, for a file pane. */
export function workspaceFileAddress(
  target: PaneableWorkspaceTarget,
  hostId: number,
  relativePath: string,
): { host: string; path: string } {
  const rel = relativePath.split("/").filter(Boolean).join("/");
  return { host: WORKSPACE_FILE_HOST, path: `/${hostId}/${target.kind}/${keyOf(target)}/${rel}` };
}

/**
 * Where a Files-tab file lives, as a person would write it (`~/fleet/…`),
 * for Copy path. Null when `host` isn't a Files-tab address or the path is
 * malformed.
 */
export function workspaceFileDisplayPath(host: string, path: string): string | null {
  if (host !== WORKSPACE_FILE_HOST) return null;
  const [, , kind, key, ...rest] = path.split("/");
  if (!kind || !key || rest.length === 0) return null;
  const rel = rest.join("/");
  if (kind === "identity") return `~/fleet/identities/${key}/workspace/${rel}`;
  if (kind === "archived-identity") return `~/fleet/identities-archive/${key}/workspace/${rel}`;
  if (kind === "role") return `~/fleet/roles/${key}/${rel}`;
  if (kind === "project") return `~/fleet/projects/${key}/${rel}`;
  return null;
}
