/**
 * spoken-notice — a short sentence said in the device's own built-in voice.
 *
 * For telling a user who may not be looking at the screen that something went
 * wrong (shape-keep-failed-recordings: voice mode gave up and kept what they
 * said). The built-in voice needs no server, so it works while the server is
 * the thing that's down. Where there is none, nothing is said — the caller's
 * error sound stands alone.
 *
 * iOS only lets the built-in voice speak once it has spoken inside a tap:
 * primeSpokenNotice() says nothing from one (voice mode's start tap).
 */

let primed = false;

function synth(): SpeechSynthesis | null {
  const s = typeof window !== "undefined" ? window.speechSynthesis : undefined;
  return s && typeof SpeechSynthesisUtterance !== "undefined" ? s : null;
}

/** Call inside a user gesture, once is enough per page. */
export function primeSpokenNotice(): void {
  if (primed) return;
  const s = synth();
  if (!s) return;
  try {
    const silent = new SpeechSynthesisUtterance("");
    silent.volume = 0;
    s.speak(silent);
    primed = true;
  } catch (err) {
    console.warn(`[spoken-notice] prime-threw errMessage="${err instanceof Error ? err.message : String(err)}"`);
  }
}

/** Queued to be said; false when there's no built-in voice to say it. */
export function speakNotice(text: string): boolean {
  const s = synth();
  if (!s) {
    console.info(`[spoken-notice] unavailable textLen=${text.length}`);
    return false;
  }
  try {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onstart = () => console.info(`[spoken-notice] started textLen=${text.length}`);
    utterance.onend = () => console.info(`[spoken-notice] ended`);
    utterance.onerror = (event) => {
      console.warn(`[spoken-notice] error errCode="${event.error ?? "unknown"}"`);
    };
    s.speak(utterance);
    return true;
  } catch (err) {
    console.warn(`[spoken-notice] threw errMessage="${err instanceof Error ? err.message : String(err)}"`);
    return false;
  }
}

/** Tests only. */
export function __resetSpokenNoticeForTests(): void {
  primed = false;
}
