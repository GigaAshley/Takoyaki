/**
 * iOS audio-session priming for read-aloud.
 *
 * After the app comes back from the background on an iPhone or iPad, iOS can
 * hand a new AudioContext a dead audio session: the context reports "running"
 * but its clock never moves, so nothing is heard until the page reloads.
 * Playing a moment of silence through an <audio> element re-activates the
 * session. Only done on iPhone/iPad — elsewhere it isn't needed, and starting
 * media playback would pause other apps' audio for nothing.
 */

import { noteAppSound } from "./app-sound-log";

/** How long to wait for the silent clip before carrying on regardless. */
const PRIME_WAIT_MS = 300;

let silentClipUrl: string | null = null;

/** A 50ms mono 8-bit silent WAV, as a data URL. */
function silentClip(): string {
  if (silentClipUrl) return silentClipUrl;
  const sampleRate = 8000;
  const frames = sampleRate / 20;
  const bytes = new Uint8Array(44 + frames);
  const dv = new DataView(bytes.buffer);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  dv.setUint32(4, 36 + frames, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate, true); // byte rate
  dv.setUint16(32, 1, true); // block align
  dv.setUint16(34, 8, true); // bits per sample
  ascii(36, "data");
  dv.setUint32(40, frames, true);
  bytes.fill(0x80, 44); // 8-bit PCM silence is the midpoint
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  silentClipUrl = `data:audio/wav;base64,${btoa(bin)}`;
  return silentClipUrl;
}

/** iPhone or iPad — iPads' Safari reports a Mac user agent, told apart by touch. */
export function isIosDevice(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator;
  if (/iP(hone|ad|od)/.test(nav.userAgent)) return true;
  return /Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1;
}

/**
 * Play a moment of silence so iOS re-activates the page's audio session.
 * Resolves once the clip has started (or been refused), or after a short
 * wait — never rejects. A no-op off iOS. Best inside a tap: outside one, iOS
 * may refuse to play it.
 */
export function primeAudioSession(reason: string): Promise<void> {
  if (!isIosDevice() || typeof Audio === "undefined") return Promise.resolve();
  let el: HTMLAudioElement;
  let played: Promise<void> | undefined;
  try {
    el = new Audio(silentClip());
    played = el.play();
    noteAppSound("audio-session-prime");
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err);
    console.warn(`[audio-session] prime reason=${reason} result=error errMessage="${errMessage}"`);
    return Promise.resolve();
  }
  const outcome = Promise.resolve(played).then(
    () => console.info(`[audio-session] prime reason=${reason} result=ok`),
    (err: unknown) => {
      const rec = err as { name?: unknown; message?: unknown } | null;
      console.warn(
        `[audio-session] prime reason=${reason} result=refused errName="${String(rec?.name ?? "unknown")}" errMessage="${String(rec?.message ?? err)}"`,
      );
    },
  );
  const waited = new Promise<void>((resolve) => setTimeout(resolve, PRIME_WAIT_MS));
  return Promise.race([outcome, waited]);
}
