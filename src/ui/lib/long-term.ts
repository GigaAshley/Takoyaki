// ─── long-term.ts ─────────────────────────────────────────────────────────
// Long-term agents (`longTerm: true` in the identity file) can't be archived
// while the setting is on. Every archive route in the app says the same
// thing instead of acting; the agent's machine refuses as well.

import { toast } from "sonner";
import { getIdentitiesSnapshot } from "@/state/identities-store";
import { identityRoles } from "@/lib/identity-roles";

export const LONG_TERM_ARCHIVE_NOTE = "Long-term agent: turn off Long-term first";

/** Whether the agent is long-term, as the identities store knows it. */
export function isLongTermAgent(hostId: number, identityKey: string): boolean {
  const key = identityKey.toLowerCase();
  return getIdentitiesSnapshot().some(
    (i) => i.identityKey.toLowerCase() === key && i.hostId === hostId && i.longTerm === true,
  );
}

/** Shown in place of an archive that the lock stops. */
export function showLongTermArchiveNote(hostId: number | null, identityKey: string | null): void {
  console.info({ operation: "identity_archive_locked_long_term", hostId, identityKey });
  toast(LONG_TERM_ARCHIVE_NOTE);
}

/** Why a project or role archive stops before its confirm: it holds long-term
 *  agents (named by display name). Matches the machine's own refusal. */
export function longTermHeldSentence(names: readonly string[], wayOut: string, nothingArchived = true): string {
  const who =
    names.length === 1
      ? `${names[0]} is a long-term agent`
      : `${names[0]} and ${names.length - 1} other${names.length === 2 ? "" : "s"} are long-term agents`;
  return `${who}. Turn Long-term off, or ${wayOut} first.${nothingArchived ? " Nothing was archived." : ""}`;
}

/** Long-term agents on this host holding the role, as the identities store knows them. */
export function longTermAgentsHoldingRole(hostId: number, roleName: string): string[] {
  return getIdentitiesSnapshot()
    .filter((i) => i.hostId === hostId && i.longTerm === true && identityRoles(i).includes(roleName))
    .map((i) => i.displayName);
}
