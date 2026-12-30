/**
 * gmail/gmail-api.ts — talking to the Gmail API for one person.
 *
 * Only Google's Gmail host is ever contacted, and redirects are never
 * followed. Nothing here logs: failures carry Google's status, its reason
 * code and its short message only, which the handler returns to the agent
 * (never to the log).
 */

const TIMEOUT_MS = 30_000;
/** Uploads of a whole message (up to Gmail's 35 MB) get longer. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

export const GMAIL_HOST = "https://gmail.googleapis.com";
const BASE = "/gmail/v1/users/me";

export type GmailErrorKind = "refused" | "forbidden" | "not_found" | "rejected" | "rate_limited" | "sending_limit" | "unavailable";

/** Why a call to Gmail didn't work. */
export class GmailError extends Error {
  constructor(
    /**
     * "refused" (401: access gone), "forbidden" (403: a permission the
     * connection lacks, or the account's admin), "not_found", "rejected"
     * (other 4xx), "rate_limited", "sending_limit" (Gmail's own daily send
     * limit), "unavailable".
     */
    readonly kind: GmailErrorKind,
    /** Google's own short explanation, when it gave one. For the agent only. */
    readonly detail: string | null,
    readonly status: number | null,
    /** Google's reason code, e.g. "insufficientPermissions". */
    readonly reason: string | null = null,
  ) {
    super(`gmail ${kind}${status ? ` (${status})` : ""}`);
    this.name = "GmailError";
  }
}

export interface GmailCall {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Under /gmail/v1/users/me. */
  path: string;
  query?: Record<string, string | number | boolean | string[] | undefined>;
  json?: unknown;
}

/** One person's Gmail. */
export class GmailApi {
  constructor(
    private readonly fetch: GmailFetch,
    private readonly accessToken: string,
  ) {}

  /** A JSON answer (an empty one is {}). */
  async call<T = Record<string, unknown>>(c: GmailCall): Promise<T> {
    let body: string | undefined;
    const headers: Record<string, string> = {};
    if (c.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(c.json);
    }
    return this.answer<T>(await this.send(`${GMAIL_HOST}${BASE}${c.path}${queryOf(c.query)}`, c.method, headers, body, TIMEOUT_MS));
  }

  /**
   * A whole message sent up as it is (raw RFC 822), with the JSON that goes
   * with it (a thread, a draft id): Google's multipart upload, which takes
   * messages up to 35 MB.
   */
  async upload<T = Record<string, unknown>>(c: { method: "POST" | "PUT"; path: string; meta: unknown; message: Buffer }): Promise<T> {
    const boundary = `takoyaki-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(c.meta)}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
      c.message,
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    const res = await this.send(
      `${GMAIL_HOST}/upload${BASE}${c.path}?uploadType=multipart`,
      c.method,
      { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
      UPLOAD_TIMEOUT_MS,
    );
    return this.answer<T>(res);
  }

  private async answer<T>(res: ResponseLike): Promise<T> {
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      if (res.ok || res.status >= 500) throw new GmailError("unavailable", null, res.status);
    }
    if (!res.ok) throw errorFor(res.status, parsed);
    return parsed as T;
  }

  private async send(url: string, method: string, headers: Record<string, string>, body: string | Buffer | undefined, timeout: number): Promise<ResponseLike> {
    try {
      return await this.fetch(url, {
        method,
        headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json", ...headers },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new GmailError("unavailable", err instanceof Error && err.name === "TimeoutError" ? "Gmail took too long to answer" : null, null);
    }
  }
}

function queryOf(q: GmailCall["query"]): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(q ?? {})) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const one of v) qs.append(k, one);
    else qs.set(k, String(v));
  }
  return qs.size > 0 ? `?${qs}` : "";
}

/** Google's sending limits: "Daily user sending limit exceeded" and the like. */
const SENDING_LIMIT = /sending limit|limit for sending|daily user sending|mail sending/i;

export function errorFor(status: number, body: unknown): GmailError {
  const e = (body as { error?: { message?: unknown; status?: unknown; errors?: Array<{ reason?: unknown; message?: unknown }> } } | null)?.error;
  const message = typeof e?.message === "string" ? e.message.slice(0, 300) : null;
  const reason = typeof e?.errors?.[0]?.reason === "string" ? e.errors[0].reason : typeof e?.status === "string" ? e.status : null;
  const detail = message ?? reason;
  if (SENDING_LIMIT.test(message ?? "")) return new GmailError("sending_limit", detail, status, reason);
  if (status === 401) return new GmailError("refused", detail, status, reason);
  if (status === 429 || reason === "rateLimitExceeded" || reason === "userRateLimitExceeded") return new GmailError("rate_limited", detail, status, reason);
  if (status === 403) return new GmailError("forbidden", detail, status, reason);
  if (status === 404) return new GmailError("not_found", detail, status, reason);
  if (status >= 500) return new GmailError("unavailable", detail, status, reason);
  return new GmailError("rejected", detail, status, reason);
}

/** Gmail's base64url (bodies, attachments, raw messages) as bytes. */
export const fromB64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** What the API needs from fetch (real fetch, or a stand-in in tests). */
export interface RequestInitLike {
  method: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  redirect?: "error";
  signal?: AbortSignal;
}
export interface ResponseLike {
  status: number;
  ok: boolean;
  text(): Promise<string>;
}
export type GmailFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
