/**
 * How the app names an agent to a person: by what it's working on, never by
 * its internal identity name. The task line first; with none, the display
 * name; with neither, "A conversation". A display name that is only the
 * identity name echoed back (no displayName in its file) counts as none.
 */
export interface AgentLabelSource {
  task?: string | null;
  displayName?: string | null;
  /** The internal identity name, when known — only used to spot a display name that merely echoes it. */
  identityKey?: string | null;
}

const FALLBACK = "A conversation";

function shownDisplayName(a: AgentLabelSource): string | null {
  const name = a.displayName?.trim();
  if (!name) return null;
  const key = a.identityKey;
  if (key) {
    if (name === key) return null;
    // The server fills a missing displayName with the identity name, capitalised. A
    // one-word name ("Duet") reads as a name either way; a made-up compound one
    // ("Nickel-box-maintainer-6") is the internal name and never shown.
    if (key.includes("-") && name === key.charAt(0).toUpperCase() + key.slice(1)) return null;
  }
  return name;
}

/** The label on its own (a title, a list item, a notification title). */
export function agentTitle(a: AgentLabelSource | null | undefined): string {
  if (!a) return FALLBACK;
  return a.task?.trim() || shownDisplayName(a) || FALLBACK;
}

/**
 * The label inside a sentence: a task line is quoted ("Relay fix" was archived),
 * a display name is not, and the fallback reads "A conversation" at the start of
 * a sentence and "a conversation" anywhere else.
 */
export function agentInSentence(
  a: AgentLabelSource | null | undefined,
  at: "start" | "middle" = "middle",
): string {
  const task = a?.task?.trim();
  if (task) return `"${task}"`;
  const name = a ? shownDisplayName(a) : null;
  if (name) return name;
  return at === "start" ? FALLBACK : FALLBACK.toLowerCase();
}

/** A task line cut to fit a one-line card, with an ellipsis when it was cut. */
export function shortAgentTitle(a: AgentLabelSource | null | undefined, max = 30): string {
  // Count characters, not UTF-16 units, so a cut never splits an emoji.
  const chars = Array.from(agentTitle(a));
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}
