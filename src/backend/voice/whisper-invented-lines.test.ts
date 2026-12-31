import { describe, expect, it } from "vitest";
import { removeInventedLines } from "./whisper-invented-lines.js";

describe("removeInventedLines", () => {
  it.each([
    ["Продолжение следует...", ""],
    [" Субтитры сделал DimaTorzok", ""],
    ["Субтитры делал DimaTorzok", ""],
    ["Субтитры создавал DimaTorzok", ""],
    ["Редактор субтитров А.Синецкая Корректор А.Егорова", ""],
    ["Смотрите продолжение в следующей серии.", ""],
    ["Subtitles by the Amara.org community", ""],
    ["ご視聴ありがとうございました", ""],
    [
      "Okay, I am getting it from the attic. Продолжение следует... Продолжение следует... Not sure if I can.",
      "Okay, I am getting it from the attic. Not sure if I can.",
    ],
    ["Продолжение следует... Okay.", "Okay."],
    ["Okay. Продолжение следует.", "Okay."],
    ["Okay. Продолжение следует. Then more.", "Okay. Then more."],
    ["Субтитры сделал DimaTorzok I can't find the box.", "I can't find the box."],
  ])("takes the made-up lines out of %j", (text, expected) => {
    const out = removeInventedLines(text);
    expect(out.text).toBe(expected);
    expect(out.removed).toBeGreaterThan(0);
  });

  it.each(["Thank you.", "Спасибо.", "Thanks for watching my kid tonight.", "I'll send the subtitles later.", "Over.", "Продолжение следует обсудить план."])(
    "leaves %j alone",
    (text) => {
      expect(removeInventedLines(text)).toEqual({ text, removed: 0 });
    },
  );
});
