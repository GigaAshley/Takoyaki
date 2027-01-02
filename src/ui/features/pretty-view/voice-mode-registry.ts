/**
 * App-wide mic-ownership flags (2026-10-10).
 *
 * Only one listener on the microphone at a time — two would transcribe and
 * send the same words twice (and on iOS a second getUserMedia can end the
 * first one's track). Two flags:
 *
 *   - voice mode on: while any pane's useVoiceMode phase is not "off", every
 *     mic is disabled. Another pane's voice-mode button stays live: starting
 *     there first switches the owner off (handOverVoiceMode), so the mic
 *     still has one listener.
 *   - manual recording: while any pane's tap/hold mic is recording or
 *     transcribing, every pane's voice-mode button is disabled.
 *
 * Module scope (same window only), same pattern as speak-singleton.ts.
 * Panes opened with "Open in new tab" are separate documents and are not
 * covered.
 */
import { createContext, useSyncExternalStore } from "react";

function createFlag() {
  const active = new Set<symbol>();
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of listeners) l();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = () => active.size > 0;
  return {
    isActive: getSnapshot,
    /** Mark one owner as active. Returns the matching release. */
    register(token: symbol): () => void {
      active.add(token);
      emit();
      return () => {
        if (active.delete(token)) emit();
      };
    },
    useAnywhere(): boolean {
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    },
    reset(): void {
      active.clear();
      emit();
    },
  };
}

const voiceModeFlag = createFlag();
const manualRecordingFlag = createFlag();

/** How each voice-mode owner is switched off when another pane takes over. */
const handOvers = new Map<symbol, () => void>();

/**
 * Mark one voice mode as on. `handOver` switches it off, silently and
 * discarding anything unsent, when another pane starts voice mode.
 */
export function registerVoiceModeActive(token: symbol, handOver?: () => void): () => void {
  if (handOver) handOvers.set(token, handOver);
  const release = voiceModeFlag.register(token);
  return () => {
    handOvers.delete(token);
    release();
  };
}

/**
 * Switch off every voice mode in this window, synchronously — called at the
 * top of a start, inside the tap, so the old mic is released before the new
 * one is requested (iOS).
 */
export function handOverVoiceMode(): void {
  for (const [token, handOver] of [...handOvers]) {
    handOvers.delete(token);
    try {
      handOver();
    } catch (err) {
      console.error(`[voice-mode] hand-over-failed errMessage="${err instanceof Error ? err.message : String(err)}"`);
    }
  }
}
export const registerManualRecording = manualRecordingFlag.register;

/**
 * One conversation pane's voice mode, for its speak buttons: PrettyView
 * provides the slot, the pane's ComposeBox fills it. `start` is null while
 * voice mode can't be started there (no voice mode, dictating, aside up,
 * reconnecting); `on` is true while it is on there.
 */
export interface VoiceModePaneSlot {
  start: (() => void) | null;
  on: boolean;
}
export const VoiceModePaneContext = createContext<{ current: VoiceModePaneSlot } | null>(null);

/**
 * A speak button in this pane started playing (inside the tap): if voice mode
 * is on in another pane, switch it over here — the same switch as pressing
 * this pane's voice-mode button. Returns true when it moved.
 */
export function moveVoiceModeHereOnPlay(pane: { current: VoiceModePaneSlot } | null): boolean {
  if (!voiceModeFlag.isActive()) return false;
  const slot = pane?.current;
  if (!slot || slot.on) return false;
  const skip = !slot.start ? "not-startable-here" : manualRecordingFlag.isActive() ? "manual-recording" : null;
  if (skip) {
    console.info(`[voice-mode] follow-play-skipped reason=${skip}`);
    return false;
  }
  console.info(`[voice-mode] follow-play-move`);
  slot.start!();
  return true;
}

/** True while any pane in this window has voice mode on. */
export function useVoiceModeActiveAnywhere(): boolean {
  return voiceModeFlag.useAnywhere();
}

/** True while any pane in this window has its manual mic recording/transcribing. */
export function useManualRecordingAnywhere(): boolean {
  return manualRecordingFlag.useAnywhere();
}

/** Test-only: clear leaked registrations between tests. */
export function __resetVoiceModeRegistryForTests(): void {
  handOvers.clear();
  voiceModeFlag.reset();
  manualRecordingFlag.reset();
}
