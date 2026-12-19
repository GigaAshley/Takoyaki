/**
 * Phase 118 Plan 118-02 Task 2 — Consumer-user error copy for workspace CRUD.
 *
 * D-23 + D-24 (consumer-user register): every heading and body in this map must
 * be readable by a non-developer. The target user's fallback when something
 * goes wrong is "ask the agent" — not a terminal or a help page.
 *
 * Register rules (enforced by the grep gate in 118-02-PLAN.md Task 2 verify):
 *   - No raw protocol names, no technical jargon, no numeric error codes
 *   - No file paths, no command-line strings
 *   - Body sentences are complete English with a trailing period
 *   - Tone: friendly, short, actionable (matches the existing modal error copy)
 *
 * Overlapping entries (host_unreachable, not_found, etc.) are RE-DECLARED here
 * rather than imported from EditableFileModal.tsx. FILE_URL_ERROR_COPY is not
 * exported from that module, and touching an existing file out of scope carries
 * risk. Zero-risk option per RESEARCH.md Pattern 8 / PATTERNS.md Pattern 8.
 *
 * NO React imports. NO component code. Pure data + one 3-line resolver.
 */

// ---------------------------------------------------------------------------
// Type
// ---------------------------------------------------------------------------

export type WorkspaceErrorCopy = { heading: string; body: string };

// ---------------------------------------------------------------------------
// WORKSPACE_ERROR_COPY — all error classes the backend produces (Plan 118-01)
// ---------------------------------------------------------------------------

/**
 * Keyed by backend error-class string (matches Error.message thrown by
 * workspace-api.ts helpers). WorkspaceTab resolves copy via
 * resolveWorkspaceErrorCopy(err.message).
 *
 * Classes shared with EditableFileModal's FILE_URL_ERROR_COPY:
 *   host_unreachable, not_found, too_large, not_a_file, path_forbidden,
 *   path_traversal, permission_denied, unknown_host, ssh_timeout,
 *   invalid_hostname, invalid_body, generic
 *
 * Workspace-specific additions:
 *   not_a_directory, already_exists, not_empty, reserved_file, machine_file,
 *   still_saving, machine_updating, file_exists, being_archived, save_refused,
 *   invalid_identity_key, invalid_project_slug
 */
export const WORKSPACE_ERROR_COPY: Record<string, WorkspaceErrorCopy> = {
  // -------------------------------------------------------------------------
  // Host/connection errors
  // -------------------------------------------------------------------------

  "host_unreachable": {
    heading: "Host unreachable",
    body: "It may be offline or the connection is down. Try again in a moment.",
  },

  "ssh_timeout": {
    heading: "Connection timed out",
    body: "The host is slow or unreachable. Try again in a moment.",
  },

  "host_busy": {
    heading: "Host busy",
    body: "Every connection to it is in use right now. Try again in a moment.",
  },

  "unknown_host": {
    heading: "Unknown host",
    body: "It isn't set up in the app.",
  },

  "invalid_hostname": {
    heading: "Something went wrong",
    body: "The address looks wrong. Refresh and try again.",
  },

  // -------------------------------------------------------------------------
  // Access / permission errors
  // -------------------------------------------------------------------------

  "permission_denied": {
    heading: "Permission denied",
    body: "You don't have access to that file or folder.",
  },

  "path_forbidden": {
    heading: "Off limits",
    body: "That location is not accessible.",
  },

  // -------------------------------------------------------------------------
  // Path / naming errors
  // -------------------------------------------------------------------------

  "path_traversal": {
    heading: "Invalid name",
    body: "That name contains characters that aren't allowed.",
  },

  "not_found": {
    heading: "File not found",
    body: "No such file or folder here.",
  },

  "already_exists": {
    heading: "Already exists",
    body: "Something with that name already exists here. Choose a different name.",
  },

  "not_empty": {
    heading: "Folder not empty",
    body: "Remove everything inside the folder first, then delete it.",
  },

  "reserved_file": {
    heading: "Edited on its own tab",
    body: "That's this folder's main file. Edit it on the Project file tab (for a project) or the Role file tab (for a role), not from Files.",
  },

  "machine_file": {
    heading: "Kept by the host",
    body: "An app's folder and the host's own marker files can't be renamed, moved or deleted from Files. Use Archive or Move to on the app instead.",
  },

  "still_saving": {
    heading: "Still saving",
    body: "The host is still working on it. Open the file again before saving again.",
  },

  "being_archived": {
    heading: "Being archived",
    body: "This is being archived, so it can't be changed now.",
  },

  "save_refused": {
    heading: "Not saved",
    body: "The host didn't save it. Your edits are still here — try saving again.",
  },

  "machine_updating": {
    heading: "Host updating",
    body: "This host is still updating. Try again in a moment.",
  },

  "version_unknown": {
    heading: "Not saved",
    body: "The host didn't say which version of the file this is, so saving could overwrite changes you haven't seen. Close the file and open it again.",
  },

  "file_exists": {
    heading: "Already there",
    body: "There's already a file with that name here.",
  },

  // -------------------------------------------------------------------------
  // Type mismatch errors
  // -------------------------------------------------------------------------

  "not_a_file": {
    heading: "Not a file",
    body: "That's a folder, not a file.",
  },

  "not_a_directory": {
    heading: "Not a folder",
    body: "That's a file, not a folder.",
  },

  // -------------------------------------------------------------------------
  // Size errors
  // -------------------------------------------------------------------------

  "too_large": {
    heading: "File too large",
    body: "This file is too large to open in the editor. Use the Download button instead.",
  },

  // -------------------------------------------------------------------------
  // Request / configuration errors
  // -------------------------------------------------------------------------

  "invalid_identity_key": {
    heading: "Something went wrong",
    body: "Could not identify the agent. Try closing and reopening.",
  },

  "invalid_project_slug": {
    heading: "Something went wrong",
    body: "Could not identify the project. Try closing and reopening.",
  },

  "invalid_body": {
    heading: "Something went wrong",
    body: "The request was malformed. Refresh and try again.",
  },

  // -------------------------------------------------------------------------
  // Search errors
  // -------------------------------------------------------------------------

  "search_unsupported": {
    heading: "Search isn't available here",
    body: "This host can't run a folder search. You can still browse folders by hand.",
  },

  "search_failed": {
    heading: "Search failed",
    body: "Something went wrong while searching. Try again in a moment.",
  },

  // -------------------------------------------------------------------------
  // Catch-all
  // -------------------------------------------------------------------------

  "generic": {
    heading: "Something went wrong",
    body: "An unexpected error occurred. Try again, or refresh the page.",
  },
};

// ---------------------------------------------------------------------------
// Resolver helper
// ---------------------------------------------------------------------------

/**
 * Marks a refusal whose text is already a sentence for the user: a change that
 * would push a shared role past its limits (workspace-api adds it).
 */
export const SHARED_LIMIT_PREFIX = "shared_limit: ";

/**
 * Look up consumer-user copy for a backend error-class string.
 * Returns WORKSPACE_ERROR_COPY.generic if the class is unknown or undefined.
 *
 * Usage in WorkspaceTab:
 *   const copy = resolveWorkspaceErrorCopy(err.message);
 *   // render copy.heading + copy.body
 */
export function resolveWorkspaceErrorCopy(
  errorClass: string | undefined,
): WorkspaceErrorCopy {
  // A change refused because it would push a shared role past its limits: the
  // server's sentence names the size it would reach and the limit.
  if (errorClass?.startsWith(SHARED_LIMIT_PREFIX)) {
    return { heading: "Too big to share", body: errorClass.slice(SHARED_LIMIT_PREFIX.length) };
  }
  return WORKSPACE_ERROR_COPY[errorClass ?? ""] ?? WORKSPACE_ERROR_COPY.generic;
}
