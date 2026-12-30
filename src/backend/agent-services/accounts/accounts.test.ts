/**
 * Connected accounts, end to end through the real routes, the real stores
 * (in-memory SQLite, real FieldCrypto) and Zoho's real description, against
 * a stand-in Zoho: an admin sets up the app and people's levels, a person
 * connects through the approval page and comes back, agents use the
 * connection, and every way of cutting it off cancels the token at "Zoho".
 * Only the system key, the save trigger, sign-in and the service list are
 * stubbed.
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
vi.mock("../../branding/branding-config-loader.js", () => ({
  loadBrandingConfig: async () => ({ appName: "Takoyaki" }),
}));
// "Confirm it's you" is tested where it lives; here it only has to be in the way.
const recentAuth = vi.fn((_req: unknown, _res: unknown, next: () => void) => next());
vi.mock("../../utils/recent-auth.js", () => ({
  requireRecentAuth: (req: unknown, res: unknown, next: () => void) => recentAuth(req, res, next),
}));

const mailService = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../registry.js", () => ({
  get AGENT_SERVICES() {
    return mailService.current ? [mailService.current] : [];
  },
}));

import { systemLogger } from "../../utils/logger.js";
import { defineService, ok } from "../engine/types.js";
import { databaseKeyStore, setKeyStore } from "../admin/key-store.js";
import type { FetchLike } from "./providers.js";
import { registerAccountRoutes } from "./routes.js";
import {
  ATTEMPT_TTL_MS,
  __resetAccounts,
  backgroundCancels,
  cancelForUser,
  openAccount,
  setAccountsDeps,
  sweep,
} from "./connections.js";
import { accountView } from "./status.js";

const mail = defineService({
  name: "zoho-mail",
  title: "Zoho Mail",
  description: "Read and send mail",
  input: z.strictObject({}),
  account: {
    provider: "zoho",
    levels: [
      { value: "read", label: "Read", scopes: ["ZohoMail.messages.READ"] },
      { value: "drafts", label: "Drafts", scopes: ["ZohoMail.messages.READ", "ZohoMail.messages.CREATE"] },
      { value: "send", label: "Send", scopes: ["ZohoMail.messages.READ", "ZohoMail.messages.CREATE"] },
    ],
  },
  ttlMs: 1000,
  handle: async () => ok({}),
});
mailService.current = mail;

const DDL = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
  CREATE TABLE ssh_data (
    id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, ip TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL DEFAULT '', machine_id INTEGER, key_machine_id INTEGER
  );
  CREATE TABLE agent_service_keys (
    service TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (service, name)
  );
  CREATE TABLE agent_service_account_levels (
    user_id TEXT NOT NULL, service TEXT NOT NULL, level TEXT NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY (user_id, service)
  );
  CREATE TABLE agent_service_connections (
    user_id TEXT NOT NULL, service TEXT NOT NULL, provider TEXT NOT NULL, app_id TEXT NOT NULL,
    status TEXT NOT NULL, token TEXT, region TEXT NOT NULL, accounts_server TEXT NOT NULL,
    api_domain TEXT, address TEXT, account_id TEXT, scopes TEXT NOT NULL, connected_at TEXT NOT NULL,
    last_used_at TEXT, status_at TEXT NOT NULL, PRIMARY KEY (user_id, service)
  );
  CREATE TABLE agent_service_pending_revokes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, accounts_server TEXT NOT NULL,
    token TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, user_id TEXT, account_id TEXT
  );
`;

const PUBLIC = "https://tako.example.com";
const RETURN = `${PUBLIC}/users/services/connect/return`;

// ── a stand-in Zoho ─────────────────────────────────────────────────────

interface Issued {
  clientId: string;
  challenge: string;
  scopes: string[];
  server: string;
  redirect: string;
  used: boolean;
}

function standInZoho() {
  const apps = new Map<string, string>(); // client id → secret
  const codes = new Map<string, Issued>();
  const refresh = new Map<string, { scopes: string[]; server: string; clientId: string; live: boolean }>();
  const accounts = new Map<string, string>(); // access token → email
  const calls: string[] = [];
  let down = false;
  let n = 0;
  /** What the cancel address answers: Zoho's documented yes, or something else. */
  let revokeAnswer: "success" | "html" | "failure" | "lying" = "success";
  let apiDomain = "https://www.zohoapis.eu";
  /** Runs while a renewal is in flight (to cut someone off mid-renewal). */
  let duringRenew: (() => Promise<void>) | null = null;

  const json = (status: number, body: unknown) => ({ status, ok: status < 400, text: async () => JSON.stringify(body) });

  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url.split("?")[0]}`);
    if (down) throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TypeError" });
    const u = new URL(url);
    const server = u.origin;
    if (u.pathname === "/oauth/v2/token") {
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ""));
      if (apps.get(form.client_id) !== form.client_secret) return json(200, { error: "invalid_client" });
      if (form.grant_type === "authorization_code") {
        const c = codes.get(form.code);
        if (!c || c.used || c.server !== server || c.clientId !== form.client_id || c.redirect !== form.redirect_uri) {
          return json(200, { error: "invalid_code" });
        }
        const challenge = crypto.createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
        if (challenge !== c.challenge) return json(200, { error: "invalid_code_verifier" });
        c.used = true;
        const rt = `rt-${++n}`;
        refresh.set(rt, { scopes: c.scopes, server, clientId: c.clientId, live: true });
        const at = `at-${++n}`;
        accounts.set(at, "alice@example.eu");
        return json(200, { access_token: at, refresh_token: rt, api_domain: apiDomain, expires_in: 3600 });
      }
      if (form.grant_type === "refresh_token") {
        const r = refresh.get(form.refresh_token);
        if (!r || !r.live || r.server !== server) return json(200, { error: "invalid_code" });
        if (duringRenew) {
          const hook = duringRenew;
          duringRenew = null;
          await hook();
        }
        const at = `at-${++n}`;
        accounts.set(at, "alice@example.eu");
        return json(200, { access_token: at, api_domain: "https://www.zohoapis.eu", expires_in: 3600 });
      }
    }
    if (u.pathname === "/oauth/v2/token/revoke") {
      if (revokeAnswer === "html") return { status: 200, ok: true, text: async () => "<html>Sign in</html>" };
      if (revokeAnswer === "failure") return json(200, { status: "failure" });
      // Says yes, cancels nothing.
      if (revokeAnswer === "lying") return json(200, { status: "success" });
      const r = refresh.get(u.searchParams.get("token") ?? "");
      if (r) r.live = false;
      return json(200, { status: "success" });
    }
    if (u.pathname === "/oauth/user/info") {
      const email = accounts.get((init.headers?.Authorization ?? "").replace("Zoho-oauthtoken ", ""));
      return email ? json(200, { Email: email, ZUID: 123 }) : json(401, { error: "invalid_token" });
    }
    return json(404, {});
  };

  /** The person approves on Zoho's page: where Zoho sends them back. */
  function approve(authorizeUrl: string, region = { location: "eu", server: "https://accounts.zoho.eu" }) {
    const u = new URL(authorizeUrl);
    expect(u.origin + u.pathname).toBe("https://accounts.zoho.com/oauth/v2/auth");
    const p = u.searchParams;
    const code = `code-${++n}`;
    codes.set(code, {
      clientId: p.get("client_id")!,
      challenge: p.get("code_challenge")!,
      scopes: p.get("scope")!.split(","),
      server: region.server,
      redirect: p.get("redirect_uri")!,
      used: false,
    });
    const back = new URLSearchParams({
      code,
      state: p.get("state")!,
      location: region.location,
      "accounts-server": region.server,
    });
    return `${p.get("redirect_uri")}?${back}`;
  }

  return {
    fetch,
    approve,
    apps,
    refresh,
    calls,
    setDown: (d: boolean) => (down = d),
    setRevokeAnswer: (a: "success" | "html" | "failure" | "lying") => (revokeAnswer = a),
    setApiDomain: (d: string) => (apiDomain = d),
    onNextRenew: (fn: () => Promise<void>) => (duringRenew = fn),
    live: () => [...refresh.values()].filter((r) => r.live),
  };
}

// ── the app ─────────────────────────────────────────────────────────────

let zoho: ReturnType<typeof standInZoho>;
let server: http.Server;
let base: string;
let now: number;

beforeEach(async () => {
  sqlite = new Database(":memory:");
  sqlite.exec(DDL);
  drizzleInstance = drizzle(sqlite);
  for (const [id, name] of [["u-admin", "admin"], ["u-alice", "alice"], ["u-bob", "bob"]]) {
    sqlite.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run(id, name);
  }
  setKeyStore(databaseKeyStore);
  __resetAccounts();
  zoho = standInZoho();
  now = Date.parse("2026-11-27T12:00:00Z");
  setAccountsDeps({ fetch: zoho.fetch, now: () => now, publicUrl: () => PUBLIC });
  recentAuth.mockClear();
  vi.mocked(systemLogger.info).mockClear();
  vi.mocked(systemLogger.warn).mockClear();

  const app = express();
  app.use(express.json());
  const authenticate: express.RequestHandler = (req, res, next) => {
    const user = req.get("x-user");
    if (!user) return void res.status(401).json({ error: "Missing authentication token" });
    Object.assign(req, { userId: user, sessionId: req.get("x-session") ?? `s-${user}` });
    next();
  };
  const requireAdmin: express.RequestHandler = (req, res, next) =>
    req.get("x-user") === "u-admin" ? authenticate(req, res, next) : void res.status(403).json({ error: "admin only" });
  const router = express.Router();
  registerAccountRoutes(router, authenticate, requireAdmin);
  app.use("/users", router);
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  setKeyStore(null);
});

async function call(method: string, path: string, body?: unknown, as = "u-admin", session?: string) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-Host": "tako.example.com",
      ...(as ? { "x-user": as } : {}),
      ...(session ? { "x-session": session } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json as Record<string, any>, location: res.headers.get("location") };
}

/** Follow Zoho's redirect back to the app, as the browser would. */
async function comeBack(returnUrl: string, as: string | null, session?: string) {
  const u = new URL(returnUrl);
  expect(u.origin + u.pathname).toBe(RETURN);
  return call("GET", `${u.pathname}${u.search}`, undefined, as ?? "", session);
}

const setUpApp = async (id = "1000.APP", secret = "app-secret") => {
  zoho.apps.set(id, secret);
  expect((await call("PUT", "/users/admin/services/providers/zoho/keys/CLIENT_ID", { value: id })).status).toBe(200);
  expect((await call("PUT", "/users/admin/services/providers/zoho/keys/CLIENT_SECRET", { value: secret })).status).toBe(200);
};
const setLevelFor = async (userId: string, level: string) =>
  expect((await call("PUT", `/users/admin/services/zoho-mail/people/${userId}/level`, { level })).status).toBe(200);
const connect = async (as = "u-alice") => {
  const r = await call("POST", "/users/me/services/zoho-mail/connect", undefined, as);
  expect(r.status).toBe(200);
  return r.body.url as string;
};
const alice = { id: "u-alice", username: "alice" };
const myServices = async (as = "u-alice") => (await call("GET", "/users/me/services", undefined, as)).body.services;
const open = () => openAccount(alice, mail);

describe("connecting", () => {
  it("a person given a level connects once, at exactly that level, in their own region", async () => {
    await setUpApp();
    expect(await myServices()).toEqual([]);
    await setLevelFor("u-alice", "read");
    expect(await myServices()).toEqual([
      expect.objectContaining({ service: "zoho-mail", level: "read", levelLabel: "Read", ready: true, state: "not_connected" }),
    ]);

    const url = await connect();
    expect(recentAuth).toHaveBeenCalled();
    const p = new URL(url).searchParams;
    expect(p.get("scope")).toBe("ZohoMail.messages.READ,AaaServer.profile.READ");
    expect(p.get("redirect_uri")).toBe(RETURN);
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("access_type")).toBe("offline");

    const back = await comeBack(zoho.approve(url), "u-alice");
    expect(back.status).toBe(303);
    // The code leaves the address straight away.
    expect(back.location).toBe("/users/services/connect/done?result=connected&service=zoho-mail");
    const done = await call("GET", back.location!, undefined, "");
    expect(done.body).toContain("Zoho Mail connected");
    expect(done.body).toContain("You can close this tab and carry on in Takoyaki.");
    // It tells the app's own tab, which refreshes its Services list, and closes itself.
    expect(done.body).toContain('new BroadcastChannel("takoyaki-services").postMessage({ type: "services-changed", result: "connected" })');
    expect(done.body).toContain("window.close()");

    expect(await myServices()).toEqual([
      expect.objectContaining({ state: "connected", address: "alice@example.eu" }),
    ]);
    // The code went to the region's own server, never anywhere else.
    expect(zoho.calls).toContain("POST https://accounts.zoho.eu/oauth/v2/token");

    const opened = await open();
    if (opened.ok !== true) throw new Error(opened.message);
    expect(opened.account).toMatchObject({ level: "read", allowedLevel: "read", region: "eu", address: "alice@example.eu" });
    expect(opened.account.require("read")).toBeNull();
    expect(opened.account.require("drafts")).toMatchObject({ ok: false, code: "not_allowed" });
  });

  it("nothing kept or logged holds the code, the tokens or the app secret", async () => {
    await setUpApp("1000.APP", "very-secret-value");
    await setLevelFor("u-alice", "send");
    const back = await comeBack(zoho.approve(await connect()), "u-alice");
    expect(back.location).not.toMatch(/code=/);
    const logged = JSON.stringify([
      ...vi.mocked(systemLogger.info).mock.calls,
      ...vi.mocked(systemLogger.warn).mock.calls,
    ]);
    expect(logged).not.toMatch(/code-\d|rt-\d|at-\d|very-secret-value/);
    const stored = JSON.stringify(sqlite.prepare("SELECT * FROM agent_service_connections").all());
    expect(stored).not.toMatch(/rt-\d/);
    // Neither the admin's view nor the person's list carries a token.
    const view = JSON.stringify(await accountView(mail, { keyStore: databaseKeyStore, enabledMachines: async () => new Set() }));
    expect(view).not.toMatch(/rt-\d|at-\d|very-secret|1000\.APP/);
    expect(JSON.stringify(await myServices())).not.toMatch(/rt-\d|at-\d/);
  });

  it("an approval arriving in someone else's sign-in is never attached to them", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await setLevelFor("u-bob", "read");
    // Bob starts a connect and gets Alice to approve it with her Zoho account.
    const lured = zoho.approve(await connect("u-bob"));
    const asAlice = await comeBack(lured, "u-alice");
    expect(asAlice.location).toContain("result=wrong_person");
    expect(await myServices("u-alice")).toEqual([expect.objectContaining({ state: "not_connected" })]);
    expect(await myServices("u-bob")).toEqual([expect.objectContaining({ state: "not_connected" })]);
    // The marker is used up: Bob can't replay it either.
    expect((await comeBack(lured, "u-bob")).location).toContain("result=expired");
  });

  it("the same person in another sign-in, or signed out, isn't enough", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    const otherSession = await comeBack(zoho.approve(await connect()), "u-alice", "s-other");
    expect(otherSession.location).toContain("result=wrong_person");
    const signedOut = await comeBack(zoho.approve(await connect()), null);
    expect(signedOut.location).toContain("result=signed_out");
    expect(zoho.live()).toHaveLength(0);
  });

  it("a marker expires, and can't be used twice", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    const late = zoho.approve(await connect());
    now += ATTEMPT_TTL_MS + 1;
    expect((await comeBack(late, "u-alice")).location).toContain("result=expired");

    const once = zoho.approve(await connect());
    expect((await comeBack(once, "u-alice")).location).toContain("result=connected");
    expect((await comeBack(once, "u-alice")).location).toContain("result=expired");
  });

  it("a return naming a server that isn't Zoho's is refused without contacting it", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    const url = zoho.approve(await connect(), { location: "eu", server: "https://evil.example" });
    expect((await comeBack(url, "u-alice")).location).toContain("result=failed");
    expect(zoho.calls.some((c) => c.includes("evil.example"))).toBe(false);
  });

  it("works in every Zoho region", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    for (const [location, server] of [
      ["us", "https://accounts.zoho.com"],
      ["in", "https://accounts.zoho.in"],
      ["au", "https://accounts.zoho.com.au"],
      ["jp", "https://accounts.zoho.jp"],
      ["ca", "https://accounts.zohocloud.ca"],
      ["sa", "https://accounts.zoho.sa"],
      ["uk", "https://accounts.zoho.uk"],
    ]) {
      const back = await comeBack(zoho.approve(await connect(), { location, server }), "u-alice");
      expect(back.location).toContain("result=connected");
      const opened = await open();
      expect(opened.ok === true && opened.account.region).toBe(location);
    }
    // Each reconnect cancelled the one before.
    expect(zoho.live()).toHaveLength(1);
  });

  it("declining on Zoho's page connects nothing", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    const state = new URL(await connect()).searchParams.get("state")!;
    const back = await call("GET", `/users/services/connect/return?error=access_denied&state=${state}`, undefined, "u-alice");
    expect(back.location).toContain("result=declined");
  });

  it("people without a level, or before the app is set up, can't start", async () => {
    await setLevelFor("u-alice", "read");
    let r = await call("POST", "/users/me/services/zoho-mail/connect", undefined, "u-alice");
    expect(r).toMatchObject({ status: 403, body: { code: "NOT_SET_UP" } });
    expect(await myServices()).toEqual([expect.objectContaining({ ready: false })]);
    await setUpApp();
    r = await call("POST", "/users/me/services/zoho-mail/connect", undefined, "u-bob");
    expect(r).toMatchObject({ status: 403, body: { code: "NOT_ALLOWED" } });
  });

  it("must start from the instance's own address", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    const res = await fetch(`${base}/users/me/services/zoho-mail/connect`, {
      method: "POST",
      headers: { "x-user": "u-alice", "X-Forwarded-Host": "other.example.com" },
    });
    expect(res.status).toBe(409);
  });
});

describe("the token always matches the level", () => {
  async function connectedAt(level: string) {
    await setUpApp();
    await setLevelFor("u-alice", level);
    expect((await comeBack(zoho.approve(await connect()), "u-alice")).location).toContain("result=connected");
  }

  it("moving between levels with the same Zoho permissions changes nothing at Zoho", async () => {
    await connectedAt("send");
    await setLevelFor("u-alice", "drafts");
    expect(zoho.live()).toHaveLength(1);
    const opened = await open();
    if (opened.ok !== true) throw new Error(opened.message);
    expect(opened.account.level).toBe("drafts");
    expect(opened.account.require("drafts")).toBeNull();
    expect(opened.account.require("send")).toMatchObject({ code: "not_allowed" });
  });

  it("lowering to fewer Zoho permissions cancels the token at once; the person reconnects", async () => {
    await connectedAt("send");
    await open(); // an access token is now cached
    await setLevelFor("u-alice", "read");
    expect(zoho.live()).toHaveLength(0);
    expect(await open()).toMatchObject({ ok: false, code: "needs_reconnect" });
    expect(await myServices()).toEqual([expect.objectContaining({ state: "needs_reconnect" })]);

    // Reconnecting asks only for what read needs.
    const url = await connect();
    expect(new URL(url).searchParams.get("scope")).toBe("ZohoMail.messages.READ,AaaServer.profile.READ");
    await comeBack(zoho.approve(url), "u-alice");
    expect(await open()).toMatchObject({ ok: true, account: { level: "read" } });
  });

  it("raising keeps the connection working at the old level until they reconnect for more", async () => {
    await connectedAt("read");
    await setLevelFor("u-alice", "send");
    expect(await myServices()).toEqual([expect.objectContaining({ state: "reconnect_for_more" })]);
    const opened = await open();
    if (opened.ok !== true) throw new Error(opened.message);
    expect(opened.account).toMatchObject({ level: "read", allowedLevel: "send" });
    expect(opened.account.require("send")).toMatchObject({ code: "needs_reconnect" });

    await comeBack(zoho.approve(await connect()), "u-alice");
    const after = await open();
    expect(after.ok === true && after.account.require("send")).toBeNull();
    expect(zoho.live()).toHaveLength(1);
  });

  it("not allowed cancels the token and offers nothing", async () => {
    await connectedAt("read");
    await setLevelFor("u-alice", "none");
    expect(zoho.live()).toHaveLength(0);
    expect(await myServices()).toEqual([]);
    expect(await open()).toMatchObject({ ok: false, code: "not_allowed" });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_connections").get()).toEqual({ n: 0 });
  });

  it("the person's own disconnect cancels the token", async () => {
    await connectedAt("read");
    expect((await call("DELETE", "/users/me/services/zoho-mail/connection", undefined, "u-alice")).body).toEqual({
      ok: true,
      removed: true,
    });
    expect(zoho.live()).toHaveLength(0);
    expect(await open()).toMatchObject({ ok: false, code: "not_connected" });
  });

  it("a token cancelled at Zoho shows as disconnected the next time it's used", async () => {
    await connectedAt("read");
    for (const r of zoho.refresh.values()) r.live = false;
    // The service's call to Zoho is refused, and it says so.
    const inUse = await open();
    if (inUse.ok !== true) throw new Error(inUse.message);
    inUse.account.rejected();
    expect(await open()).toMatchObject({ ok: false, code: "not_connected", message: expect.stringMatching(/cancelled at Zoho/) });
    expect(await myServices()).toEqual([expect.objectContaining({ state: "revoked" })]);
  });

  it("access is reused while fresh and renewed near expiry", async () => {
    await connectedAt("read");
    const first = await open();
    const second = await open();
    expect(first.ok && second.ok && first.account.accessToken === second.account.accessToken).toBe(true);
    now += 56 * 60 * 1000;
    const renewed = await open();
    expect(renewed.ok === true && first.ok === true && renewed.account.accessToken !== first.account.accessToken).toBe(true);
  });

  it("Zoho being down is the service's trouble, and keeps the connection", async () => {
    await connectedAt("read");
    now += 2 * 60 * 60 * 1000;
    zoho.setDown(true);
    expect(await open()).toMatchObject({ ok: false, code: "account_unavailable" });
    zoho.setDown(false);
    expect(await open()).toMatchObject({ ok: true });
  });
});

describe("cutting everyone off", () => {
  it("a different app ID warns first, then cancels every connection and asks everyone to reconnect", async () => {
    await setUpApp("1000.OLD");
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");

    const warned = await call("PUT", "/users/admin/services/providers/zoho/keys/CLIENT_ID", { value: "1000.NEW" });
    expect(warned).toMatchObject({ status: 409, body: { code: "DISCONNECTS", count: 1 } });
    expect(zoho.live()).toHaveLength(1);

    const confirmed = await call("PUT", "/users/admin/services/providers/zoho/keys/CLIENT_ID", { value: "1000.NEW", confirm: true });
    expect(confirmed.body).toEqual({ ok: true, disconnected: 1 });
    await backgroundCancels();
    expect(zoho.live()).toHaveLength(0);
    expect(await myServices()).toEqual([expect.objectContaining({ state: "needs_reconnect" })]);
  });

  it("a new secret for the same app keeps every connection", async () => {
    await setUpApp("1000.APP", "old-secret");
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    zoho.apps.set("1000.APP", "new-secret");
    expect((await call("PUT", "/users/admin/services/providers/zoho/keys/CLIENT_SECRET", { value: "new-secret" })).body).toEqual({
      ok: true,
      disconnected: 0,
    });
    now += 2 * 60 * 60 * 1000;
    expect(await open()).toMatchObject({ ok: true });
  });

  it("removing the app's details warns, then cancels everyone at Zoho", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    const warned = await call("DELETE", "/users/admin/services/providers/zoho/keys/CLIENT_SECRET");
    expect(warned).toMatchObject({ status: 409, body: { code: "DISCONNECTS", count: 1 } });
    expect(zoho.live()).toHaveLength(1);
    const removed = await call("DELETE", "/users/admin/services/providers/zoho/keys/CLIENT_SECRET?confirm=true");
    expect(removed.body).toEqual({ ok: true, removed: true, disconnected: 1 });
    await backgroundCancels();
    expect(zoho.live()).toHaveLength(0);
    await call("PUT", "/users/admin/services/providers/zoho/keys/CLIENT_SECRET", { value: "app-secret" });
    expect(await myServices()).toEqual([expect.objectContaining({ state: "needs_reconnect" })]);
  });

  it("a deleted person's connections are cancelled; a cancel Zoho didn't answer is retried", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    zoho.setDown(true);
    await cancelForUser("u-alice");
    await backgroundCancels();
    expect(zoho.live()).toHaveLength(1);
    // Unusable at once, whatever Zoho says.
    expect(await open()).toMatchObject({ ok: false, code: "not_allowed" });
    const view = await accountView(mail, { keyStore: databaseKeyStore, enabledMachines: async () => new Set() });
    expect(view?.provider.pendingCancels).toBe(1);
    zoho.setDown(false);
    await sweep();
    expect(zoho.live()).toHaveLength(0);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 0 });
  });

  it("the sweep cancels connections of people deleted some other way", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    sqlite.prepare("DELETE FROM users WHERE id = 'u-alice'").run();
    await sweep();
    expect(zoho.live()).toHaveLength(0);
  });
});

describe("Admin → Services status", () => {
  it("lists the people an agent could act for, with level and connection, never values", async () => {
    sqlite
      .prepare("INSERT INTO ssh_data (id, user_id, machine_id, key_machine_id) VALUES (1, 'u-bob', 5, 5), (2, 'u-admin', 9, 9)")
      .run();
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    const view = await accountView(mail, { keyStore: databaseKeyStore, enabledMachines: async () => new Set(["5"]) });
    expect(view?.provider).toMatchObject({
      title: "Zoho",
      returnAddress: RETURN,
      keys: [expect.objectContaining({ name: "CLIENT_ID", isSet: true }), expect.objectContaining({ name: "CLIENT_SECRET", isSet: true })],
    });
    expect(view?.people).toEqual([
      expect.objectContaining({ username: "alice", level: "read", state: "connected", address: "alice@example.eu", region: "eu" }),
      expect.objectContaining({ username: "bob", level: "none", state: "not_connected" }),
    ]);
  });

  it("refuses a level the service doesn't have", async () => {
    const r = await call("PUT", "/users/admin/services/zoho-mail/people/u-alice/level", { level: "admin" });
    expect(r.status).toBe(400);
    expect((await call("PUT", "/users/admin/services/zoho-mail/people/u-alice/level", { level: "read" }, "u-alice")).status).toBe(403);
  });
});

describe("races and doubtful answers", () => {
  it("a lowering while the person is approving voids the connect, and cancels what Zoho issued", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "send");
    const url = await connect();
    await setLevelFor("u-alice", "read");
    // The attempt was started at send: it's gone.
    expect((await comeBack(zoho.approve(url), "u-alice")).location).toContain("result=expired");
    expect(zoho.live()).toHaveLength(0);
  });

  it("a cut-off landing during the code exchange still leaves no live token", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "send");
    const url = zoho.approve(await connect());
    // The admin's change lands while the exchange is in flight.
    const real = zoho.fetch;
    setAccountsDeps({
      fetch: async (u, init) => {
        const r = await real(u, init);
        if (u.endsWith("/oauth/v2/token") && (init.body ?? "").includes("authorization_code")) {
          sqlite.prepare("DELETE FROM agent_service_account_levels").run();
        }
        return r;
      },
    });
    expect((await comeBack(url, "u-alice")).location).toContain("result=not_allowed");
    expect(zoho.live()).toHaveLength(0);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_connections").get()).toEqual({ n: 0 });
  });

  it("an agent doesn't get access when its person is cut off mid-renewal", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "send");
    await comeBack(zoho.approve(await connect()), "u-alice");
    now += 2 * 60 * 60 * 1000; // cached access has expired
    zoho.onNextRenew(() => setLevelFor("u-alice", "read"));
    expect(await open()).toMatchObject({ ok: false, code: "needs_reconnect" });
  });

  it("a cancel Zoho doesn't explicitly confirm is kept and retried", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    for (const answer of ["html", "failure"] as const) {
      zoho.setRevokeAnswer(answer);
      await sweep();
    }
    zoho.setRevokeAnswer("html");
    await call("DELETE", "/users/me/services/zoho-mail/connection", undefined, "u-alice");
    expect(zoho.live()).toHaveLength(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 1 });
    zoho.setRevokeAnswer("success");
    await sweep();
    expect(zoho.live()).toHaveLength(0);
  });

  it("a cancel Zoho says yes to but that still renews is kept and retried", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    zoho.setRevokeAnswer("lying");
    await call("DELETE", "/users/me/services/zoho-mail/connection", undefined, "u-alice");
    expect(zoho.live()).toHaveLength(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 1 });
    zoho.setRevokeAnswer("success");
    await sweep();
    expect(zoho.live()).toHaveLength(0);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 0 });
  });

  it("the token is queued for cancelling before the connection is dropped", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    // Zoho hangs; at the moment it's asked, the queue already holds the token.
    let queuedWhenAsked = -1;
    const real = zoho.fetch;
    setAccountsDeps({
      fetch: async (u, init) => {
        if (u.includes("/revoke")) {
          queuedWhenAsked = (sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get() as { n: number }).n;
        }
        return real(u, init);
      },
    });
    await setLevelFor("u-alice", "none");
    expect(queuedWhenAsked).toBe(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 0 });
  });

  it("a connection left on an old app ID (changed outside Admin → Services) is cancelled when next used", async () => {
    await setUpApp("1000.OLD");
    await setLevelFor("u-alice", "read");
    await comeBack(zoho.approve(await connect()), "u-alice");
    zoho.apps.set("1000.NEW", "app-secret");
    await databaseKeyStore.set("provider-zoho", "CLIENT_ID", "1000.NEW", null);
    expect(await open()).toMatchObject({ ok: false, code: "needs_reconnect" });
    expect(zoho.live()).toHaveLength(0);
  });

  it("an API address that isn't Zoho's is never handed to services", async () => {
    await setUpApp();
    await setLevelFor("u-alice", "read");
    zoho.setApiDomain("https://evil.example");
    await comeBack(zoho.approve(await connect()), "u-alice");
    const opened = await open();
    expect(opened.ok === true && opened.account.apiDomain).toBeNull();
  });
});

// ── Google, the second provider ─────────────────────────────────────────

const G_READ = "https://www.googleapis.com/auth/gmail.readonly";
const G_MODIFY = "https://www.googleapis.com/auth/gmail.modify";
const G_EMAIL = "https://www.googleapis.com/auth/userinfo.email";

const gmail = defineService({
  name: "gmail",
  title: "Gmail",
  description: "Read and send mail",
  input: z.strictObject({}),
  account: {
    provider: "google",
    levels: [
      { value: "read", label: "Read", scopes: [G_READ] },
      { value: "organize", label: "Organize", scopes: [G_READ, G_MODIFY] },
    ],
  },
  ttlMs: 1000,
  handle: async () => ok({}),
});

/** A stand-in Google: one sign-in server, granular approval, an empty 200 for a cancel. */
function standInGoogle() {
  const apps = new Map<string, string>();
  const codes = new Map<string, { clientId: string; challenge: string; scopes: string[]; redirect: string; used: boolean }>();
  const refresh = new Map<string, { scopes: string[]; live: boolean }>();
  const access = new Map<string, string>();
  const calls: Array<{ method: string; url: string; body?: string }> = [];
  let n = 0;
  let down = false;
  const json = (status: number, body: unknown) => ({ status, ok: status < 400, text: async () => JSON.stringify(body) });
  const fetch: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body });
    const u = new URL(url);
    if (u.origin !== "https://oauth2.googleapis.com" && u.origin !== "https://openidconnect.googleapis.com") return json(404, {});
    if (u.pathname === "/token") {
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ""));
      if (apps.get(form.client_id) !== form.client_secret) return json(401, { error: "invalid_client" });
      if (form.grant_type === "authorization_code") {
        const c = codes.get(form.code);
        if (!c || c.used || c.redirect !== form.redirect_uri) return json(400, { error: "invalid_grant" });
        if (crypto.createHash("sha256").update(form.code_verifier ?? "").digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant" });
        c.used = true;
        const rt = `1//rt-${++n}`;
        const at = `ya29.at-${++n}`;
        refresh.set(rt, { scopes: c.scopes, live: true });
        access.set(at, "alice@gmail.com");
        return json(200, { access_token: at, refresh_token: rt, expires_in: 3599, scope: c.scopes.join(" "), token_type: "Bearer" });
      }
      const r = refresh.get(form.refresh_token);
      if (!r || !r.live) return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
      const at = `ya29.at-${++n}`;
      access.set(at, "alice@gmail.com");
      return json(200, { access_token: at, expires_in: 3599, scope: r.scopes.join(" "), token_type: "Bearer" });
    }
    if (u.pathname === "/revoke") {
      // Google takes the token in the form body, and answers an empty 200.
      if (down) throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TypeError" });
      const token = new URLSearchParams(init.body ?? "").get("token") ?? "";
      const r = refresh.get(token);
      if (!r || !r.live) return json(400, { error: "invalid_token" });
      // Google ends the person's whole grant to the app: every token of theirs.
      for (const other of refresh.values()) other.live = false;
      return { status: 200, ok: true, text: async () => "" };
    }
    if (u.pathname === "/v1/userinfo") {
      const email = access.get((init.headers?.Authorization ?? "").replace("Bearer ", ""));
      return email ? json(200, { sub: "1098", email, email_verified: true }) : json(401, { error: "invalid_token" });
    }
    return json(404, {});
  };
  /** The person approves on Google's page, perhaps unticking some permissions. */
  function approve(authorizeUrl: string, untick: string[] = []) {
    const u = new URL(authorizeUrl);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = u.searchParams;
    const code = `4/code-${++n}`;
    codes.set(code, {
      clientId: p.get("client_id")!,
      challenge: p.get("code_challenge")!,
      // Google reports the scopes it granted, "email" under its full name.
      scopes: p.get("scope")!.split(" ").filter((s) => !untick.includes(s)),
      redirect: p.get("redirect_uri")!,
      used: false,
    });
    return `${p.get("redirect_uri")}?${new URLSearchParams({ state: p.get("state")!, code, scope: p.get("scope")!, authuser: "0", prompt: "consent" })}`;
  }
  return { fetch, approve, apps, calls, setDown: (d: boolean) => (down = d), live: () => [...refresh.values()].filter((r) => r.live) };
}

describe("Google accounts", () => {
  let google: ReturnType<typeof standInGoogle>;
  beforeEach(async () => {
    google = standInGoogle();
    mailService.current = gmail;
    setAccountsDeps({ fetch: google.fetch });
    google.apps.set("123.apps.googleusercontent.com", "GOCSPX-secret");
    expect((await call("PUT", "/users/admin/services/providers/google/keys/CLIENT_ID", { value: "123.apps.googleusercontent.com" })).status).toBe(200);
    expect((await call("PUT", "/users/admin/services/providers/google/keys/CLIENT_SECRET", { value: "GOCSPX-secret" })).status).toBe(200);
  });
  afterEach(() => {
    mailService.current = mail;
  });
  const connectGmail = async () => {
    const r = await call("POST", "/users/me/services/gmail/connect", undefined, "u-alice");
    expect(r.status).toBe(200);
    return r.body.url as string;
  };
  const openGmail = () => openAccount(alice, gmail);

  it("connects through Google's own sign-in, asking for the level's permissions and a long-lived token", async () => {
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "organize" });
    const url = await connectGmail();
    const p = new URL(url).searchParams;
    expect(p.get("scope")).toBe(`${G_READ} ${G_MODIFY} openid ${G_EMAIL}`);
    expect(p.get("access_type")).toBe("offline");
    expect(p.get("prompt")).toBe("consent");
    expect(p.get("code_challenge_method")).toBe("S256");
    const back = await comeBack(google.approve(url), "u-alice");
    expect(back.location).toBe("/users/services/connect/done?result=connected&service=gmail");
    expect(google.calls.some((c) => c.method === "POST" && c.url === "https://oauth2.googleapis.com/token")).toBe(true);
    const opened = await openGmail();
    if (opened.ok !== true) throw new Error(opened.message);
    expect(opened.account).toMatchObject({ level: "organize", address: "alice@gmail.com", apiDomain: null, accountsServer: "https://oauth2.googleapis.com" });
    expect(opened.account.accessToken).toMatch(/^ya29\./);
    expect(await myServices()).toEqual([expect.objectContaining({ state: "connected", address: "alice@gmail.com" })]);
  });

  it("a person who unticks a permission gets only the level their ticks cover", async () => {
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "organize" });
    await comeBack(google.approve(await connectGmail(), [G_MODIFY]), "u-alice");
    const opened = await openGmail();
    if (opened.ok !== true) throw new Error(opened.message);
    expect(opened.account.level).toBe("read");
    expect(opened.account.require("organize")).toMatchObject({ ok: false });
  });

  it("disconnecting cancels the token at Google, which answers with an empty yes", async () => {
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "read" });
    await comeBack(google.approve(await connectGmail()), "u-alice");
    expect(google.live()).toHaveLength(1);
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "none" });
    expect(google.live()).toHaveLength(0);
    const cancel = google.calls.find((c) => c.url.startsWith("https://oauth2.googleapis.com/revoke"))!;
    // The token goes in the body, never the address.
    expect(cancel.url).toBe("https://oauth2.googleapis.com/revoke");
    expect(new URLSearchParams(cancel.body).get("token")).toMatch(/^1\/\/rt-/);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 0 });
  });

  it("a reconnect keeps the new connection: the replaced token isn't cancelled, which would end the whole grant", async () => {
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "read" });
    await comeBack(google.approve(await connectGmail()), "u-alice");
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "organize" });
    await comeBack(google.approve(await connectGmail()), "u-alice");
    expect(google.calls.some((c) => c.url.startsWith("https://oauth2.googleapis.com/revoke"))).toBe(false);
    __resetAccounts();
    const opened = await openGmail();
    if (opened.ok !== true) throw new Error(opened.message);
    expect(opened.account.level).toBe("organize");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 0 });
  });

  it("a cancel that couldn't reach Google is dropped, not sent, once the person has connected again", async () => {
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "read" });
    await comeBack(google.approve(await connectGmail()), "u-alice");
    google.setDown(true);
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "none" });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 1 });
    google.setDown(false);
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "read" });
    await comeBack(google.approve(await connectGmail()), "u-alice");
    await sweep();
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM agent_service_pending_revokes").get()).toEqual({ n: 0 });
    __resetAccounts();
    expect((await openGmail()).ok).toBe(true);
  });

  it("a token Google already cancelled (a password change) shows as needing a reconnect", async () => {
    await call("PUT", "/users/admin/services/gmail/people/u-alice/level", { level: "read" });
    await comeBack(google.approve(await connectGmail()), "u-alice");
    for (const r of google.live()) r.live = false;
    __resetAccounts();
    const opened = await openGmail();
    expect(opened.ok).toBe(false);
    expect(await myServices()).toEqual([expect.objectContaining({ state: expect.not.stringMatching(/^connected$/) })]);
  });
});
