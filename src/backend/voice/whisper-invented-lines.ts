/**
 * Lines Whisper is known to make up on quiet or noisy audio: credits and
 * sign-offs from the subtitled video it learned from. Nobody says them, so
 * they come out of a Whisper transcript wherever they appear. Only
 * distinctive lines are listed — never ordinary words like "Thank you."
 * that a speaker could really have said.
 */
const INVENTED_LINES: readonly RegExp[] = [
  // A real sentence can start "Продолжение следует…", so only the line on its own.
  /Продолжение следует(?:\s*[.!…]+|\s*$)/giu,
  /Смотрите продолжение в следующей серии[.!…]*/giu,
  /Субтитры\s+(?:сделал|делал|создавал|подготовил[аи]?|подогнал)\s+\S+/giu,
  /Редактор субтитров\s+\S+(?:\s+Корректор\s+\S+)?/giu,
  /\S*DimaTorzok\S*/giu,
  /Subtitles by the Amara\.org community/giu,
  /字幕由\s*Amara\.org\s*社区提供/gu,
  /ご視聴ありがとうございました/gu,
];

/** The transcript with any made-up lines taken out, and how many there were. */
export function removeInventedLines(text: string): { text: string; removed: number } {
  let removed = 0;
  let out = text;
  for (const re of INVENTED_LINES) {
    out = out.replace(re, () => {
      removed += 1;
      return " ";
    });
  }
  if (removed === 0) return { text, removed };
  // Punctuation left standing on its own where a line was ("Okay. ." → "Okay.").
  const tidied = out
    .replace(/(^|\s)[.,;:!?…]+(?=\s|$)/gu, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { text: tidied, removed };
}
