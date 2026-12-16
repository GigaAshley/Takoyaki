/**
 * zoho-mail/zoho-api.ts — talking to Zoho Mail's REST API for one person.
 *
 * Zoho's ids (messages, folders, labels, accounts) are 19-digit numbers,
 * past what a JavaScript number holds exactly, so every answer is read with
 * big numbers kept as their digits, and ids are written back as bare digits.
 *
 * Nothing here logs: failures carry Zoho's status and its short description
 * only, which the handler returns to the agent (never to the log).
 */

const TIMEOUT_MS = 30_000;

/** Each Zoho region's mail API host. Only these are ever contacted. */
export const MAIL_HOSTS: Record<string, string> = {
  us: "https://mail.zoho.com",
  eu: "https://mail.zoho.eu",
  in: "https://mail.zoho.in",
  au: "https://mail.zoho.com.au",
  jp: "https://mail.zoho.jp",
  ca: "https://mail.zohocloud.ca",
  sa: "https://mail.zoho.sa",
  uk: "https://mail.zoho.uk",
};

/** Why a call to Zoho didn't work. */
export class ZohoError extends Error {
  constructor(
    /** "refused" (401), "forbidden" (403), "not_found", "rejected" (other 4xx), "rate_limited", "unavailable". */
    readonly kind: "refused" | "forbidden" | "not_found" | "rejected" | "rate_limited" | "unavailable",
    /** Zoho's own short explanation, when it gave one. For the agent only. */
    readonly detail: string | null,
    readonly status: number | null,
  ) {
    super(`zoho ${kind}${status ? ` (${status})` : ""}`);
    this.name = "ZohoError";
  }
}

/** A Zoho id to send as a bare number. */
export class ZohoId {
  constructor(readonly digits: string) {
    if (!/^\d{1,25}$/.test(digits)) throw new Error("not a Zoho id");
  }
}
export const zid = (digits: string) => new ZohoId(digits);

const ID_MARK = "\u0000zid:";

/** JSON with ZohoIds written as bare digits. */
export function zohoJson(body: unknown): string {
  const text = JSON.stringify(body, (_k, v: unknown) => (v instanceof ZohoId ? `${ID_MARK}${v.digits}` : v));
  return text.replace(/"\\u0000zid:(\d+)"/g, "$1");
}

/** JSON.parse keeping integers too big for a number as their digits. */
export function parseZohoJson(text: string): unknown {
  return JSON.parse(text, (_k, v: unknown, ctx?: { source?: string }) =>
    typeof v === "number" && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/.test(ctx.source) ? ctx.source : v,
  );
}

export interface ZohoCall {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  bytes?: Buffer;
}

/** One person's Zoho Mail, in their region. */
export class ZohoMailApi {
  constructor(
    private readonly fetch: MailFetch,
    readonly host: string,
    private readonly accessToken: string,
  ) {}

  /** The `data` of a JSON answer. */
  async call<T = unknown>(c: ZohoCall): Promise<T> {
    const res = await this.send(c);
    const text = await res.text();
    let body: { status?: { code?: unknown; description?: unknown }; data?: unknown } = {};
    try {
      body = text ? (parseZohoJson(text) as typeof body) : {};
    } catch {
      if (res.status >= 500 || res.ok) throw new ZohoError("unavailable", null, res.status);
    }
    const code = typeof body.status?.code === "number" ? body.status.code : res.status;
    if (!res.ok || code >= 400) throw errorFor(code, body);
    return body.data as T;
  }

  /** The raw bytes of an answer (attachments, inline pictures). */
  async bytes(c: ZohoCall): Promise<Buffer> {
    // Any type: Zoho answers 406 when the file isn't the JSON we'd otherwise ask for.
    const res = await this.send(c, "*/*");
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) {
      let body: { status?: { code?: unknown; description?: unknown }; data?: unknown } = {};
      try {
        body = parseZohoJson(buf.toString("utf8")) as typeof body;
      } catch {
        // not JSON
      }
      throw errorFor(res.status, body);
    }
    return buf;
  }

  private async send(c: ZohoCall, accept = "application/json"): Promise<ResponseLike> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(c.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    const url = `${this.host}/api${c.path}${qs.size > 0 ? `?${qs}` : ""}`;
    const headers: Record<string, string> = { Authorization: `Zoho-oauthtoken ${this.accessToken}`, Accept: accept };
    let body: string | Buffer | undefined;
    if (c.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = zohoJson(c.json);
    } else if (c.bytes) {
      headers["Content-Type"] = "application/octet-stream";
      body = c.bytes;
    }
    try {
      // Never followed: only Zoho's own mail host is ever talked to.
      return await this.fetch(url, { method: c.method, headers, body, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new ZohoError("unavailable", err instanceof Error && err.name === "TimeoutError" ? "Zoho took too long to answer" : null, null);
    }
  }
}

function errorFor(code: number, body: { status?: { description?: unknown }; data?: unknown }): ZohoError {
  const data = body.data as { moreInfo?: unknown; errorCode?: unknown } | undefined;
  const parts = [body.status?.description, data?.moreInfo, data?.errorCode].filter(
    (p): p is string => typeof p === "string" && p.length > 0,
  );
  const detail = parts.length > 0 ? parts.join(": ").slice(0, 300) : null;
  if (code === 401) return new ZohoError("refused", detail, code);
  if (code === 403) return new ZohoError("forbidden", detail, code);
  if (code === 404) return new ZohoError("not_found", detail, code);
  if (code === 429) return new ZohoError("rate_limited", detail, code);
  if (code >= 500) return new ZohoError("unavailable", detail, code);
  return new ZohoError("rejected", detail, code);
}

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
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type MailFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
