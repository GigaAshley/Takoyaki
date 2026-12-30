/**
 * agent-services/accounts/connections.ts — connected accounts: a person
 * approves a provider app once, and their agents act on that person's own
 * account, at the level an admin set.
 *
 *   Admin sets a level (Admin → Services)        setLevel()
 *   Person presses Connect (Preferences)         startConnect()  → provider's approval page
 *   Provider sends them back with a code         finishConnect() → connection stored
 *   Agent's request for the person               openAccount()   → ready-to-use access
 *   Person disconnects / is deleted / app moves  disconnect(), cancelForUser(), appChanged()
 *
 * The token always matches the level: a connection never carries more
 * provider permissions than the person's current level needs. Lowering to a
 * level that needs fewer cancels the token at the provider (the person
 * reconnects at the new level); raising keeps the token working at the old
 * level until they reconnect for more; "not allowed" cancels it outright.
 *
 * The return trip's checks: each connect attempt has a one-time marker
 * (state) bound to the signed-in person and their session, expires in
 * minutes, and pairs with a code verifier only the backend holds (PKCE). The
 * region server the code is exchanged at must be one the provider's
 * description lists. Codes and tokens are never logged.
 *
 * A token that can't be cancelled right away (provider unreachable) waits in
 * a queue and is retried until the provider confirms.
 */

import crypto from "node:crypto";
import { inArray } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { users } from "../../database/db/schema.js";
import { systemLogger } from "../../utils/logger.js";
import type { AccountSpec, ActingUser, ConnectedAccount, ServiceDefinition, ServiceResult } from "../engine/types.js";
import { fail } from "../engine/types.js";
import { getKeyStore, type InstanceKeyStore } from "../admin/key-store.js";
// Services never import this folder, so the registry's top-level await can't
// see it half-loaded.
import { AGENT_SERVICES } from "../registry.js";
import {
  APP_ID_KEY,
  APP_SECRET_KEY,
  getProvider,
  providerKeyService,
  type FetchLike,
  type ProviderDefinition,
} from "./providers.js";
import { exchangeCode, realFetch, renewAccess, revokeToken, type AppCredentials } from "./oauth.js";
import * as store from "./store.js";
import type { ConnectionView } from "./store.js";

export const RETURN_PATH = "/users/services/connect/return";
export const DONE_PATH = "/users/services/connect/done";
/** How long a connect attempt stays good: the approval page plus a sign-in. */
export const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 1000;
const MAX_ATTEMPTS_PER_USER = 5;
/** Renew this long before the provider's expiry. */
const RENEW_MARGIN_MS = 5 * 60 * 1000;
const NONE = "none";

export interface AccountsDeps {
  fetch: FetchLike;
  now(): number;
  keyStore(): InstanceKeyStore;
  services(): readonly ServiceDefinition[];
  /** The instance's own address (SKYNET_PUBLIC_URL), no trailing slash. */
  publicUrl(): string;
}

let deps: AccountsDeps = {
  fetch: realFetch,
  now: () => Date.now(),
  keyStore: getKeyStore,
  services: () => AGENT_SERVICES,
  publicUrl: () => (process.env.SKYNET_PUBLIC_URL ?? "").trim().replace(/\/+$/, ""),
};

/** Tests: replace any of the deps. */
export function setAccountsDeps(over: Partial<AccountsDeps>): void {
  deps = { ...deps, ...over };
}

/** Tests: forget attempts and cached access. */
export function __resetAccounts(): void {
  attempts.clear();
  accessCache.clear();
  inflight.clear();
  generations.clear();
  background = Promise.resolve();
  sweeping = false;
}

const log = (message: string, ctx: Record<string, unknown>) =>
  systemLogger.info(`connected accounts: ${message}`, { operation: "agent_service_account", ...ctx });
const warn = (message: string, ctx: Record<string, unknown>) =>
  systemLogger.warn(`connected accounts: ${message}`, { operation: "agent_service_account", ...ctx });

// ── levels ──────────────────────────────────────────────────────────────

export function accountService(name: string): (ServiceDefinition & { account: AccountSpec }) | null {
  const def = deps.services().find((s) => s.name === name);
  return def?.account ? (def as ServiceDefinition & { account: AccountSpec }) : null;
}

export const accountServices = () =>
  deps.services().filter((s): s is ServiceDefinition & { account: AccountSpec } => Boolean(s.account));

const levelIndex = (spec: AccountSpec, level: string | null) =>
  level === null ? -1 : spec.levels.findIndex((l) => l.value === level);

export const levelLabel = (spec: AccountSpec, level: string | null) =>
  spec.levels.find((l) => l.value === level)?.label ?? "Not allowed";

/** The highest level up to `allowed` that the granted permissions cover, or null. */
export function effectiveLevel(spec: AccountSpec, allowed: string | null, granted: readonly string[]): string | null {
  const have = new Set(granted);
  for (let i = levelIndex(spec, allowed); i >= 0; i--) {
    if (spec.levels[i].scopes.every((s) => have.has(s))) return spec.levels[i].value;
  }
  return null;
}

/** Permissions the connection holds beyond what `level` needs (identity ones aside). */
function surplus(spec: AccountSpec, provider: ProviderDefinition, level: string, granted: readonly string[]): string[] {
  const needed = new Set([...(spec.levels.find((l) => l.value === level)?.scopes ?? []), ...provider.identityScopes]);
  return granted.filter((s) => !needed.has(s));
}

// ── the provider app ────────────────────────────────────────────────────

async function appCredentials(provider: ProviderDefinition): Promise<AppCredentials | null> {
  const ks = deps.keyStore();
  const service = providerKeyService(provider.name);
  const [clientId, clientSecret] = await Promise.all([ks.get(service, APP_ID_KEY), ks.get(service, APP_SECRET_KEY)]);
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export const returnAddress = () => `${deps.publicUrl()}${RETURN_PATH}`;
/** The instance's own address, no trailing slash ("" when unset). */
export const publicUrl = () => deps.publicUrl();

/** How many people a new app ID would disconnect. */
export async function connectionsBoundToOtherApp(provider: string, newAppId: string): Promise<number> {
  return (await store.listConnections({ provider })).filter((c) => c.status === "connected" && c.appId !== newAppId).length;
}

/** How many people removing the provider app would disconnect. */
export async function liveConnections(provider: string): Promise<number> {
  return (await store.listConnections({ provider })).filter((c) => c.status === "connected").length;
}

/**
 * The provider app's details were removed: cut every connection off and
 * cancel its token at the provider (which needs no app secret), so nothing
 * stays live there while the app is gone.
 */
export async function appRemoved(provider: string): Promise<number> {
  const conns = (await store.listConnections({ provider })).filter((c) => c.status === "connected");
  await cutOffAll(conns, "needs_reconnect", "provider app removed");
  log("provider app removed", { provider, disconnected: conns.length });
  return conns.length;
}

/**
 * The provider app's ID changed: every connection belongs to the old app.
 * Cancel each at the provider while it still can be, and ask everyone to
 * reconnect.
 */
export async function appChanged(provider: string, newAppId: string): Promise<number> {
  const conns = (await store.listConnections({ provider })).filter((c) => c.status === "connected" && c.appId !== newAppId);
  await cutOffAll(conns, "needs_reconnect", "provider app changed");
  log("provider app changed", { provider, disconnected: conns.length });
  return conns.length;
}

// ── setting a level ─────────────────────────────────────────────────────

/** Null = not allowed. Applies the token-matches-the-level rule at once. */
export async function setLevel(userId: string, serviceName: string, level: string | null, by: string | null): Promise<void> {
  const def = accountService(serviceName);
  if (!def) throw new Error(`${serviceName} has no connected accounts`);
  if (level !== null && levelIndex(def.account, level) < 0) throw new Error(`no level ${level} for ${serviceName}`);
  const provider = getProvider(def.account.provider)!;
  await store.setLevelRow(userId, def.name, level, by, deps.now());
  // A connect already under way was started at the old level: void it.
  for (const [state, a] of attempts) if (a.userId === userId && a.service === def.name) attempts.delete(state);
  // Requests in flight re-read the level before using it.
  bumpCache(userId, def.name);

  const conn = await store.getConnection(userId, def.name);
  if (!conn) return;
  if (level === null) {
    await cancel(conn, "delete", "not allowed");
  } else if (conn.status === "connected" && surplus(def.account, provider, level, conn.scopes).length > 0) {
    await cancel(conn, "needs_reconnect", "level lowered");
  }
  log("level set", { service: def.name, userId, level: level ?? NONE, by });
}

// ── connecting ──────────────────────────────────────────────────────────

interface Attempt {
  userId: string;
  sessionId: string;
  service: string;
  level: string;
  scopes: string[];
  verifier: string;
  appId: string;
  createdAt: number;
}
const attempts = new Map<string, Attempt>();

const b64url = (b: Buffer) => b.toString("base64url");

function pruneAttempts(now: number): void {
  for (const [state, a] of attempts) if (now - a.createdAt > ATTEMPT_TTL_MS) attempts.delete(state);
}

export type StartOutcome =
  | { ok: true; url: string }
  | { ok: false; reason: "no_such_service" | "not_allowed" | "not_set_up" | "too_many"; message: string };

/** The provider's approval page for this person, at their level. */
export async function startConnect(who: { userId: string; sessionId: string }, serviceName: string): Promise<StartOutcome> {
  const def = accountService(serviceName);
  if (!def) return { ok: false, reason: "no_such_service", message: "No such service" };
  const provider = getProvider(def.account.provider)!;
  const level = await store.getLevel(who.userId, def.name);
  if (levelIndex(def.account, level) < 0) {
    return { ok: false, reason: "not_allowed", message: `An admin hasn't allowed you to use ${def.title}.` };
  }
  const app = await appCredentials(provider);
  if (!app || !deps.publicUrl().startsWith("https://")) {
    return { ok: false, reason: "not_set_up", message: `${def.title} isn't set up yet. An admin sets it up in Admin → Services.` };
  }

  const now = deps.now();
  pruneAttempts(now);
  const mine = [...attempts.entries()].filter(([, a]) => a.userId === who.userId).sort((a, b) => a[1].createdAt - b[1].createdAt);
  // A few at once (several tabs); the oldest gives way.
  while (mine.length >= MAX_ATTEMPTS_PER_USER) attempts.delete(mine.shift()![0]);
  if (attempts.size >= MAX_ATTEMPTS) {
    return { ok: false, reason: "too_many", message: "Too many people are connecting right now. Try again in a few minutes." };
  }

  const state = b64url(crypto.randomBytes(32));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const levelScopes = def.account.levels.find((l) => l.value === level)!.scopes;
  const scopes = [...new Set([...levelScopes, ...provider.identityScopes])];
  attempts.set(state, {
    userId: who.userId,
    sessionId: who.sessionId,
    service: def.name,
    level: level!,
    scopes,
    verifier,
    appId: app.clientId,
    createdAt: now,
  });

  const params = new URLSearchParams({
    response_type: "code",
    client_id: app.clientId,
    redirect_uri: returnAddress(),
    scope: scopes.join(provider.scopeSeparator),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...provider.authorizeParams,
  });
  log("connect started", { service: def.name, userId: who.userId, level });
  return { ok: true, url: `${provider.authorizeUrl}?${params}` };
}

export type FinishResult = "connected" | "declined" | "expired" | "wrong_person" | "not_allowed" | "failed";

/**
 * The provider sent the person back. `who` is whoever is signed in on the
 * browser that arrived, or null. The marker is used up whatever happens.
 */
export async function finishConnect(
  query: Record<string, string>,
  who: { userId: string; sessionId: string } | null,
): Promise<{ result: FinishResult; service: string | null }> {
  const now = deps.now();
  const state = query.state ?? "";
  const attempt = attempts.get(state);
  attempts.delete(state);
  if (!attempt || now - attempt.createdAt > ATTEMPT_TTL_MS) {
    warn("return with no live attempt", { signedIn: Boolean(who), known: Boolean(attempt) });
    return { result: "expired", service: attempt?.service ?? null };
  }
  const service = attempt.service;
  if (!who || who.userId !== attempt.userId || who.sessionId !== attempt.sessionId) {
    // Someone else's approval arriving in this browser: never attach it.
    warn("return in a different sign-in than the one that started it", {
      service,
      startedBy: attempt.userId,
      arrivedAs: who?.userId ?? null,
      sameUser: who?.userId === attempt.userId,
    });
    return { result: "wrong_person", service };
  }
  if (query.error) {
    log("person declined or provider refused", { service, userId: who.userId, error: query.error.slice(0, 60) });
    return { result: query.error === "access_denied" ? "declined" : "failed", service };
  }
  const code = query.code;
  const def = accountService(service);
  if (!code || !def) return { result: "failed", service };
  const provider = getProvider(def.account.provider)!;
  const region = provider.returnRegion(query);
  if (!region) {
    warn("return named a region server that isn't the provider's", {
      service,
      userId: who.userId,
      location: (query.location ?? "").slice(0, 20),
    });
    return { result: "failed", service };
  }
  const level = await store.getLevel(who.userId, service);
  if (levelIndex(def.account, level) < 0) return { result: "not_allowed", service };
  const app = await appCredentials(provider);
  if (!app || app.clientId !== attempt.appId) {
    warn("provider app changed while connecting", { service, userId: who.userId });
    return { result: "failed", service };
  }

  const exchanged = await exchangeCode(deps.fetch, provider, region, app, {
    code,
    redirectUri: returnAddress(),
    codeVerifier: attempt.verifier,
  });
  if (exchanged.ok === false) {
    warn("code exchange failed", { service, userId: who.userId, region: region.code, kind: exchanged.kind, error: exchanged.error });
    return { result: "failed", service };
  }
  const grant = exchanged.grant;
  if (!grant.refreshToken) {
    warn("provider gave no long-lived token", { service, userId: who.userId, region: region.code });
    return { result: "failed", service };
  }

  let info: { address: string | null; accountId: string | null } = { address: null, accountId: null };
  try {
    info = await provider.accountInfo(grant.accessToken, region, deps.fetch);
  } catch (err) {
    warn("couldn't read which account it is", { service, userId: who.userId, error: err instanceof Error ? err.name : "unknown" });
  }

  const granted = grant.scopes ?? attempt.scopes;
  const apiDomain = grant.apiDomain && provider.apiDomainAllowed(grant.apiDomain) ? grant.apiDomain : null;
  if (grant.apiDomain && !apiDomain) warn("provider named an API address that isn't its own; ignored", { service, region: region.code });

  // The level or the app may have changed while the person was approving.
  // The new token must still match the level, or it doesn't stay.
  const nowLevel = await store.getLevel(who.userId, service);
  const appNow = await appCredentials(provider);
  if (
    levelIndex(def.account, nowLevel) < 0 ||
    surplus(def.account, provider, nowLevel!, granted).length > 0 ||
    appNow?.clientId !== app.clientId
  ) {
    const id = await store.addPendingRevoke(
      { provider: provider.name, accountsServer: region.accountsServer, token: grant.refreshToken, reason: "level changed while connecting", userId: who.userId, accountId: info.accountId },
      deps.now(),
    );
    await tryRevoke(id);
    log("connect voided: level or app changed while approving", { service, userId: who.userId });
    return { result: levelIndex(def.account, nowLevel) < 0 ? "not_allowed" : "failed", service };
  }

  // A reconnect replaces the earlier token: queue it for cancelling before
  // it's replaced, so it can't be lost.
  const earlier = await store.getConnection(who.userId, service);
  const earlierToken = earlier ? await store.getRefreshToken(who.userId, service).catch(() => null) : null;
  const earlierId =
    earlier && earlierToken
      ? await store.addPendingRevoke(
          { provider: provider.name, accountsServer: earlier.accountsServer, token: earlierToken, reason: "replaced by a reconnect", userId: who.userId, accountId: earlier.accountId },
          deps.now(),
        )
      : null;

  await store.saveConnection(
    {
      userId: who.userId,
      service,
      provider: provider.name,
      appId: app.clientId,
      refreshToken: grant.refreshToken,
      region: region.code,
      accountsServer: region.accountsServer,
      apiDomain,
      address: info.address,
      accountId: info.accountId,
      scopes: granted,
    },
    now,
  );
  bumpCache(who.userId, service);
  accessCache.set(cacheKey(who.userId, service), {
    token: grant.accessToken,
    expiresAt: now + grant.expiresInMs,
    generation: generationOf(cacheKey(who.userId, service)),
  });
  if (earlierId !== null) await tryRevoke(earlierId);
  log("connected", { service, userId: who.userId, region: region.code, level: attempt.level });
  return { result: "connected", service };
}

// ── cutting off ─────────────────────────────────────────────────────────
//
// A cut-off first puts the token in the cancel queue and makes the
// connection unusable, both saved before anything is sent to the provider,
// so a restart can never lose a token that still needs cancelling. Then it
// asks the provider; a token the provider confirms is taken off the queue,
// and the sweep retries the rest.

/** Ask the provider to cancel one queued token. True once it confirmed. */
async function tryRevoke(id: number): Promise<boolean> {
  const p = await store.getPendingRevoke(id);
  if (!p) return true;
  const provider = getProvider(p.provider);
  if (!provider) return false;
  if (provider.cancelEndsWholeGrant && (await grantStillUsed(p))) {
    // Sending it would also end the connection the person has now (a
    // reconnect, or a cancel retried after they connected again); the token
    // itself is no longer kept anywhere.
    log("queued cancellation dropped: the person's grant is in use by a live connection", { provider: p.provider, reason: p.reason });
    await store.finishPendingRevoke(id);
    return true;
  }
  const r = await revokeToken(deps.fetch, provider, p.accountsServer, p.token);
  if (r.ok === true) {
    // Make sure the yes was true: a cancelled token must no longer renew.
    // Only a renewal that works counts against it; no answer proves nothing.
    const app = await appCredentials(provider);
    const check = app ? await renewAccess(deps.fetch, provider, p.accountsServer, app, p.token) : null;
    if (check?.ok === true) {
      warn("PROVIDER SAID A TOKEN WAS CANCELLED BUT IT STILL WORKS; keeping it queued to cancel again", { provider: p.provider, reason: p.reason });
      await store.failPendingRevoke(id, p.attempts + 1, "still_renews_after_cancel");
      return false;
    }
    await store.finishPendingRevoke(id);
    return true;
  }
  warn("couldn't cancel a token at the provider; will retry", { provider: p.provider, reason: p.reason, error: r.error });
  await store.failPendingRevoke(id, p.attempts + 1, r.error);
  return false;
}

/**
 * Whether the person a queued token belonged to still has a live connection
 * at its provider on the same account (an unknown account counts as the same).
 */
async function grantStillUsed(p: { provider: string; userId: string | null; accountId: string | null }): Promise<boolean> {
  if (!p.userId) return false;
  const live = (await store.listConnections({ userId: p.userId, provider: p.provider })).filter((c) => c.status === "connected");
  return live.some((c) => !p.accountId || !c.accountId || c.accountId === p.accountId);
}

/** Make a connection unusable now and queue its token. The queue id, or null when there's no token to cancel. */
async function cutOff(conn: ConnectionView, how: "delete" | "needs_reconnect" | "revoked", reason: string): Promise<number | null> {
  let token: string | null = null;
  try {
    token = await store.getRefreshToken(conn.userId, conn.service);
  } catch (err) {
    warn("stored token unreadable", { service: conn.service, userId: conn.userId, error: err instanceof Error ? err.message : "unknown" });
  }
  // "revoked": the provider already said the token is gone.
  const id =
    token && how !== "revoked"
      ? await store.addPendingRevoke({ provider: conn.provider, accountsServer: conn.accountsServer, token, reason, userId: conn.userId, accountId: conn.accountId }, deps.now())
      : null;
  if (how === "delete") await store.deleteConnection(conn.userId, conn.service);
  else await store.markConnection(conn.userId, conn.service, how, deps.now());
  bumpCache(conn.userId, conn.service);
  log("connection cut off", { service: conn.service, userId: conn.userId, how, reason });
  return id;
}

/** One person's connection: cut off, then cancelled at the provider before returning. */
async function cancel(conn: ConnectionView, how: "delete" | "needs_reconnect" | "revoked", reason: string): Promise<void> {
  const id = await cutOff(conn, how, reason);
  if (id !== null) await tryRevoke(id);
}

let background: Promise<void> = Promise.resolve();
const CANCEL_PARALLEL = 4;

/**
 * Many connections at once (an app change, a deleted account): all cut off
 * before returning; the provider is asked in the background, a few at a
 * time, so the admin's request doesn't wait on it.
 */
async function cutOffAll(conns: ConnectionView[], how: "delete" | "needs_reconnect", reason: string): Promise<void> {
  const ids: number[] = [];
  for (const c of conns) {
    const id = await cutOff(c, how, reason);
    if (id !== null) ids.push(id);
  }
  if (ids.length === 0) return;
  const run = async () => {
    const queue = [...ids];
    await Promise.all(
      Array.from({ length: Math.min(CANCEL_PARALLEL, queue.length) }, async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
          await tryRevoke(id).catch((err) =>
            warn("cancelling at the provider failed", { reason, error: err instanceof Error ? err.message : "unknown" }),
          );
        }
      }),
    );
  };
  background = background.then(run, run);
}

/** Tests: wait for background cancellations to finish. */
export const backgroundCancels = () => background;

/** The person's own Disconnect. */
export async function disconnect(userId: string, serviceName: string): Promise<boolean> {
  const conn = await store.getConnection(userId, serviceName);
  if (!conn) return false;
  await cancel(conn, "delete", "disconnected by the person");
  return true;
}

/** The person's account is being deleted: cancel everything they connected. */
export async function cancelForUser(userId: string): Promise<void> {
  await cutOffAll(await store.listConnections({ userId }), "delete", "account deleted");
  await store.clearLevelsForUser(userId);
}

/**
 * Retry cancellations that couldn't reach the provider, and cancel the
 * connections of people who no longer exist (an account removed by a path
 * that didn't call cancelForUser). Runs at start and every few minutes.
 */
let sweeping = false;

export async function sweep(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    // Wait for any background cancels first, so the two never send the same one.
    await background;
    for (const id of await store.listPendingRevokeIds()) {
      if (await tryRevoke(id)) log("queued cancellation done", { id });
    }
    const conns = await store.listConnections();
    if (conns.length === 0) return;
    const ids = [...new Set(conns.map((c) => c.userId))];
    const live = new Set(
      (await getDb().select({ id: users.id }).from(users).where(inArray(users.id, ids))).map((u) => u.id),
    );
    for (const c of conns) if (!live.has(c.userId)) await cancel(c, "delete", "account no longer exists");
  } finally {
    sweeping = false;
  }
}

// ── using a connection ──────────────────────────────────────────────────

interface CachedAccess {
  token: string;
  expiresAt: number;
  generation: number;
}
const accessCache = new Map<string, CachedAccess>();
const generations = new Map<string, number>();
const inflight = new Map<string, Promise<RenewOutcome>>();
const cacheKey = (userId: string, service: string) => `${userId}\u0000${service}`;
const generationOf = (key: string) => generations.get(key) ?? 0;
function bumpCache(userId: string, service: string): void {
  const key = cacheKey(userId, service);
  accessCache.delete(key);
  generations.set(key, generationOf(key) + 1);
}

type RenewOutcome = { ok: true; token: string } | { ok: false; gone: boolean; error: string };

async function renew(conn: ConnectionView, provider: ProviderDefinition, app: AppCredentials): Promise<RenewOutcome> {
  const key = cacheKey(conn.userId, conn.service);
  const running = inflight.get(key);
  if (running) return running;
  const generation = generationOf(key);
  const p = (async (): Promise<RenewOutcome> => {
    const refreshToken = await store.getRefreshToken(conn.userId, conn.service);
    if (!refreshToken) return { ok: false, gone: true, error: "no token" };
    const r = await renewAccess(deps.fetch, provider, conn.accountsServer, app, refreshToken);
    if (r.ok === false) return { ok: false, gone: r.kind === "refused" && provider.goneErrors.includes(r.error), error: r.error };
    // Cut off while renewing: don't keep what came back.
    if (generationOf(key) === generation) {
      accessCache.set(key, { token: r.grant.accessToken, expiresAt: deps.now() + r.grant.expiresInMs, generation });
    }
    return { ok: true, token: r.grant.accessToken };
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export type OpenOutcome =
  | { ok: true; account: ConnectedAccount }
  | { ok: false; code: "not_allowed" | "not_connected" | "needs_reconnect" | "account_unavailable" | "not_configured"; message: string };

/** The engine's step for services with `account`: the person's ready-to-use access. */
export async function openAccount(user: ActingUser, def: ServiceDefinition, again = false): Promise<OpenOutcome> {
  const spec = def.account!;
  const key = cacheKey(user.id, def.name);
  // A level change or cut-off while this request reads bumps the generation:
  // then everything is read again rather than handing out stale access.
  const startGeneration = generationOf(key);
  const provider = getProvider(spec.provider);
  if (!provider) return { ok: false, code: "not_configured", message: `${def.title} names a provider this server doesn't know` };
  const where = "in Preferences → Services";
  const allowed = await store.getLevel(user.id, def.name);
  if (levelIndex(spec, allowed) < 0) {
    return {
      ok: false,
      code: "not_allowed",
      message: `an admin hasn't allowed ${user.username} to use ${def.title}; admins decide who can, in Admin → Services`,
    };
  }
  const app = await appCredentials(provider);
  if (!app) {
    return {
      ok: false,
      code: "not_configured",
      message: `${def.title} isn't set up yet: it needs its ${provider.title} app; an admin can set it up in Admin → Services`,
    };
  }
  const conn = await store.getConnection(user.id, def.name);
  const notConnected = (sentence: string): OpenOutcome => ({ ok: false, code: "not_connected", message: sentence });
  const neverConnected = notConnected(
    `${user.username} hasn't connected their ${provider.title} account for ${def.title} yet; they can connect it ${where}`,
  );
  const cancelledThere = notConnected(
    `${user.username}'s ${provider.title} connection for ${def.title} was cancelled at ${provider.title}; they can connect again ${where}`,
  );
  const reconnect: OpenOutcome = {
    ok: false,
    code: "needs_reconnect",
    message: `${user.username} needs to reconnect their ${provider.title} account for ${def.title}, ${where}`,
  };
  if (!conn) return neverConnected;
  if (conn.status === "revoked") return cancelledThere;
  if (conn.status === "needs_reconnect") return reconnect;
  if (conn.appId !== app.clientId) {
    // Belongs to an app that's no longer the instance's (changed outside
    // Admin → Services): cancel it rather than leave it live.
    await cancel(conn, "needs_reconnect", "provider app changed");
    return reconnect;
  }
  const level = effectiveLevel(spec, allowed, conn.scopes);
  if (!level) return reconnect;

  let token: string;
  const cached = accessCache.get(key);
  if (cached && cached.expiresAt - RENEW_MARGIN_MS > deps.now() && cached.generation === generationOf(key)) {
    token = cached.token;
  } else {
    const r = await renew(conn, provider, app);
    if (r.ok === false) {
      if (r.gone) {
        await cancel(conn, "revoked", "cancelled at the provider");
        return cancelledThere;
      }
      warn("couldn't renew access", { service: def.name, userId: user.id, error: r.error });
      return {
        ok: false,
        code: "account_unavailable",
        message:
          r.error === "invalid_client"
            ? `${provider.title} refused ${def.title}'s app details; an admin can check them in Admin → Services`
            : `${provider.title} couldn't be reached to renew access; try again shortly`,
      };
    }
    token = r.token;
  }
  if (generationOf(key) !== startGeneration) {
    return again ? reconnect : openAccount(user, def, true);
  }
  await store.touchConnection(user.id, def.name, deps.now()).catch(() => undefined);

  const label = (v: string) => (spec.levels.find((l) => l.value === v)?.label ?? v).toLowerCase();
  return {
    ok: true,
    account: {
      level,
      allowedLevel: allowed!,
      accessToken: token,
      region: conn.region,
      accountsServer: conn.accountsServer,
      apiDomain: conn.apiDomain,
      address: conn.address,
      require(needed: string): ServiceResult<never> | null {
        const n = levelIndex(spec, needed);
        if (n < 0) throw new Error(`${def.name}: no level ${needed}`);
        if (n > levelIndex(spec, allowed)) {
          return fail("not_allowed", `${user.username} may only ${label(allowed!)} with ${def.title}; an admin decides, in Admin → Services`);
        }
        if (n > levelIndex(spec, level)) {
          return fail(
            "needs_reconnect",
            `${user.username} needs to reconnect their ${provider.title} account ${where} before agents can ${label(needed)}`,
          );
        }
        return null;
      },
      rejected() {
        bumpCache(user.id, def.name);
      },
    },
  };
}

// ── what people and admins see ──────────────────────────────────────────

export type PersonState = "not_connected" | "connected" | "needs_reconnect" | "reconnect_for_more" | "revoked";

export function personState(spec: AccountSpec, allowed: string | null, conn: ConnectionView | null, appId: string | null): PersonState {
  if (!conn) return "not_connected";
  if (conn.status === "revoked") return "revoked";
  if (conn.status === "needs_reconnect" || (appId !== null && conn.appId !== appId)) return "needs_reconnect";
  const eff = effectiveLevel(spec, allowed, conn.scopes);
  if (!eff) return "needs_reconnect";
  return eff === allowed ? "connected" : "reconnect_for_more";
}

export interface MyService {
  service: string;
  title: string;
  provider: string;
  providerTitle: string;
  level: string;
  levelLabel: string;
  /** False until an admin has entered the provider app. */
  ready: boolean;
  state: PersonState;
  address: string | null;
  connectedAt: string | null;
}

/** Preferences → Services: every service the person has been given a level for. */
export async function listMyServices(userId: string): Promise<MyService[]> {
  const out: MyService[] = [];
  for (const { service, level } of await store.listLevelsForUser(userId)) {
    const def = accountService(service);
    if (!def || levelIndex(def.account, level) < 0) continue;
    const provider = getProvider(def.account.provider)!;
    const app = await appCredentials(provider).catch(() => null);
    const conn = await store.getConnection(userId, service);
    out.push({
      service,
      title: def.title,
      provider: provider.name,
      providerTitle: provider.title,
      level,
      levelLabel: levelLabel(def.account, level),
      ready: app !== null && deps.publicUrl().startsWith("https://"),
      state: personState(def.account, level, conn, app?.clientId ?? null),
      address: conn?.status === "connected" ? conn.address : null,
      connectedAt: conn?.connectedAt ?? null,
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

/** The current app ID, for status (null when unset or unreadable). */
export async function currentAppId(provider: string): Promise<string | null> {
  try {
    return await deps.keyStore().get(providerKeyService(provider), APP_ID_KEY);
  } catch {
    return null;
  }
}
