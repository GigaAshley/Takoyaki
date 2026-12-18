/**
 * zoho-crm/crm-api.ts — talking to Zoho CRM for one person.
 *
 * CRM lives on Zoho's general API host for the person's region (the one
 * their connection named, else the region's own), under /crm/v8. Only that
 * host is ever contacted, and redirects are never followed.
 *
 * Every request first takes a place under the person's daily cap: Zoho's
 * daily allowance is shared by the whole organisation and Zoho can't say how
 * much of it is left, so the count is kept here.
 *
 * Nothing here logs: failures carry Zoho's status and short code only, which
 * the handler returns to the agent (never to the log).
 */

const TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 8 * 60_000;

export const CRM_HOSTS: Record<string, string> = {
  us: "https://www.zohoapis.com",
  eu: "https://www.zohoapis.eu",
  in: "https://www.zohoapis.in",
  au: "https://www.zohoapis.com.au",
  jp: "https://www.zohoapis.jp",
  ca: "https://www.zohoapis.ca",
  sa: "https://www.zohoapis.sa",
  uk: "https://www.zohoapis.uk",
  ae: "https://www.zohoapis.ae",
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

/** Why a call to Zoho didn't work (or wasn't made). */
export class ZohoError extends Error {
  constructor(
    readonly kind: ZohoErrorKind,
    /** Zoho's own short explanation, when it gave one. For the agent only. */
    readonly detail: string | null,
    readonly status: number | null,
    /** Zoho's short code (e.g. INVALID_DATA), when it gave one. */
    readonly code: string | null = null,
  ) {
    super(`zoho ${kind}${status ? ` (${status})` : ""}`);
    this.name = "ZohoError";
  }
}

export interface Call {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  form?: FormData;
  transfer?: boolean;
}

/** Takes a place under the daily cap; false when it's full. */
export type Spend = () => boolean;

/** One person's CRM, in their region. */
export class CrmApi {
  constructor(
    private readonly fetch: CrmFetch,
    readonly host: string,
    private readonly accessToken: string,
    private readonly spend: Spend,
  ) {}

  /** A JSON answer, whole (an empty answer, e.g. CRM's 204 for "none", is {}). */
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

  /** The raw bytes of an answer, refused past `maxBytes`. */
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
    let url = `${this.host}/crm/v8${c.path}`;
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
      throw new ZohoError("unavailable", err instanceof Error && err.name === "TimeoutError" ? "Zoho took too long to answer" : null, null);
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

interface ZohoItem {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  details?: unknown;
}

/** Zoho's short code and words, plus which field it named, for the agent. */
function describe(item: ZohoItem): { code: string | null; detail: string | null } {
  const code = typeof item.code === "string" ? item.code : null;
  const message = typeof item.message === "string" ? item.message : null;
  const d = (item.details ?? {}) as Record<string, unknown>;
  // Field names and expected types only: never a value the agent sent.
  const where = [d.api_name, d.expected_data_type].filter((x): x is string => typeof x === "string").join(" ");
  const detail = [code, message, where ? `(${where})` : null].filter(Boolean).join(": ").slice(0, 300) || null;
  return { code, detail };
}

/** What a failed item (in a list answer, or a whole answer) means. */
export function errorFor(status: number, body: unknown): ZohoError {
  const b = (body ?? {}) as ZohoItem & { data?: ZohoItem[] };
  const item = Array.isArray(b.data) && b.data[0] && typeof b.data[0] === "object" ? b.data[0] : b;
  const { code, detail } = describe(item);
  return errorOfCode(status, code, detail);
}

export function errorOfCode(status: number, code: string | null, detail: string | null): ZohoError {
  const c = code ?? "";
  if (/^(INVALID_TOKEN|AUTHENTICATION_FAILURE|INVALID_OAUTHTOKEN)$/.test(c)) return new ZohoError("refused", detail, status, code);
  if (c === "OAUTH_SCOPE_MISMATCH") return new ZohoError("forbidden", detail, status, code);
  if (/^(NO_PERMISSION|PERMISSION_DENIED|NOT_ALLOWED|AUTHORIZATION_FAILED|RECORD_LOCKED|NOT_APPROVED)$/.test(c)) return new ZohoError("no_access", detail, status, code);
  if (/^(INVALID_URL_PATTERN|INVALID_MODULE|RECORD_NOT_FOUND|NOT_FOUND)$/.test(c)) return new ZohoError("not_found", detail, status, code);
  if (/^(ALREADY_MODIFIED|DUPLICATE_DATA|ID_ALREADY_CONVERTED)$/.test(c)) return new ZohoError("conflict", detail, status, code);
  if (/^(TOO_MANY_REQUESTS)$/.test(c)) return new ZohoError("rate_limited", detail, status, code);
  if (/^(FILE_SIZE_EXCEEDS|FILE_SIZE_MORE_THAN_ALLOWED_SIZE)$/.test(c) || status === 415) return new ZohoError("too_large", detail, status, code);
  if (/^(FEATURE_NOT_SUPPORTED|FEATURE_NOT_ENABLED|LICENSE_LIMIT_EXCEEDED)$/.test(c)) return new ZohoError("forbidden", detail, status, code);
  if (status === 401) return code === null ? new ZohoError("refused", detail, status) : new ZohoError("no_access", detail, status, code);
  if (status === 403) return new ZohoError("no_access", detail, status, code);
  if (status === 404) return new ZohoError("not_found", detail, status, code);
  if (status === 412) return new ZohoError("conflict", detail, status, code);
  if (status === 413) return new ZohoError("too_large", detail, status, code);
  if (status === 429) return new ZohoError("rate_limited", detail, status, code);
  if (status >= 500) return new ZohoError("unavailable", detail, status, code);
  return new ZohoError("rejected", detail, status, code);
}

/**
 * CRM answers a change with one entry per record, each saying how it went;
 * the whole answer can be 200 (or 207) with the entry failing. The first
 * entry, or a ZohoError when it failed.
 */
export function firstItem(body: { data?: ZohoItem[] } & Record<string, unknown>, key = "data"): Record<string, unknown> {
  const list = (body as Record<string, unknown>)[key];
  const item = Array.isArray(list) ? (list[0] as ZohoItem | undefined) : undefined;
  if (!item) throw new ZohoError("unavailable", "Zoho's answer had nothing in it", null);
  if (item.status === "error") {
    const { code, detail } = describe(item);
    throw errorOfCode(400, code, detail);
  }
  return item as Record<string, unknown>;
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
export type CrmFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
