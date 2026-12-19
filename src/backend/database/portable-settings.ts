/**
 * database/portable-settings.ts — which instance settings may travel in a data
 * export file and be taken back in by an import.
 *
 * Settings are instance-wide, so only an admin's export carries them (and only
 * an admin's import takes them in). Even then some never leave this computer
 * and are never replaced from a file:
 *
 *   - each person's wrapped data key and its salt: an export holds that
 *     person's data already decrypted, so these would only hand someone else's
 *     key material to whoever holds the file, and an import would lock that
 *     person out of their own data;
 *   - the relay door key (doors/door-key.ts);
 *   - sign-ins in progress.
 */
import { DOOR_KEY_SETTING } from "../doors/door-key.js";

const NEVER_PREFIXES = [
  "user_encrypted_dek_", // also user_encrypted_dek_oidc_
  "user_kek_salt_",
  "oidc_state_",
  "oidc_backend_callback_",
];

export function isPortableSetting(key: string): boolean {
  if (key === DOOR_KEY_SETTING) return false;
  return !NEVER_PREFIXES.some((p) => key.startsWith(p));
}
