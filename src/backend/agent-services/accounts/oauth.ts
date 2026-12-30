/**
 * agent-services/accounts/oauth.ts — the provider calls every connected
 * account makes: exchange a code, renew access, cancel a token. Standard
 * authorization-code requests; what differs per provider comes from its
 * description (providers.ts).
 *
 * Nothing here logs or returns a code, token or secret: failures carry the
 * provider's error code (e.g. "invalid_code") or an HTTP status only.
 */

import type { FetchLike, ProviderDefinition, ProviderRegion } from "./providers.js";

const TIMEOUT_MS = 15_000;

export const realFetch: FetchLike = (url, init) => fetch(url, init);

export interface TokenGrant {
  accessToken: string;
  /** Absent on a renewal. */
  refreshToken: string | null;
  expiresInMs: number;
  apiDomain: string | null;
  /** The permissions granted, when the provider says. */
  scopes: string[] | null;
}

export type TokenOutcome =
  | { ok: true; grant: TokenGrant }
  /** The provider refused: `error` is its code, e.g. "invalid_code". */
  | { ok: false; kind: "refused"; error: string }
  /** No usable answer (network, timeout, a 5xx, a page that isn't JSON). */
  | { ok: false; kind: "unreachable"; error: string };

async function tokenRequest(fetch: FetchLike, url: string, form: Record<string, string>): Promise<TokenOutcome> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = res.status;
    text = await res.text();
  } catch (err) {
    return { ok: false, kind: "unreachable", error: err instanceof Error ? err.name : "network" };
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, kind: "unreachable", error: `http_${status}` };
  }
  // Zoho answers some refusals with 200 and an `error` field.
  if (typeof body.error === "string") {
    return status >= 500
      ? { ok: false, kind: "unreachable", error: body.error }
      : { ok: false, kind: "refused", error: body.error };
  }
  if (status >= 500) return { ok: false, kind: "unreachable", error: `http_${status}` };
  if (typeof body.access_token !== "string" || body.access_token.length === 0) {
    return { ok: false, kind: status >= 400 ? "refused" : "unreachable", error: `http_${status}` };
  }
  const expires = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in);
  return {
    ok: true,
    grant: {
      accessToken: body.access_token,
      refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
      expiresInMs: Number.isFinite(expires) && expires > 0 ? expires * 1000 : 3_600_000,
      apiDomain: typeof body.api_domain === "string" ? body.api_domain : null,
      scopes: typeof body.scope === "string" && body.scope ? body.scope.split(/[\s,]+/).filter(Boolean) : null,
    },
  };
}

export interface AppCredentials {
  clientId: string;
  clientSecret: string;
}

export function exchangeCode(
  fetch: FetchLike,
  provider: ProviderDefinition,
  region: ProviderRegion,
  app: AppCredentials,
  p: { code: string; redirectUri: string; codeVerifier: string },
): Promise<TokenOutcome> {
  return tokenRequest(fetch, region.accountsServer + provider.tokenPath, {
    grant_type: "authorization_code",
    client_id: app.clientId,
    client_secret: app.clientSecret,
    redirect_uri: p.redirectUri,
    code: p.code,
    code_verifier: p.codeVerifier,
  });
}

export function renewAccess(
  fetch: FetchLike,
  provider: ProviderDefinition,
  accountsServer: string,
  app: AppCredentials,
  refreshToken: string,
): Promise<TokenOutcome> {
  return tokenRequest(fetch, accountsServer + provider.tokenPath, {
    grant_type: "refresh_token",
    client_id: app.clientId,
    client_secret: app.clientSecret,
    refresh_token: refreshToken,
  });
}

export type RevokeOutcome = { ok: true } | { ok: false; error: string };

/**
 * Cancel a refresh token at the provider. A token the provider no longer
 * knows counts as cancelled. Tries each of the provider's cancel paths.
 */
export async function revokeToken(
  fetch: FetchLike,
  provider: ProviderDefinition,
  accountsServer: string,
  refreshToken: string,
): Promise<RevokeOutcome> {
  let last = "no cancel path";
  for (const path of provider.revokePaths) {
    try {
      const form = new URLSearchParams({ token: refreshToken }).toString();
      const res = await fetch(provider.revokeTokenIn === "query" ? `${accountsServer}${path}?${form}` : `${accountsServer}${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          ...(provider.revokeTokenIn === "body" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(provider.revokeTokenIn === "body" ? { body: form } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // Some answer with an empty body.
      }
      if (provider.revoked(res.status, body)) return { ok: true };
      if (typeof body.error === "string" && provider.goneErrors.includes(body.error)) return { ok: true };
      last = typeof body.error === "string" ? body.error : `http_${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.name : "network";
    }
  }
  return { ok: false, error: last };
}
