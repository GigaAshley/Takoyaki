/**
 * Phase 120 Plan 05 Task 1 — App-pane router.
 *
 * Composes the Wave 1 leaves + Wave 2 factory/resolver into the
 * `/apps/:hostId/:slug/pane/*` proxy route (D-08). Mounted at the /apps
 * prefix in `src/backend/database/database.ts` alongside Phase 119's
 * icon endpoint (three routes coexist cleanly under `/apps/:hostId/:slug`:
 * `/icon` (Phase 119), `/` (Phase 119 redirect), `/pane/*` (this phase)).
 *
 * ---
 *
 * D-decisions covered:
 *
 *   - D-08 — the route itself, mounted at `/apps` in database.ts.
 *   - D-09 — the app-pane proxy factory (sibling of serve-url/proxy-factory.ts)
 *            is used verbatim; the shared factory is NOT reused.
 *   - D-10 — target resolution routes through `resolvePaneTarget` which
 *            unconditionally uses the shared SSH tunnel cache.
 *   - D-12 — `checkHostAccess(hostId, userId, host.userId, "read")` is
 *            invoked at the route entrypoint; failure produces an
 *            info-leak-safe 403 identical to the "host unresolvable" body.
 *   - D-13 — `appProxyCsrfCheck(req)` gates state-changing
 *            requests before any tunnel work.
 *   - D-17 — tunnel errors flow through `classifyTunnelError` +
 *            `renderInterstitial` + `writeInterstitial` — the same shared
 *            error surface Phase 103's serve-url layer uses.
 *
 * ---
 *
 * Ordering (LOAD-BEARING — DO NOT REORDER):
 *
 *   1. authenticateJWT — know who's asking before any DB / SSH work.
 *   2. APP_SLUG_RE regex — reject malformed slugs before any DB call.
 *   3. hostId positive-integer check — reject malformed IDs.
 *   4. resolveHostByUniversalId(hostId, userId) — resolve the URL id to the
 *      caller's own row for the same machine, or refuse.
 *   5. checkHostAccess — RBAC gate. Info-leak-safe: same 403 body as (4).
 *   6. appProxyCsrfCheck — cross-origin state-changing refusal.
 *   7. getRegistry().getAppSnapshot() — port lookup for this (hostId, slug).
 *   8. resolvePaneTarget — SSH tunnel establish (via shared cache) or
 *      classified interstitial on failure.
 *   9. getOrCreateAppPaneProxyForTarget — byte forwarding + response
 *      transform + WS upgrade handoff.
 *
 * ---
 *
 * Info-leak invariant (T-120-26):
 *
 *   The 403 body for "host unresolvable" (step 4) and for "access denied"
 *   (step 5) is byte-identical (see the two identical json refusals below).
 *   The 403 body for CSRF failure (step 6) is DISTINCT because the CSRF
 *   failure mode is client-observable via Origin-header presence anyway;
 *   the caller learns that CSRF failed but nothing about whether the
 *   host+app exists.
 *
 * ---
 *
 * WebSocket upgrades:
 *
 *   `router.all("/...", ...)` catches HTTP methods only. WebSocket
 *   upgrade events fire on the `http.Server` `"upgrade"` event BEFORE
 *   any Express dispatch. Task 3 wires an `httpServer.on("upgrade", ...)`
 *   handler in database.ts that repeats the SAME auth + validation +
 *   access + CSRF + port + target chain before invoking the proxy
 *   middleware's `.upgrade(req, socket, head)` method. This module owns
 *   the HTTP path only.
 *
 * ---
 *
 * Anti-clickjacking (T-120-30):
 *
 *   Skynet's nginx edge does NOT set X-Frame-Options / CSP frame-ancestors
 *   on `/apps/*` responses (verified 2026-09-19 — no such directive in
 *   docker/nginx.conf or docker/nginx-https.conf). This module sets both
 *   headers explicitly at the response layer BEFORE handing off to the
 *   proxy — the http-proxy-middleware pipeline preserves upstream-set
 *   response headers, so the anti-frame headers survive to the client.
 */

import express from "express";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Request, Response, NextFunction } from "express";
import type { AuthenticatedRequest } from "../../types/index.js";
import { AuthManager } from "../utils/auth-manager.js";
import { APP_SLUG_RE } from "../claude-session/identity-artifact-reader.js";
import { resolveHostByUniversalId, checkHostAccess } from "../ssh/host-resolver.js";
import { logger as sshLogger } from "../utils/logger.js";
import { getRegistry } from "../fleet-status/registry-holder.js";
import {
  appProxyCsrfCheck,
  checkSameOrigin,
  PRIMARY_DOMAIN,
} from "./app-proxy-csrf-check.js";
import { getOrCreateAppPaneProxyForTarget } from "./app-pane-proxy-factory.js";
import { resolvePaneTarget } from "./pane-target-resolver.js";
import { canUserSeeIdentity } from "../fleet-status/identity-gate-holder.js";
import { classifyTunnelError } from "../serve-url/error-classifier.js";
import {
  renderInterstitial,
  trackInterstitialRetry,
  writeInterstitial,
} from "../serve-url/interstitial.js";

const router = express.Router();
const authManager = AuthManager.getInstance();
const authenticateJWT = authManager.createAuthMiddleware();

/**
 * Path-shape regex for `/apps/:hostId/:slug/pane/*` — used by the
 * WebSocket upgrade dispatcher below. Digits-only hostId (positive
 * integer will be validated later) + APP_SLUG_RE-shaped slug + trailing
 * `/pane` prefix. Only requests matching THIS regex flow into the
 * upgrade dispatcher; every other upgrade (e.g. serve-url subdomain
 * dispatch, terminal WS, future WS mounts) passes through untouched.
 */
const PANE_UPGRADE_PATH_RE = /^\/apps\/(\d+)\/([a-z0-9-]{1,64})\/pane(\/|$)/;

/**
 * `/apps/:hostId/:slug/pane/*` — HTTP request handler. `router.all`
 * catches every HTTP method; WebSocket upgrade routing is wired at the
 * `http.Server` level in `database.ts` (Task 3(f)).
 */
router.all(
  "/:hostId/:slug/pane{/*splat}",
  // Before auth so a retry probe rejected by authenticateJWT still logs.
  (req: Request, res: Response, next: NextFunction) => {
    trackInterstitialRetry(req, res);
    next();
  },
  authenticateJWT,
  async (req: Request, res: Response, next: NextFunction) => {
    const userId = (req as AuthenticatedRequest).userId;

    // (ii) Slug validation — APP_SLUG_RE gate BEFORE any DB / SSH work.
    const slug = String(req.params.slug);
    if (!APP_SLUG_RE.test(slug)) {
      return res
        .status(400)
        .json({ error: "slug must match [a-z0-9-]{1,64}" });
    }

    // (iii) hostId as positive integer.
    const hostRef = Number(req.params.hostId);
    if (
      !Number.isFinite(hostRef) ||
      !Number.isInteger(hostRef) ||
      hostRef <= 0
    ) {
      return res
        .status(400)
        .json({ error: "hostId must be a positive integer" });
    }

    // (iv) Host resolution. resolveHostByUniversalId returns null for BOTH "hostId
    // doesn't exist" AND "user has no access" — info-leak-safe 403 body.
    const host = await resolveHostByUniversalId(hostRef, userId);
    if (!host) {
      sshLogger.warn("app pane: host unresolvable / no access", {
        operation: "apps_pane_host_unresolvable",
        hostId: hostRef,
        slug,
      });
      return res
        .status(403)
        .json({ error: "app home host unreachable" });
    }
    // The URL id may be another user's row for the same box; from here on
    // everything is keyed by the caller's own row.
    const hostIdNum = host.id;

    // (v) RBAC gate (D-12) — Phase 118 canonical `checkHostAccess`.
    // Same 403 body as (iv) to preserve info-leak invariant (T-120-26).
    const allowed = await checkHostAccess(
      hostIdNum,
      userId,
      host.userId,
      "read",
    );
    if (!allowed) {
      return res
        .status(403)
        .json({ error: "app home host unreachable" });
    }

    // (vi) CSRF gate (D-13). Distinct 403 body from (iv)/(v) — the CSRF
    // failure mode is client-observable via Origin-header presence
    // anyway; the caller learns that CSRF failed but nothing about
    // whether the host+app exists. The helper itself short-circuits on
    // safe HTTP methods (GET/HEAD/OPTIONS) so the call is unconditional.
    const csrf = appProxyCsrfCheck(req);
    if (csrf.ok === false) {
      sshLogger.warn("app pane: cross-origin state-changing request refused", {
        operation: "apps_pane_csrf_refused",
        hostId: hostRef,
        slug,
        method: req.method,
        reason: csrf.reason,
        originHost: csrf.originHost,
        requestHost: csrf.requestHost,
      });
      return res
        .status(403)
        .json({ error: "cross-origin state-changing request refused" });
    }

    // (vii) Port lookup. The fleet-status registry is populated by the
    // 2s ssh-poll-orchestrator sweep. AppState.hostId is a STRING on the
    // wire (see wire-protocol.ts + ui/api/fleet-status-types.ts:136).
    const registry = getRegistry();
    if (registry === null) {
      // Boot-order guard: the registry-holder is set during starter.ts's
      // boot sequence BEFORE Express begins accepting HTTP traffic. If
      // this branch fires at steady state, boot ordering has regressed.
      sshLogger.warn("app pane: registry holder not populated", {
        operation: "apps_pane_registry_missing",
        hostId: hostIdNum,
        slug,
      });
      return res
        .status(503)
        .json({ error: "app registry not yet available" });
    }
    const hostIdStr = String(hostIdNum);
    const app = registry
      .getAppSnapshot()
      .find((a) => a.hostId === hostIdStr && a.slug === slug);
    // convo-scoped apps: a conversation app is served only to users who can
    // see its owning identity. 404 (not 403) so the app's existence doesn't
    // leak to someone who can't see the conversation.
    if (app?.owner && !(await canUserSeeIdentity(app.owner, hostIdStr, userId))) {
      sshLogger.info("app pane: conversation app hidden by owner identity gate", {
        operation: "apps_pane_owner_hidden",
        hostId: hostIdNum,
        slug,
        owner: app.owner,
        userId,
      });
      return res.status(404).json({ error: "Not found" });
    }
    const hasLivePort =
      app !== undefined &&
      app.port !== null &&
      Number.isFinite(app.port) &&
      app.port > 0;
    if (!hasLivePort) {
      // Render the shared Skynet-styled interstitial instead of raw JSON —
      // the iframe would otherwise show Chrome's built-in JSON viewer
      // (tree + Pretty-print checkbox) on refresh whenever the app isn't
      // currently registered on a live port. Mirrors the tunnel-error
      // branch below.
      sshLogger.warn("app pane: app not currently serving on a port", {
        operation: "apps_pane_app_not_serving",
        hostId: hostIdNum,
        slug,
        appPresent: app !== undefined,
      });
      const hostHeader = req.headers.host ?? "";
      const originalUrl = hostHeader
        ? `https://${hostHeader}${req.originalUrl}`
        : req.originalUrl;
      const stubTarget = {
        hostname: host.name,
        port: 0,
        host,
      };
      writeInterstitial(
        res,
        renderInterstitial(
          "app_not_serving",
          stubTarget,
          originalUrl,
          PRIMARY_DOMAIN,
        ),
      );
      return;
    }
    const port = app.port as number;

    // Anti-clickjacking headers (T-120-30, Task 3(g)). Set BEFORE the
    // proxy handoff — http-proxy-middleware preserves upstream-set
    // outgoing response headers, so these survive to the client. No
    // existing rule in docker/nginx.conf* covers /apps/*.
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
    // Phase 143: no-store on all app responses so agents editing app files
    // are reflected on the user's next iframe reload without a hard-refresh.
    res.setHeader("Cache-Control", "no-store, must-revalidate");

    // (viii) Target resolution via the shared SSH tunnel cache
    // (D-10 as amended by Q1 RESOLVED — always tunnel). Tunnel-time
    // errors are caught here and rendered via the shared interstitial
    // (D-17). Proxy-time errors (upstream port stops mid-request) fire
    // via the factory's on.error hook — the two error surfaces do not
    // overlap.
    let tunnelPort: number;
    let target: Awaited<ReturnType<typeof resolvePaneTarget>>["target"];
    try {
      const resolved = await resolvePaneTarget(hostIdNum, host, port);
      target = resolved.target;
      tunnelPort = resolved.tunnelPort;
    } catch (err) {
      const errorClass = classifyTunnelError(err);
      const e = (err ?? {}) as {
        code?: string;
        name?: string;
        level?: string;
      };
      sshLogger.warn("app pane: tunnel-error", {
        operation: "apps_pane_proxy_tunnel_error",
        hostId: hostIdNum,
        slug,
        errorClass,
        errCode: typeof e.code === "string" ? e.code : "",
        errName: typeof e.name === "string" ? e.name : "",
        errLevel: typeof e.level === "string" ? e.level : "",
      });
      const hostHeader = req.headers.host ?? "";
      const originalUrl = hostHeader
        ? `https://${hostHeader}${req.originalUrl}`
        : req.originalUrl;
      // Build a stub ServeTarget for the interstitial renderer — it only
      // reads .hostname + .port, never .host, on failure branches.
      const stubTarget = {
        hostname: host.name,
        port,
        host,
      };
      writeInterstitial(
        res,
        renderInterstitial(errorClass, stubTarget, originalUrl, PRIMARY_DOMAIN),
      );
      return;
    }

    // (ix) Proxy handoff. Factory returns a cached RequestHandler keyed
    // on (hostname, port, tunnelPort, hostId, slug); the middleware
    // handles byte-forwarding, response transform (base-tag injection
    // on text/html), and proxy-time errors from here on.
    const proxyMiddleware = getOrCreateAppPaneProxyForTarget(
      target,
      tunnelPort,
      // URL id, not the caller's row id: the proxy strips this exact
      // `/<id>/<slug>/pane` prefix and echoes it in the injected <base>.
      hostRef,
      slug,
    );
    proxyMiddleware(req, res, next);
  },
);

export const appPaneRouter = router;

/* ------------------------------------------------------------------------ */
/*  WebSocket upgrade dispatcher (BLOCKER 6 fix — T-120-32)                  */
/* ------------------------------------------------------------------------ */

/**
 * Extract the JWT token from an upgrade request's Cookie header.
 * Returns null if the cookie is absent or malformed. Duplicates the
 * cookie-parsing shape used elsewhere in the codebase (auth-manager's
 * middleware reads `req.cookies.jwt` via cookieParser; the upgrade path
 * runs before cookieParser, so we parse the raw header ourselves).
 */
function extractJwtFromUpgradeReq(req: IncomingMessage): string | null {
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) {
    // Fallback: Bearer token in Authorization (some WS clients send it).
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Bearer ")) {
      return auth.slice("Bearer ".length);
    }
    return null;
  }
  // Manually parse cookie header for the `jwt` cookie name.
  const parts = cookieHeader.split(";");
  for (const raw of parts) {
    const trimmed = raw.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1);
    if (name === "jwt") return value;
  }
  return null;
}

/**
 * Write a bare HTTP response on a raw upgrade socket and destroy it.
 * Upgrade rejections carry no visible body to the client; the statusline
 * plus optional headers is the entire response.
 */
function rejectUpgrade(
  socket: Socket,
  statusLine: string,
  extraHeaders?: string,
): void {
  try {
    const suffix = extraHeaders ? `${extraHeaders}\r\n` : "";
    socket.write(`${statusLine}\r\n${suffix}\r\n`);
  } catch {
    /* socket may already be broken */
  }
  try {
    socket.destroy();
  } catch {
    /* ignore */
  }
}

/**
 * WebSocket upgrade dispatcher for `/apps/:hostId/:slug/pane/*`. Wired
 * to `httpServer.on("upgrade", ...)` in database.ts (Task 3(f)). Runs
 * the SAME auth + slug/hostId validation + host resolve + checkHostAccess
 * + appProxyCsrfCheck + port lookup + target resolve chain as the HTTP
 * route, then calls the proxy middleware's `.upgrade(req, socket, head)`
 * method.
 *
 * Non-matching upgrade paths are explicitly destroyed (HIGH-3 code-review
 * fix, 2026-09-19) so we restore Node's default auto-destroy behaviour on
 * upgrade sockets we don't own. On the primary httpServer this dispatcher
 * is the ONLY upgrade listener, so leaving non-matching sockets dangling
 * would surface as a slow-DoS leak. If a future phase adds another upgrade
 * consumer that legitimately handles other paths on the same server, gate
 * this destroy behind a "no other handler owns this" check.
 *
 * Every failure branch writes a bare status-line + destroys the socket.
 * Upgrade rejections carry no visible body to the client, so failure
 * modes are indistinguishable at the wire level — the info-leak invariant
 * (T-120-26) holds trivially on the WS path.
 */
export async function handleAppPaneUpgrade(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
): Promise<void> {
  try {
    const url = req.url ?? "";
    const match = PANE_UPGRADE_PATH_RE.exec(url);
    if (!match) {
      // HIGH-3 code-review fix (2026-09-19): destroy non-matching upgrade
      // sockets. Node's http.Server auto-destroys upgrade sockets when NO
      // listener is attached, but once ANY listener is attached the socket
      // becomes the listener's responsibility. On the primary httpServer,
      // this dispatcher is the ONLY registered upgrade listener (grep-
      // verified in database.ts), so a non-matching URL would leave the
      // socket dangling — every non-`/apps/*/pane/*` upgrade would leak
      // forever, giving any client an unbounded slow-DoS surface on the
      // primary HTTP port. If a future phase adds another upgrade consumer
      // that legitimately handles other paths, gate this destroy behind
      // a "no other handler owns this" check — but for now, we're the
      // only listener and this restores Node's default auto-destroy.
      try {
        socket.destroy();
      } catch {
        /* socket may already be broken */
      }
      return;
    }
    const hostIdStr = match[1];
    const slug = match[2];
    const hostRef = Number(hostIdStr);
    if (
      !Number.isFinite(hostRef) ||
      !Number.isInteger(hostRef) ||
      hostRef <= 0
    ) {
      rejectUpgrade(socket, "HTTP/1.1 400 Bad Request");
      return;
    }
    if (!APP_SLUG_RE.test(slug)) {
      rejectUpgrade(socket, "HTTP/1.1 400 Bad Request");
      return;
    }

    // Auth — extract JWT from Cookie / Authorization; verify via
    // AuthManager. Both the missing-token and invalid-token branches
    // produce a bare 401 (upgrade rejections carry no body).
    const token = extractJwtFromUpgradeReq(req);
    if (!token) {
      rejectUpgrade(socket, "HTTP/1.1 401 Unauthorized");
      return;
    }
    const payload = await authManager.verifyJWTToken(token);
    if (!payload) {
      rejectUpgrade(socket, "HTTP/1.1 401 Unauthorized");
      return;
    }
    const userId = payload.userId;
    if (typeof userId !== "string" || userId.length === 0) {
      rejectUpgrade(socket, "HTTP/1.1 401 Unauthorized");
      return;
    }

    // Host resolve — same info-leak invariant as HTTP: same rejection
    // shape for unresolvable-host AND access-denied.
    const host = await resolveHostByUniversalId(hostRef, userId);
    if (!host) {
      sshLogger.warn("app pane WS: host unresolvable / no access", {
        operation: "apps_pane_ws_host_unresolvable",
        hostId: hostRef,
        slug,
      });
      rejectUpgrade(socket, "HTTP/1.1 403 Forbidden");
      return;
    }
    // The URL id may be another user's row for the same box; from here on
    // everything is keyed by the caller's own row.
    const hostIdNum = host.id;
    const allowed = await checkHostAccess(
      hostIdNum,
      userId,
      host.userId,
      "read",
    );
    if (!allowed) {
      rejectUpgrade(socket, "HTTP/1.1 403 Forbidden");
      return;
    }

    // CSRF gate — WS upgrades carry Origin per the WS spec (browsers
    // always send it). Upgrades are GETs, which `appProxyCsrfCheck`'s
    // method gate waves through, so call the same-origin check directly.
    // Same semantics as the HTTP path (Origin hostname must equal the
    // request's own Host hostname; Origin "null" accepted). Serve-URL
    // traffic is refused here too — this path is why that rule exists:
    // upgrades are dispatched by path before subdomain-dispatch could take
    // them. See app-proxy-csrf-check.ts for the security argument.
    const csrf = checkSameOrigin(req.headers);
    if (csrf.ok === false) {
      sshLogger.warn("app pane WS: cross-origin upgrade refused", {
        operation: "apps_pane_ws_csrf_refused",
        hostId: hostRef,
        slug,
        reason: csrf.reason,
        originHost: csrf.originHost,
        requestHost: csrf.requestHost,
      });
      rejectUpgrade(
        socket,
        "HTTP/1.1 403 Forbidden",
        "X-Skynet-Reason: cross-origin",
      );
      return;
    }

    // Port lookup — same as HTTP path.
    const registry = getRegistry();
    if (registry === null) {
      sshLogger.warn("app pane WS: registry holder not populated", {
        operation: "apps_pane_ws_registry_missing",
        hostId: hostIdNum,
        slug,
      });
      rejectUpgrade(socket, "HTTP/1.1 503 Service Unavailable");
      return;
    }
    const app = registry
      .getAppSnapshot()
      .find((a) => a.hostId === String(hostIdNum) && a.slug === slug);
    if (!app) {
      rejectUpgrade(socket, "HTTP/1.1 404 Not Found");
      return;
    }
    // convo-scoped apps: same owner identity gate as the HTTP path.
    if (app.owner && !(await canUserSeeIdentity(app.owner, String(hostIdNum), userId))) {
      sshLogger.info("app pane WS: conversation app hidden by owner identity gate", {
        operation: "apps_pane_ws_owner_hidden",
        hostId: hostIdNum,
        slug,
        owner: app.owner,
        userId,
      });
      rejectUpgrade(socket, "HTTP/1.1 404 Not Found");
      return;
    }
    if (app.port === null || !Number.isFinite(app.port) || app.port <= 0) {
      rejectUpgrade(socket, "HTTP/1.1 404 Not Found");
      return;
    }
    const port = app.port;

    // Target resolve. Tunnel errors here are unrecoverable at the
    // upgrade layer — the socket is HTTP-shaped until proxyMiddleware.
    // upgrade takes it over, so we close it with 502.
    let tunnelPort: number;
    let target: Awaited<ReturnType<typeof resolvePaneTarget>>["target"];
    try {
      const resolved = await resolvePaneTarget(hostIdNum, host, port);
      target = resolved.target;
      tunnelPort = resolved.tunnelPort;
    } catch (err) {
      const errorClass = classifyTunnelError(err);
      sshLogger.warn("app pane WS: tunnel-error", {
        operation: "apps_pane_ws_tunnel_error",
        hostId: hostIdNum,
        slug,
        errorClass,
      });
      rejectUpgrade(socket, "HTTP/1.1 502 Bad Gateway");
      return;
    }

    // Proxy handoff — get the SAME cached middleware the HTTP route uses
    // (per-slug cache key) and invoke its .upgrade method.
    const proxyMiddleware = getOrCreateAppPaneProxyForTarget(
      target,
      tunnelPort,
      // URL id, not the caller's row id: the proxy strips this exact
      // `/<id>/<slug>/pane` prefix and echoes it in the injected <base>.
      hostRef,
      slug,
    ) as unknown as {
      upgrade?: (req: IncomingMessage, socket: Socket, head: Buffer) => void;
    };
    if (typeof proxyMiddleware.upgrade === "function") {
      proxyMiddleware.upgrade(req, socket, head);
    } else {
      // Factory returned a middleware without .upgrade — misconfigured
      // (ws:true should always attach one). Fail closed.
      rejectUpgrade(socket, "HTTP/1.1 500 Internal Server Error");
    }
  } catch (err) {
    sshLogger.warn("app pane WS upgrade error", {
      operation: "apps_pane_ws_upgrade_error",
      errName: err instanceof Error ? err.name : "unknown",
    });
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
}
