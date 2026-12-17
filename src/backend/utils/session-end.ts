/**
 * session-end — when a sign-in really ends.
 *
 * A sign-in's stored end (`expiresAt`) is its normal end: when it started plus
 * the length the admin set. A sign-in of a day or longer doesn't end there in
 * the middle of someone's day; it runs on to the first 3 AM in the person's
 * own time zone at or after that normal end — never shorter, at most about a
 * day longer. Shorter sign-ins, and people whose zone the app hasn't learned,
 * end exactly at the normal end (no guessing from the server's clock).
 *
 * Worked out each time it's asked, from the person's zone as it is now, so
 * existing sign-ins pick it up and a person who travelled gets their new 3 AM.
 */

import { getPersonTimeZone } from "./person-time-zone.js";

const HOUR_MS = 60 * 60 * 1000;

/** Sign-ins at least this long end overnight; shorter ones end on time. */
export const OVERNIGHT_MIN_LENGTH_MS = 24 * HOUR_MS;

/** The local hour a long sign-in ends at. */
export const OVERNIGHT_END_HOUR = 3;

/**
 * The most a real end can be past the normal end: just under a day to reach
 * the next 3 AM, plus a daylight-saving hour, plus margin. Tokens and cookies
 * for long sign-ins are given this much extra room, and sweeps that only see
 * the stored end wait this long before treating a sign-in as gone.
 */
export const OVERNIGHT_MAX_EXTENSION_MS = 26 * HOUR_MS;

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function wallParts(ts: number, zone: string) {
  let fmt = fmtCache.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    fmtCache.set(zone, fmt);
  }
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ts))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** The zone's offset from UTC at `ts`, in ms. */
function offsetAt(ts: number, zone: string): number {
  const w = wallParts(ts, zone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/**
 * An instant the wall clock in `zone` reads `hour`:00 on the given local
 * date. If that time is skipped by a daylight-saving jump, the instant the
 * clock jumps past it; if it happens twice (a zone falling back at 4 AM),
 * either may come back — at most an hour later, never earlier.
 */
function wallTimeToInstant(year: number, month: number, day: number, hour: number, zone: string): number {
  const naive = Date.UTC(year, month - 1, day, hour);
  let ts = naive - offsetAt(naive, zone);
  ts = naive - offsetAt(ts, zone);
  return ts;
}

/** The next `hour`:00 in `zone` at or after `ts` (see wallTimeToInstant on repeated hours). */
export function nextLocalHourAtOrAfter(ts: number, zone: string, hour: number = OVERNIGHT_END_HOUR): number {
  const w = wallParts(ts, zone);
  // Walk forward from the local date of `ts`; two days always suffices, the
  // third only guards against odd zone transitions.
  for (let i = 0; i < 3; i++) {
    const d = new Date(Date.UTC(w.year, w.month - 1, w.day + i));
    const candidate = wallTimeToInstant(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, zone);
    if (candidate >= ts) return candidate;
  }
  return ts;
}

/**
 * When a sign-in really ends, in ms. `zone` is the person's IANA time zone,
 * or null when the app doesn't know it.
 */
export function realSessionEnd(
  session: { createdAt: string; expiresAt: string },
  zone: string | null,
): number {
  const normalEnd = new Date(session.expiresAt).getTime();
  const startedAt = new Date(session.createdAt).getTime();
  if (!zone || !Number.isFinite(normalEnd) || !Number.isFinite(startedAt)) return normalEnd;
  if (normalEnd - startedAt < OVERNIGHT_MIN_LENGTH_MS) return normalEnd;
  try {
    return nextLocalHourAtOrAfter(normalEnd, zone);
  } catch {
    return normalEnd;
  }
}

/** realSessionEnd with the owner's zone looked up. */
export async function realSessionEndFor(session: {
  userId: string;
  createdAt: string;
  expiresAt: string;
}): Promise<number> {
  let zone: string | null = null;
  try {
    const tz = await getPersonTimeZone(session.userId);
    if (tz.status === "set") zone = tz.timeZone;
  } catch {
    zone = null;
  }
  return realSessionEnd(session, zone);
}

/**
 * Cookie / token lifetime for a fresh sign-in of `hours`: long sign-ins get
 * room to reach their overnight end.
 */
export function signInLifetimeMs(hours: number): number {
  const ms = hours * HOUR_MS;
  return ms >= OVERNIGHT_MIN_LENGTH_MS ? ms + OVERNIGHT_MAX_EXTENSION_MS : ms;
}
