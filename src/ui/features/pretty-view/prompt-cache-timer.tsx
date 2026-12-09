// The prompt-cache timer — an opt-in reading on the task pill. Claude Code's
// prompt cache stays warm for 5 minutes or an hour after the agent's last
// model call; once it's cold, the next message makes the agent re-read the
// whole conversation. With Preferences → Conversations → Show prompt-cache
// timer on, the ring around the agent's picture becomes a segmented timer:
// 12 ticks for the hour cache (5 minutes each), 5 for the 5-minute cache (1
// minute each), going out one by one clockwise from the top, the one running
// down fading as it goes. Amber (steady) for the last 10 minutes / last
// minute. Cold — or unknown — is the plain ring, as with the timer off.
//
// The setting is the account's (pushed in by AppShell from user preferences,
// like the voice settings); the reading comes from fleet-status
// (useSessionPromptCache), counted down here in the browser.
// Styles: conversation.css (.pv-cache-ring).

import { useEffect, useState, useSyncExternalStore } from "react";

// ─── The setting ─────────────────────────────────────────────────────────────

let timerOn = false;
const settingListeners = new Set<() => void>();

export function setPromptCacheTimerEnabled(on: boolean | null | undefined): void {
  const next = on === true;
  if (next === timerOn) return;
  timerOn = next;
  console.info(`[prompt-cache-timer] setting on=${timerOn}`);
  for (const cb of settingListeners) cb();
}

function subscribeSetting(cb: () => void): () => void {
  settingListeners.add(cb);
  return () => {
    settingListeners.delete(cb);
  };
}

export function usePromptCacheTimerEnabled(): boolean {
  return useSyncExternalStore(subscribeSetting, () => timerOn, () => timerOn);
}

// ─── The reading, counted down ───────────────────────────────────────────────

export type CacheTimerBand = "warm" | "warn" | "cold";

export interface CacheTimerState {
  band: CacheTimerBand;
  /** 12 for the hour cache, 5 for the 5-minute cache. */
  ticks: number;
  /** Seconds left, 0 once cold. */
  leftSeconds: number;
  /** 300 or 3600. */
  ttlSeconds: number;
}

/** Amber from here on: the last minute of 5, the last 10 of 60. */
export function warnAtSeconds(ttlSeconds: number): number {
  return ttlSeconds === 3600 ? 600 : 60;
}

export function cacheTimerState(
  reading: { lastCallAt: number; ttlSeconds: number } | null,
  nowMs: number,
): CacheTimerState | null {
  if (!reading || (reading.ttlSeconds !== 300 && reading.ttlSeconds !== 3600)) return null;
  const ttl = reading.ttlSeconds;
  // A clock a little ahead on the agent's machine mustn't read as more than full.
  const elapsed = Math.max(0, (nowMs - reading.lastCallAt) / 1000);
  const leftSeconds = Math.max(0, ttl - elapsed);
  const band: CacheTimerBand =
    leftSeconds <= 0 ? "cold" : leftSeconds <= warnAtSeconds(ttl) ? "warn" : "warm";
  return { band, ticks: ttl === 3600 ? 12 : 5, leftSeconds, ttlSeconds: ttl };
}

/** The tooltip's last line; null when there's nothing to say. */
export function cacheTimerLine(state: CacheTimerState | null): string | null {
  if (!state) return null;
  if (state.band === "cold") {
    return "Prompt cache: cold — your next message re-reads the whole conversation.";
  }
  const kind = state.ttlSeconds === 3600 ? "1-hour cache" : "5-minute cache";
  const left =
    state.leftSeconds >= 60
      ? `${Math.ceil(state.leftSeconds / 60)} min`
      : `${Math.ceil(state.leftSeconds)} s`;
  return `Prompt cache: ${left} left (${kind})`;
}

/**
 * The live timer state for a reading while the setting is on — re-rendered
 * once a second while warm (cheap: a few numbers), and not at all while off,
 * unknown or cold (a new reading starts it again).
 */
export function useCacheTimer(
  reading: { lastCallAt: number; ttlSeconds: number } | null,
): CacheTimerState | null {
  const on = usePromptCacheTimerEnabled();
  const [now, setNow] = useState(() => Date.now());
  const live = on && reading !== null;
  const expiresAt = reading ? reading.lastCallAt + reading.ttlSeconds * 1000 : 0;
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= expiresAt) clearInterval(t);
    }, 1000);
    return () => clearInterval(t);
  }, [live, expiresAt]);
  if (!live) return null;
  return cacheTimerState(reading, now);
}

// ─── The ring ────────────────────────────────────────────────────────────────

/** Opacity of tick `i` (0 = the top, clockwise) with `leftFrac` of the time left. */
export function tickOpacity(i: number, ticks: number, leftFrac: number): number {
  const lit = leftFrac * ticks;
  const whole = Math.floor(lit);
  if (i < whole) return 1;
  if (i === whole) return 0.2 + 0.8 * (lit - whole);
  return 0.18;
}

function arcPath(c: number, r: number, a0: number, a1: number): string {
  const x0 = c + r * Math.sin(a0);
  const y0 = c - r * Math.cos(a0);
  const x1 = c + r * Math.sin(a1);
  const y1 = c - r * Math.cos(a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/**
 * The segmented ring drawn around a picture of `size` px (warm/warn only —
 * cold shows the plain ring instead). `color` is the agent's ring colour,
 * used while warm.
 */
export function CacheTimerRing({
  state,
  size,
  color,
}: {
  state: CacheTimerState;
  size: number;
  color: string;
}) {
  const box = size + 8;
  const c = box / 2;
  const r = size / 2 + 2;
  const gap = state.ticks === 12 ? 0.16 : 0.3;
  const frac = state.leftSeconds / state.ttlSeconds;
  return (
    <svg
      className="pv-cache-ring"
      data-testid="pv-cache-ring"
      data-band={state.band}
      data-ticks={state.ticks}
      width={box}
      height={box}
      viewBox={`0 0 ${box} ${box}`}
      aria-hidden="true"
      style={{ ["--pv-cache-ring-c" as string]: color }}
    >
      {Array.from({ length: state.ticks }, (_, i) => {
        const a0 = (i / state.ticks) * 2 * Math.PI + gap / 2;
        const a1 = ((i + 1) / state.ticks) * 2 * Math.PI - gap / 2;
        return (
          <path
            key={i}
            d={arcPath(c, r, a0, a1)}
            opacity={tickOpacity(i, state.ticks, frac)}
          />
        );
      })}
    </svg>
  );
}
