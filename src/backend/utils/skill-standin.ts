/**
 * Skill stand-ins.
 *
 * A skill's real folder (SKILL.md plus every companion file) lives at
 * `~/fleet/skills/<name>/`. The harness's skills folder holds only a stand-in
 * at `~/.claude/skills/<name>/SKILL.md`: the real frontmatter copied verbatim
 * (so the skill lists, runs and keeps its switches exactly as before), a
 * `fleet-skill: stand-in` marker, and a short body telling the agent to read
 * the real file in full — and to read it again after a compaction. The
 * harness only ever remembers the stand-in, so what it puts back after a
 * compaction is never a cut-off or stale copy of the skill.
 *
 * The host-side sweep (substrate/scripts/skill-standins.py) renders the same
 * bytes; both are pinned to substrate/scripts/tests/fixtures/skill-standin/.
 */

export const FLEET_SKILLS_REL = "fleet/skills";
export const HARNESS_SKILLS_REL = ".claude/skills";
export const STANDIN_MARKER_LINE = "fleet-skill: stand-in";

export function standinBody(name: string): string {
  return (
    `This skill's full instructions are in another file: ~/${FLEET_SKILLS_REL}/${name}/SKILL.md\n` +
    `\n` +
    `Before doing anything for this skill, read that file all the way to the end. ` +
    `If the file reader stops partway, keep reading from where it stopped until you reach the end. ` +
    `Then follow it. Any files it mentions are in the same folder.\n` +
    `\n` +
    `If you're seeing this after the conversation was compacted, the full text you read before is gone. ` +
    `Read the file again, all the way through, before using this skill.\n`
  );
}

const FENCE_RE = /^---\s*$/;

function textLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
}

/** Index of the closing frontmatter fence, or -1 when the text has no frontmatter. */
function closingFence(lines: string[]): number {
  if (!FENCE_RE.test(lines[0] ?? "")) return -1;
  return lines.findIndex((l, i) => i > 0 && FENCE_RE.test(l));
}

/** The frontmatter lines of a SKILL.md (without the `---` fences), or null when it has none. */
export function frontmatterLines(text: string): string[] | null {
  const lines = textLines(text);
  const end = closingFence(lines);
  return end === -1 ? null : lines.slice(1, end);
}

/**
 * The body's first paragraph (headings skipped), joined onto one line — what
 * the harness shows as a skill's description when its frontmatter has none.
 */
export function firstParagraph(text: string): string | null {
  const lines = textLines(text);
  const para: string[] = [];
  for (const line of lines.slice(closingFence(lines) + 1)) {
    const t = line.trim();
    if (t === "") {
      if (para.length) break;
      continue;
    }
    if (!para.length && t.startsWith("#")) continue;
    para.push(t);
  }
  return para.length ? para.join(" ") : null;
}

/** True when a SKILL.md's frontmatter carries the stand-in marker. */
export function isStandin(text: string): boolean {
  const fm = frontmatterLines(text);
  return fm !== null && fm.some((l) => l.trim() === STANDIN_MARKER_LINE);
}

/** The stand-in for the skill `name` whose real SKILL.md is `realText`. */
export function renderStandin(name: string, realText: string): string {
  const fm = (frontmatterLines(realText) ?? []).filter((l) => !/^fleet-skill\s*:/.test(l));
  if (!fm.some((l) => /^name\s*:/.test(l))) fm.unshift(`name: ${name}`);
  if (!fm.some((l) => /^description\s*:/.test(l))) {
    // The stand-in's own body would otherwise become the description.
    const para = firstParagraph(realText);
    if (para !== null) fm.push(`description: ${JSON.stringify(para)}`);
  }
  return ["---", ...fm, STANDIN_MARKER_LINE, "---", standinBody(name)].join("\n");
}
