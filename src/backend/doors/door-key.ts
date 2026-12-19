/**
 * doors/door-key.ts — the key that marks a request as having come through a
 * machine's door.
 *
 * Takoyaki makes it once, keeps it in its own (encrypted) database and adds it
 * to every request it passes from a door to the relay (relay-proxy.ts). The
 * relay holds only its hash, handed over with the reach list
 * (relay-isolation/reach.ts). It never goes to any machine, and it is left
 * out of data exports and imports (database/portable-settings.ts).
 */
import { createHash, randomBytes } from "crypto";
import { eq } from "drizzle-orm";
import { getDb } from "../database/db/index.js";
import { settings } from "../database/db/schema.js";
import { DatabaseSaveTrigger } from "../utils/database-save-trigger.js";
import { systemLogger } from "../utils/logger.js";

/** Left out of data exports and imports (database/portable-settings.ts). */
export const DOOR_KEY_SETTING = "relay_door_key";
const SETTING_KEY = DOOR_KEY_SETTING;

let cached: string | null = null;
let making: Promise<string> | null = null;

/** The door key, made on first use. */
export async function getDoorKey(): Promise<string> {
  if (cached) return cached;
  making ??= (async () => {
    const db = getDb();
    const row = (await db.select().from(settings).where(eq(settings.key, SETTING_KEY)))[0];
    if (row?.value) return row.value;
    const key = randomBytes(32).toString("hex");
    await db.insert(settings).values({ key: SETTING_KEY, value: key }).onConflictDoNothing();
    const stored = (await db.select().from(settings).where(eq(settings.key, SETTING_KEY)))[0];
    try {
      await DatabaseSaveTrigger.forceSave("relay door key made");
    } catch (err) {
      systemLogger.warn("doors: couldn't save the new door key yet", {
        operation: "door_key_save_failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    systemLogger.info("doors: door key made", { operation: "door_key_made" });
    return stored?.value ?? key;
  })().finally(() => {
    making = null;
  });
  cached = await making;
  return cached;
}

export function doorKeySha256(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function __resetDoorKeyForTests(): void {
  cached = null;
  making = null;
}
