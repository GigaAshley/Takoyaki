/**
 * Admin → Services against a real in-memory SQLite and the real FieldCrypto:
 * the stores and the routes an admin's panel drives, with keys in the
 * database or in a stand-in for AWS Parameter Store.
 * Only the system key, the save trigger and the service list are stubbed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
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
  SystemCrypto: { getInstance: () => ({ getEncryptionKey: async () => systemKey }) },
}));
vi.mock("../../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(async () => {}), forceSave: vi.fn(async () => {}) },
}));
vi.mock("../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { databaseLogger: stub, systemLogger: stub, authLogger: stub, sshLogger: stub };
});
// Whether the admin has confirmed it's them recently (the real check reads the session).
let recentlyConfirmed = true;
vi.mock("../../utils/recent-auth.js", () => ({
  requireRecentAuth: (_req: unknown, res: { status(n: number): { json(b: unknown): void } }, next: () => void) =>
    recentlyConfirmed ? next() : res.status(403).json({ code: "REAUTH_REQUIRED" }),
}));
vi.mock("../../distributor/substrate-orchestrator-singleton.js", () => ({
  getSubstrateOrchestrator: () => null,
}));
// The real services are tested in their folders; these tests use stand-ins
// shaped like them.
vi.mock("../registry.js", () => ({ AGENT_SERVICES: [] }));
// The Bedrock provider pulls in the AWS SDK client at import time.
vi.mock("../../voice/nova-sonic-adapter.js", () => ({ transcribeNovaSonic: vi.fn() }));

import { systemLogger } from "../../utils/logger.js";
import { defineService, ok, type ServiceDefinition } from "../engine/types.js";
import { databaseKeyStore } from "./key-store.js";
import { effectiveSettings, setSetting } from "./settings-store.js";
import { __resetGrantCache, enabledServices, isEnabled, setEnabled } from "./grants.js";
import { USAGE_RETENTION_MS, __resetUsagePrune, recordUsage, serviceHealth, usageSummary } from "./usage.js";
import { createParameterStoreKeyStore, type ParameterStoreClient } from "./parameter-store.js";
import { misconfiguredKeyStore } from "./choose-store.js";
import { defaultServicesRouteDeps, registerServicesAdminRoutes, type ServicesRouteDeps } from "./routes.js";
type ServicesRouteDepsKeyStore = ServicesRouteDeps["keyStore"];
import { currentCredential, identifyMachine } from "../machine-credentials/store.js";
import { carryOverSingleKey, connectionsForMachine, keyNameFor, listConnections, removeConnection } from "./named-connections.js";
import { setKeyStore } from "./key-store.js";
import { STT_SECRETS, STT_SETTINGS, loadSttEnv } from "../services/stt/setup.js";

const DDL = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE ssh_data (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, name TEXT,
    ip TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 22, username TEXT NOT NULL DEFAULT '',
    runs_fleet_substrate INTEGER NOT NULL DEFAULT 0, machine_id INTEGER, key_machine_id INTEGER
  );
  CREATE TABLE agent_service_user_secrets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL, service TEXT NOT NULL, name TEXT NOT NULL,
    value TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT,
    UNIQUE (user_id, service, name)
  );
  CREATE TABLE agent_service_keys (
    service TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (service, name)
  );
  CREATE TABLE agent_service_settings (
    service TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (service, name)
  );
  CREATE TABLE agent_service_grants (
    service TEXT NOT NULL, machine_id TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (service, machine_id)
  );
  CREATE TABLE agent_service_machine_credentials (
    machine_id TEXT PRIMARY KEY, token TEXT, token_hash TEXT, issued_at TEXT,
    previous_hash TEXT, previous_valid_until TEXT, revoked_at TEXT, revoked_by TEXT
  );
  CREATE TABLE agent_service_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, service TEXT NOT NULL,
    machine_id TEXT NOT NULL, host_id INTEGER NOT NULL, ok INTEGER NOT NULL,
    code TEXT, fault INTEGER NOT NULL DEFAULT 0, connection_id INTEGER
  );
  CREATE TABLE agent_service_named_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, name TEXT NOT NULL, note TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT
  );
  CREATE UNIQUE INDEX agent_service_named_connections_name ON agent_service_named_connections (service, lower(name));
  CREATE TABLE agent_service_named_connection_grants (
    connection_id INTEGER NOT NULL, machine_id TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (connection_id, machine_id)
  );
`;

const machine = (id: number, name: string, machineId: number | null = id, userId = "u-admin") =>
  sqlite
    .prepare("INSERT INTO ssh_data (id, user_id, name, runs_fleet_substrate, machine_id) VALUES (?, ?, ?, 1, ?)")
    .run(id, userId, name, machineId);

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(DDL);
  drizzleInstance = drizzle(sqlite);
  __resetGrantCache();
  __resetUsagePrune();
  vi.mocked(systemLogger.info).mockClear();
});

// Stand-ins shaped like the real services.
const phone = defineService({
  name: "agent-phone",
  title: "Phone calls",
  description: "Ring a user's phone",
  input: z.strictObject({}),
  secrets: {
    TWILIO_ACCOUNT_SID: { label: "Twilio account SID", description: "Twilio console" },
    TWILIO_AUTH_TOKEN: { label: "Twilio auth token", description: "Twilio console" },
  },
  uses: ["stt"],
  ttlMs: 1000,
  handle: async () => ok({}),
});
const images = defineService({
  name: "image-gen",
  title: "Image generation",
  description: "Make images",
  input: z.strictObject({}),
  secrets: { OPENAI_API_KEY: { label: "OpenAI API key", description: "platform.openai.com" } },
  faultCodes: ["provider_unavailable"],
  ttlMs: 1000,
  handle: async () => ok({}),
});
const stt = defineService({
  name: "stt",
  title: "Speech to text",
  description: "Transcribe audio",
  input: z.strictObject({}),
  settings: STT_SETTINGS,
  secrets: STT_SECRETS,
  ttlMs: 1000,
  handle: async () => ok({}),
});
const zoho = defineService({
  name: "zoho",
  title: "Zoho",
  description: "CRM",
  input: z.strictObject({}),
  secrets: { ZOHO_DEFAULT: { label: "Company default token", description: "Zoho", neededWhen: () => false } },
  userSecrets: { ZOHO_TOKEN: { label: "Zoho token", fallbackKey: "ZOHO_DEFAULT" } },
  settings: {
    domains: {
      label: "Domains",
      description: "Typed, not picked",
      options: [],
      text: {
        placeholder: "a.org",
        check: (v: string) =>
          /^[a-z.]*$/i.test(v.replace(/[\s,]+/g, ""))
            ? { ok: true as const, value: v.toLowerCase().split(/[\s,]+/).filter(Boolean).join(", ") }
            : { ok: false as const, error: "letters and dots only" },
      },
    },
  },
  ttlMs: 1000,
  handle: async () => ok({}),
});
const SERVICES: ServiceDefinition[] = [phone, images, stt, zoho];

describe("key store", () => {
  it("keeps keys encrypted, write-only, and per service", async () => {
    await databaseKeyStore.set("agent-phone", "TWILIO_AUTH_TOKEN", "s3cret", "u-admin");
    expect(await databaseKeyStore.get("agent-phone", "TWILIO_AUTH_TOKEN")).toBe("s3cret");
    expect(await databaseKeyStore.get("image-gen", "TWILIO_AUTH_TOKEN")).toBeNull();
    const raw = sqlite.prepare("SELECT value FROM agent_service_keys").get() as { value: string };
    expect(raw.value).not.toContain("s3cret");
    const status = await databaseKeyStore.status("agent-phone", ["TWILIO_AUTH_TOKEN", "TWILIO_ACCOUNT_SID"]);
    expect(status).toEqual([
      { name: "TWILIO_AUTH_TOKEN", isSet: true, updatedAt: expect.any(String) },
      { name: "TWILIO_ACCOUNT_SID", isSet: false, updatedAt: null },
    ]);
    expect(await databaseKeyStore.remove("agent-phone", "TWILIO_AUTH_TOKEN")).toBe(true);
    expect(await databaseKeyStore.get("agent-phone", "TWILIO_AUTH_TOKEN")).toBeNull();
  });

  it("refuses a value moved to another service's row", async () => {
    await databaseKeyStore.set("agent-phone", "KEY", "x", null);
    const { value } = sqlite.prepare("SELECT value FROM agent_service_keys").get() as { value: string };
    sqlite
      .prepare("INSERT INTO agent_service_keys (service, name, value, updated_at) VALUES ('image-gen', 'KEY', ?, 'now')")
      .run(value);
    await expect(databaseKeyStore.get("image-gen", "KEY")).rejects.toThrow(/does not belong/);
  });
});

describe("machine switches", () => {
  it("start off, and switch per service and machine", async () => {
    expect(await isEnabled("image-gen", "5")).toBe(false);
    expect(await setEnabled("image-gen", "5", true, "u-admin")).toBe(true);
    expect(await setEnabled("image-gen", "5", true, "u-admin")).toBe(false);
    expect(await isEnabled("image-gen", "5")).toBe(true);
    expect(await isEnabled("agent-phone", "5")).toBe(false);
    expect([...(await enabledServices("5"))]).toEqual(["image-gen"]);
    await setEnabled("image-gen", "5", false, "u-admin");
    expect(await isEnabled("image-gen", "5")).toBe(false);
  });
});

describe("settings", () => {
  it("apply defaults, and ignore a stored value that isn't an option", async () => {
    expect(await effectiveSettings("stt", STT_SETTINGS)).toEqual({ provider: "", backup: "none", language: "auto" });
    await setSetting("stt", "provider", "groq", null);
    await setSetting("stt", "language", "klingon", null);
    expect(await effectiveSettings("stt", STT_SETTINGS)).toEqual({ provider: "groq", backup: "none", language: "auto" });
  });
});

describe("usage records", () => {
  const rec = (ok: boolean, code: string | null, fault: boolean, machineId = "5", now?: number) =>
    recordUsage({ service: "image-gen", machineId, hostId: Number(machineId), ok, code, fault }, now);

  it("a fault makes the service failing until the next success; a bad request doesn't count", async () => {
    expect((await serviceHealth("image-gen")).failing).toBe(false);
    await rec(true, null, false);
    await rec(false, "provider_unavailable", true);
    await rec(false, "malformed", false);
    const failing = await serviceHealth("image-gen");
    expect(failing).toMatchObject({ failing: true, lastFault: { code: "provider_unavailable" } });
    await rec(true, null, false);
    expect((await serviceHealth("image-gen")).failing).toBe(false);
  });

  it("sums usage by machine and lists recent errors, never content", async () => {
    await rec(true, null, false, "5");
    await rec(false, "content_blocked", false, "5");
    await rec(true, null, false, "6");
    const summary = await usageSummary("image-gen");
    expect(summary).toMatchObject({ requests: 3, failed: 1 });
    expect(summary.byMachine.map((m) => [m.machineId, m.requests, m.failed])).toEqual([
      ["5", 2, 1],
      ["6", 1, 0],
    ]);
    expect(summary.recentErrors).toEqual([
      { at: expect.any(String), machineId: "5", code: "content_blocked", fault: false },
    ]);
    const columns = Object.keys(sqlite.prepare("SELECT * FROM agent_service_usage").get() as object);
    expect(columns.sort()).toEqual(["at", "code", "connection_id", "fault", "host_id", "id", "machine_id", "ok", "service"]);
  });

  it("counts sends that waited for approval apart, never as failures or errors", async () => {
    await rec(false, "awaiting_approval", false);
    await rec(false, "awaiting_approval", false);
    await rec(true, "sent_after_approval", false);
    await rec(false, "not_sent", false);
    await rec(false, "content_blocked", false);
    const summary = await usageSummary("image-gen");
    expect(summary).toMatchObject({ requests: 5, failed: 1, approvals: { held: 2, sent: 1, notSent: 1 } });
    expect(summary.byMachine[0]).toMatchObject({ requests: 5, failed: 1 });
    expect(summary.recentErrors.map((e) => e.code)).toEqual(["content_blocked"]);
    expect((await serviceHealth("image-gen")).failing).toBe(false);
  });

  it("clears records past the retention window", async () => {
    const now = Date.parse("2026-11-26T00:00:00Z");
    sqlite
      .prepare("INSERT INTO agent_service_usage (at, service, machine_id, host_id, ok) VALUES (?, 'image-gen', '5', 5, 1)")
      .run(new Date(now - USAGE_RETENTION_MS - 1000).toISOString());
    await rec(true, null, false, "5", now + 2 * 60 * 60 * 1000);
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_usage").get() as { n: number }).n).toBe(1);
  });
});

describe("speech to text's own setup, as phone reads it", () => {
  it("is null until a provider is picked, then carries only the service's keys", async () => {
    process.env.ELEVENLABS_API_KEY = "voice-key";
    try {
      expect(await loadSttEnv()).toBeNull();
      await setSetting("stt", "provider", "elevenlabs", null);
      expect(await loadSttEnv()).toEqual({ STT_PROVIDER: "elevenlabs" });
      await databaseKeyStore.set("stt", "ELEVENLABS_API_KEY", "service-key", null);
      expect(await loadSttEnv()).toEqual({ STT_PROVIDER: "elevenlabs", ELEVENLABS_API_KEY: "service-key" });
    } finally {
      delete process.env.ELEVENLABS_API_KEY;
    }
  });
});

describe("Admin → Services routes", () => {
  let server: http.Server;
  let base: string;
  const resweep = vi.fn();
  const deliverCredentials = vi.fn(async () => {});

  beforeEach(async () => {
    resweep.mockClear();
    deliverCredentials.mockClear();
    recentlyConfirmed = true;
    sqlite.prepare("INSERT INTO users (id, username) VALUES ('u-admin', 'pat'), ('u-zoey', 'zoey')").run();
    machine(1, "t1000");
    machine(2, "thenasty", 2);
    machine(3, "thenasty (zoey)", 2, "u-zoey"); // same machine, Zoey's row
    machine(4, "joe-agents");
    const app = express();
    app.use(express.json());
    const router = express.Router();
    const requireAdmin: express.RequestHandler = (req, res, next) => {
      const id = req.header("x-test-user");
      if (id !== "u-admin") return res.status(403).json({ error: "Not authorized" });
      (req as unknown as { userId: string }).userId = id;
      next();
    };
    registerServicesAdminRoutes(router, requireAdmin, {
      ...defaultServicesRouteDeps,
      services: () => SERVICES,
      resweep,
      deliverCredentials,
    });
    app.use("/users", router);
    server = app.listen(0);
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/users`;
  });

  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  async function call(method: string, path: string, body?: unknown, as = "u-admin") {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "x-test-user": as, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  it("are admin-only", async () => {
    expect((await call("GET", "/admin/services", undefined, "u-zoey")).status).toBe(403);
    expect((await call("PUT", "/admin/services/image-gen/keys/OPENAI_API_KEY", { value: "x" }, "u-zoey")).status).toBe(403);
  });

  it("an admin sets a service up, switches machines on, and sees it ready — keys never come back", async () => {
    const list = await call("GET", "/admin/services");
    expect(list.body.keyStore).toEqual({ kind: "database", label: "the database", problem: null, unreachableSince: null });
    expect(list.body.services.find((s: { name: string }) => s.name === "image-gen")).toMatchObject({
      title: "Image generation",
      state: "not_set_up",
      missing: ["OpenAI API key"],
      machinesOn: 0,
      machinesTotal: 3,
    });

    expect((await call("PUT", "/admin/services/image-gen/keys/OPENAI_API_KEY", { value: "  sk-secret \n" })).body).toEqual({ ok: true });
    expect(await databaseKeyStore.get("image-gen", "OPENAI_API_KEY")).toBe("sk-secret");

    const on = await call("PUT", "/admin/services/image-gen/machines/2", { enabled: true });
    expect(on.body).toEqual({ ok: true, changed: true });
    expect(resweep).toHaveBeenCalledOnce();
    expect(await isEnabled("image-gen", "2")).toBe(true);

    const detail = await call("GET", "/admin/services/image-gen");
    expect(detail.text).not.toContain("sk-secret");
    expect(detail.body.service).toMatchObject({
      state: "ready",
      keys: [{ name: "OPENAI_API_KEY", label: "OpenAI API key", needed: true, isSet: true }],
      machines: [
        { machineId: "4", name: "joe-agents", enabled: false },
        { machineId: "1", name: "t1000", enabled: false },
        { machineId: "2", name: "thenasty", enabled: true },
      ],
      personKeys: null,
    });

    const removed = await call("DELETE", "/admin/services/image-gen/keys/OPENAI_API_KEY");
    expect(removed.body).toEqual({ ok: true, removed: true });
    expect((await call("GET", "/admin/services/image-gen")).body.service.state).toBe("not_set_up");
  });

  it("shows failing from the usage records, and recent use by machine name", async () => {
    await databaseKeyStore.set("image-gen", "OPENAI_API_KEY", "k", null);
    await recordUsage({ service: "image-gen", machineId: "2", hostId: 3, ok: false, code: "provider_unavailable", fault: true });
    const detail = (await call("GET", "/admin/services/image-gen")).body.service;
    expect(detail.state).toBe("failing");
    expect(detail.lastFault).toMatchObject({ code: "provider_unavailable" });
    expect(detail.usage.byMachine).toEqual([expect.objectContaining({ name: "thenasty", requests: 1, failed: 1 })]);
    expect(detail.usage.recentErrors[0]).toMatchObject({ name: "thenasty", code: "provider_unavailable" });
  });

  it("lists each machine's credential, and an admin can revoke it and issue a new one", async () => {
    const creds = async () => (await call("GET", "/admin/services")).body.machines;
    expect(await creds()).toEqual([
      { machineId: "4", name: "joe-agents", state: "pending", issuedAt: null, revokedAt: null, revokedBy: null },
      { machineId: "1", name: "t1000", state: "pending", issuedAt: null, revokedAt: null, revokedBy: null },
      { machineId: "2", name: "thenasty", state: "pending", issuedAt: null, revokedAt: null, revokedBy: null },
    ]);
    const issued = await currentCredential("2");
    if (issued.kind !== "active") throw new Error("expected a credential");
    const listed = await call("GET", "/admin/services");
    expect(listed.text).not.toContain(issued.token);
    expect(listed.body.machines[2]).toMatchObject({ state: "active", issuedAt: expect.any(String) });

    expect((await call("POST", "/admin/service-machines/2/revoke")).body).toEqual({ ok: true });
    expect(deliverCredentials).toHaveBeenCalledOnce();
    expect(await identifyMachine(issued.token)).toEqual({ ok: false, reason: "revoked" });
    expect((await creds())[2]).toMatchObject({ state: "revoked", revokedAt: expect.any(String), revokedBy: "pat" });

    // Issuing a new credential puts a key on a machine: it needs a recent confirmation.
    recentlyConfirmed = false;
    expect((await call("POST", "/admin/service-machines/2/issue")).status).toBe(403);
    expect((await creds())[2].state).toBe("revoked");
    recentlyConfirmed = true;
    expect((await call("POST", "/admin/service-machines/2/issue")).body).toEqual({ ok: true });
    expect((await creds())[2]).toMatchObject({ state: "active", revokedAt: null });
    expect(await identifyMachine(issued.token)).toEqual({ ok: false, reason: "unknown" });
  });

  it("refuses credential changes for machines that don't run agents, and from non-admins", async () => {
    expect((await call("POST", "/admin/service-machines/99/revoke")).status).toBe(404);
    expect((await call("POST", "/admin/service-machines/99/issue")).status).toBe(404);
    expect((await call("POST", "/admin/service-machines/2/revoke", undefined, "u-zoey")).status).toBe(403);
  });

  it("ignores names that aren't the service's own (no inherited object names)", async () => {
    expect((await call("PUT", "/admin/services/agent-phone/keys/constructor", { value: "x" })).status).toBe(404);
    expect((await call("PUT", "/admin/services/stt/settings/constructor", { value: "x" })).status).toBe(404);
  });

  it("speech to text asks only for the keys its chosen providers need", async () => {
    let s = (await call("GET", "/admin/services/stt")).body.service;
    expect(s.state).toBe("not_set_up");
    expect(s.missing).toEqual(["Provider"]);
    expect(s.settings.map((x: { name: string; value: string }) => [x.name, x.value])).toEqual([
      ["provider", ""],
      ["backup", "none"],
      ["language", "auto"],
    ]);

    expect((await call("PUT", "/admin/services/stt/settings/provider", { value: "nope" })).status).toBe(400);
    await call("PUT", "/admin/services/stt/settings/provider", { value: "groq" });
    s = (await call("GET", "/admin/services/stt")).body.service;
    expect(s.missing).toEqual(["Groq API key"]);
    expect(s.keys.filter((k: { needed: boolean }) => k.needed).map((k: { name: string }) => k.name)).toEqual(["GROQ_API_KEY"]);

    await call("PUT", "/admin/services/stt/settings/provider", { value: "bedrock" });
    expect((await call("GET", "/admin/services/stt")).body.service.state).toBe("ready");
    // Back to unset.
    await call("PUT", "/admin/services/stt/settings/provider", { value: "" });
    expect((await call("GET", "/admin/services/stt")).body.service.state).toBe("not_set_up");
  });

  it("a typed setting is checked and tidied, shown back, and cleared when emptied", async () => {
    const view = async () =>
      (await call("GET", "/admin/services/zoho")).body.service.settings.find((x: { name: string }) => x.name === "domains");
    expect(await view()).toMatchObject({ options: [], text: { placeholder: "a.org" }, value: "" });
    const bad = await call("PUT", "/admin/services/zoho/settings/domains", { value: "a.org; 1" });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("letters and dots only");
    await call("PUT", "/admin/services/zoho/settings/domains", { value: "A.org  b.org" });
    expect((await view()).value).toBe("a.org, b.org");
    await call("PUT", "/admin/services/zoho/settings/domains", { value: "" });
    expect((await view()).value).toBe("");
  });

  it("phone lists speech to text as missing until speech to text is set up", async () => {
    await call("PUT", "/admin/services/agent-phone/keys/TWILIO_ACCOUNT_SID", { value: "AC1" });
    await call("PUT", "/admin/services/agent-phone/keys/TWILIO_AUTH_TOKEN", { value: "t" });
    let phone = (await call("GET", "/admin/services/agent-phone")).body.service;
    expect(phone.state).toBe("not_set_up");
    expect(phone.missing).toEqual(["Speech to text"]);

    await call("PUT", "/admin/services/stt/settings/provider", { value: "bedrock" });
    phone = (await call("GET", "/admin/services")).body.services.find((s: { name: string }) => s.name === "agent-phone");
    expect(phone).toMatchObject({ state: "ready", missing: [] });
  });

  it("per-person keys are set by an admin, per person, and never shown back", async () => {
    let detail = (await call("GET", "/admin/services/zoho")).body.service;
    expect(detail.personKeys).toEqual({
      keys: [{ name: "ZOHO_TOKEN", label: "Zoho token", description: null, hasFallback: false }],
      people: [
        { userId: "u-admin", username: "pat", set: { ZOHO_TOKEN: null } },
        { userId: "u-zoey", username: "zoey", set: { ZOHO_TOKEN: null } },
      ],
    });
    expect((await call("PUT", "/admin/services/zoho/people/u-zoey/keys/ZOHO_TOKEN", { value: "zoey-token" })).body).toEqual({ ok: true });
    expect((await call("PUT", "/admin/services/zoho/people/nobody/keys/ZOHO_TOKEN", { value: "x" })).status).toBe(404);
    expect((await call("PUT", "/admin/services/zoho/people/u-zoey/keys/NOPE", { value: "x" })).status).toBe(404);
    await call("PUT", "/admin/services/zoho/keys/ZOHO_DEFAULT", { value: "company" });
    const res = await call("GET", "/admin/services/zoho");
    expect(res.text).not.toContain("zoey-token");
    detail = res.body.service;
    expect(detail.personKeys.keys[0].hasFallback).toBe(true);
    expect(detail.personKeys.people[1].set.ZOHO_TOKEN).toEqual(expect.any(String));
    expect((await call("DELETE", "/admin/services/zoho/people/u-zoey/keys/ZOHO_TOKEN")).body).toEqual({ ok: true, removed: true });
  });

  it("refuses unknown services, keys, machines and bad values", async () => {
    expect((await call("GET", "/admin/services/nope")).status).toBe(404);
    expect((await call("PUT", "/admin/services/image-gen/keys/NOPE", { value: "x" })).status).toBe(404);
    expect((await call("PUT", "/admin/services/image-gen/keys/OPENAI_API_KEY", { value: "   " })).status).toBe(400);
    expect((await call("PUT", "/admin/services/image-gen/machines/99", { enabled: true })).status).toBe(404);
    expect((await call("PUT", "/admin/services/image-gen/machines/1", { enabled: "yes" })).status).toBe(400);
    expect(resweep).not.toHaveBeenCalled();
  });
});

/** A stand-in for Parameter Store: parameters in memory, and a switch for how AWS answers. */
function fakeParameterStore() {
  const params = new Map<string, { value: string; kmsKeyId: string; at: Date }>();
  const state = { mode: "ok" as "ok" | "refuse" | "down" };
  const fail = () => {
    if (state.mode === "refuse") {
      throw Object.assign(new Error("User is not authorized to perform: ssm:PutParameter"), { name: "AccessDeniedException" });
    }
    if (state.mode === "down") throw Object.assign(new Error("connect ETIMEDOUT"), { name: "TimeoutError" });
  };
  const client: ParameterStoreClient = {
    async getParameters(names) {
      fail();
      return {
        found: names
          .filter((n) => params.has(n))
          .map((n) => ({ name: n, value: params.get(n)!.value, type: "SecureString", lastModified: params.get(n)!.at })),
        missing: names.filter((n) => !params.has(n)),
      };
    },
    async putParameter(name, value, kmsKeyId) {
      fail();
      params.set(name, { value, kmsKeyId, at: new Date() });
    },
    async deleteParameter(name) {
      fail();
      return params.delete(name);
    },
  };
  return { client, params, state };
}

describe("Admin → Services with keys in AWS Parameter Store", () => {
  let server: http.Server;
  let base: string;
  let aws: ReturnType<typeof fakeParameterStore>;
  let clock = Date.parse("2026-11-26T12:00:00Z");

  async function serve(keyStore: ServicesRouteDepsKeyStore) {
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerServicesAdminRoutes(router, (req, _res, next) => {
      (req as unknown as { userId: string }).userId = "u-admin";
      next();
    }, { ...defaultServicesRouteDeps, services: () => SERVICES, resweep: vi.fn(), keyStore });
    app.use("/users", router);
    server = app.listen(0);
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/users`;
  }
  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  beforeEach(async () => {
    machine(1, "t1000");
    aws = fakeParameterStore();
    await serve(
      createParameterStoreKeyStore({ path: "/takoyaki/t1000", kmsKeyId: "alias/fleet-secrets", client: aws.client, now: () => clock }),
    );
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it("an admin saves a key: it lands under the path, locked with the named key, and isn't shown back", async () => {
    const list = await call("GET", "/admin/services");
    expect(list.body.keyStore).toMatchObject({ kind: "parameter_store", label: "AWS Parameter Store under /takoyaki/t1000" });
    expect((await call("PUT", "/admin/services/image-gen/keys/OPENAI_API_KEY", { value: "sk-aws" })).body).toEqual({ ok: true });
    expect(aws.params.get("/takoyaki/t1000/image-gen/OPENAI_API_KEY")).toMatchObject({ value: "sk-aws", kmsKeyId: "alias/fleet-secrets" });
    // Nothing went to the database.
    expect(await databaseKeyStore.get("image-gen", "OPENAI_API_KEY")).toBeNull();
    const detail = await call("GET", "/admin/services/image-gen");
    expect(detail.text).not.toContain("sk-aws");
    expect(detail.body.service).toMatchObject({ state: "ready", keys: [{ name: "OPENAI_API_KEY", isSet: true }] });

    expect((await call("DELETE", "/admin/services/image-gen/keys/OPENAI_API_KEY")).body).toEqual({ ok: true, removed: true });
    expect(aws.params.size).toBe(0);
    expect((await call("GET", "/admin/services/image-gen")).body.service.state).toBe("not_set_up");
  });

  it("a write AWS refuses says what was refused and what to fix", async () => {
    aws.state.mode = "refuse";
    const res = await call("PUT", "/admin/services/image-gen/keys/OPENAI_API_KEY", { value: "sk-aws" });
    expect(res.status).toBe(424);
    expect(res.body.error).toContain("AWS refused to save the key");
    expect(res.body.error).toContain("ssm:PutParameter on /takoyaki/t1000/*");
    expect(res.body.error).toContain("alias/fleet-secrets");
    expect(aws.params.size).toBe(0);
  });

  it("while AWS is unreachable the panel says so, and shows what was last read", async () => {
    await call("PUT", "/admin/services/stt/settings/provider", { value: "bedrock" });
    await call("PUT", "/admin/services/image-gen/keys/OPENAI_API_KEY", { value: "sk-aws" });
    aws.state.mode = "down";
    const list = await call("GET", "/admin/services");
    expect(list.body.keyStore.unreachableSince).toEqual(expect.any(String));
    // Image generation's key was read before the outage: still ready.
    expect(list.body.services.find((s: { name: string }) => s.name === "image-gen").state).toBe("ready");
    // Phone's keys were never read: it can't be called set up or not.
    const phone = list.body.services.find((s: { name: string }) => s.name === "agent-phone");
    expect(phone.state).toBe("failing");
    expect(phone.keyProblem).toContain("Can't reach AWS Parameter Store under /takoyaki/t1000");
    // Saving during the outage fails with the reason.
    const put = await call("PUT", "/admin/services/agent-phone/keys/TWILIO_AUTH_TOKEN", { value: "t" });
    expect(put.status).toBe(503);
    expect(put.body.error).toContain("couldn't reach AWS Parameter Store");

    aws.state.mode = "ok";
    clock += 60_000; // past the once-a-minute hold-off
    expect((await call("GET", "/admin/services")).body.keyStore.unreachableSince).toBeNull();
  });

  it("a half set-up store is named, and nothing is read or saved anywhere", async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await serve(misconfiguredKeyStore("Parameter Store is only half set up"));
    const list = await call("GET", "/admin/services");
    expect(list.body.keyStore.problem).toBe("Parameter Store is only half set up");
    expect(list.body.services.find((s: { name: string }) => s.name === "image-gen").state).toBe("failing");
    const put = await call("PUT", "/admin/services/image-gen/keys/OPENAI_API_KEY", { value: "sk" });
    expect(put.status).toBe(424);
    expect(await databaseKeyStore.get("image-gen", "OPENAI_API_KEY")).toBeNull();
  });
});

describe("Admin → Services: named connections (databases)", () => {
  const pg = defineService({
    name: "pg",
    title: "Postgres database",
    description: "Read-only queries",
    input: z.strictObject({}),
    connections: {
      noun: "database",
      label: "Databases",
      description: "Each database",
      valueLabel: "Connection string",
      valueDescription: "postgres://…",
      carryOverKey: "POSTGRES_URL",
      nameFor: (v) => new URL(v).pathname.slice(1) || null,
    },
    faultCodes: ["connection_failed"],
    ttlMs: 1000,
    handle: async () => ok({}),
  });
  let server: http.Server;
  let base: string;
  const resweep = vi.fn();

  beforeEach(async () => {
    setKeyStore(databaseKeyStore);
    sqlite.prepare("INSERT INTO users (id, username) VALUES ('u-admin', 'pat')").run();
    machine(1, "t1000");
    machine(2, "thenasty");
    machine(3, "joe-agents");
    const app = express();
    app.use(express.json());
    const router = express.Router();
    const requireAdmin: express.RequestHandler = (req, res, next) => {
      if (req.header("x-test-user") !== "u-admin") return res.status(403).json({ error: "Not authorized" });
      (req as unknown as { userId: string }).userId = "u-admin";
      next();
    };
    registerServicesAdminRoutes(router, requireAdmin, { ...defaultServicesRouteDeps, services: () => [pg], resweep });
    app.use("/users", router);
    server = app.listen(0);
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/users`;
  });
  afterEach(async () => {
    setKeyStore(null);
    await new Promise<void>((r) => server.close(() => r()));
  });

  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "x-test-user": "u-admin", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }
  const detail = async () => (await call("GET", "/admin/services/pg")).body.service;

  it("isn't set up until it has a database; connection strings never come back", async () => {
    expect((await detail()).state).toBe("not_set_up");
    expect((await detail()).missing).toContain("Databases");
    const added = await call("POST", "/admin/services/pg/connections", { name: "P328", note: " production,  the live data ", value: "postgres://u:SECRET@h/p328" });
    expect(added.status).toBe(200);
    const d = await detail();
    expect(d.state).toBe("ready");
    expect(d.connections).toMatchObject({ noun: "database", label: "Databases", valueLabel: "Connection string" });
    expect(d.connections.items).toEqual([
      expect.objectContaining({ name: "P328", note: "production, the live data", isSet: true, machineIds: [], state: "unused" }),
    ]);
    const everything = (await call("GET", "/admin/services")).text + JSON.stringify(d);
    expect(everything).not.toContain("SECRET");
  });

  it("refuses bad or clashing names (any letter case) and overlong notes", async () => {
    await call("POST", "/admin/services/pg/connections", { name: "P328", value: "postgres://a" });
    for (const name of ["p328", "has space", "-dash", "x".repeat(41), ""]) {
      expect((await call("POST", "/admin/services/pg/connections", { name, value: "postgres://b" })).status).toBe(400);
    }
    expect((await call("POST", "/admin/services/pg/connections", { name: "T328", note: "n".repeat(201), value: "postgres://b" })).status).toBe(400);
    expect((await listConnections("pg")).map((c) => c.name)).toEqual(["P328"]);
  });

  it("ticks per machine; renaming and replacing keep the ticks; removing takes it off everywhere and deletes it", async () => {
    const id = (await call("POST", "/admin/services/pg/connections", { name: "p328", value: "postgres://old" })).body.id;
    await call("POST", "/admin/services/pg/connections", { name: "T328", value: "postgres://t" });
    await setEnabled("pg", "1", true, null);
    expect((await call("PUT", `/admin/services/pg/connections/${id}/machines/1`, { on: true })).body.changed).toBe(true);
    expect((await connectionsForMachine("pg", "1")).map((c) => c.name)).toEqual(["p328"]);
    expect((await connectionsForMachine("pg", "2")).map((c) => c.name)).toEqual([]);
    expect((await call("PATCH", `/admin/services/pg/connections/${id}`, { name: "P328", note: "production", value: "postgres://new" })).status).toBe(200);
    expect(await databaseKeyStore.get("pg", keyNameFor(id))).toBe("postgres://new");
    expect((await connectionsForMachine("pg", "1")).map((c) => [c.name, c.note])).toEqual([["P328", "production"]]);
    expect((await call("DELETE", `/admin/services/pg/connections/${id}`)).status).toBe(200);
    expect(await connectionsForMachine("pg", "1")).toEqual([]);
    expect(await databaseKeyStore.get("pg", keyNameFor(id))).toBeNull();
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_named_connection_grants").get() as { n: number }).n).toBe(0);
    expect((await call("PUT", `/admin/services/pg/connections/${id}/machines/1`, { on: true })).status).toBe(404);
  });

  it("a machine switched on starts with nothing ticked, unless there's only one database", async () => {
    await call("POST", "/admin/services/pg/connections", { name: "P328", value: "postgres://p" });
    await call("PUT", "/admin/services/pg/machines/1", { enabled: true });
    expect((await connectionsForMachine("pg", "1")).map((c) => c.name)).toEqual(["P328"]);
    await call("POST", "/admin/services/pg/connections", { name: "T328", value: "postgres://t" });
    await call("PUT", "/admin/services/pg/machines/2", { enabled: true });
    expect(await connectionsForMachine("pg", "2")).toEqual([]);
    // Switched off, a machine loses its ticks: back on, it starts from nothing again.
    const t = (await listConnections("pg")).find((c) => c.name === "T328")!.id;
    await call("PUT", `/admin/services/pg/connections/${t}/machines/1`, { on: true });
    await call("PUT", "/admin/services/pg/machines/1", { enabled: false });
    expect(await connectionsForMachine("pg", "1")).toEqual([]);
    await call("PUT", "/admin/services/pg/machines/1", { enabled: true });
    expect(await connectionsForMachine("pg", "1")).toEqual([]);
  });

  it("shows each database's own state, and names the failing one on the service", async () => {
    const p = (await call("POST", "/admin/services/pg/connections", { name: "P328", value: "postgres://p" })).body.id;
    const t = (await call("POST", "/admin/services/pg/connections", { name: "T328", value: "postgres://t" })).body.id;
    await recordUsage({ service: "pg", machineId: "1", hostId: 1, ok: false, code: "connection_failed", fault: true, connectionId: t });
    await recordUsage({ service: "pg", machineId: "1", hostId: 1, ok: true, code: null, fault: false, connectionId: p });
    const d = await detail();
    expect(d.state).toBe("failing");
    expect(d.failingConnections).toEqual(["T328"]);
    expect(d.connections.items.map((c: { name: string; state: string }) => [c.name, c.state])).toEqual([
      ["P328", "working"],
      ["T328", "failing"],
    ]);
    expect(d.connections.items[1].lastFault).toMatchObject({ code: "connection_failed" });
    const listed = (await call("GET", "/admin/services")).body.services[0];
    expect(listed).toMatchObject({ state: "failing", failingConnections: ["T328"] });
  });

  it("carries the old single key over: named after its database, ticked where the service was on, the old key gone", async () => {
    await databaseKeyStore.set("pg", "POSTGRES_URL", "postgres://j328:pw@jv:5328/p328?sslmode=require", null);
    await setEnabled("pg", "1", true, null);
    await setEnabled("pg", "3", true, null);
    // Asked for at once (requests while the start-up one runs): one carry-over, one database.
    await Promise.all([carryOverSingleKey(databaseKeyStore, pg), carryOverSingleKey(databaseKeyStore, pg)]);
    const [c, ...more] = await listConnections("pg");
    expect(more).toEqual([]);
    expect(c.name).toBe("p328");
    expect(await databaseKeyStore.get("pg", keyNameFor(c.id))).toBe("postgres://j328:pw@jv:5328/p328?sslmode=require");
    expect((await connectionsForMachine("pg", "1")).map((x) => x.name)).toEqual(["p328"]);
    expect((await connectionsForMachine("pg", "3")).map((x) => x.name)).toEqual(["p328"]);
    expect(await connectionsForMachine("pg", "2")).toEqual([]);
    // The old key stays until a later start finds the database already there.
    expect(await databaseKeyStore.get("pg", "POSTGRES_URL")).not.toBeNull();
    await carryOverSingleKey(databaseKeyStore, pg);
    expect(await databaseKeyStore.get("pg", "POSTGRES_URL")).toBeNull();
    expect(await listConnections("pg")).toHaveLength(1);
  });

  it("a removal the key store refuses leaves the database listed, to retry", async () => {
    const id = (await call("POST", "/admin/services/pg/connections", { name: "P328", value: "postgres://p" })).body.id;
    const refusing = { ...databaseKeyStore, remove: async () => { throw new Error("AccessDenied"); } };
    await expect(removeConnection(refusing, "pg", id)).rejects.toThrow("AccessDenied");
    expect((await listConnections("pg")).map((c) => c.name)).toEqual(["P328"]);
  });

  it("ticks only hosts the service is on for; a removed database's old failure doesn't keep the service failing", async () => {
    const t = (await call("POST", "/admin/services/pg/connections", { name: "T328", value: "postgres://t" })).body.id;
    expect((await call("PUT", `/admin/services/pg/connections/${t}/machines/2`, { on: true })).status).toBe(409);
    await recordUsage({ service: "pg", machineId: "1", hostId: 1, ok: false, code: "connection_failed", fault: true, connectionId: t });
    expect((await detail()).failingConnections).toEqual(["T328"]);
    await call("DELETE", `/admin/services/pg/connections/${t}`);
    await call("POST", "/admin/services/pg/connections", { name: "P328", value: "postgres://p" });
    expect((await detail()).state).toBe("ready");
  });
});

