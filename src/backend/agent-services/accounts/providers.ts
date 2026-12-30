/**
 * agent-services/accounts/providers.ts — the outside providers whose
 * accounts people can connect, each described once.
 *
 * A provider description says where its sign-in and token addresses are,
 * how its regions work, how a token is cancelled, how to read which account
 * a connection is, and its quirks. Everything else (the connect link, the
 * return trip's checks, storage, renewal, cancelling, status) is shared
 * machinery in this folder, so adding a provider is adding a description.
 *
 * The flow is the standard authorization-code one with PKCE: the person is
 * sent to `authorizeUrl` with the app's ID, the level's permissions, a
 * one-time marker and a code challenge; the provider sends them back to the
 * instance's return address with a short-lived code, which the backend
 * exchanges (with the app's secret and the code verifier) for a long-lived
 * refresh token at the account's region's server.
 */

/** One region an account can live in, with its own sign-in server. */
export interface ProviderRegion {
  /** The provider's own code for it, e.g. Zoho's "eu". */
  code: string;
  label: string;
  /** Origin of the region's sign-in and token server. */
  accountsServer: string;
}

export interface AccountInfo {
  /** e.g. the account's email address. */
  address: string | null;
  /** The provider's own id for the account, when it gives one. */
  accountId: string | null;
}

/** What the backend may fetch with: a stand-in in tests. */
export type FetchLike = (url: string, init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
}>;

export interface ProviderDefinition {
  /** lower-case, e.g. "zoho". Its app's ID and secret are kept as `provider-<name>` keys. */
  name: string;
  /** e.g. "Zoho". */
  title: string;
  /** For the admin: where to register the app, and what kind of app. */
  setupHint: string;
  /** Where every connect starts. */
  authorizeUrl: string;
  /** Extra fixed parameters on the connect link (e.g. ask for a long-lived token). */
  authorizeParams: Record<string, string>;
  /** How the provider joins several permissions in one parameter. */
  scopeSeparator: string;
  /** Permissions asked for on every connection, to read which account it is. */
  identityScopes: readonly string[];
  /** Every region an account can live in. A server not listed here is never contacted. */
  regions: readonly ProviderRegion[];
  /**
   * Which region the returned code belongs to, from the return address's
   * other parameters. Null when they name a region or server not in
   * `regions` (the code is then refused, never sent anywhere).
   */
  returnRegion(query: Record<string, string>): ProviderRegion | null;
  /** Path on the region's server for exchanging a code and renewing access. */
  tokenPath: string;
  /**
   * Paths on the region's server that cancel a refresh token, tried in order
   * until one works.
   */
  revokePaths: readonly string[];
  /** Where the token goes on a cancel: the address (`?token=`) or a form body. */
  revokeTokenIn: "query" | "body";
  /**
   * Whether a cancel answer is an explicit yes. Only that counts: a page or an
   * empty answer could be anything, unless the provider documents it as its yes.
   */
  revoked(status: number, body: Record<string, unknown>): boolean;
  /**
   * Whether cancelling one token ends the person's whole grant to the app, so
   * every token of theirs stops working (Google), rather than that token only
   * (Zoho).
   */
  cancelEndsWholeGrant: boolean;
  /** Token-endpoint error codes that mean the refresh token is gone (cancelled, expired). */
  goneErrors: readonly string[];
  /**
   * Whether an API address the provider names for an account is really the
   * provider's (it's handed to services as where to send the person's access).
   */
  apiDomainAllowed(url: string): boolean;
  /** Which account a connection is, using the identity permissions. */
  accountInfo(accessToken: string, region: ProviderRegion, fetch: FetchLike): Promise<AccountInfo>;
}

const ZOHO_REGIONS: ProviderRegion[] = [
  { code: "us", label: "United States", accountsServer: "https://accounts.zoho.com" },
  { code: "eu", label: "Europe", accountsServer: "https://accounts.zoho.eu" },
  { code: "in", label: "India", accountsServer: "https://accounts.zoho.in" },
  { code: "au", label: "Australia", accountsServer: "https://accounts.zoho.com.au" },
  { code: "jp", label: "Japan", accountsServer: "https://accounts.zoho.jp" },
  { code: "ca", label: "Canada", accountsServer: "https://accounts.zohocloud.ca" },
  { code: "sa", label: "Saudi Arabia", accountsServer: "https://accounts.zoho.sa" },
  { code: "uk", label: "United Kingdom", accountsServer: "https://accounts.zoho.uk" },
  { code: "ae", label: "United Arab Emirates", accountsServer: "https://accounts.zoho.ae" },
];

/**
 * Zoho. One "server-based" client in the API console serves every Zoho
 * service; each region the organisation's people live in must be switched
 * on for it there (multi-DC). Connects start at the US server, which sends
 * the person to their own region and reports it back as `location` and
 * `accounts-server`; the code only works at that server. Refresh tokens
 * never expire on their own, and a person can hold at most 20 per client
 * (a 21st silently cancels the oldest).
 */
export const zoho: ProviderDefinition = {
  name: "zoho",
  title: "Zoho",
  setupHint:
    "In Zoho's API console (api-console.zoho.com), add a Server-based Application, paste the return address below as its redirect address, and switch on every region your people's accounts are in (Settings → Multi-DC).",
  authorizeUrl: "https://accounts.zoho.com/oauth/v2/auth",
  // A refresh token, and the approval screen every time (so a reconnect
  // gets one too).
  authorizeParams: { access_type: "offline", prompt: "consent" },
  scopeSeparator: ",",
  identityScopes: ["AaaServer.profile.READ"],
  regions: ZOHO_REGIONS,
  returnRegion(query) {
    const location = query["location"];
    const server = query["accounts-server"];
    const byCode = location ? ZOHO_REGIONS.find((r) => r.code === location) : undefined;
    const byServer = server ? ZOHO_REGIONS.find((r) => r.accountsServer === server.replace(/\/+$/, "")) : undefined;
    if (location && !byCode) return null;
    if (server && !byServer) return null;
    if (byCode && byServer && byCode !== byServer) return null;
    // Neither given: an account on the server the connect started at.
    return byCode ?? byServer ?? ZOHO_REGIONS[0];
  },
  tokenPath: "/oauth/v2/token",
  // Zoho documents both; whichever answers is used.
  revokePaths: ["/oauth/v2/token/revoke", "/oauth/v2/revoke/token"],
  revokeTokenIn: "query",
  revoked: (status, body) => status >= 200 && status < 300 && body.status === "success",
  cancelEndsWholeGrant: false,
  goneErrors: ["invalid_code", "invalid_grant"],
  apiDomainAllowed(url) {
    try {
      const u = new URL(url);
      return u.protocol === "https:" && /^www\.zohoapis\.(com|eu|in|com\.au|jp|ca|sa|uk|ae)$/.test(u.hostname) && !u.port;
    } catch {
      return false;
    }
  },
  async accountInfo(accessToken, region, fetch) {
    const res = await fetch(`${region.accountsServer}/oauth/user/info`, {
      method: "GET",
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { address: null, accountId: null };
    const body = JSON.parse(await res.text()) as { Email?: unknown; ZUID?: unknown };
    return {
      address: typeof body.Email === "string" ? body.Email : null,
      accountId: body.ZUID !== undefined && body.ZUID !== null ? String(body.ZUID) : null,
    };
  },
};

const GOOGLE_REGION: ProviderRegion = { code: "global", label: "Google", accountsServer: "https://oauth2.googleapis.com" };

/**
 * Google. One OAuth web client in the instance's own Google Cloud project;
 * Google has one sign-in service for everyone, so there are no regions. Its
 * approval screen lets the person untick permissions, which the shared
 * machinery handles (the level drops to what was granted). A refresh token
 * lasts until cancelled, unused for six months, or (with Gmail permissions)
 * the person changes their password; an app left in Testing gets 7-day ones.
 * A person can hold 100 per client; more silently cancels the oldest.
 */
export const google: ProviderDefinition = {
  name: "google",
  title: "Google",
  setupHint:
    "In Google Cloud's console (console.cloud.google.com), make a project, switch on the API of each Google service you use (for Gmail, the Gmail API), set up the OAuth consent screen, and add an OAuth client of type Web application with the return address below as an authorised redirect address. Put the app In production: an app left in Testing disconnects everyone every 7 days. Google's review isn't needed for a few people: up to 100 can connect an unreviewed app, each seeing a one-time \"unverified app\" warning; beyond that Google requires its review and, for mail, a yearly security assessment. A Google Workspace organisation can choose Internal instead, so only its own people can connect, with no warning or review. Changing a Google password disconnects that person from Gmail until they reconnect.",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  // A refresh token, and the approval screen every time (so a reconnect gets one too).
  authorizeParams: { access_type: "offline", prompt: "consent" },
  scopeSeparator: " ",
  // Google reports "email" back under its full name, so it's asked for by that.
  identityScopes: ["openid", "https://www.googleapis.com/auth/userinfo.email"],
  regions: [GOOGLE_REGION],
  // Google's return carries no region.
  returnRegion: () => GOOGLE_REGION,
  tokenPath: "/token",
  revokePaths: ["/revoke"],
  revokeTokenIn: "body",
  // Google answers a cancel with an empty 200.
  revoked: (status) => status === 200,
  // Cancelling any token ends the person's whole grant to the app.
  cancelEndsWholeGrant: true,
  // invalid_grant: cancelled or expired; invalid_token: a cancel of one already gone.
  goneErrors: ["invalid_grant", "invalid_token"],
  // Each Google service has its own fixed address; Google names none.
  apiDomainAllowed: () => false,
  async accountInfo(accessToken, _region, fetch) {
    const res = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { address: null, accountId: null };
    const body = JSON.parse(await res.text()) as { email?: unknown; email_verified?: unknown; sub?: unknown };
    return {
      address: typeof body.email === "string" && body.email_verified !== false ? body.email : null,
      accountId: typeof body.sub === "string" ? body.sub : null,
    };
  },
};

const ALL: readonly ProviderDefinition[] = [zoho, google];
let providers = new Map(ALL.map((p) => [p.name, p]));

export function getProvider(name: string): ProviderDefinition | null {
  return providers.get(name) ?? null;
}

export function listProviders(): ProviderDefinition[] {
  return [...providers.values()];
}

/** The key-store "service" a provider's app ID and secret are kept under. */
export const providerKeyService = (provider: string) => `provider-${provider}`;
export const APP_ID_KEY = "CLIENT_ID";
export const APP_SECRET_KEY = "CLIENT_SECRET";

/** Swap the providers (tests: a stand-in provider). Null restores the real ones. */
export function setProvidersForTest(list: readonly ProviderDefinition[] | null): void {
  providers = new Map((list ?? ALL).map((p) => [p.name, p]));
}
