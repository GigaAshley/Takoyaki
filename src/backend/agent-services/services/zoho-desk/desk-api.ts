/**
 * zoho-desk/desk-api.ts — talking to Zoho Desk for one person.
 *
 * Desk lives on its own host for each region (desk.zoho.com, desk.zoho.eu,
 * ...), under /api/v1. The connection is bound to one Desk organisation when
 * the person approves it, so no organisation is named on requests. Only that
 * host is ever contacted, and redirects are never followed.
 *
 * Every request first takes a place under the person's daily cap: Desk's
 * daily credits are shared by the whole organisation and Desk can't say how
 * many are left, so the count is kept here.
 *
 * Nothing here logs: failures carry Desk's status and short code only, which
 * the handler returns to the agent (never to the log).
 */

const TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 8 * 60_000;

export const DESK_HOSTS: Record<string, string> = {
  us: "https://desk.zoho.com",
  eu: "https://desk.zoho.eu",
  in: "https://desk.zoho.in",
  au: "https://desk.zoho.com.au",
  jp: "https://desk.zoho.jp",
  ca: "https://desk.zohocloud.ca",
  sa: "https://desk.zoho.sa",
  uk: "https://desk.zoho.uk",
  ae: "https://desk.zoho.ae",
};

export type ZohoErrorKind =
  | "refused"
  | "forbidden"
  | "no_access"
  | "not_found"
  | "conflict"
  | "rejected"
  | "rate_limited"
  | "too_large"
  | "daily_limit"
  | "unavailable";

/** Why a call to Desk didn't work (or wasn't made). */
export class ZohoError extends Error {
  constructor(
    readonly kind: ZohoErrorKind,
    /** Desk's own short explanation, when it gave one. For the agent only. */
    readonly detail: string | null,
    readonly status: number | null,
    /** Desk's short code (e.g. INVALID_DATA), when it gave one. */
    readonly code: string | null = null,
  ) {
    super(`zoho ${kind}${status ? ` (${status})` : ""}`);
    this.name = "ZohoError";
  }
}

export interface Call {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Under /api/v1, e.g. /tickets/123. */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  form?: FormData;
  transfer?: boolean;
}

/** Takes a place under the daily cap; false when it's full. */
export type Spend = () => boolean;

/** One person's Desk, in their region. */
export class DeskApi {
  constructor(
    private readonly fetch: DeskFetch,
    readonly host: string,
    private readonly accessToken: string,
    private readonly spend: Spend,
  ) {}

  /** A JSON answer, whole (an empty answer, e.g. Desk's 204 for "none", is {}). */
  async call<T = Record<string, unknown>>(c: Call): Promise<T> {
    const res = await this.send(c);
    const text = await res.text();
    let body: unknown = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      if (res.ok || res.status >= 500) throw new ZohoError("unavailable", null, res.status);
    }
    if (!res.ok) throw errorFor(res.status, body);
    return (body ?? {}) as T;
  }

  /** The raw bytes at a path on this Desk, refused past `maxBytes`. */
  async bytes(c: Call, maxBytes: number): Promise<{ bytes: Buffer; type: string | null; disposition: string | null }> {
    const res = await this.send({ ...c, transfer: true });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      let body: unknown = {};
      try {
        body = JSON.parse(t);
      } catch {
        // not JSON
      }
      throw errorFor(res.status, body);
    }
    const length = Number(res.headers?.get("content-length") ?? NaN);
    if (Number.isFinite(length) && length > maxBytes) throw new ZohoError("too_large", `over ${maxBytes} bytes`, null);
    const bytes = await readCapped(res, maxBytes);
    return { bytes, type: res.headers?.get("content-type") ?? null, disposition: res.headers?.get("content-disposition") ?? null };
  }

  private async send(c: Call): Promise<ResponseLike> {
    if (!this.spend()) throw new ZohoError("daily_limit", null, null);
    let url = `${this.host}/api/v1${c.path}`;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(c.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    if (qs.size > 0) url += `?${qs}`;
    const headers: Record<string, string> = {
      Authorization: `Zoho-oauthtoken ${this.accessToken}`,
      Accept: c.transfer ? "*/*" : "application/json",
    };
    let body: string | FormData | undefined;
    if (c.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(c.json);
    } else if (c.form) {
      body = c.form;
    }
    try {
      return await this.fetch(url, {
        method: c.method,
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(c.transfer || c.form ? TRANSFER_TIMEOUT_MS : TIMEOUT_MS),
      });
    } catch (err) {
      throw new ZohoError("unavailable", err instanceof Error && err.name === "TimeoutError" ? "Desk took too long to answer" : null, null);
    }
  }
}

/** The whole body, stopping as soon as it passes `maxBytes`. */
async function readCapped(res: ResponseLike, maxBytes: number): Promise<Buffer> {
  if (!res.body) {
    const whole = Buffer.from(await res.arrayBuffer());
    if (whole.byteLength > maxBytes) throw new ZohoError("too_large", `over ${maxBytes} bytes`, null);
    return whole;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ZohoError("too_large", `over ${maxBytes} bytes`, null);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

/** Desk's short code and words, plus which fields it named, for the agent. */
function describe(body: unknown): { code: string | null; detail: string | null } {
  const b = (body ?? {}) as Record<string, unknown>;
  const code = typeof b.errorCode === "string" ? b.errorCode : null;
  const message = typeof b.message === "string" ? b.message : null;
  // Field names and what's wrong with them only: never a value the agent sent.
  const errors = Array.isArray(b.errors) ? (b.errors as Array<Record<string, unknown>>) : [];
  const where = errors
    .slice(0, 5)
    .map((e) => [e.fieldName, e.errorType].filter((x): x is string => typeof x === "string").join(" "))
    .filter(Boolean)
    .join(", ");
  const detail = [code, message, where ? `(${where})` : null].filter(Boolean).join(": ").slice(0, 300) || null;
  return { code, detail };
}

/** What a failed answer means. */
export function errorFor(status: number, body: unknown): ZohoError {
  const { code, detail } = describe(body);
  const c = code ?? "";
  if (/^(INVALID_OAUTH|UNAUTHORIZED)$/.test(c) && status === 401) return new ZohoError("refused", detail, status, code);
  if (/^(SCOPE_MISMATCH|OAUTH_ORG_MISMATCH|LICENSE_ACCESS_LIMITED|FEATURE_NOT_SUPPORTED|FEATURE_NOT_ENABLED)$/.test(c)) return new ZohoError("forbidden", detail, status, code);
  if (/^(FORBIDDEN|UNAUTHORIZED|NO_PERMISSION|PERMISSION_DENIED)$/.test(c)) return new ZohoError("no_access", detail, status, code);
  if (/^(URL_NOT_FOUND|RESOURCE_NOT_FOUND|NOT_FOUND)$/.test(c)) return new ZohoError("not_found", detail, status, code);
  if (/^(DUPLICATE_DATA|DUPLICATE_CONTRACT|ALREADY_EXISTS)$/.test(c)) return new ZohoError("conflict", detail, status, code);
  if (/^(THRESHOLD_EXCEEDED|TOO_MANY_REQUESTS|API_LIMIT_EXCEEDED)$/.test(c)) return new ZohoError("rate_limited", detail, status, code);
  if (c === "RESOURCE_SIZE_EXCEEDED") return new ZohoError("too_large", detail, status, code);
  if (status === 401) return new ZohoError("refused", detail, status, code);
  if (status === 403) return new ZohoError("no_access", detail, status, code);
  if (status === 404) return new ZohoError("not_found", detail, status, code);
  if (status === 409) return new ZohoError("conflict", detail, status, code);
  if (status === 413) return new ZohoError("too_large", detail, status, code);
  if (status === 429) return new ZohoError("rate_limited", detail, status, code);
  if (status >= 500) return new ZohoError("unavailable", detail, status, code);
  return new ZohoError("rejected", detail, status, code);
}

/** What the API needs from fetch (real fetch, or a stand-in in tests). */
export interface RequestInitLike {
  method: string;
  headers?: Record<string, string>;
  body?: string | FormData;
  redirect?: "error";
  signal?: AbortSignal;
}
export interface ResponseLike {
  status: number;
  ok: boolean;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type DeskFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
