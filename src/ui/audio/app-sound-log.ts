/**
 * app-sound-log — a short in-memory record of sounds this tab has played, so
 * a dictation recording can log which app sounds overlapped it. Browser echo
 * cancellation can duck the mic while the page plays audio; lining dropouts up
 * against these timestamps tells whether a sound caused them.
 */

export interface AppSound {
  kind: string;
  at: number;
}

const MAX_ENTRIES = 50;
const sounds: AppSound[] = [];

/** Record that the app just started playing a sound of this kind. */
export function noteAppSound(kind: string): void {
  sounds.push({ kind, at: Date.now() });
  if (sounds.length > MAX_ENTRIES) sounds.shift();
}

/** Sounds that started at or after `since` (epoch ms), oldest first. */
export function appSoundsSince(since: number): AppSound[] {
  return sounds.filter((s) => s.at >= since);
}

/** Test helper. */
export function __resetForTest(): void {
  sounds.length = 0;
}
