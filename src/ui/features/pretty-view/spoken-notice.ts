/**
 * spoken-notice — a short sentence said in the device's own built-in voice.
 *
 * For telling a user who may not be looking at the screen that something went
 * wrong (shape-keep-failed-recordings: voice mode gave up and kept what they
 * said). The built-in voice needs no server, so it works while the server is
 * the thing that's down. Where there is none, nothing is said — the caller's
 * error sound stands alone.
 */

export function speakNotice(text: string): boolean {
  const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
  if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
    console.info(`[spoken-notice] unavailable textLen=${text.length}`);
    return false;
  }
  try {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onerror = (event) => {
      console.warn(`[spoken-notice] error errCode="${event.error ?? "unknown"}"`);
    };
    synth.speak(utterance);
    return true;
  } catch (err) {
    console.warn(`[spoken-notice] threw errMessage="${err instanceof Error ? err.message : String(err)}"`);
    return false;
  }
}
