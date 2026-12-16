/**
 * zoho-workdrive/workdrive-api.ts — talking to Zoho WorkDrive (and, for
 * exporting Zoho's own documents, Writer and Sheet) for one person.
 *
 * WorkDrive answers in JSON:API style ({data}, or {errors:[{id, title}]}).
 * Only the hosts of the person's own region are ever contacted, and
 * redirects are never followed.
 *
 * Nothing here logs: failures carry Zoho's status and its short code only,
 * which the handler returns to the agent (never to the log).
 */

const TIMEOUT_MS = 30_000;
/** Moving a file of up to 250 MB either way. */
const TRANSFER_TIMEOUT_MS = 8 * 60_000;

export interface RegionHosts {
  /** WorkDrive, Writer: Zoho's general API host. */
  api: string;
  /** WorkDrive downloads. */
  download: string;
  /** Sheet exports. */
  sheet: string;
  /** Where Zoho points finished zips. */
  fastDownload: string;
}

/**
 * Each Zoho region's hosts. UK's aren't in WorkDrive's documentation yet;
 * they follow Zoho's pattern for the region. `fastDownload` is where Zoho
 * points finished zips (seen live for the US); the others follow its
 * download host's pattern.
 */
export const REGION_HOSTS: Record<string, RegionHosts> = {
  us: { api: "https://www.zohoapis.com", download: "https://download.zoho.com", sheet: "https://sheet.zoho.com", fastDownload: "https://download-accl.zoho.com" },
  eu: { api: "https://www.zohoapis.eu", download: "https://download.zoho.eu", sheet: "https://sheet.zoho.eu", fastDownload: "https://download-accl.zoho.eu" },
  in: { api: "https://www.zohoapis.in", download: "https://download.zoho.in", sheet: "https://sheet.zoho.in", fastDownload: "https://download-accl.zoho.in" },
  au: { api: "https://www.zohoapis.com.au", download: "https://download.zoho.com.au", sheet: "https://sheet.zoho.com.au", fastDownload: "https://download-accl.zoho.com.au" },
  jp: { api: "https://www.zohoapis.jp", download: "https://download.zoho.jp", sheet: "https://sheet.zoho.jp", fastDownload: "https://download-accl.zoho.jp" },
  ca: { api: "https://www.zohoapis.ca", download: "https://download.zohocloud.ca", sheet: "https://sheet.zohocloud.ca", fastDownload: "https://download-accl.zohocloud.ca" },
  sa: { api: "https://www.zohoapis.sa", download: "https://files.zoho.sa", sheet: "https://sheet.zoho.sa", fastDownload: "https://files.zoho.sa" },
  ae: { api: "https://www.zohoapis.ae", download: "https://files.zoho.ae", sheet: "https://sheet.zoho.ae", fastDownload: "https://files.zoho.ae" },
  uk: { api: "https://www.zohoapis.uk", download: "https://download.zoho.uk", sheet: "https://sheet.zoho.uk", fastDownload: "https://download-accl.zoho.uk" },
};

export type ZohoErrorKind =
  | "refused" // 401: the access itself
  | "forbidden" // the plan or admin policy, or a permission the connection lacks
  | "no_access" // not found, or the person can't reach it
  | "not_found"
  | "conflict" // 409: e.g. the name is taken
  | "locked"
  | "too_large"
  | "storage_full"
  | "rejected" // other 4xx
  | "rate_limited"
  | "unavailable";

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

/** One JSON:API resource. */
export interface Resource {
  id: string;
  type?: string;
  attributes: Record<string, unknown>;
}

export interface Call {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** After `/workdrive/api/v1`, or a full URL on one of the region's hosts. */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  json?: unknown;
  form?: FormData;
  /** Fields sent as an ordinary web form (Sheet's API takes its method and options this way). */
  fields?: Record<string, string>;
  /** Moving a whole file: the long timeout. */
  transfer?: boolean;
}

/** One person's WorkDrive, in their region. */
export class WorkDriveApi {
  constructor(
    private readonly fetch: DriveFetch,
    readonly hosts: RegionHosts,
    private readonly accessToken: string,
  ) {}

  /** A JSON answer, whole (`data`, `links`, `meta`, or a bare object). */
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
    const errors = (body as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) throw errorFor(400, body);
    return body as T;
  }

  /** `data` as a list of resources. */
  async list(c: Call): Promise<{ items: Resource[]; body: Record<string, unknown> }> {
    const body = await this.call(c);
    const data = (body as { data?: unknown }).data;
    return { items: Array.isArray(data) ? data.filter(isResource) : [], body };
  }

  /** `data` as one resource. */
  async one(c: Call): Promise<Resource | null> {
    const body = await this.call(c);
    const data = (body as { data?: unknown }).data;
    const r = Array.isArray(data) ? data[0] : data;
    return isResource(r) ? r : null;
  }

  /** The raw bytes of an answer, refused past `maxBytes`. */
  async bytes(c: Call, maxBytes: number): Promise<{ bytes: Buffer; type: string | null; disposition: string | null }> {
    const res = await this.send({ ...c, transfer: true });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let body: unknown = {};
      try {
        body = JSON.parse(text);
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

  /** A URL Zoho handed back (paging, export) — only if it's on this region's hosts. */
  ownUrl(url: string): boolean {
    try {
      const u = new URL(url);
      return u.protocol === "https:" && !u.port && Object.values(this.hosts).some((h) => new URL(h).hostname === u.hostname);
    } catch {
      return false;
    }
  }

  private async send(c: Call): Promise<ResponseLike> {
    let url: string;
    if (/^https:\/\//.test(c.path)) {
      if (!this.ownUrl(c.path)) throw new ZohoError("unavailable", "Zoho pointed somewhere that isn't this account's region", null);
      url = c.path;
    } else {
      url = `${this.hosts.api}/workdrive/api/v1${c.path}`;
    }
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(c.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    if (qs.size > 0) url += `${url.includes("?") ? "&" : "?"}${qs}`;
    const headers: Record<string, string> = {
      Authorization: `Zoho-oauthtoken ${this.accessToken}`,
      Accept: c.transfer ? "*/*" : "application/vnd.api+json",
    };
    let body: string | FormData | undefined;
    if (c.json !== undefined) {
      headers["Content-Type"] = "application/vnd.api+json";
      body = JSON.stringify(c.json);
    } else if (c.form) {
      body = c.form;
    } else if (c.fields) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(c.fields).toString();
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
      if (err instanceof ZohoError) throw err;
      throw new ZohoError("unavailable", err instanceof Error && err.name === "TimeoutError" ? "Zoho took too long to answer" : null, null);
    }
  }
}

/** The whole body, stopping as soon as it passes `maxBytes` (it's never all held). */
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

function isResource(r: unknown): r is Resource {
  return !!r && typeof r === "object" && typeof (r as Resource).id === "string" && typeof (r as Resource).attributes === "object";
}

function errorFor(status: number, body: unknown): ZohoError {
  const first = (body as { errors?: Array<{ id?: unknown; title?: unknown }> })?.errors?.[0];
  // Sheet's API answers with its own shape: {error_code, error_message}.
  const sheet = body as { error_code?: unknown; error_message?: unknown } | null;
  const code = typeof first?.id === "string" ? first.id : sheet?.error_code !== undefined && sheet?.error_code !== null ? String(sheet.error_code) : null;
  const title = typeof first?.title === "string" ? first.title : typeof sheet?.error_message === "string" ? sheet.error_message : null;
  const detail = [code, title].filter(Boolean).join(": ").slice(0, 300) || null;
  if (code === "R008") return new ZohoError("no_access", detail, status);
  if (code === "F7004") return new ZohoError("forbidden", detail, status);
  if (code === "F7008") return new ZohoError("rate_limited", detail, status);
  if (code === "R004" || code === "R009") return new ZohoError("not_found", detail, status);
  // WorkDrive answers 401 for ordinary permission problems too (U038, R012,
  // R208, an upload into someone else's folder): only a bad token, or no
  // explanation at all, means the access itself was refused.
  if (status === 401) return code === null || /^F700[0-9]$/.test(code) || code === "A001" ? new ZohoError("refused", detail, status) : new ZohoError("no_access", detail, status);
  if (status === 403) return new ZohoError("forbidden", detail, status);
  if (status === 404) return new ZohoError("not_found", detail, status);
  if (status === 409) return new ZohoError("conflict", detail, status);
  if (status === 413) return new ZohoError("too_large", detail, status);
  if (status === 423) return new ZohoError("locked", detail, status);
  if (status === 429) return new ZohoError("rate_limited", detail, status);
  if (status === 507 || status === 509) return new ZohoError("storage_full", detail, status);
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
  /** Read as it arrives, when there is one (real fetch). */
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type DriveFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
