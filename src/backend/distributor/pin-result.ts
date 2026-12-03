/**
 * pin-result.ts — What every pinned-tool reconcile script (Claude Code
 * harness, Node) reports, how to read it, and how a script travels to a
 * remote host.
 *
 * PURE-LIB: string building + parsing only.
 *
 * Line grammar: `<PREFIX> k=v k=v ... detail=<free text to EOL>`, keys
 * action, wanted, found, reason, pruned (comma list), detail. Values other
 * than detail never contain spaces. Each tool has its own prefix
 * (HARNESS_RESULT, NODE_RESULT) so the two can never be mistaken for each
 * other in a shared log or result file.
 */

export type PinAction = "none" | "relinked" | "installed" | "skipped" | "failed";

export interface PinResult {
  action: PinAction;
  wanted: string;
  found: string;
  reason?: string;
  pruned?: string[];
  detail?: string;
}

const ACTIONS: ReadonlySet<string> = new Set([
  "none",
  "relinked",
  "installed",
  "skipped",
  "failed",
]);

/** Exact `MAJOR.MINOR.PATCH` — the only pin shape any reconcile accepts. */
export const PIN_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * Find the LAST `<prefix> ` line in the output and parse it. Returns null
 * when there is no well-formed line (the caller treats that as a failed
 * attempt with reason "no-result").
 */
export function parsePinResult(prefix: string, output: string | null): PinResult | null {
  if (!output) return null;
  const head = `${prefix} `;
  const lines = output.split("\n").filter((l) => l.startsWith(head));
  const line = lines[lines.length - 1];
  if (!line) return null;

  let body = line.slice(head.length);
  let detail: string | undefined;
  const d = body.indexOf("detail=");
  if (d >= 0) {
    detail = body.slice(d + "detail=".length).trim();
    body = body.slice(0, d);
  }
  const kv = new Map<string, string>();
  for (const tok of body.trim().split(/\s+/)) {
    const eq = tok.indexOf("=");
    if (eq > 0) kv.set(tok.slice(0, eq), tok.slice(eq + 1));
  }
  const action = kv.get("action");
  if (!action || !ACTIONS.has(action)) return null;

  const prunedRaw = kv.get("pruned");
  return {
    action: action as PinAction,
    wanted: kv.get("wanted") ?? "unknown",
    found: kv.get("found") ?? "unknown",
    ...(kv.has("reason") ? { reason: kv.get("reason") } : {}),
    ...(prunedRaw && prunedRaw !== "none"
      ? { pruned: prunedRaw.split(",").filter(Boolean) }
      : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * The one-line remote command for the SSH path. The script travels base64'd
 * inside the command (well under the argv cap) and runs from a temp file with
 * stdin closed — NOT `bash -s`, because children (an installer, a download)
 * would otherwise inherit (and eat) the script on stdin. `exitTag` names the
 * trailing exit-code line.
 */
export function buildRemotePinCommand(script: string, pin: string, exitTag: string): string {
  // The pin is pasted into single quotes below — never accept anything but
  // an exact version, regardless of what the caller validated.
  if (!PIN_PATTERN.test(pin)) {
    throw new Error(`pin must be MAJOR.MINOR.PATCH, got "${pin}"`);
  }
  const b64 = Buffer.from(script, "utf-8").toString("base64");
  return (
    `S=$(mktemp) && printf '%s' '${b64}' | base64 -d > "$S" && ` +
    `bash "$S" '${pin}' </dev/null; rc=$?; rm -f "$S"; echo "${exitTag}:$rc"`
  );
}
