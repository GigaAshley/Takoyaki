/**
 * zoho-calendar/calendar-api.ts — talking to Zoho Calendar for one person.
 *
 * Calendar has its own host per region (not Zoho's general API host), and
 * takes its JSON in the request's address (eventdata=…, calendarData=…),
 * even for changes. Only the person's own region's host is ever contacted,
 * and redirects are never followed.
 *
 * Nothing here logs: failures carry Zoho's status and short code only.
 */

const TIMEOUT_MS = 30_000;

export const CALENDAR_HOSTS: Record<string, string> = {
  us: "https://calendar.zoho.com",
  eu: "https://calendar.zoho.eu",
  in: "https://calendar.zoho.in",
  au: "https://calendar.zoho.com.au",
  jp: "https://calendar.zoho.jp",
  ca: "https://calendar.zohocloud.ca",
  sa: "https://calendar.zoho.sa",
  uk: "https://calendar.zoho.uk",
  ae: "https://calendar.zoho.ae",
};

export type ZohoErrorKind = "refused" | "forbidden" | "no_access" | "not_found" | "conflict" | "rejected" | "rate_limited" | "unavailable";

export class ZohoError extends Error {
  constructor(
    readonly kind: ZohoErrorKind,
    readonly detail: string | null,
    readonly status: number | null,
  ) {
    super(`zoho ${kind}${status ? ` (${status})` : ""}`);
    this.name = "ZohoError";
  }
}

export interface Call {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  form?: FormData;
}

export class CalendarApi {
  constructor(
    private readonly fetch: CalendarFetch,
    readonly host: string,
    private readonly accessToken: string,
  ) {}

  async call<T = Record<string, unknown>>(c: Call): Promise<T> {
    let url = `${this.host}/api/v1${c.path}`;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(c.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    if (qs.size > 0) url += `?${qs}`;
    let res: ResponseLike;
    try {
      res = await this.fetch(url, {
        method: c.method,
        headers: { Authorization: `Zoho-oauthtoken ${this.accessToken}`, Accept: "application/json", ...c.headers },
        body: c.form,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new ZohoError("unavailable", err instanceof Error && err.name === "TimeoutError" ? "Zoho took too long to answer" : null, null);
    }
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
}

function errorFor(status: number, body: unknown): ZohoError {
  const b = (body ?? {}) as { error?: Array<{ error_code?: unknown; message?: unknown; description?: unknown }> | { code?: unknown } };
  const first = Array.isArray(b.error) ? b.error[0] : undefined;
  const code = typeof first?.error_code === "string" ? first.error_code : null;
  const words = [first?.message, first?.description].find((x): x is string => typeof x === "string") ?? null;
  const detail = [code, words].filter(Boolean).join(": ").slice(0, 300) || null;
  // Calendar answers 401 also when the person may not do something: only a
  // bad token or ticket means the access itself was refused.
  if (status === 401) return code !== null && /TOKEN|TICKET/i.test(code) ? new ZohoError("refused", detail, status) : new ZohoError("no_access", detail, status);
  if (status === 403) return /SCOPE|PLAN|LICENSE/i.test(code ?? "") ? new ZohoError("forbidden", detail, status) : new ZohoError("no_access", detail, status);
  if (status === 404) return new ZohoError("not_found", detail, status);
  if (status === 409) return new ZohoError("conflict", detail, status);
  if (status === 429) return new ZohoError("rate_limited", detail, status);
  if (status >= 500) return new ZohoError("unavailable", detail, status);
  return new ZohoError("rejected", detail, status);
}

export interface RequestInitLike {
  method: string;
  headers?: Record<string, string>;
  body?: FormData;
  redirect?: "error";
  signal?: AbortSignal;
}
export interface ResponseLike {
  status: number;
  ok: boolean;
  text(): Promise<string>;
}
export type CalendarFetch = (url: string, init: RequestInitLike) => Promise<ResponseLike>;
