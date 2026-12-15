/**
 * zoho-cliq/cliq-api.ts — talking to Zoho Cliq for one person.
 *
 * Cliq's newest API has no message history and its older one has no search,
 * so both are used: `v: 2` or `v: 3` on each call. Only the person's own
 * region's host is ever contacted, and redirects are never followed.
 *
 * Nothing here logs: failures carry Zoho's status and short code only, which
 * the handler returns to the agent (never to the log).
 */

const TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 8 * 60_000;

/**
 * Each Zoho region's Cliq host. Cliq's docs don't list the UAE; its host
 * follows Zoho's pattern for the region.
 */
export const CLIQ_HOSTS: Record<string, string> = {
  us: "https://cliq.zoho.com",
  eu: "https://cliq.zoho.eu",
  in: "https://cliq.zoho.in",
  au: "https://cliq.zoho.com.au",
  jp: "https://cliq.zoho.jp",
  ca: "https://cliq.zohocloud.ca",
  sa: "https://cliq.zoho.sa",
  uk: "https://cliq.zoho.uk",
  ae: "https://cliq.zoho.ae",
};

export type ZohoErrorKind = "refused" | "forbidden" | "no_access" | "not_found" | "rejected" | "rate_limited" | "too_large" | "unavailable";

/** Why a call to Zoho didn't work. */
export class ZohoError extends Error {
  constructor(
    readonly kind: ZohoErrorKind,
    /** Zoho's own short explanation, when it gave one. For the agent only. */
    readonly detail: string | null,
    readonly status: number | null,
  ) {
    super(`zoho ${kind}${status ? ` (${status})` : ""}`);
    this.name = "ZohoError";
  }
}

export interface Call {
  v: 2 | 3;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  form?: FormData;
  transfer?: boolean;
}

/** One person's Cliq, in their region. */
export class CliqApi {
  constructor(
    private readonly fetch: CliqFetch,
    readonly host: string,
    private readonly accessToken: string,
  ) {}

  /** A JSON answer, whole (an empty answer is {}). */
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
    let url = `${this.host}/api/v${c.v}${c.path}`;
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
        signal: AbortSignal.timeout(c.transfer ? TRANSFER_TIMEOUT_MS : TIMEOUT_MS),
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

function errorFor(status: number, body: unknown): ZohoError {
  const b = (body ?? {}) as { code?: unknown; message?: unknown; errors?: Array<{ code?: unknown; message?: unknown }> };
  const first = Array.isArray(b.errors) ? b.errors[0] : b;
  const code = typeof first?.code === "string" ? first.code : null;
  const message = typeof first?.message === "string" ? first.message : null;
  const detail = [code, message].filter(Boolean).join(": ").slice(0, 300) || null;
  if (status === 401) {
    // Only a bad or missing token means the access itself was refused.
    return code === null || /token|oauth|authent/i.test(code) ? new ZohoError("refused", detail, status) : new ZohoError("no_access", detail, status);
  }
  if (status === 403) return /scope|plan|policy|disabled|not_supported/i.test(code ?? "") ? new ZohoError("forbidden", detail, status) : new ZohoError("no_access", detail, status);
  if (status === 404) return new ZohoError("not_found", detail, status);
  if (status === 413) return new ZohoError("too_large", detail, status);
  if (status === 429) return new ZohoError("rate_limited", detail, status);
  if (status >= 500) return new ZohoError("unavailable", detail, status);
  return new ZohoError("rejected", detail, status);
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
export type CliqFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
