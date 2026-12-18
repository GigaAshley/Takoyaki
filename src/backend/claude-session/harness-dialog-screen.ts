// Reads a Claude Code dialog that ISN'T a Yes/No tool-permission prompt out
// of a `tmux capture-pane -p` snapshot, so pretty-view's WaitingBubble can
// show it instead of a bare "dialog open" line.
//
// Two kinds:
//
//   - Usage limit: the menu Claude Code opens by itself when a plan limit is
//     hit (verified on v2.1.310 via /rate-limit-options):
//
//       ▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔   ← dialog top border
//          What do you want to do?
//          ❯ 1. Stop and wait for limit to reset
//            2. Switch to usage credits
//            3. Upgrade your plan
//          Enter to confirm · Esc to cancel
//
//     Pressing an option's digit picks it at once; Escape closes the menu.
//     The notice just above it ("You've hit your weekly limit · resets 3pm
//     …") says which limit and when it resets, when it's still on screen.
//
//   - Unknown: any other dialog. Its text (everything under the dialog's top
//     border) is returned for the bubble to show, with Escape as the way out.
//
// Only a positively recognised dialog counts — one with Claude Code's ▔ top
// border, or a key-hint footer ("Esc to cancel", "Enter to confirm") under a
// ─ rule — because the way out is an Escape, and an Escape into the idle
// input box would interrupt a working agent. The idle input box (a ─ rule, a
// ❯ line, the draft, a ─ rule, a status line or two) parses to null and is
// reported separately by isIdleInputScreen.
//
// Fallback: when Claude Code itself reports a dialog open but the screen is
// neither recognised nor the idle input box, `fallback: true` returns the
// bottom of the screen as an unknown dialog anyway, so the user still gets
// its text and a way out. Only for that case — never for the send-time check,
// which must not hold a send just because the screen looks unfamiliar.

import { createHash } from "node:crypto";

export type HarnessDialogScreen =
  | {
      kind: "usage_limit";
      /** e.g. "weekly limit"; null when the notice isn't on screen. */
      limit: string | null;
      /** e.g. "3pm (America/New_York)"; null when not shown. */
      resets: string | null;
      /** Digit that picks "Stop and wait for limit to reset". */
      stopKey: string;
      fingerprint: string;
    }
  | {
      kind: "unknown";
      /** The dialog's lines, dedented and trimmed of blank edges. */
      text: string;
      fingerprint: string;
    };

// The ▔ top border of /model, /config, the usage-limit menu… tmux can
// overwrite it with its own one-line notice, leaving only the last ▔ at the
// right edge, so a line ending in ▔ counts too. The ─ rule frames the input
// box and permission prompts, from column 0 (content lines are indented).
const BLOCK_BORDER_RE = /▔{10,}|▔\s*$/;
const SOLID_BORDER_RE = /^─{10,}$/;
// Key hints Claude Code puts at the foot of its dialogs.
const DIALOG_FOOTER_RE = /\b(?:Esc to (?:cancel|close|exit|go back|clear)|Enter to (?:confirm|select|set))\b/;
const MENU_QUESTION_RE = /^What do you want to do\?$/;
const OPTION_RE = /^(?:❯\s*)?(\d)\.\s+(.+)$/;
const STOP_LABEL_RE = /^Stop and wait for limit to reset\b/;
const LIMIT_RE = /You've hit your ([^·\n]*?limit)\b/;
const RESETS_RE = /\bresets\s+([^·\n]+?)\s*(?:·|$)/;
// Ticking times (countdowns, "resets in 4:59") must not change the id.
const TICKING_RE = /\d+:\d{2}/g;
// How far above the menu's border the limit notice is looked for.
const NOTICE_LOOKBACK_LINES = 12;
// The idle box's bottom rule has only the status line(s) under it.
const IDLE_STATUS_MAX_LINES = 3;

export const DIALOG_TEXT_MAX_LINES = 30;
/** Lines of screen bottom shown for a dialog only the fallback found. */
export const FALLBACK_TEXT_LINES = 15;
export const DIALOG_TEXT_MAX_CHARS = 3000;

function toLines(screen: string): string[] {
  return screen.split("\n").map((l) => l.replace(/\s+$/, ""));
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start += 1;
  while (end > start && lines[end - 1]!.trim() === "") end -= 1;
  return lines.slice(start, end);
}

function nonBlankCount(lines: string[]): number {
  return lines.filter((l) => l.trim() !== "").length;
}

function fingerprintOf(parts: string[]): string {
  return createHash("sha256")
    .update(parts.map((p) => p.replace(TICKING_RE, "")).join("\u0000"))
    .digest("hex")
    .slice(0, 16);
}

/**
 * True when the screen ends in the idle input box: two ─ rules, the first
 * line inside starting with ❯ (the draft can run any number of lines), and
 * at most a few status lines under the bottom rule.
 */
export function isIdleInputScreen(screen: string): boolean {
  const lines = toLines(screen);
  let bottom = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (SOLID_BORDER_RE.test(lines[i]!)) {
      bottom = i;
      break;
    }
  }
  if (bottom === -1) return false;
  if (nonBlankCount(lines.slice(bottom + 1)) > IDLE_STATUS_MAX_LINES) return false;
  for (let top = bottom - 1; top >= 0; top -= 1) {
    if (SOLID_BORDER_RE.test(lines[top]!)) return /^❯(\s|$)/.test(lines[top + 1] ?? "");
  }
  return false;
}

/** Index of the dialog's top border, or -1 when nothing is recognised. */
function findDialogTop(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (BLOCK_BORDER_RE.test(lines[i]!)) return i;
  }
  // No ▔ border: a ─ rule counts only with a dialog footer somewhere under it.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!SOLID_BORDER_RE.test(lines[i]!)) continue;
    return lines.slice(i + 1).some((l) => DIALOG_FOOTER_RE.test(l)) ? i : -1;
  }
  return -1;
}

function dedent(lines: string[]): string[] {
  const indents = lines
    .filter((l) => l.trim() !== "")
    .map((l) => /^ */.exec(l)![0].length);
  const cut = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(cut));
}

/** "Stop and wait" digit, when the region is the usage-limit menu. */
function findStopKey(region: string[]): string | null {
  const q = region.findIndex((l) => MENU_QUESTION_RE.test(l.trim()));
  if (q === -1) return null;
  for (let i = q + 1; i < region.length; i += 1) {
    const line = region[i]!.trim();
    if (line === "") continue;
    const m = OPTION_RE.exec(line);
    if (!m) break;
    if (STOP_LABEL_RE.test(m[2]!)) return m[1]!;
  }
  return null;
}

export function parseHarnessDialogScreen(
  screen: string,
  opts: { fallback?: boolean } = {},
): HarnessDialogScreen | null {
  const lines = toLines(screen);
  if (isIdleInputScreen(screen)) return null;
  const top = findDialogTop(lines);
  if (top === -1) {
    if (!opts.fallback) return null;
    const bottom = trimBlankEdges(lines).slice(-FALLBACK_TEXT_LINES);
    if (bottom.length === 0) return null;
    return {
      kind: "unknown",
      text: dedent(trimBlankEdges(bottom)).join("\n").slice(0, DIALOG_TEXT_MAX_CHARS),
      fingerprint: fingerprintOf(["fallback", ...bottom]),
    };
  }
  const region = trimBlankEdges(lines.slice(top + 1));
  if (region.length === 0) return null;

  const stopKey = findStopKey(region);
  if (stopKey !== null) {
    // The notice sits just above the menu; read only there, so agent output
    // further up can't supply the words.
    const above = lines.slice(Math.max(0, top - NOTICE_LOOKBACK_LINES), top).map((l) => l.trim());
    let limit: string | null = null;
    let resets: string | null = null;
    for (let i = above.length - 1; i >= 0; i -= 1) {
      const m = LIMIT_RE.exec(above[i]!);
      if (!m) continue;
      limit = m[1]!.trim();
      resets = RESETS_RE.exec(above[i]!.slice(m.index))?.[1]?.trim() ?? null;
      break;
    }
    return {
      kind: "usage_limit",
      limit,
      resets,
      stopKey,
      fingerprint: fingerprintOf(["usage_limit", ...region]),
    };
  }

  let text = dedent(region).slice(0, DIALOG_TEXT_MAX_LINES).join("\n");
  if (text.length > DIALOG_TEXT_MAX_CHARS) text = `${text.slice(0, DIALOG_TEXT_MAX_CHARS)}…`;
  return { kind: "unknown", text, fingerprint: fingerprintOf(["unknown", ...region]) };
}
