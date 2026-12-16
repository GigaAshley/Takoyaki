/**
 * zoho/times.ts — times in and out, for the Zoho services.
 *
 * Out: in the person's own time zone (as set in Takoyaki) with the offset
 * written in, e.g. 2026-11-27T09:30:00-05:00; UTC when they have none.
 * In: a date-time with an offset or Z, or a plain date-time plus a named
 * zone. Words ("yesterday") and bare times are refused; a time the clocks
 * skip or repeat in that zone is refused rather than guessed.
 */

const PLAIN_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function zoneOk(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of an instant in a zone. */
function parts(ms: number, zone: string): Record<string, string> {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

/** YYYY-MM-DDTHH:MM:SS as read on a clock in `zone`. */
export function wallClock(ms: number, zone: string): string {
  const p = parts(ms, zone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/** Minutes east of UTC in `zone` at that instant. */
export function offsetMinutes(ms: number, zone: string): number {
  const whole = Math.floor(ms / 1000) * 1000;
  return Math.round((Date.parse(`${wallClock(whole, zone)}Z`) - whole) / 60000);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** An instant in `zone` with its offset, e.g. 2026-11-27T09:30:00-05:00. */
export function formatTime(ms: number, zone: string): string {
  if (!Number.isFinite(ms)) return "";
  const off = offsetMinutes(ms, zone);
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off);
  return `${wallClock(ms, zone)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Zoho's times: epoch milliseconds as a number or digits. */
export function zohoTime(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export type TimeIn = { ok: true; ms: number } | { ok: false; error: string };

/**
 * A time the agent gave. `zone` is the request's `time_zone`, needed only
 * for a plain date-time. `field` names it in errors.
 */
export function parseTimeIn(value: string, zone: string | undefined, field: string): TimeIn {
  const v = value.trim();
  if (OFFSET_RE.test(v)) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? { ok: true, ms } : { ok: false, error: `${field} "${value}" is not a real date-time` };
  }
  const m = PLAIN_RE.exec(v);
  if (!m) {
    return {
      ok: false,
      error: `${field} must be a date-time like 2026-11-27T09:30:00 with time_zone, or with its offset (2026-11-27T09:30:00-05:00); got "${value}"`,
    };
  }
  if (!zone) return { ok: false, error: `${field} has no offset, so time_zone is needed (e.g. "America/New_York")` };
  if (!zoneOk(zone)) return { ok: false, error: `time_zone "${zone}" isn't a time zone name (e.g. "America/New_York", "UTC")` };
  const plain = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}`;
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  if (wallClock(naive, "UTC") !== plain) return { ok: false, error: `${field} "${value}" is not a real date-time` };
  // The zone's offset a day either side: at most one clock change sits
  // between them, so this finds every instant that reads as `plain` there.
  const hits = new Set<number>();
  for (const probe of [naive - 864e5, naive + 864e5]) {
    const t = naive - offsetMinutes(probe, zone) * 60000;
    if (wallClock(t, zone) === plain) hits.add(t);
  }
  if (hits.size === 0) return { ok: false, error: `${field} "${value}" doesn't exist in ${zone} (the clocks skip it)` };
  if (hits.size > 1) {
    return { ok: false, error: `${field} "${value}" happens twice in ${zone} (the clocks repeat that hour); give it with its offset` };
  }
  return { ok: true, ms: [...hits][0] };
}

/** MM/DD/YYYY HH:MM:SS on a clock in `zone`: how Zoho takes out-of-office times. */
export function zohoClock(ms: number, zone: string): string {
  const p = parts(ms, zone);
  return `${p.month}/${p.day}/${p.year} ${p.hour}:${p.minute}:${p.second}`;
}

/**
 * DD/MM/YYYY HH:MM:SS on a clock in `zone`: how Zoho Mail really takes a
 * scheduled send's time, day first, though its docs say month first.
 */
export function zohoScheduleClock(ms: number, zone: string): string {
  const p = parts(ms, zone);
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}:${p.second}`;
}

/** A time as people read it in mail, e.g. "Tue, Dec 15, 2026, 8:54 PM". */
export function humanTime(ms: number, zone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return formatTime(ms, zone);
  }
}

/**
 * A time Zoho wrote on its own clock (MM/DD/YYYY, maybe with HH:MM:SS), as
 * an instant: read in `zohoZone`, the account's zone in Zoho. Null when it
 * can't be read.
 */
export function fromZohoClock(value: unknown, zohoZone: string): number | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  if (!m) return null;
  const t = parseTimeIn(`${m[3]}-${m[1]}-${m[2]}T${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}`, zohoZone, "time");
  return t.ok ? t.ms : null;
}
