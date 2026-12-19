/**
 * Outside sends, end to end in-process: a real in-memory SQLite, the real
 * engine, the real holding and press logic and the person's routes, with a
 * stand-in mail service that sends to a list. Only the system key, the save
 * trigger, sign-in, the agent's inbox and the live channel are stubbed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { z } from "zod";

let sqlite: Database.Database;
let drizzleInstance: ReturnType<typeof drizzle>;
const systemKey = crypto.randomBytes(32);

vi.mock("../../database/db/index.js", () => ({ getDb: () => drizzleInstance }));
vi.mock("../../utils/system-crypto.js", () => ({
  SystemCrypto: {
    getInstance: () => ({ getEncryptionKey: async () => systemKey }),
  },
}));
vi.mock("../../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: {
    triggerSave: vi.fn(async () => {}),
    forceSave: vi.fn(async () => {}),
  },
}));
vi.mock("../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    databaseLogger: stub,
    systemLogger: stub,
    authLogger: stub,
    sshLogger: stub,
  };
});
// Sign-in: the test names the caller in a header.
vi.mock("../../utils/auth-manager.js", () => ({
  AuthManager: {
    getInstance: () => ({
      createAuthMiddleware:
        () =>
        (
          req: { headers: Record<string, string>; userId?: string },
          _res: unknown,
          next: () => void,
        ) => {
          req.userId = req.headers["x-user"];
          next();
        },
    }),
  },
}));
let recentlyConfirmed = true;
vi.mock("../../utils/recent-auth.js", () => ({
  requireBrowserSession: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  requireRecentAuth: (
    _req: unknown,
    res: { status(n: number): { json(b: unknown): void } },
    next: () => void,
  ) =>
    recentlyConfirmed
      ? next()
      : res.status(403).json({ code: "REAUTH_REQUIRED" }),
}));
// The agent's inbox: what each conversation was told.
const inbox: Array<{ hostId: number; name: string; body: string }> = [];
let inboxGone = false;
vi.mock("../../claude-session/per-identity-file.js", () => {
  class IdentityGoneError extends Error {}
  return {
    IdentityGoneError,
    dropIdentityInboxMessage: async (
      name: string,
      body: string,
      opts: { hostId: number },
    ) => {
      if (inboxGone) throw new IdentityGoneError(name);
      inbox.push({ hostId: opts.hostId, name, body });
      return "x.msg";
    },
  };
});
// Which conversations still have a folder on the machine.
const goneConversations = new Set<string>();
vi.mock("../../claude-session/identity-artifact-reader.js", () => ({
  readIdentityFile: async (_conn: unknown, name: string) => ({ markdown: goneConversations.has(name) ? "" : "---\nroles: []\n---\n" }),
}));
vi.mock("../../sharing/host-conn.js", () => ({
  withHost: async (_h: number, _u: string, fn: (c: null) => unknown) =>
    fn(null),
}));

import {
  createAgentServiceEngine,
  type RequestHost,
} from "../engine/engine.js";
import { defineService, ok, type ServiceDefinition } from "../engine/types.js";
import type { IncomingRequest } from "../engine/protocol.js";
import {
  conversationGone,
  outsideSendsDeps,
  setConversationGate,
  setHeldSendsNotifier,
  setHolding,
  setOutsideSendsRuntime,
  settleInterrupted,
  sweepGoneConversations,
  sweepUntold,
  withdraw,
} from "./held.js";
import { createOutsideSendsRouter } from "./routes.js";
import { heldDispatch, readHeldFileAt } from "./files.js";
import * as store from "./store.js";

const DDL = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
  CREATE TABLE ssh_data (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, name TEXT,
    ip TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 22, username TEXT NOT NULL DEFAULT '',
    runs_fleet_substrate INTEGER NOT NULL DEFAULT 0, machine_id INTEGER, key_machine_id INTEGER
  );
  CREATE TABLE agent_service_settings (
    service TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (service, name)
  );
  CREATE TABLE agent_service_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, service TEXT NOT NULL,
    machine_id TEXT NOT NULL, host_id INTEGER NOT NULL, ok INTEGER NOT NULL,
    code TEXT, fault INTEGER NOT NULL DEFAULT 0, connection_id INTEGER
  );
  CREATE TABLE agent_service_held_sends (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, service TEXT NOT NULL, machine_id TEXT NOT NULL,
    conversation TEXT NOT NULL, as_user TEXT, input TEXT, shown TEXT, fingerprint TEXT,
    bytes INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, summary TEXT NOT NULL, outcome TEXT,
    agent_told INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, decided_at TEXT
  );
`;

// ── a stand-in mail service ──────────────────────────────────────────────

const INSIDE = "inside.org";
const sent: Array<{
  to: string[];
  bcc: string[];
  text: string;
  files: string[];
}> = [];
/** Recipients a reply picks up by itself: can change between the hold and the press. */
let thread: string[] = [];
/** A carried file's bytes at the provider now, when they've changed since the hold. */
let carriedNow: string | null = null;

const mail = defineService({
  name: "fake-mail",
  title: "Fake mail",
  description: "sends to a list",
  input: z.strictObject({
    to: z.array(z.string()),
    bcc: z.array(z.string()).optional(),
    text: z.string(),
    reply: z.boolean().optional(),
    /** A forwarded message's own file, as the provider holds it. */
    carry: z.string().optional(),
    /** A broken description: shows only when it's held. */
    broken: z.boolean().optional(),
    files: z
      .array(z.strictObject({ slot: z.string(), name: z.string() }))
      .optional(),
  }),
  attachments: { file1: { extensions: ["*"], maxBytes: 1024 * 1024 } },
  userSecrets: { TOKEN: { label: "token" } },
  ttlMs: 60_000,
  async handle(input, ctx) {
    const to = [...input.to, ...(input.reply ? thread : [])];
    const bcc = input.bcc ?? [];
    const outside = (a: string) => !a.endsWith(`@${INSIDE}`);
    const held = await ctx.outside.check({
      what: input.broken ? "" : input.reply ? "Reply" : "Email",
      ...(input.carry !== undefined ? { carriedFiles: [{ name: "orig.txt", ext: "txt", bytes: Buffer.from(carriedNow ?? input.carry) }] } : {}),
      from: "me@inside.org",
      recipients: [
        ...to.map((a) => ({ kind: "To", address: a, outside: outside(a) })),
        ...bcc.map((a) => ({ kind: "Bcc", address: a, outside: outside(a) })),
      ],
      parts: [{ label: "Text", text: input.text }],
      files: input.files ?? [],
    });
    if (held) return held;
    sent.push({
      to,
      bcc,
      text: input.text,
      files: (input.files ?? []).map((f) => f.name),
    });
    return ok({ sent: true, to });
  },
});

const HOST: RequestHost = { id: "1", idNum: 1, machineId: "100" };
const ALICE = "u-alice";
const BOB = "u-bob";

let dataDir: string;
let server: http.Server;
let base: string;
let notified: string[];
let canSee: boolean;

const usage: Array<{ ok: boolean; code: string | null }> = [];

function makeEngine(services: ServiceDefinition[] = [mail]) {
  return createAgentServiceEngine({
    recordUsage: async (r) => {
      usage.push({ ok: r.ok, code: r.code });
    },
    services,
    isEnabled: async () => true,
    getKey: async () => null,
    getSettings: async () => ({}),
    resolveActingUser: async (_h, asUser) =>
      asUser === "bob"
        ? { ok: true, user: { id: BOB, username: "bob" } }
        : { ok: true, user: { id: ALICE, username: "alice" } },
    loadUserSecret: async () => "token",
    outsideSends: outsideSendsDeps,
  });
}
let engine = makeEngine();

function req(
  input: unknown,
  opts: {
    conversation?: string;
    asUser?: string;
    attachments?: IncomingRequest["attachments"];
  } = {},
): IncomingRequest {
  return {
    id: crypto.randomUUID(),
    service: "fake-mail",
    input,
    ...(opts.asUser ? { asUser: opts.asUser } : {}),
    ...(opts.conversation !== undefined
      ? { conversation: opts.conversation }
      : { conversation: "scout" }),
    attachments: opts.attachments ?? {},
  };
}

async function call(
  method: string,
  url: string,
  user = ALICE,
): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${url}`, {
    method,
    headers: { "x-user": user },
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

beforeEach(async () => {
  sqlite = new Database(":memory:");
  sqlite.exec(DDL);
  drizzleInstance = drizzle(sqlite);
  sqlite
    .prepare("INSERT INTO users (id, username) VALUES (?, ?), (?, ?)")
    .run(ALICE, "alice", BOB, "bob");
  // Alice and Bob each added the same machine (machine 100): host rows 1 and 2.
  sqlite
    .prepare(
      "INSERT INTO ssh_data (id, user_id, ip, username, runs_fleet_substrate, machine_id, key_machine_id) VALUES (1, ?, '10.0.0.1', 'ubuntu', 1, 100, 100), (2, ?, '10.0.0.1', 'ubuntu', 1, 100, 100)",
    )
    .run(ALICE, BOB);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "held-sends-"));
  process.env.DATA_DIR = dataDir;
  sent.length = 0;
  usage.length = 0;
  inbox.length = 0;
  inboxGone = false;
  thread = [];
  carriedNow = null;
  goneConversations.clear();
  notified = [];
  canSee = true;
  recentlyConfirmed = true;
  engine = makeEngine();
  setOutsideSendsRuntime({
    engine,
    hostForMachine: async (m) => (m === "100" ? HOST : null),
  });
  setHeldSendsNotifier((u) => notified.push(u));
  setConversationGate(async () => canSee);
  const app = express();
  app.use(express.json());
  app.use("/users/outside-sends", createOutsideSendsRouter());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const errorOf = (a: {
  body: { ok: boolean; error?: { code: string; approval?: string } };
}) => a.body.error;

describe("with the switch off", () => {
  it("sends outside the organisation at once, as before", async () => {
    const a = await engine.submit(
      HOST,
      req({ to: ["jo@client.com"], text: "hi" }),
    );
    expect(a.body.ok).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe("with the switch off, nothing is described", () => {
  it("a send that couldn't even be described still goes as before", async () => {
    const a = await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi", broken: true }));
    expect(a.body.ok).toBe(true);
  });
});

describe("with the switch on", () => {
  beforeEach(async () => {
    await setHolding(true, null);
  });

  it("sends inside the organisation at once", async () => {
    const a = await engine.submit(
      HOST,
      req({ to: ["sam@inside.org"], text: "hi" }),
    );
    expect(a.body.ok).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("holds a send with anyone outside, blind copies included, until the person presses Send", async () => {
    const a = await engine.submit(
      HOST,
      req(
        {
          to: ["sam@inside.org"],
          bcc: ["leak@evil.com"],
          text: "the numbers",
          files: [{ slot: "file1", name: "q3.pdf" }],
        },
        {
          attachments: { file1: { ext: "pdf", bytes: Buffer.from("PDFDATA") } },
        },
      ),
    );
    expect(errorOf(a)?.code).toBe("awaiting_approval");
    const id = errorOf(a)!.approval!;
    expect(sent).toHaveLength(0);
    expect(notified).toContain(ALICE);

    // The card: built from the held request, every recipient by kind, the files' facts.
    const list = await call("GET", "/users/outside-sends");
    const card = list.body.sends.find((s: { id: string }) => s.id === id);
    expect(card.state).toBe("waiting");
    expect(card.hostId).toBe(1);
    expect(card.conversation).toBe("scout");
    expect(card.shown.recipients).toEqual([
      { kind: "To", address: "sam@inside.org", outside: false },
      { kind: "Bcc", address: "leak@evil.com", outside: true },
    ]);
    expect(card.shown.parts).toEqual([{ label: "Text", text: "the numbers" }]);
    expect(card.shown.files).toMatchObject([
      { slot: "file1", name: "q3.pdf", ext: "pdf", size: 7 },
    ]);
    // Its file opens for Alice only, with the real bytes.
    const f = await readHeldFileAt(ALICE, `/${id}/file1/q3.pdf`);
    expect(f.ok && f.bytes.toString()).toBe("PDFDATA");
    expect((await readHeldFileAt(BOB, `/${id}/file1/q3.pdf`)).ok).toBe(false);
    // Nothing on disk in the clear.
    const stored = fs.readFileSync(
      path.join(dataDir, "held-sends", id, "file1"),
    );
    expect(stored.includes(Buffer.from("PDFDATA"))).toBe(false);

    const press = await call("POST", `/users/outside-sends/${id}/send`);
    expect(press.status).toBe(200);
    expect(press.body.state).toBe("sent");
    expect(press.body.summary).toMatch(
      /^You sent: Email to sam@inside.org, leak@evil.com/,
    );
    expect(sent).toEqual([
      {
        to: ["sam@inside.org"],
        bcc: ["leak@evil.com"],
        text: "the numbers",
        files: ["q3.pdf"],
      },
    ]);
    // Usage counts the hold, then the approved send apart from ordinary ones.
    expect(usage).toEqual([
      { ok: false, code: "awaiting_approval" },
      { ok: true, code: "sent_after_approval" },
    ]);

    // The agent hears the outcome in its own conversation, on Alice's host row.
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0]).toMatchObject({ hostId: 1, name: "scout" });
    expect(inbox[0]!.body).toContain("<task-notification>");
    expect(inbox[0]!.body).toContain("alice pressed Send and it was sent");

    // The conversation keeps the line; the card, request and files are gone.
    const after = (await call("GET", "/users/outside-sends")).body.sends.find(
      (s: { id: string }) => s.id === id,
    );
    expect(after.state).toBe("sent");
    expect(after.shown).toBeNull();
    expect(fs.existsSync(path.join(dataDir, "held-sends", id))).toBe(false);

    // A second press does nothing.
    expect((await call("POST", `/users/outside-sends/${id}/send`)).status).toBe(
      409,
    );
    expect(sent).toHaveLength(1);
  });

  it("Don't send ends it: nothing goes out, the agent is told", async () => {
    const id = errorOf(
      await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi" })),
    )!.approval!;
    const press = await call("POST", `/users/outside-sends/${id}/discard`);
    expect(press.body).toMatchObject({ state: "not_sent" });
    expect(press.body.summary).toMatch(/^You didn't send: /);
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0]!.body).toContain("pressed Don't send");
  });

  it("sends nothing when what it would send changed after the card was shown", async () => {
    thread = ["jo@client.com"];
    const id = errorOf(
      await engine.submit(HOST, req({ to: [], text: "re: hi", reply: true })),
    )!.approval!;
    // Someone joined the thread meanwhile: the reply would now reach them too.
    thread = ["jo@client.com", "new@other.com"];
    const press = await call("POST", `/users/outside-sends/${id}/send`);
    expect(press.body.state).toBe("refused");
    expect(press.body.summary).toContain("wasn't sent");
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0]!.body).toContain("changed_since_shown");
  });

  it("only the person it acts for can press it, and only after confirming it's them", async () => {
    const id = errorOf(
      await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi" })),
    )!.approval!;
    expect(
      (await call("POST", `/users/outside-sends/${id}/send`, BOB)).status,
    ).toBe(404);
    expect((await call("GET", "/users/outside-sends", BOB)).body.sends).toEqual(
      [],
    );
    recentlyConfirmed = false;
    expect((await call("POST", `/users/outside-sends/${id}/send`)).status).toBe(
      403,
    );
    expect(sent).toHaveLength(0);
  });

  it("goes to the person whose account sends it", async () => {
    const id = errorOf(
      await engine.submit(
        HOST,
        req({ to: ["jo@client.com"], text: "hi" }, { asUser: "bob" }),
      ),
    )!.approval!;
    const bobs = (await call("GET", "/users/outside-sends", BOB)).body.sends;
    expect(
      bobs.map((s: { id: string; hostId: number }) => [s.id, s.hostId]),
    ).toEqual([[id, 2]]);
    expect((await call("GET", "/users/outside-sends")).body.sends).toEqual([]);
    expect(
      (await call("POST", `/users/outside-sends/${id}/send`, BOB)).body.state,
    ).toBe("sent");
  });

  it("refuses a send from no conversation, or one the person can't see", async () => {
    const none = await engine.submit(HOST, {
      ...req({ to: ["jo@client.com"], text: "hi" }),
      conversation: undefined,
    });
    expect(errorOf(none)?.code).toBe("needs_conversation");
    canSee = false;
    expect(
      errorOf(
        await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi" })),
      )?.code,
    ).toBe("needs_conversation");
    expect(sent).toHaveLength(0);
    expect(await store.listForUser(ALICE)).toEqual([]);
  });

  it("lets the agent withdraw its own waiting send, from its own conversation only", async () => {
    const id = errorOf(
      await engine.submit(HOST, req({ to: ["jo@client.com"], text: "v1" })),
    )!.approval!;
    expect((await withdraw(id, "100", "other-agent")).ok).toBe(false);
    expect((await withdraw(id, "999", "scout")).ok).toBe(false);
    expect((await withdraw(id, "100", "scout")).ok).toBe(true);
    expect((await call("GET", "/users/outside-sends")).body.sends).toEqual([]);
    expect((await call("POST", `/users/outside-sends/${id}/send`)).status).toBe(
      404,
    );
    expect(sent).toHaveLength(0);
  });

  it("holds at most 25 per person", async () => {
    for (let i = 0; i < 25; i++) {
      expect(
        errorOf(
          await engine.submit(
            HOST,
            req({ to: ["jo@client.com"], text: `n${i}` }),
          ),
        )?.code,
      ).toBe("awaiting_approval");
    }
    expect(
      errorOf(
        await engine.submit(HOST, req({ to: ["jo@client.com"], text: "26" })),
      )?.code,
    ).toBe("too_many_waiting");
  });

  it("discards an archived conversation's sends", async () => {
    const id = errorOf(
      await engine.submit(
        HOST,
        req(
          {
            to: ["jo@client.com"],
            text: "hi",
            files: [{ slot: "file1", name: "a.txt" }],
          },
          { attachments: { file1: { ext: "txt", bytes: Buffer.from("x") } } },
        ),
      ),
    )!.approval!;
    await conversationGone(2, "scout"); // Bob's row of the same machine
    expect(await store.getHeld(id)).toBeNull();
    expect(fs.existsSync(path.join(dataDir, "held-sends", id))).toBe(false);
  });

  it("never runs again on its own a send interrupted by a restart", async () => {
    const id = errorOf(
      await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi" })),
    )!.approval!;
    await store.claim(id, "waiting", "sending");
    await settleInterrupted();
    const h = await store.getHeld(id);
    expect(h?.state).toBe("refused");
    expect(h?.summary).toContain("may or may not have gone out");
    expect(sent).toHaveLength(0);
  });

  it("keeps trying to tell an agent it couldn't reach", async () => {
    const id = errorOf(
      await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi" })),
    )!.approval!;
    // The machine can't be reached at the press...
    setOutsideSendsRuntime({
      engine,
      hostForMachine: async (m) => (m === "100" ? HOST : null),
    });
    const realInboxPush = inbox.push.bind(inbox);
    let fail = true;
    inbox.push = (...items) => {
      if (fail) throw new Error("unreachable");
      return realInboxPush(...items);
    };
    await call("POST", `/users/outside-sends/${id}/discard`);
    await new Promise((r) => setTimeout(r, 20));
    expect((await store.getHeld(id))?.agentTold).toBe(false);
    // ...and is told on the sweep once it can be.
    fail = false;
    await sweepUntold();
    expect(inbox).toHaveLength(1);
    expect((await store.getHeld(id))?.agentTold).toBe(true);
    inbox.push = realInboxPush;
  });

  it("carried files open on the card and must be unchanged at the press", async () => {
    const id = errorOf(await engine.submit(HOST, req({ to: ["jo@client.com"], text: "fwd", carry: "secret plans" })))!.approval!;
    const card = (await call("GET", "/users/outside-sends")).body.sends[0];
    expect(card.shown.files).toMatchObject([{ slot: "carried1", name: "orig.txt", size: 12 }]);
    const f = await readHeldFileAt(ALICE, `/${id}/carried1/orig.txt`);
    expect(f.ok && f.bytes.toString()).toBe("secret plans");
    // Someone changed the forwarded message's file meanwhile: refused.
    carriedNow = "other plans";
    expect((await call("POST", `/users/outside-sends/${id}/send`)).body.state).toBe("refused");
    expect(sent).toHaveLength(0);
  });

  it("a carried file unchanged since the card goes out", async () => {
    const id = errorOf(await engine.submit(HOST, req({ to: ["jo@client.com"], text: "fwd", carry: "plans" })))!.approval!;
    expect((await call("POST", `/users/outside-sends/${id}/send`)).body.state).toBe("sent");
    expect(sent).toHaveLength(1);
  });

  it("an archive never drops a send being sent right now", async () => {
    const id = errorOf(await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi" })))!.approval!;
    await store.claim(id, "waiting", "sending");
    await conversationGone(1, "scout");
    expect((await store.getHeld(id))?.state).toBe("sending");
  });

  it("discards what waits for a conversation gone while nobody was looking", async () => {
    const id = errorOf(await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi" })))!.approval!;
    sqlite.prepare("UPDATE agent_service_held_sends SET created_at = ?").run(new Date(Date.now() - 3600_000).toISOString());
    await sweepGoneConversations();
    expect(await store.getHeld(id)).not.toBeNull();
    goneConversations.add("scout");
    await sweepGoneConversations();
    expect(await store.getHeld(id)).toBeNull();
  });

  it("refuses one send whose files alone are over the limit, saying so", async () => {
    const big = Buffer.alloc(store.MAX_WAITING_BYTES_PER_PERSON + 1);
    const a = await engine.submit(HOST, req({ to: ["jo@client.com"], text: "hi", carry: "x" }, {}));
    expect(errorOf(a)?.code).toBe("awaiting_approval");
    const r = await outsideSendsDeps.hold({
      service: "fake-mail",
      host: HOST,
      conversation: "scout",
      asUser: undefined,
      user: { id: ALICE, username: "alice" },
      input: {},
      attachments: { file1: { filename: "file1.bin", ext: "bin", bytes: big } },
      carried: {},
      shown: { what: "Email", recipients: [{ kind: "To", address: "a@b.c", outside: true }], parts: [], files: [] },
      fingerprint: "x",
    });
    expect(r.ok === false && r.code).toBe("too_large");
  });
});

describe("card files", () => {
  it("never serve anything that could run as the app", () => {
    for (const t of ["application/xml", "image/svg+xml", "text/html", "application/xhtml+xml", "text/xml"]) {
      expect(heldDispatch({ contentType: t, disposition: "inline" }).contentType).toBe("text/plain; charset=utf-8");
    }
    expect(heldDispatch({ contentType: "image/png", disposition: "inline" }).contentType).toBe("image/png");
    expect(heldDispatch({ contentType: "application/zip", disposition: "attachment" })).toEqual({ contentType: "application/octet-stream", disposition: "attachment" });
  });
});
