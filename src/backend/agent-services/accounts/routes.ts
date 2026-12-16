/**
 * agent-services/accounts/routes.ts — connected accounts' routes, on the
 * /users router.
 *
 * The person's own (Preferences → Services):
 *   GET    /users/me/services                          services they've been given a level for
 *   POST   /users/me/services/:service/connect         → { url } of the provider's approval page ("confirm it's you")
 *   DELETE /users/me/services/:service/connection      disconnect (cancels the token at the provider)
 *
 * The return trip (browser navigations, not API calls):
 *   GET    /users/services/connect/return              the provider sends the person back here
 *   GET    /users/services/connect/done                the clean page they land on
 *
 * Admins (Admin → Services):
 *   PUT    /users/admin/services/providers/:provider/keys/:name   { value, confirm? }  ("confirm it's you")
 *   DELETE /users/admin/services/providers/:provider/keys/:name[?confirm=true]
 *   PUT    /users/admin/services/:service/people/:userId/level    { level }  ("none" = not allowed; "confirm it's you")
 *
 * The return address carries a short-lived code in its query. It's answered
 * with an immediate redirect to the done page, so the code never sits in the
 * browser's address bar or history, and it's never logged here; the app's
 * own web server leaves that address out of its access log. No route ever
 * returns a token, a secret or the app's details.
 */

import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { eq } from "drizzle-orm";
import type { AuthenticatedRequest } from "../../../types/index.js";
import { getDb } from "../../database/db/index.js";
import { users } from "../../database/db/schema.js";
import { requireRecentAuth } from "../../utils/recent-auth.js";
import { systemLogger } from "../../utils/logger.js";
import { loadBrandingConfig } from "../../branding/branding-config-loader.js";
import { getKeyStore, KeyStoreRefusedError, type InstanceKeyStore } from "../admin/key-store.js";
import { ParameterStoreUnreachableError } from "../admin/parameter-store.js";
import { APP_ID_KEY, APP_SECRET_KEY, getProvider, providerKeyService } from "./providers.js";
import {
  DONE_PATH,
  accountService,
  appChanged,
  appRemoved,
  connectionsBoundToOtherApp,
  liveConnections,
  disconnect,
  finishConnect,
  listMyServices,
  publicUrl,
  setLevel,
  startConnect,
  type FinishResult,
} from "./connections.js";

const MAX_KEY_LENGTH = 8192;

const param = (req: Request, name: string): string => {
  const v = req.params[name];
  return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
};
const who = (req: Request) => {
  const r = req as AuthenticatedRequest;
  return r.userId && r.sessionId ? { userId: r.userId, sessionId: r.sessionId } : null;
};

/**
 * Sign-in for a browser navigation: whoever is signed in, or nobody. The
 * app's sign-in check answers 401 in JSON; here that just means "nobody".
 */
function optionalSignIn(authenticate: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const json = res.json.bind(res);
    let passed = false;
    res.json = ((body: unknown) => {
      if (passed || res.statusCode < 400) return json(body);
      // Not signed in (or a stale sign-in): carry on as nobody.
      res.status(200);
      res.json = json;
      passed = true;
      (req as AuthenticatedRequest).userId = undefined as unknown as string;
      (req as AuthenticatedRequest).sessionId = undefined;
      next();
      return res;
    }) as typeof res.json;
    const asNobody = () => {
      if (passed) return;
      passed = true;
      res.json = json;
      (req as AuthenticatedRequest).userId = undefined as unknown as string;
      (req as AuthenticatedRequest).sessionId = undefined;
      next();
    };
    // Never hand an error on: the app's error handler logs the address,
    // and this one carries a code.
    void Promise.resolve(
      authenticate(req, res, ((err?: unknown) => {
        if (err) return asNobody();
        if (passed) return;
        passed = true;
        res.json = json;
        next();
      }) as NextFunction),
    ).catch(asNobody);
  };
}

const DONE_WORDS: Record<FinishResult | "signed_out", { title: string; body: string }> = {
  connected: { title: "Connected", body: "Your agents can now use it, at the level an admin set for you." },
  declined: { title: "Not connected", body: "You didn't approve it, so nothing was connected." },
  expired: { title: "That link has expired", body: "Start again from Preferences → Services." },
  wrong_person: {
    title: "Not connected",
    body: "This approval was started by a different sign-in, so it wasn't connected. Start again from Preferences → Services in the browser you're signed in with.",
  },
  not_allowed: { title: "Not connected", body: "An admin hasn't allowed you to use this service." },
  failed: { title: "Couldn't connect", body: "Something went wrong at the provider. Try again from Preferences → Services." },
  signed_out: { title: "Not connected", body: "You're not signed in here. Sign in and start again from Preferences → Services." },
};

/** The app's Services list listens here, so it updates when an approval tab finishes. */
export const SERVICES_CHANNEL = "takoyaki-services";

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

async function donePage(result: keyof typeof DONE_WORDS, serviceTitle: string | null): Promise<string> {
  let appName = "the app";
  try {
    appName = (await loadBrandingConfig()).appName || appName;
  } catch {
    // The plain name will do.
  }
  const w = DONE_WORDS[result];
  const title = result === "connected" && serviceTitle ? `${serviceTitle} connected` : w.title;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111214; color: #e8e8ea;
         font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 420px; padding: 32px 28px; text-align: center; }
  h1 { font-size: 21px; font-weight: 600; margin: 0 0 8px; }
  p { color: #a9a9b0; margin: 0 0 24px; }
  a { display: inline-block; padding: 9px 18px; border-radius: 999px; background: #e8e8ea; color: #111214;
      text-decoration: none; font-weight: 550; }
</style></head>
<body><main data-result="${escapeHtml(result)}">
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(w.body)}</p>
<p>You can close this tab and carry on in ${escapeHtml(appName)}.</p>
<a href="/">Open ${escapeHtml(appName)}</a>
</main>
<script>
  // Connect opens this in its own tab: tell the app's tab, then close this one when that's allowed.
  try { new BroadcastChannel(${JSON.stringify(SERVICES_CHANNEL)}).postMessage({ type: "services-changed", result: ${JSON.stringify(result)} }); } catch (e) {}
  ${result === "connected" ? "setTimeout(function () { window.close(); }, 1500);" : ""}
</script>
</body></html>`;
}

export function registerAccountRoutes(
  router: Router,
  authenticate: RequestHandler,
  requireAdmin: RequestHandler,
  keyStore: () => InstanceKeyStore = getKeyStore,
): void {
  // ── the person's own ─────────────────────────────────────────────────

  router.get("/me/services", authenticate, async (req, res) => {
    try {
      res.json({ services: await listMyServices((req as AuthenticatedRequest).userId) });
    } catch (err) {
      systemLogger.error("Connected accounts: failed to list services", err, { operation: "account_list_failed" });
      res.status(500).json({ error: "Failed to load services" });
    }
  });

  router.post("/me/services/:service/connect", authenticate, requireRecentAuth, async (req, res) => {
    try {
      const signedIn = who(req);
      if (!signedIn) return res.status(403).json({ error: "Connect from a signed-in browser." });
      // The provider sends the person back to the instance's own address;
      // their sign-in has to be there for the return to count.
      const ownUrl = publicUrl();
      const host = req.get("x-forwarded-host") ?? req.get("host") ?? "";
      if (ownUrl.startsWith("https://") && host && new URL(ownUrl).host !== host.split(",")[0].trim()) {
        return res.status(409).json({ error: `Connect from ${ownUrl}: that's where you'll come back to.`, code: "WRONG_ADDRESS" });
      }
      const r = await startConnect(signedIn, param(req, "service"));
      if (r.ok === false) {
        const status = r.reason === "no_such_service" ? 404 : r.reason === "too_many" ? 429 : 403;
        return res.status(status).json({ error: r.message, code: r.reason.toUpperCase() });
      }
      res.json({ url: r.url });
    } catch (err) {
      systemLogger.error("Connected accounts: failed to start a connect", err, { operation: "account_connect_start_failed" });
      res.status(500).json({ error: "Failed to start connecting" });
    }
  });

  router.delete("/me/services/:service/connection", authenticate, async (req, res) => {
    try {
      const removed = await disconnect((req as AuthenticatedRequest).userId, param(req, "service"));
      res.json({ ok: true, removed });
    } catch (err) {
      systemLogger.error("Connected accounts: failed to disconnect", err, { operation: "account_disconnect_failed" });
      res.status(500).json({ error: "Failed to disconnect" });
    }
  });

  // ── the return trip ──────────────────────────────────────────────────

  router.get("/services/connect/return", optionalSignIn(authenticate), async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const signedIn = who(req);
    let result: keyof typeof DONE_WORDS = "failed";
    let service: string | null = null;
    try {
      const query: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.query)) if (typeof v === "string") query[k] = v;
      const done = await finishConnect(query, signedIn);
      service = done.service;
      result = !signedIn && done.result === "wrong_person" ? "signed_out" : done.result;
    } catch (err) {
      systemLogger.error("Connected accounts: return trip failed", err instanceof Error ? err.name : "unknown", {
        operation: "account_connect_return_failed",
      });
    }
    const q = new URLSearchParams({ result, ...(service ? { service } : {}) });
    res.redirect(303, `${DONE_PATH}?${q}`);
  });

  router.get("/services/connect/done", async (req, res) => {
    const raw = typeof req.query.result === "string" ? req.query.result : "failed";
    const result = (Object.hasOwn(DONE_WORDS, raw) ? raw : "failed") as keyof typeof DONE_WORDS;
    const name = typeof req.query.service === "string" ? req.query.service : "";
    const title = accountService(name)?.title ?? null;
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Type": "text/html; charset=utf-8" });
    res.send(await donePage(result, title));
  });

  // ── admins ───────────────────────────────────────────────────────────

  const actor = (req: Request) => (req as AuthenticatedRequest).userId;

  const appKey = (req: Request, res: Response) => {
    const provider = getProvider(param(req, "provider"));
    const name = param(req, "name");
    if (!provider) {
      res.status(404).json({ error: "No such provider" });
      return null;
    }
    if (name !== APP_ID_KEY && name !== APP_SECRET_KEY) {
      res.status(404).json({ error: "No such key" });
      return null;
    }
    return { provider, name };
  };
  const keyChangeFailed = (res: Response, err: unknown, what: string) => {
    if (err instanceof KeyStoreRefusedError || err instanceof ParameterStoreUnreachableError) {
      systemLogger.warn(`Connected accounts: couldn't ${what}`, { operation: "account_app_key_refused", error: err.message });
      return res
        .status(err instanceof KeyStoreRefusedError ? 424 : 503)
        .json({ error: err instanceof KeyStoreRefusedError ? err.message : `Couldn't ${what}: ${err.message}` });
    }
    systemLogger.error(`Connected accounts: failed to ${what}`, err, { operation: "account_app_key_failed" });
    return res.status(500).json({ error: `Failed to ${what}` });
  };

  router.put("/admin/services/providers/:provider/keys/:name", requireAdmin, requireRecentAuth, async (req, res) => {
    try {
      const target = appKey(req, res);
      if (!target) return;
      const body = (req.body ?? {}) as { value?: unknown; confirm?: unknown };
      const value = typeof body.value === "string" ? body.value.trim() : "";
      if (!value || value.length > MAX_KEY_LENGTH) {
        return res.status(400).json({ error: `value must be a non-empty string of at most ${MAX_KEY_LENGTH} characters` });
      }
      const keyService = providerKeyService(target.provider.name);
      let disconnects = 0;
      if (target.name === APP_ID_KEY) {
        disconnects = await connectionsBoundToOtherApp(target.provider.name, value);
        if (disconnects > 0 && body.confirm !== true) {
          return res.status(409).json({
            error: `A different app ID disconnects ${disconnects} ${disconnects === 1 ? "person" : "people"}; they'll each need to connect again.`,
            code: "DISCONNECTS",
            count: disconnects,
          });
        }
      }
      await keyStore().set(keyService, target.name, value, actor(req));
      if (target.name === APP_ID_KEY && disconnects > 0) await appChanged(target.provider.name, value);
      systemLogger.info("Connected accounts: app key set", {
        operation: "account_app_key_set",
        provider: target.provider.name,
        name: target.name,
        disconnected: disconnects,
        actorId: actor(req),
      });
      res.json({ ok: true, disconnected: disconnects });
    } catch (err) {
      keyChangeFailed(res, err, "save the app's details");
    }
  });

  router.delete("/admin/services/providers/:provider/keys/:name", requireAdmin, async (req, res) => {
    try {
      const target = appKey(req, res);
      if (!target) return;
      // Without the app nothing can use a connection: cancel them all, so
      // no token stays live at the provider. Asked first.
      const disconnects = await liveConnections(target.provider.name);
      if (disconnects > 0 && req.query.confirm !== "true") {
        return res.status(409).json({
          error: `Removing it disconnects ${disconnects} ${disconnects === 1 ? "person" : "people"}; they'll each need to connect again once it's back.`,
          code: "DISCONNECTS",
          count: disconnects,
        });
      }
      const removed = await keyStore().remove(providerKeyService(target.provider.name), target.name);
      const disconnected = await appRemoved(target.provider.name);
      systemLogger.info("Connected accounts: app key removed", {
        operation: "account_app_key_removed",
        provider: target.provider.name,
        name: target.name,
        removed,
        disconnected,
        actorId: actor(req),
      });
      res.json({ ok: true, removed, disconnected });
    } catch (err) {
      keyChangeFailed(res, err, "remove the app's details");
    }
  });

  router.put("/admin/services/:service/people/:userId/level", requireAdmin, requireRecentAuth, async (req, res) => {
    try {
      const def = accountService(param(req, "service"));
      if (!def) return res.status(404).json({ error: "No such service" });
      const userId = param(req, "userId");
      const exists = await getDb().select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
      if (exists.length === 0) return res.status(404).json({ error: "User not found" });
      const level = (req.body as { level?: unknown } | undefined)?.level;
      const values = def.account.levels.map((l) => l.value);
      if (typeof level !== "string" || (level !== "none" && !values.includes(level))) {
        return res.status(400).json({ error: `level must be one of: none, ${values.join(", ")}` });
      }
      await setLevel(userId, def.name, level === "none" ? null : level, actor(req));
      res.json({ ok: true });
    } catch (err) {
      systemLogger.error("Connected accounts: failed to set a level", err, { operation: "account_level_failed" });
      res.status(500).json({ error: "Failed to set the level" });
    }
  });
}
