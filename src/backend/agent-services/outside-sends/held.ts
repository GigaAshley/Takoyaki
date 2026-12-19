/**
 * outside-sends/held.ts — holding outside sends for the person's press, and
 * carrying out their decision.
 *
 * The engine calls hold() when a service's send reaches outside the
 * organisation and the instance holds them (the admin's switch). The send is
 * kept for the person it acts for and shown in the conversation that asked,
 * to them alone. decide() is their press: Don't send ends it; Send runs the
 * request again from the start (engine.runHeld), which goes only if it still
 * describes itself as the card did. Either way the agent is told through its
 * inbox, and the conversation keeps a line saying what the person did.
 */

import crypto from "crypto";
import { and, asc, eq } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { hosts, users } from "../../database/db/schema.js";
import { systemLogger } from "../../utils/logger.js";
import { sameMachineAs } from "../user-secrets/acting-user.js";
import { storedSettings, setSetting } from "../admin/settings-store.js";
import { recordUsage } from "../admin/usage.js";
import { fail, type ServiceResult } from "../engine/types.js";
import type {
  AgentServiceEngine,
  OutsideSendsDeps,
  RequestHost,
} from "../engine/engine.js";
import { oneLine, type ShownSend } from "./describe.js";
import * as store from "./store.js";

/** Where the instance's switch is kept, beside services' settings. */
const SWITCH = { service: "outside-sends", name: "hold" } as const;

/** Whether the instance holds outside sends for the person's press. Off until an admin turns it on. */
export async function holdingOn(): Promise<boolean> {
  return (await storedSettings(SWITCH.service))[SWITCH.name] === "on";
}

export async function setHolding(
  on: boolean,
  by: string | null,
): Promise<void> {
  await setSetting(SWITCH.service, SWITCH.name, on ? "on" : "off", by);
  systemLogger.info("outside-sends: switch changed", {
    operation: "outside_sends_switch",
    on,
    by,
  });
}

// ── wiring (boot.ts and starter.ts set these) ─────────────────────────────

let engineRef: AgentServiceEngine | null = null;
let hostForMachineRef:
  | ((machineId: string) => Promise<RequestHost | null>)
  | null = null;
/** Whether the person can see this agent's conversation on their host row. Absent: they can. */
let canSeeRef:
  | ((identity: string, hostId: number, userId: string) => Promise<boolean>)
  | null = null;
/** Tells the person's open tabs their held sends changed. */
let notifyRef: ((userId: string) => void) | null = null;

export function setOutsideSendsRuntime(r: {
  engine: AgentServiceEngine | null;
  hostForMachine: (machineId: string) => Promise<RequestHost | null>;
}): void {
  engineRef = r.engine;
  hostForMachineRef = r.hostForMachine;
}
export function setConversationGate(fn: typeof canSeeRef): void {
  canSeeRef = fn;
}
export function setHeldSendsNotifier(fn: typeof notifyRef): void {
  notifyRef = fn;
}
function notify(userId: string): void {
  try {
    notifyRef?.(userId);
  } catch (err) {
    systemLogger.warn("outside-sends: couldn't tell the person's tabs", {
      operation: "outside_sends_notify_failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── machines and the person's own host row ───────────────────────────────

/** The person's own host row for the machine behind `hostIdNum`, or null. */
export async function personsHostRow(
  userId: string,
  hostIdNum: number,
): Promise<number | null> {
  const db = getDb();
  const origin = (
    await db
      .select({
        ip: hosts.ip,
        port: hosts.port,
        username: hosts.username,
        machineId: hosts.machineId,
      })
      .from(hosts)
      .where(eq(hosts.id, hostIdNum))
      .limit(1)
  )[0];
  if (!origin) return null;
  const rows = await db
    .select({ id: hosts.id })
    .from(hosts)
    .where(and(eq(hosts.userId, userId), sameMachineAs(origin)))
    .orderBy(asc(hosts.id))
    .limit(1);
  return rows[0]?.id ?? null;
}

/** The machine a host row belongs to, as the engine names machines (http/production.ts). */
export async function machineOfHostRow(
  hostIdNum: number,
): Promise<string | null> {
  const db = getDb();
  const origin = (
    await db
      .select({
        id: hosts.id,
        ip: hosts.ip,
        port: hosts.port,
        username: hosts.username,
        machineId: hosts.machineId,
      })
      .from(hosts)
      .where(eq(hosts.id, hostIdNum))
      .limit(1)
  )[0];
  if (!origin) return null;
  if (origin.machineId !== null) return String(origin.machineId);
  const first = (
    await db
      .select({ id: hosts.id, machineId: hosts.machineId })
      .from(hosts)
      .where(and(eq(hosts.runsFleetSubstrate, true), sameMachineAs(origin)))
      .orderBy(asc(hosts.id))
      .limit(1)
  )[0];
  return first ? String(first.machineId ?? first.id) : String(origin.id);
}

// ── holding ──────────────────────────────────────────────────────────────

const withdrawHow = (id: string) =>
  `fleet-service call outside-send-withdraw --input '{"approval":"${id}"}'`;

export const outsideSendsDeps: OutsideSendsDeps = {
  holding: holdingOn,
  async hold(h): Promise<ServiceResult<never>> {
    const nowhere = (why: string) =>
      fail(
        "needs_conversation",
        `this reaches people outside the organisation, so it needs ${h.user.username} to approve it in a conversation they can see, and ${why}. Nothing was sent.`,
      );
    if (!h.conversation)
      return nowhere(
        "this request didn't come from a conversation (an app, a sensor or a script can't send outside the organisation while approval is required)",
      );
    const hostRow = await personsHostRow(h.user.id, h.host.idNum);
    if (hostRow === null) return nowhere("they haven't added this machine");
    if (
      canSeeRef &&
      !(await canSeeRef(h.conversation, hostRow, h.user.id).catch(() => false))
    ) {
      return nowhere(`they can't see the conversation ${h.conversation}`);
    }
    const bytes = [
      ...Object.values(h.attachments),
      ...Object.values(h.carried),
    ].reduce((n, a) => n + a.bytes.byteLength, 0);
    if (bytes > store.MAX_WAITING_BYTES_PER_PERSON) {
      return fail(
        "too_large",
        "this send's files come to more than 100 MB, more than can wait for approval. Nothing was sent.",
      );
    }
    // One person's holds one at a time, so the limits can't be raced past.
    return personLock(h.user.id, async () => {
      const totals = await store.waitingTotals(h.user.id);
      if (totals.count >= store.MAX_WAITING_PER_PERSON) {
        return fail(
          "too_many_waiting",
          `${h.user.username} already has ${totals.count} sends waiting for approval, the most allowed. Nothing was sent; it can be asked again once they've decided some.`,
        );
      }
      if (totals.bytes + bytes > store.MAX_WAITING_BYTES_PER_PERSON) {
        return fail(
          "too_many_waiting",
          `${h.user.username}'s sends waiting for approval already hold close to 100 MB of files, the most allowed. Nothing was sent; it can be asked again once they've decided some.`,
        );
      }
      const id = crypto.randomUUID();
      await store.hold({
        id,
        userId: h.user.id,
        service: h.service,
        machineId: h.host.machineId,
        conversation: h.conversation,
        asUser: h.asUser ?? null,
        input: h.input,
        shown: h.shown,
        fingerprint: h.fingerprint,
        summary: oneLine(h.shown),
        attachments: { ...h.attachments, ...h.carried },
        now: new Date(),
      });
      systemLogger.info("outside-sends: held for the person", {
        operation: "outside_send_held",
        heldId: id,
        service: h.service,
        machineId: h.host.machineId,
        conversation: h.conversation,
        userId: h.user.id,
      });
      notify(h.user.id);
      return fail(
        "awaiting_approval",
        `Nothing has been sent yet. This reaches people outside the organisation, so it waits for ${h.user.username} to press Send on it in your conversation; you'll get a message with the outcome when they decide. Don't send it again. To change it, withdraw it first (${withdrawHow(id)}) and send the new version.`,
        { approval: id, waiting_for: h.user.username },
      );
    });
  },
};

const locks = new Map<string, Promise<unknown>>();
/** Run `fn` after any other run for the same person has finished. */
function personLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(userId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  locks.set(userId, tail);
  void tail.then(() => {
    if (locks.get(userId) === tail) locks.delete(userId);
  });
  return next;
}

// ── the person's decision ────────────────────────────────────────────────

export type DecideResult =
  | { ok: true; state: store.HeldState; summary: string }
  | { ok: false; status: number; error: string };

/** The person's press. Only theirs, only while it waits. */
export async function decide(
  userId: string,
  id: string,
  send: boolean,
): Promise<DecideResult> {
  const held = await store.getHeld(id);
  if (!held || held.userId !== userId)
    return { ok: false, status: 404, error: "no such send waiting for you" };
  if (held.state !== "waiting")
    return {
      ok: false,
      status: 409,
      error: "this send has already been decided",
    };
  const line = held.summary;
  const host = hostForMachineRef
    ? await hostForMachineRef(held.machineId)
    : null;

  if (!send) {
    if (!(await store.claim(id, "waiting", "not_sent")))
      return {
        ok: false,
        status: 409,
        error: "this send has already been decided",
      };
    const summary = `You didn't send: ${line}`;
    await store.finish(
      id,
      "not_sent",
      summary,
      { code: "not_sent" },
      new Date(),
    );
    if (host)
      void recordUsage({
        service: held.service,
        machineId: held.machineId,
        hostId: host.idNum,
        ok: false,
        code: "not_sent",
        fault: false,
      });
    logDecision(held, "not_sent");
    notify(userId);
    void tellAgent(id);
    return { ok: true, state: "not_sent", summary };
  }

  if (!engineRef || !host) {
    return {
      ok: false,
      status: 503,
      error: "this machine can't send right now; try again shortly",
    };
  }
  if (!(await store.claim(id, "waiting", "sending")))
    return {
      ok: false,
      status: 409,
      error: "this send has already been decided",
    };
  notify(userId);
  let answer;
  try {
    const attachments = await store.loadAttachments(id);
    answer = await engineRef.runHeld(host, {
      id,
      service: held.service,
      userId: held.userId,
      asUser: held.asUser ?? undefined,
      input: held.input,
      attachments,
      fingerprint: held.fingerprint ?? "",
    });
  } catch (err) {
    await store.backToWaiting(id);
    notify(userId);
    systemLogger.error("outside-sends: couldn't run an approved send", {
      operation: "outside_send_run_failed",
      heldId: id,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      status: 500,
      error: "this send couldn't be started; it's still waiting",
    };
  }
  const body = answer.body;
  const state: store.HeldState = body.ok ? "sent" : "refused";
  const summary = body.ok
    ? `You sent: ${line}`
    : `You pressed Send, but it wasn't sent: ${line}. ${body.error.message ?? body.error.code}`;
  await store.finish(
    id,
    state,
    summary,
    body.ok
      ? { ok: true, result: body.result }
      : { ok: false, error: body.error },
    new Date(),
  );
  logDecision(held, state, body.ok ? undefined : body.error.code);
  notify(userId);
  void tellAgent(id);
  return { ok: true, state, summary };
}

function logDecision(held: store.HeldSend, state: string, code?: string): void {
  systemLogger.info("outside-sends: decided", {
    operation: "outside_send_decided",
    heldId: held.id,
    service: held.service,
    machineId: held.machineId,
    conversation: held.conversation,
    state,
    ...(code ? { code } : {}),
  });
}

/** The agent's own withdraw of a send it no longer wants: only from the machine and conversation that asked. */
export async function withdraw(
  id: string,
  machineId: string,
  conversation: string | undefined,
): Promise<ServiceResult<{ withdrawn: string }>> {
  const held = await store.getHeld(id);
  if (
    !held ||
    held.machineId !== machineId ||
    held.conversation !== conversation
  ) {
    return fail(
      "not_found",
      "no send of this conversation's is waiting under that approval id",
    );
  }
  if (held.state !== "waiting")
    return fail("already_decided", "the person has already decided this one");
  if (!(await store.claim(id, "waiting", "withdrawn")))
    return fail("already_decided", "the person has already decided this one");
  await store.remove(id);
  logDecision(held, "withdrawn");
  notify(held.userId);
  return { ok: true, result: { withdrawn: id } };
}

// ── telling the agent ────────────────────────────────────────────────────

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The event the agent wakes on: what the person decided, and how it ended. */
export function outcomeEvent(held: store.HeldSend, username: string): string {
  const o = held.outcome ?? {};
  let what: string;
  if (held.state === "sent")
    what = `${username} pressed Send and it was sent. The service's answer: ${JSON.stringify((o as { result?: unknown }).result ?? null)}`;
  else if (held.state === "not_sent")
    what = `${username} pressed Don't send, so nothing was sent.`;
  else {
    const err = ((o as { error?: { code?: string; message?: string } }).error ??
      {}) as { code?: string; message?: string };
    what =
      `${username} pressed Send, but it wasn't sent (${err.code ?? "refused"}): ${err.message ?? ""}`.trim();
  }
  return (
    "<task-notification>\n<summary>Outside send decided — delivered by the app</summary>\n" +
    `<event>[outside-send ${held.id}] ${esc(what)} What it was (as the requesting agent described it): ${esc(held.summary.replace(/^You [^:]*: /, ""))}</event>\n` +
    "</task-notification>"
  );
}

const telling = new Set<string>();

/** Drop the outcome in the agent's inbox; a machine that can't be reached is retried by the sweep. */
async function tellAgent(id: string): Promise<void> {
  if (telling.has(id)) return;
  telling.add(id);
  try {
    const held = await store.getHeld(id);
    if (
      !held ||
      held.agentTold ||
      held.state === "waiting" ||
      held.state === "sending"
    )
      return;
    const host = hostForMachineRef
      ? await hostForMachineRef(held.machineId)
      : null;
    const hostRow = host ? await personsHostRow(held.userId, host.idNum) : null;
    const who = (
      await getDb()
        .select({ username: users.username })
        .from(users)
        .where(eq(users.id, held.userId))
        .limit(1)
    )[0];
    if (hostRow === null || !who) {
      await store.markAgentTold(id);
      return;
    }
    // Loaded here: the machine connection code is only needed to tell an agent.
    const { withHost } = await import("../../sharing/host-conn.js");
    const { dropIdentityInboxMessage, IdentityGoneError } =
      await import("../../claude-session/per-identity-file.js");
    try {
      await withHost(hostRow, held.userId, (conn) =>
        dropIdentityInboxMessage(
          held.conversation,
          outcomeEvent(held, who.username),
          { hostId: hostRow, conn },
        ),
      );
      await store.markAgentTold(id);
    } catch (err) {
      if (err instanceof IdentityGoneError) {
        await store.markAgentTold(id);
        return;
      }
      systemLogger.warn("outside-sends: couldn't tell the agent yet; retried", {
        operation: "outside_send_tell_agent_failed",
        heldId: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    telling.delete(id);
  }
}

/** Retry telling agents of outcomes they haven't heard. */
export async function sweepUntold(): Promise<void> {
  for (const h of await store.untold()) await tellAgent(h.id);
  await store.removeOrphanFiles();
}

/**
 * Discard what waits for conversations that no longer exist (archived while
 * the app was down, say), checking each conversation's own folder. A machine
 * that can't be reached is left for the next sweep.
 */
export async function sweepGoneConversations(): Promise<void> {
  const { withHost } = await import("../../sharing/host-conn.js");
  const { readIdentityFile } =
    await import("../../claude-session/identity-artifact-reader.js");
  const before = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  for (const c of await store.waitingConversations(before)) {
    const host = hostForMachineRef
      ? await hostForMachineRef(c.machineId)
      : null;
    const hostRow = host ? await personsHostRow(c.userId, host.idNum) : null;
    if (hostRow === null) continue;
    try {
      const { markdown } = await withHost(hostRow, c.userId, (conn) =>
        readIdentityFile(conn, c.conversation),
      );
      if (markdown.trim() !== "") continue;
    } catch {
      continue;
    }
    const waiting = await store.discardConversation(
      c.machineId,
      c.conversation,
    );
    systemLogger.info("outside-sends: conversation gone; its sends discarded", {
      operation: "outside_sends_conversation_gone_sweep",
      machineId: c.machineId,
      conversation: c.conversation,
      waiting,
    });
    notify(c.userId);
  }
}

/**
 * At start: a send that was running when the app stopped may or may not have
 * gone out, so it is never run again on its own. It ends as refused, saying
 * so, and the agent is told to check before asking again.
 */
export async function settleInterrupted(): Promise<void> {
  for (const h of await store.listSending()) {
    await store.finish(
      h.id,
      "refused",
      `You pressed Send, but the app restarted while it was being sent, so it may or may not have gone out: ${h.summary}`,
      {
        ok: false,
        error: {
          code: "send_outcome_unknown",
          message:
            "the app restarted while this was being sent; it may or may not have gone out. Check (e.g. the Sent folder) before asking again.",
        },
      },
      new Date(),
    );
    notify(h.userId);
  }
}

/** A conversation was archived: discard what it had waiting, and its lines. */
export async function conversationGone(
  hostIdNum: number,
  identity: string,
): Promise<void> {
  const machineId = await machineOfHostRow(hostIdNum);
  if (!machineId) return;
  const rows = (await store.forConversation(machineId, identity)).map(
    (h) => h.userId,
  );
  if (rows.length === 0) return;
  const waiting = await store.discardConversation(machineId, identity);
  systemLogger.info(
    "outside-sends: conversation archived; its sends discarded",
    {
      operation: "outside_sends_conversation_gone",
      machineId,
      conversation: identity,
      waiting,
    },
  );
  for (const u of new Set(rows)) notify(u);
}

/** What one person's tabs show: every send of theirs, with the host row each conversation is on for them. */
export async function viewFor(userId: string): Promise<
  Array<{
    id: string;
    hostId: number | null;
    conversation: string;
    state: store.HeldState;
    summary: string;
    createdAt: string;
    decidedAt: string | null;
    shown: ShownSend | null;
  }>
> {
  const rows = await store.listForUser(userId);
  const hostByMachine = new Map<string, number | null>();
  const out = [];
  for (const r of rows) {
    if (r.state === "withdrawn") continue;
    if (!hostByMachine.has(r.machineId)) {
      const h = hostForMachineRef ? await hostForMachineRef(r.machineId) : null;
      hostByMachine.set(
        r.machineId,
        h ? await personsHostRow(userId, h.idNum) : null,
      );
    }
    out.push({
      id: r.id,
      hostId: hostByMachine.get(r.machineId) ?? null,
      conversation: r.conversation,
      state: r.state,
      summary: r.summary,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
      shown: r.state === "waiting" || r.state === "sending" ? r.shown : null,
    });
  }
  return out;
}
