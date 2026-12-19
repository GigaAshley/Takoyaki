/**
 * outside-sends/store.ts — held outside sends: one row each, and the files
 * that came with the request on disk, encrypted under the system key.
 *
 * A held send waits until the person decides or the agent withdraws it, so
 * it has to survive a restart, and its files can be large: they live on disk
 * (DATA_DIR/held-sends/<id>/<slot>), never in the in-memory database. Each
 * file is sealed with a key derived for that send and slot, so a file moved
 * between sends won't open.
 *
 * Once a send is decided its request, card and files are dropped; the row
 * keeps only the line its conversation shows ("You sent: …") and how it
 * ended.
 */

import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { agentServiceHeldSends } from "../../database/db/schema.js";
import { SystemCrypto } from "../../utils/system-crypto.js";
import { systemLogger } from "../../utils/logger.js";
import { persist } from "../admin/persist.js";
import type { ServiceAttachment } from "../engine/types.js";
import { isCarriedSlot, type ShownSend } from "./describe.js";

/** Most sends one person can have waiting. */
export const MAX_WAITING_PER_PERSON = 25;
/** Most file bytes one person's waiting sends can hold between them. */
export const MAX_WAITING_BYTES_PER_PERSON = 100 * 1024 * 1024;
/** Decided sends' lines kept per person; the oldest go first. */
export const MAX_DECIDED_PER_PERSON = 500;

export type HeldState =
  | "waiting"
  | "sending"
  | "sent"
  | "not_sent"
  | "refused"
  | "withdrawn";

export interface HeldSend {
  id: string;
  userId: string;
  service: string;
  machineId: string;
  conversation: string;
  asUser: string | null;
  state: HeldState;
  summary: string;
  createdAt: string;
  decidedAt: string | null;
  /** Present while waiting. */
  input: unknown;
  shown: ShownSend | null;
  fingerprint: string | null;
  bytes: number;
  outcome: Record<string, unknown> | null;
  agentTold: boolean;
}

const dataDir = () => process.env.DATA_DIR || "./db/data";
const sendDir = (id: string) => path.join(dataDir(), "held-sends", id);
const ID_RE = /^[0-9a-f-]{36}$/;
const SLOT_RE = /^[a-z][a-z0-9_]{0,31}$/;

type Row = typeof agentServiceHeldSends.$inferSelect;

function fromRow(r: Row): HeldSend {
  return {
    id: r.id,
    userId: r.userId,
    service: r.service,
    machineId: r.machineId,
    conversation: r.conversation,
    asUser: r.asUser,
    state: r.state as HeldState,
    summary: r.summary,
    createdAt: r.createdAt,
    decidedAt: r.decidedAt,
    input: r.input ? JSON.parse(r.input) : null,
    shown: r.shown ? (JSON.parse(r.shown) as ShownSend) : null,
    fingerprint: r.fingerprint,
    bytes: r.bytes,
    outcome: r.outcome
      ? (JSON.parse(r.outcome) as Record<string, unknown>)
      : null,
    agentTold: r.agentTold,
  };
}

async function fileKey(id: string, slot: string): Promise<Buffer> {
  const master = await SystemCrypto.getInstance().getEncryptionKey();
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      master,
      Buffer.alloc(0),
      `held-send:${id}:${slot}`,
      32,
    ),
  );
}

async function sealFile(
  id: string,
  slot: string,
  bytes: Buffer,
): Promise<Buffer> {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    await fileKey(id, slot),
    iv,
  );
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

async function openFile(
  id: string,
  slot: string,
  sealed: Buffer,
): Promise<Buffer> {
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    await fileKey(id, slot),
    sealed.subarray(0, 12),
  );
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([
    decipher.update(sealed.subarray(28)),
    decipher.final(),
  ]);
}

/** What one person has waiting: how many, and how many file bytes. */
export async function waitingTotals(
  userId: string,
): Promise<{ count: number; bytes: number }> {
  const rows = await getDb()
    .select({
      count: sql<number>`count(*)`,
      bytes: sql<number>`coalesce(sum(${agentServiceHeldSends.bytes}), 0)`,
    })
    .from(agentServiceHeldSends)
    .where(
      and(
        eq(agentServiceHeldSends.userId, userId),
        inArray(agentServiceHeldSends.state, ["waiting", "sending"]),
      ),
    );
  return {
    count: Number(rows[0]?.count ?? 0),
    bytes: Number(rows[0]?.bytes ?? 0),
  };
}

/** Keep a send for the person: its files first, then the row that points at them. */
export async function hold(h: {
  id: string;
  userId: string;
  service: string;
  machineId: string;
  conversation: string;
  asUser: string | null;
  input: unknown;
  shown: ShownSend;
  fingerprint: string;
  summary: string;
  attachments: Record<string, ServiceAttachment>;
  now: Date;
}): Promise<void> {
  if (!ID_RE.test(h.id)) throw new Error("held send id must be a uuid");
  const dir = sendDir(h.id);
  let bytes = 0;
  const slots = Object.keys(h.attachments);
  if (slots.length > 0) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const slot of slots) {
      if (!SLOT_RE.test(slot)) throw new Error(`bad slot ${slot}`);
      const a = h.attachments[slot]!;
      bytes += a.bytes.byteLength;
      await fs.writeFile(
        path.join(dir, slot),
        await sealFile(h.id, slot, a.bytes),
        { mode: 0o600 },
      );
      await fs.writeFile(path.join(dir, `${slot}.ext`), a.ext, { mode: 0o600 });
    }
  }
  await getDb()
    .insert(agentServiceHeldSends)
    .values({
      id: h.id,
      userId: h.userId,
      service: h.service,
      machineId: h.machineId,
      conversation: h.conversation,
      asUser: h.asUser,
      input: JSON.stringify(h.input),
      shown: JSON.stringify(h.shown),
      fingerprint: h.fingerprint,
      bytes,
      state: "waiting",
      summary: h.summary,
      agentTold: true,
      createdAt: h.now.toISOString(),
    });
  await persist("outside-send-held");
}

export async function getHeld(id: string): Promise<HeldSend | null> {
  if (!ID_RE.test(id)) return null;
  const rows = await getDb()
    .select()
    .from(agentServiceHeldSends)
    .where(eq(agentServiceHeldSends.id, id))
    .limit(1);
  return rows[0] ? fromRow(rows[0]) : null;
}

/** Every send of one person's, waiting or decided, oldest first. */
export async function listForUser(userId: string): Promise<HeldSend[]> {
  const rows = await getDb()
    .select()
    .from(agentServiceHeldSends)
    .where(eq(agentServiceHeldSends.userId, userId))
    .orderBy(asc(agentServiceHeldSends.createdAt));
  return rows.map(fromRow);
}

/** The request's files, as the engine takes attachments. */
export async function loadAttachments(
  id: string,
): Promise<Record<string, ServiceAttachment>> {
  const dir = sendDir(id);
  const names = await fs.readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [] as string[];
    throw err;
  });
  const out: Record<string, ServiceAttachment> = {};
  // Carried files are only for the person to see; the request never had them.
  for (const slot of names.filter(
    (n) => SLOT_RE.test(n) && !isCarriedSlot(n),
  )) {
    const ext = (
      await fs.readFile(path.join(dir, `${slot}.ext`), "utf8")
    ).trim();
    out[slot] = {
      filename: `${slot}.${ext}`,
      ext,
      bytes: await openFile(id, slot, await fs.readFile(path.join(dir, slot))),
    };
  }
  return out;
}

/** One of the request's files, or null. */
export async function loadFile(
  id: string,
  slot: string,
): Promise<Buffer | null> {
  if (!ID_RE.test(id) || !SLOT_RE.test(slot)) return null;
  try {
    return await openFile(
      id,
      slot,
      await fs.readFile(path.join(sendDir(id), slot)),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Move a waiting send on, only if it's still in `from`: the one caller that
 * wins the change gets true. Another press, a withdraw or an archive that got
 * there first leaves it alone.
 */
export async function claim(
  id: string,
  from: HeldState,
  to: HeldState,
): Promise<boolean> {
  const res = await getDb()
    .update(agentServiceHeldSends)
    .set({ state: to })
    .where(
      and(
        eq(agentServiceHeldSends.id, id),
        eq(agentServiceHeldSends.state, from),
      ),
    )
    .run();
  const changed = Number((res as { changes?: number }).changes ?? 0) > 0;
  if (changed) await persist("outside-send-claimed");
  return changed;
}

/**
 * The send is decided: keep only the conversation's line and how it ended,
 * and remove its request, card and files.
 */
export async function finish(
  id: string,
  state: HeldState,
  summary: string,
  outcome: Record<string, unknown>,
  now: Date,
): Promise<void> {
  await getDb()
    .update(agentServiceHeldSends)
    .set({
      state,
      summary,
      outcome: JSON.stringify(outcome),
      input: null,
      shown: null,
      fingerprint: null,
      bytes: 0,
      agentTold: false,
      decidedAt: now.toISOString(),
    })
    .where(eq(agentServiceHeldSends.id, id));
  await persist("outside-send-decided");
  await removeFiles(id);
  await pruneDecided(id);
}

/** Keep the person's decided lines bounded. */
async function pruneDecided(id: string): Promise<void> {
  const row = (
    await getDb()
      .select({ userId: agentServiceHeldSends.userId })
      .from(agentServiceHeldSends)
      .where(eq(agentServiceHeldSends.id, id))
      .limit(1)
  )[0];
  if (!row) return;
  const decided = await getDb()
    .select({ id: agentServiceHeldSends.id })
    .from(agentServiceHeldSends)
    .where(
      and(
        eq(agentServiceHeldSends.userId, row.userId),
        inArray(agentServiceHeldSends.state, ["sent", "not_sent", "refused"]),
      ),
    )
    .orderBy(asc(agentServiceHeldSends.decidedAt));
  const extra = decided.length - MAX_DECIDED_PER_PERSON;
  if (extra <= 0) return;
  await getDb()
    .delete(agentServiceHeldSends)
    .where(
      inArray(
        agentServiceHeldSends.id,
        decided.slice(0, extra).map((r) => r.id),
      ),
    );
  await persist("outside-send-pruned", false);
}

/** A send that couldn't run after its press goes back to waiting. */
export async function backToWaiting(id: string): Promise<void> {
  await getDb()
    .update(agentServiceHeldSends)
    .set({ state: "waiting" })
    .where(
      and(
        eq(agentServiceHeldSends.id, id),
        eq(agentServiceHeldSends.state, "sending"),
      ),
    );
  await persist("outside-send-back-to-waiting");
}

export async function markAgentTold(id: string): Promise<void> {
  await getDb()
    .update(agentServiceHeldSends)
    .set({ agentTold: true })
    .where(eq(agentServiceHeldSends.id, id));
  await persist("outside-send-agent-told", false);
}

/** Decided sends whose agent hasn't been told yet. */
export async function untold(): Promise<HeldSend[]> {
  const rows = await getDb()
    .select()
    .from(agentServiceHeldSends)
    .where(eq(agentServiceHeldSends.agentTold, false))
    .orderBy(asc(agentServiceHeldSends.decidedAt));
  return rows.map(fromRow);
}

/** Sends that were being sent when the app stopped. */
export async function listSending(): Promise<HeldSend[]> {
  const rows = await getDb()
    .select()
    .from(agentServiceHeldSends)
    .where(eq(agentServiceHeldSends.state, "sending"));
  return rows.map(fromRow);
}

/** Every send of one conversation's, any state. */
export async function forConversation(
  machineId: string,
  conversation: string,
): Promise<HeldSend[]> {
  const rows = await getDb()
    .select()
    .from(agentServiceHeldSends)
    .where(
      and(
        eq(agentServiceHeldSends.machineId, machineId),
        eq(agentServiceHeldSends.conversation, conversation),
      ),
    );
  return rows.map(fromRow);
}

/** Gone without a trace (the agent withdrew it before anyone decided). */
export async function remove(id: string): Promise<void> {
  await getDb()
    .delete(agentServiceHeldSends)
    .where(eq(agentServiceHeldSends.id, id));
  await persist("outside-send-removed");
  await removeFiles(id);
}

/**
 * A conversation was archived: its waiting sends are discarded and its lines
 * go with it. Returns how many were waiting.
 */
export async function discardConversation(
  machineId: string,
  conversation: string,
): Promise<number> {
  // A send being sent right now finishes and is recorded; everything else goes.
  const rows = (
    await getDb()
      .select({
        id: agentServiceHeldSends.id,
        state: agentServiceHeldSends.state,
      })
      .from(agentServiceHeldSends)
      .where(
        and(
          eq(agentServiceHeldSends.machineId, machineId),
          eq(agentServiceHeldSends.conversation, conversation),
        ),
      )
  ).filter((r) => r.state !== "sending");
  if (rows.length === 0) return 0;
  await getDb()
    .delete(agentServiceHeldSends)
    .where(
      inArray(
        agentServiceHeldSends.id,
        rows.map((r) => r.id),
      ),
    );
  await persist("outside-send-conversation-archived");
  for (const r of rows) await removeFiles(r.id);
  return rows.filter((r) => r.state === "waiting").length;
}

/** Each conversation (by person) with sends waiting since before `before`. */
export async function waitingConversations(
  before: string,
): Promise<Array<{ userId: string; machineId: string; conversation: string }>> {
  const rows = await getDb()
    .select({
      userId: agentServiceHeldSends.userId,
      machineId: agentServiceHeldSends.machineId,
      conversation: agentServiceHeldSends.conversation,
      createdAt: agentServiceHeldSends.createdAt,
    })
    .from(agentServiceHeldSends)
    .where(eq(agentServiceHeldSends.state, "waiting"));
  const seen = new Set<string>();
  const out = [];
  for (const r of rows) {
    if (r.createdAt >= before) continue;
    const k = `${r.userId}\u0000${r.machineId}\u0000${r.conversation}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      userId: r.userId,
      machineId: r.machineId,
      conversation: r.conversation,
    });
  }
  return out;
}

/** Remove files left with no send of theirs (a deleted account's, an interrupted hold's). */
export async function removeOrphanFiles(): Promise<number> {
  const root = path.join(dataDir(), "held-sends");
  const dirs = await fs.readdir(root).catch(() => [] as string[]);
  let removed = 0;
  for (const id of dirs.filter((d) => ID_RE.test(d))) {
    if (await getHeld(id)) continue;
    // A hold writes its files just before its row: leave a fresh folder alone.
    const st = await fs.stat(path.join(root, id)).catch(() => null);
    if (st && Date.now() - st.mtimeMs < 10 * 60 * 1000) continue;
    await removeFiles(id);
    removed++;
  }
  return removed;
}

async function removeFiles(id: string): Promise<void> {
  if (!ID_RE.test(id)) return;
  await fs.rm(sendDir(id), { recursive: true, force: true }).catch((err) =>
    systemLogger.warn("outside-sends: couldn't remove a held send's files", {
      operation: "outside_send_files_remove_failed",
      heldId: id,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
}
