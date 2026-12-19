/**
 * zoho-connect/connect-api.ts — talking to Zoho Connect for one person.
 *
 * Connect lives on its own host in each region, under /pulse/api. Every call
 * names a network (Connect's "scope"). Only the person's own region's host is
 * ever contacted, and redirects are never followed.
 *
 * Connect takes its parameters as named values: in the address for reading,
 * and as a form for changes (Connect reads either; a form keeps long posts
 * out of the address). It often answers a refusal with 200 and a
 * `result: "failure"`, so every answer is checked for one.
 *
 * Nothing here logs: failures carry Zoho's status and short code only, which
 * the handler returns to the agent (never to the log).
 */

const TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 8 * 60_000;
/** The most a call's values take in its address before the words move to the form. */
const MAX_ADDRESS_PARAMS = 6000;

/**
 * Each Zoho region's Connect host (Connect's "server domains" page). The UK
 * isn't listed there; its host follows Zoho's pattern for the region.
 */
export const CONNECT_HOSTS: Record<string, string> = {
  us: "https://connect.zoho.com",
  eu: "https://connect.zoho.eu",
  in: "https://connect.zoho.in",
  au: "https://connect.zoho.com.au",
  jp: "https://connect.zoho.jp",
  ca: "https://connect.zohocloud.ca",
  sa: "https://connect.zoho.sa",
  uk: "https://connect.zoho.uk",
  ae: "https://connect.zoho.ae",
};

export type ZohoErrorKind = "refused" | "forbidden" | "no_access" | "not_found" | "rejected" | "rate_limited" | "too_large" | "unavailable";

/** Why a call to Zoho didn't work. */
export class ZohoError extends Error {
  constructor(
    readonly kind: ZohoErrorKind,
    /** Zoho's own short explanation, when it gave one. For the agent only. */
    readonly detail: string | null,
    readonly status: number | null,
    /** Zoho's short code (e.g. ACCESS_DENIED), when it gave one. */
    readonly code: string | null = null,
  ) {
    super(`zoho ${kind}${status ? ` (${status})` : ""}`);
    this.name = "ZohoError";
  }
}

export type Params = Record<string, string | number | boolean | undefined>;

export interface Call {
  method: "GET" | "POST";
  /** Under /pulse/api, e.g. "/v1/singleStream". */
  path: string;
  params?: Params;
  /** Files, sent as a multipart form (the params then go in the address). */
  files?: { field: string; bytes: Buffer; name: string }[];
  transfer?: boolean;
  /**
   * Everything in the address, as Connect's own examples send it (for calls
   * that change what already exists); these go in the form instead only when
   * the address would be too long.
   */
  formOnly?: string[];
}

/** One person's Connect, in their region. */
export class ConnectApi {
  constructor(
    private readonly fetch: ConnectFetch,
    readonly host: string,
    private readonly accessToken: string,
  ) {}

  /** A JSON answer, whole, or a ZohoError when Zoho refused (even with a 200). */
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
    const refused = failureIn(body);
    if (refused) throw errorOfCode(res.status, refused.code, refused.detail);
    return (body ?? {}) as T;
  }

  /** The raw bytes at a path on the person's own Connect host, refused past `maxBytes`. */
  async bytes(pathAndQuery: string, maxBytes: number): Promise<{ bytes: Buffer; type: string | null; disposition: string | null }> {
    const res = await this.raw(`${this.host}${pathAndQuery}`, { method: "GET", transfer: true });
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
    const type = res.headers?.get("content-type") ?? null;
    // Connect answers a refused download with its usual JSON failure, under a 200.
    if (/json/i.test(type ?? "")) {
      let body: unknown = null;
      try {
        body = JSON.parse(bytes.toString("utf8"));
      } catch {
        // a JSON file, not an answer
      }
      const refused = failureIn(body);
      if (refused) throw errorOfCode(res.status, refused.code, refused.detail);
    }
    return { bytes, type, disposition: res.headers?.get("content-disposition") ?? null };
  }

  private send(c: Call): Promise<ResponseLike> {
    const named = new URLSearchParams();
    const inAddress = new URLSearchParams();
    const all = Object.entries(c.params ?? {}).filter((e): e is [string, string | number | boolean] => e[1] !== undefined);
    if (c.formOnly) {
      const whole = new URLSearchParams(all.map(([k, v]) => [k, String(v)]));
      const fits = whole.toString().length <= MAX_ADDRESS_PARAMS;
      for (const [k, v] of all) (fits || !c.formOnly.includes(k) ? inAddress : named).set(k, String(v));
    } else {
      for (const [k, v] of all) named.set(k, String(v));
    }
    let url = `${this.host}/pulse/api${c.path}`;
    if (c.method === "GET" || c.files) {
      if (named.size > 0) url += `?${named}`;
    } else if (inAddress.size > 0) {
      url += `?${inAddress}`;
    }
    let body: string | FormData | undefined;
    let type: string | undefined;
    if (c.files) {
      const form = new FormData();
      for (const f of c.files) form.append(f.field, new Blob([new Uint8Array(f.bytes)]), f.name);
      body = form;
    } else if (c.method === "POST") {
      body = named.toString();
      type = "application/x-www-form-urlencoded";
    }
    return this.raw(url, { method: c.method, body, type, transfer: c.transfer || !!c.files });
  }

  private async raw(url: string, o: { method: string; body?: string | FormData; type?: string; transfer?: boolean }): Promise<ResponseLike> {
    const headers: Record<string, string> = {
      Authorization: `Zoho-oauthtoken ${this.accessToken}`,
      Accept: o.transfer ? "*/*" : "application/json",
    };
    if (o.type) headers["Content-Type"] = o.type;
    try {
      return await this.fetch(url, {
        method: o.method,
        headers,
        body: o.body,
        redirect: "error",
        signal: AbortSignal.timeout(o.transfer ? TRANSFER_TIMEOUT_MS : TIMEOUT_MS),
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

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" && v ? v : null);

/** Zoho's short code and words, for the agent (never a value the agent sent). */
function describe(item: Json): { code: string | null; detail: string | null } {
  const code = text(item.errorCode) ?? text(item.code);
  const message = text(item.reason) ?? text(item.msg) ?? text(item.message);
  const detail = [code, message].filter(Boolean).join(": ").slice(0, 300) || null;
  return { code, detail };
}

/**
 * A refusal inside a 200: `result: "failure"` on the answer itself or on the
 * one object it's wrapped in (`{"addBoard": {"result": "failure", …}}`).
 */
export function failureIn(body: unknown): { code: string | null; detail: string | null } | null {
  if (!isObj(body)) return null;
  if (body.result === "failure") return describe(body);
  for (const v of Object.values(body)) if (isObj(v) && v.result === "failure") return describe(v);
  return null;
}

/** What a failed answer means. */
export function errorFor(status: number, body: unknown): ZohoError {
  const b = isObj(body) ? body : {};
  const inner = failureIn(b) ?? describe(b);
  return errorOfCode(status, inner.code, inner.detail);
}

export function errorOfCode(status: number, code: string | null, detail: string | null): ZohoError {
  const c = code ?? "";
  const words = (detail ?? "").toLowerCase();
  if (/^(INVALID_TOKEN|INVALID_OAUTHTOKEN|AUTHENTICATION_FAILURE|OAUTH_TOKEN_EXPIRED)$/.test(c)) return new ZohoError("refused", detail, status, code);
  if (/^(OAUTH_SCOPE_MISMATCH|INVALID_OAUTHSCOPE|UPGRADE_PLAN|FEATURE_NOT_ENABLED|LICENSE_LIMIT_EXCEEDED)$/.test(c) || words.includes("insufficient license") || words.includes("has been disabled")) {
    return new ZohoError("forbidden", detail, status, code);
  }
  if (/THROTTL|RATE_LIMIT|TOO_MANY_REQUESTS/.test(c) || status === 429) return new ZohoError("rate_limited", detail, status, code);
  if (/^(ACCESS_DENIED|NO_PERMISSION|PERMISSION_DENIED|NOT_ALLOWED)$/.test(c) || /^YOU_DONTHAVE_PERMISSION/.test(c) || words.includes("access denied")) {
    return new ZohoError("no_access", detail, status, code);
  }
  if (/NOT_FOUND|NOT_EXIST|INVALID_URL_PATTERN/.test(c)) return new ZohoError("not_found", detail, status, code);
  if (/FILE_SIZE|SIZE_EXCEEDED/.test(c) || status === 413) return new ZohoError("too_large", detail, status, code);
  // Connect answers a 401 only for the access itself (a missing permission is a 200 failure or a 403).
  if (status === 401) return new ZohoError("refused", detail, status, code);
  if (status === 403) return new ZohoError("no_access", detail, status, code);
  if (status === 404) return new ZohoError("not_found", detail, status, code);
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
export type ConnectFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
