/**
 * Phase 44 (SKILLED-01): /skills-editor Express router — 7 endpoints.
 *
 * Byte-shape mirror of Phase 23's `global-files-read-write.ts` + `global-files.ts`
 * with two structural changes:
 *   1. The JSON whitelist AUTH gate is replaced by a two-layer path-safety gate
 *      (SKILL_NAME_RE + isSafeRelativePath regex gates BEFORE any I/O, plus a
 *      belt-and-suspenders `absPath.startsWith(skillRoot + "/")` post-compose
 *      prefix assertion). See RESEARCH.md § Pattern 3 / § Common Pitfalls #1.
 *   2. POST /read returns an `isText` field driven by a Node-side byte-sniff
 *      heuristic (`detectIsText`). Binary files return `content: ""` to save
 *      bandwidth; the frontend renders a placeholder branch on `!isText`.
 *
 * Endpoints (all gated by authenticateJWT + resolveHostById(hostId, userId)):
 *   GET  /skills-editor/skills?hostId=<n>
 *     → 200 { skills: [{name}] } sorted alphabetically; empty array when the
 *       remote `~/fleet/skills/` directory is missing (not 404 — mirrors
 *       Phase 23 GEFM-03 "missing = empty state").
 *   GET  /skills-editor/files?hostId=<n>&skill=<s>
 *     → 200 { files: [{path}] } with paths relative to the skill root
 *       (e.g. "tests/basic.py") — sorted alphabetically for deterministic
 *       tab order; empty array when skill has no files.
 *   POST /skills-editor/read      { hostId, skill, path }
 *     → 200 { content, mtime, size, isText } — content is "" when !isText.
 *   PUT  /skills-editor/write     { hostId, skill, path, content, expectedMtime? }
 *     → 200 { mtime } | 409 { error:"mtime mismatch", currentMtime, currentContent }
 *       (byte-identical 409 shape to Phase 23's global-files write endpoint).
 *   POST /skills-editor/create    { hostId, skill, path }
 *     → 200 { path, mtime } | 409 { error:"file exists" }
 *   DELETE /skills-editor/file    { hostId, skill, path }
 *     → 200 { ok:true } (idempotent — rm -f swallows missing files)
 *   DELETE /skills-editor/skill   { hostId, skill }
 *     → 200 { ok:true } (rm -rf the skill folder — path-safety gate is
 *       LIFE-CRITICAL; two-layer defense assertion runs before shell exec).
 *
 * Security posture (STRIDE mitigations — see 44-01-PLAN.md <threat_model>):
 *   - SKILL_NAME_RE `/^[a-zA-Z0-9._-]{1,128}$/` rejects `.`, `..`, `/`, and
 *     every shell metacharacter at input validation. isSafeRelativePath
 *     rejects `..` segments, leading `/`, NUL bytes, empty segments, and
 *     paths over 512 chars — ALL before any SSH connection is opened.
 *   - Belt-and-suspenders `absPath.startsWith(skillRoot + "/")` prefix
 *     assertion post-compose (RESEARCH.md § Pattern 3). Regex gates make
 *     it unreachable but the invariant is asserted anyway.
 *   - `shellEscape` single-quote wraps every user-supplied value before
 *     shell interpolation (INJECTION gate; the regex gates are the AUTH
 *     gate — both required per Phase 23 discipline).
 *   - `echo $HOME` two-step BEFORE every path compose (SFTP + single-quote
 *     shell escaping both suppress tilde expansion — quick-260805-70q root
 *     cause; RESEARCH.md § Pitfall 5). Never cached across requests.
 *   - `execWithTimeout` bounds every remote exec to 5s; `connectOneShot`
 *     bounds SSH connect to 5s; nginx `proxy_read_timeout 15s` caps the
 *     whole request (RESEARCH.md § Common Pitfalls #7 — matches Phase 23).
 *   - Response bodies use fixed shapes (`{error:"internal"}`,
 *     `{error:"SSH connect failed"}`, etc.) — never leak stderr, remote
 *     paths, or credential fragments.
 *
 * Mount: app.use("/skills-editor", skillsEditorRoutes) in database.ts
 * alongside the existing /global-files mounts.
 *
 * Nginx: BOTH docker/nginx.conf AND docker/nginx-https.conf need a
 * matching `location ~ ^/skills-editor(/.*)?$` block (patch #446 arc
 * lesson — parity is load-bearing).
 */

import { isBlockedSkillName, SKILL_NAME_REFUSED_MESSAGE } from "../../../types/blocked-commands.js";
import type { AuthenticatedRequest } from "../../../types/index.js";
import express from "express";
import yaml from "js-yaml";
import type { Request, Response } from "express";
import { AuthManager } from "../../utils/auth-manager.js";
import { callerIsAdmin } from "../../instance-wide/admin.js";
import { getInstanceWide, syncedMachineForHostRow } from "../../instance-wide/production.js";
import { guardSharedLimit } from "../../instance-wide/limit-guard.js";
import { invocationFlagsOf, type InvocationFlags } from "../../utils/skill-invocation.js";
import { FLEET_SKILLS_REL, HARNESS_SKILLS_REL, isStandin, renderStandin } from "../../utils/skill-standin.js";
import {
  setSkillSwitch,
  skillsSwitchedOff,
  TooManySwitchedOffError,
  userHasPhone,
} from "../../skills-menu/person-skill-switches.js";
import { resolveHostById } from "../../ssh/host-resolver.js";
import { connectOneShot } from "../../ssh/ssh-one-shot.js";
import { execCommand } from "../../ssh/tmux-helper.js";
import { writeMarkdownFileAtomic } from "../../claude-session/identity-artifact-reader.js";
import { sshLogger } from "../../utils/logger.js";
import { sendRemoteFileUnderRoot, writeRemoteFileUnderRoot } from "../../utils/sftp-root-files.js";
import {
  frontmatterName,
  refuseIfNameMismatch,
  withFrontmatterName,
  composeSkillMdSeed,
} from "../../utils/folder-item-name.js";
import {
  isInstanceScope,
  listInstanceSkills,
  listInstanceSkillFiles,
  readInstanceSkillFile,
  writeInstanceSkillFile,
  writeInstanceSkillBinary,
  createInstanceSkillFile,
  createInstanceSkill,
  deleteInstanceSkillFile,
  deleteInstanceSkill,
  downloadInstanceSkillFile,
} from "../../instance-wide/skill-files.js";

/**
 * Names of the shared (instance-wide) skills that go to this machine; empty
 * when sync isn't running or can't be read.
 */
async function sharedSkillNames(machineId: string): Promise<string[]> {
  try {
    return (await getInstanceWide()?.namesOn("skill", machineId)) ?? [];
  } catch (err) {
    sshLogger.warn("skills-editor skills: couldn't read shared skill names", {
      operation: "skills_editor_shared_names",
      error: err instanceof Error ? err.message : "Unknown",
    });
    return [];
  }
}

/** Shared skills removed everywhere whose copy on this machine is still being deleted. */
async function removingSkillNames(machineId: string, hostId: number): Promise<string[]> {
  try {
    return (await getInstanceWide()?.pendingRemovalNames("skill", machineId)) ?? [];
  } catch (err) {
    sshLogger.warn("skills-editor skills: couldn't read pending shared-skill removals", {
      operation: "skills_editor_pending_removals",
      hostId,
      error: err instanceof Error ? err.message : "Unknown",
    });
    return [];
  }
}

/**
 * The machine whose home folder instance-wide sync keeps in step, when this
 * host row reaches it — the synced row itself, or another row logging into the
 * same account on that box. Other accounts on the box, and boxes outside sync,
 * hold only their users' own skills, whatever their names.
 */
function syncedMachineFor(hostId: number, userId: string) {
  return syncedMachineForHostRow(hostId, async () => {
    const row = await resolveHostById(hostId, userId);
    return row ? (row as { username?: unknown }).username : undefined;
  });
}

export const SHARED_SKILL_REFUSAL = "this skill is shared — only an admin can change it";

/**
 * Shared (instance-wide) skills are managed by admins: everyone can see and
 * use them, but a non-admin's change to the host's copy would only be put back
 * at the next sync — refuse it, unless an admin chose this machine to write
 * the skill back (then the change is allowed and a sync carries it out). Only
 * where the folder really is the shared copy (the skill goes to the machine
 * whose synced home folder this host row reaches); elsewhere a same-named
 * skill is the user's own. Runs after auth and the body parser (the name may
 * ride in the body). A rename's target and a new skill's name aren't checked
 * here: where the skill is shared that folder already exists, and the route
 * says the name is taken.
 */
async function refuseSharedSkillWrites(req: Request, res: Response, next: express.NextFunction): Promise<void> {
  if (isInstanceScope(req)) return next();
  const body = (req.body ?? {}) as Record<string, unknown>;
  const query = req.query as Record<string, unknown>;
  // Every name the request carries counts — each route reads its own.
  const names = [query.skill, body.skill].filter((v): v is string => typeof v === "string" && v.length > 0);
  if (names.length === 0) return next();
  const userId = (req as AuthenticatedRequest).userId;
  try {
    const engine = getInstanceWide();
    if (!engine) return next();
    const everywhere = await engine.listNames("skill");
    if (!names.some((n) => everywhere.includes(n))) return next();
    if (await callerIsAdmin(userId)) return next();
    const hostId = Number(query.hostId ?? body.hostId);
    if (!Number.isInteger(hostId) || hostId <= 0) return next();
    const machine = await syncedMachineFor(hostId, userId);
    if (!machine) return next();
    const shared = await engine.namesOn("skill", machine.machineId);
    const hits = names.filter((n) => shared.includes(n));
    if (hits.length === 0) return next();
    const writable: boolean[] = [];
    for (const n of hits) writable.push(await engine.writesBackFrom("skill", n, machine.machineId));
    if (writable.every(Boolean)) {
      sshLogger.info("skills-editor: change to a shared skill allowed on a write-back machine", {
        operation: "skills_editor_shared_write_back",
        path: req.path,
        hostId,
        machineId: machine.machineId,
        skill: hits.join(","),
      });
      res.on("finish", () => {
        if (res.statusCode < 400) engine.requestSync();
      });
      return next();
    }
    const hit = hits[writable.indexOf(false)];
    sshLogger.info("skills-editor: non-admin change to a shared skill refused", {
      operation: "skills_editor_shared_write_refused",
      path: req.path,
      hostId,
      skill: hit,
    });
    res.status(403).json({ error: SHARED_SKILL_REFUSAL, code: "instance_wide" });
  } catch (err) {
    sshLogger.warn("skills-editor: shared-skill check failed", {
      operation: "skills_editor_shared_check",
      error: err instanceof Error ? err.message : "Unknown",
    });
    res.status(503).json({ error: "couldn't check whether this skill is shared — try again" });
  }
}

const router = express.Router();
const authManager = AuthManager.getInstance();
const authenticateJWT = authManager.createAuthMiddleware();

/** SSH connect timeout — matches Phase 23 (global-files-read-write.ts L61). */
const SSH_CONNECT_TIMEOUT_MS = 5000;

/** PUT /write-binary body cap (annotated PDFs etc.); nginx allows 50m here. */
const MAX_BINARY_WRITE_BYTES = "50mb";

/** SSH exec race timeout — bounded so a hung remote can't stall the route. */
const SSH_EXEC_TIMEOUT_MS = 5000;

/**
 * Maximum relative path length accepted in the body / query.
 * Paths longer than this are almost certainly malformed. Matches Phase 23.
 */
const MAX_PATH_LENGTH = 512;

/**
 * Maximum content size for PUT /write body content field (bytes, UTF-8).
 * Mirrors IDMEDIT_MAX_MARKDOWN_BYTES in identity-artifact-reader.ts L1014
 * and MAX_CONTENT_BYTES in global-files-read-write.ts L76.
 */
const MAX_CONTENT_BYTES = 2_000_000;

/**
 * Skill-name gate: alphanumeric, hyphen, underscore, dot; 1-128 chars.
 * Rejects `.`, `..`, empty, anything with a `/`, backslash, shell metachars,
 * spaces. Runs BEFORE resolveHostById + SSH connect on every endpoint.
 */
const SKILL_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;

/**
 * Where a skill's real folder lives, relative to the remote home: every route
 * works on `~/fleet/skills/<skill>/<path>`. The harness folder only holds a
 * stand-in, kept in step by syncStandin / removeStandin below.
 */
const SKILL_ROOT_REL = FLEET_SKILLS_REL;

/**
 * Race an exec against a timeout so a hung remote can't stall the route.
 * Duplicated verbatim from global-files-read-write.ts L82-96 (which was
 * itself duplicated from roles-create.ts L127-141 + roles-list-for-host.ts
 * L86-100). Fourth intentional instance per Phase 23 comment "keeps plan
 * diff scoped to net-new files" — extracting to a shared module is a
 * Post-Planning-Gaps item, not a Phase 44 task.
 */
function execWithTimeout(
  conn: Awaited<ReturnType<typeof connectOneShot>>,
  command: string,
  timeoutMs: number = SSH_EXEC_TIMEOUT_MS,
): Promise<string> {
  return Promise.race([
    execCommand(conn, command),
    new Promise<string>((_, reject) =>
      setTimeout(
        () => reject(new Error(`SSH exec timeout after ${timeoutMs}ms`)),
        timeoutMs,
      ),
    ),
  ]);
}

/**
 * Single-quote-escape helper for interpolating user-supplied values into
 * bash commands. The regex gates (isValidSkillName + isSafeRelativePath)
 * are the AUTH gate; shellEscape is the INJECTION gate — both required
 * per Phase 23's PATTERNS trap #3.
 * Pattern: `abc'def` → `'abc'"'"'def'`
 */
function shellEscape(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Skill-name AUTH gate. Rejects any value that could escape the skill
 * root (via `..`) or inject shell metachars. Returns true only for a
 * SKILL_NAME_RE match that is not `.` or `..`. Runs BEFORE any I/O.
 */
function isValidSkillName(s: unknown): s is string {
  if (typeof s !== "string") return false;
  if (s === "." || s === "..") return false;
  return SKILL_NAME_RE.test(s);
}

/**
 * Relative-path AUTH gate. Rejects:
 *   - non-strings
 *   - empty strings
 *   - > MAX_PATH_LENGTH chars
 *   - leading `/` (absolute paths)
 *   - NUL byte
 *   - any `..`, `.`, or empty segment when split by `/`
 * Runs BEFORE any I/O. Complements the SKILL_NAME_RE gate on the skill
 * dimension. Together they make the belt-and-suspenders prefix assertion
 * unreachable in normal flow — but the assertion runs anyway (defense in
 * depth per RESEARCH.md § Pattern 3).
 */
function isSafeRelativePath(p: unknown): p is string {
  if (typeof p !== "string") return false;
  if (p.length === 0 || p.length > MAX_PATH_LENGTH) return false;
  if (p.startsWith("/")) return false;
  if (p.includes("\0")) return false;
  for (const part of p.split("/")) {
    if (part === "" || part === "." || part === "..") return false;
  }
  return true;
}

/**
 * Returns true when the content buffer appears to be UTF-8 text.
 *
 * Heuristic (order matters):
 *   1. Empty file → text (harmless, editable).
 *   2. Any NUL byte in the first 8KB → binary. Text files never contain
 *      NUL; binaries almost always do near the header.
 *   3. Any byte in [0x01..0x08, 0x0E..0x1F] → binary. Non-printable
 *      control chars that legitimately never appear in text (tab 0x09,
 *      LF 0x0A, CR 0x0D are excluded from the reject set).
 *   4. UTF-8 decode of first 8KB with fatal:true; also reject if the
 *      decoded output contains U+FFFD replacement char (some decoders
 *      normalize invalid bytes without throwing).
 *   5. Otherwise text.
 *
 * Rationale (RESEARCH.md § Text Detection): extension-based detection is
 * brittle (a .md binary blob false-positives); remote `file -b --mime`
 * adds an SSH round-trip and a shell dependency; Node-side byte-sniff is
 * cheap, deterministic, and matches the industry-standard `git`-style
 * detection heuristic.
 */
function detectIsText(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  const window = buf.subarray(0, Math.min(8192, buf.length));
  for (let i = 0; i < window.length; i++) {
    const b = window[i];
    if (b === 0) return false;
    if (b <= 0x08) return false;
    if (b >= 0x0e && b <= 0x1f) return false;
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(window);
    if (decoded.includes("�")) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Compose the absolute path to a file inside a skill on the remote host
 * and assert it stays inside the skill root. Regex gates upstream should
 * make the assertion unreachable — belt-and-suspenders.
 * Returns null when the prefix assertion fails (caller should respond 400).
 */
function buildAbsSkillFilePath(
  remoteHome: string,
  skill: string,
  relPath: string,
): { skillRoot: string; absPath: string } | null {
  const skillRoot = `${remoteHome}/${SKILL_ROOT_REL}/${skill}`;
  const absPath = `${skillRoot}/${relPath}`;
  if (!absPath.startsWith(skillRoot + "/")) {
    return null;
  }
  return { skillRoot, absPath };
}


// ---------------------------------------------------------------------------
// GET /skills-editor/skills?hostId=<n>
// ---------------------------------------------------------------------------

/** Cap on a returned description — the menu shows one truncated line. */
const MAX_SKILL_DESCRIPTION_CHARS = 500;

export type ListedSkill = {
  name: string;
  description?: string;
  userInvocable?: false;
  /** `disable-model-invocation: true` — agents won't use it on their own. */
  modelInvocable?: false;
  distributed?: true;
  /** `for-people: true` on a distributed skill — offered in people's Skills menu. */
  forPeople?: true;
  /** `needs-phone: true` — offered only to someone with a phone number on file. */
  needsPhone?: true;
  /** A for-people skill this person switched out of their Skills menu. */
  offForYou?: true;
};

/**
 * `distributed: true` in a skill's frontmatter = the fleet-substrate
 * distributor owns it (installed from the Skynet repo, overwritten every
 * sweep). Line-matched rather than YAML-parsed so a malformed frontmatter
 * still counts. Keep in step with DISTRIBUTED_LINE_GREP (the shell guard).
 */
const DISTRIBUTED_LINE_RE = /^distributed: *true[ \t]*$/m;
const DISTRIBUTED_LINE_GREP = "^distributed: *true[[:blank:]]*$";
/** A distributed skill meant for people to run — it goes in the Skills menu. */
const FOR_PEOPLE_LINE_RE = /^for-people: *true[ \t]*$/m;
/** Only for someone with a phone number on file (call me). */
const NEEDS_PHONE_LINE_RE = /^needs-phone: *true[ \t]*$/m;

/** True when `text` (a SKILL.md) has `distributed: true` in its frontmatter. */
function frontmatterIsDistributed(text: string): boolean {
  const lines = text.replace(/\r/g, "").split("\n");
  if (lines[0] !== "---") return false;
  const end = lines.indexOf("---", 1);
  const fm = (end === -1 ? lines.slice(1) : lines.slice(1, end)).join("\n");
  return DISTRIBUTED_LINE_RE.test(fm);
}

/**
 * Shell test: prints `distributed` when the skill folder's SKILL.md
 * frontmatter carries `distributed: true`, else `ok`. Shared by every mutating
 * route so a crafted request can't edit a distributor-owned skill (the
 * modal shows those read-only to admins; the next sweep would overwrite
 * any edit anyway).
 */
function distributedCheckCmd(escapedSkillRoot: string): string {
  return (
    `awk '{sub(/\\r$/, "")} /^---$/{n++; if(n==2) exit} n==1' ${escapedSkillRoot}/SKILL.md 2>/dev/null | ` +
    `grep -q '${DISTRIBUTED_LINE_GREP}' && echo distributed || echo ok`
  );
}

/**
 * Refuse a mutation on a distributor-owned skill. Returns true (and has
 * sent a 403) when the skill is distributed; the caller returns.
 */
async function refuseIfDistributed(
  conn: Awaited<ReturnType<typeof connectOneShot>>,
  remoteHome: string,
  skill: string,
  res: Response,
  operation: string,
  hostId: number,
): Promise<boolean> {
  const skillRoot = `${remoteHome}/${SKILL_ROOT_REL}/${skill}`;
  const out = (await execWithTimeout(conn, distributedCheckCmd(shellEscape(skillRoot)))).trim();
  if (out !== "distributed") return false;
  sshLogger.warn("skills-editor: refused change to a distributed skill", {
    operation,
    hostId,
    skill,
  });
  res.status(403).json({ error: "distributed skills are read-only" });
  return true;
}

/**
 * A remote file's text ("" when missing). base64 round-trip: execCommand trims
 * stdout, which would eat a trailing newline.
 */
async function readRemoteText(
  conn: Awaited<ReturnType<typeof connectOneShot>>,
  absPath: string,
): Promise<string> {
  return Buffer.from(
    await execWithTimeout(conn, `base64 -w0 ${shellEscape(absPath)} 2>/dev/null || true`),
    "base64",
  ).toString("utf-8");
}

/** `~/.claude/skills/<skill>` — where the skill's stand-in lives. */
function standinDir(remoteHome: string, skill: string): string {
  return `${remoteHome}/${HARNESS_SKILLS_REL}/${skill}`;
}

/**
 * Bring a skill's stand-in in step with its real SKILL.md right after a save,
 * so the change reaches agents at once. A real (not yet moved) SKILL.md in the
 * harness folder is left alone — the host sweep sets it aside first. Failures
 * are logged, not raised: the real copy is already saved and the sweep
 * corrects the stand-in on its next pass.
 */
async function syncStandin(
  conn: Awaited<ReturnType<typeof connectOneShot>>,
  remoteHome: string,
  skill: string,
  realText: string,
  hostId: number,
): Promise<void> {
  const dir = standinDir(remoteHome, skill);
  const target = `${dir}/SKILL.md`;
  try {
    const existing = await readRemoteText(conn, target);
    if (existing !== "" && !isStandin(existing)) {
      sshLogger.warn("skills-editor: harness folder holds a real SKILL.md — stand-in left to the sweep", {
        operation: "skills_editor_standin_skipped",
        hostId,
        skill,
      });
      return;
    }
    // Never write through a link: the stand-in folder must be a real folder.
    const made = await execWithTimeout(
      conn,
      `if [ -L ${shellEscape(dir)} ]; then echo LINK; else mkdir -p ${shellEscape(dir)}; fi`,
    );
    if (made.includes("LINK")) {
      sshLogger.warn("skills-editor: stand-in folder is a link — stand-in left to the sweep", {
        operation: "skills_editor_standin_skipped",
        hostId,
        skill,
      });
      return;
    }
    await writeMarkdownFileAtomic(conn, target, renderStandin(skill, realText));
  } catch (err) {
    sshLogger.error("skills-editor: stand-in write failed", {
      operation: "skills_editor_standin_write",
      hostId,
      skill,
      error: err instanceof Error ? err.message : "Unknown",
    });
  }
}

/**
 * Remove a skill's stand-in, and its folder when that leaves it empty — never
 * other files in it, nor a real (not yet moved) SKILL.md. Best-effort like
 * syncStandin: the sweep removes an orphan stand-in later.
 */
async function removeStandin(
  conn: Awaited<ReturnType<typeof connectOneShot>>,
  remoteHome: string,
  skill: string,
  hostId: number,
): Promise<void> {
  const dir = standinDir(remoteHome, skill);
  const target = `${dir}/SKILL.md`;
  try {
    const existing = await readRemoteText(conn, target);
    if (existing !== "" && !isStandin(existing)) return;
    await execWithTimeout(conn, `rm -f ${shellEscape(target)}; rmdir ${shellEscape(dir)} 2>/dev/null; true`);
  } catch (err) {
    sshLogger.error("skills-editor: stand-in removal failed", {
      operation: "skills_editor_standin_remove",
      hostId,
      skill,
      error: err instanceof Error ? err.message : "Unknown",
    });
  }
}

/**
 * Parse the list command's output: records separated by \x1e, each record
 * = skill name on its first line + that skill's frontmatter after it.
 * `description` is the frontmatter's description with whitespace collapsed
 * (folded/multi-line YAML flattened to one line), capped; absent when the
 * frontmatter is missing, unparseable, or has no string description.
 * `userInvocable: false` is set only when the frontmatter has
 * `user-invocable: false` (agent-only — the Skills menu leaves it out).
 */
export function parseSkillListOutput(output: string): ListedSkill[] {
  const skills: ListedSkill[] = [];
  // Element 0 precedes the first separator — real records always start with
  // one, so anything there is stray remote stdout (e.g. an rc file's echo).
  for (const record of output.split("\x1e").slice(1)) {
    const nl = record.indexOf("\n");
    const name = (nl === -1 ? record : record.slice(0, nl)).trim();
    if (name.length === 0) continue;
    const frontmatter = nl === -1 ? "" : record.slice(nl + 1);
    let description: string | undefined;
    let flags: InvocationFlags = {};
    const fmText = frontmatter.replace(/\r/g, "");
    const distributed = DISTRIBUTED_LINE_RE.test(fmText);
    try {
      const parsed = yaml.load(frontmatter);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        flags = invocationFlagsOf(parsed as Record<string, unknown>);
        const raw = (parsed as Record<string, unknown>).description;
        if (typeof raw === "string") {
          const flat = raw.replace(/\s+/g, " ").trim();
          if (flat.length > 0) {
            description =
              flat.length > MAX_SKILL_DESCRIPTION_CHARS
                ? flat.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1).trimEnd() + "…"
                : flat;
          }
        }
      }
    } catch {
      // Malformed frontmatter — list the skill without a description.
    }
    const skill: ListedSkill = { name, ...(description === undefined ? {} : { description }), ...flags };
    if (distributed) {
      skill.distributed = true;
      if (FOR_PEOPLE_LINE_RE.test(fmText)) skill.forPeople = true;
      if (NEEDS_PHONE_LINE_RE.test(fmText)) skill.needsPhone = true;
    }
    skills.push(skill);
  }
  return skills;
}

/**
 * Which of the host's skills this caller sees. Distributed skills meant for
 * people reach everyone — except a phone-only one for someone without a
 * number — marked `offForYou` when this person switched them out of their
 * menu. The rest of the distributed skills are listed only for an admin who
 * asked for them (the skills window's read-only section).
 */
export function skillsForCaller(
  parsed: ListedSkill[],
  caller: { adminFullView: boolean; hasPhone: boolean; switchedOff: ReadonlySet<string> },
): ListedSkill[] {
  const out: ListedSkill[] = [];
  for (const s of parsed) {
    if (!s.distributed) {
      out.push(s);
      continue;
    }
    if (s.needsPhone && !caller.hasPhone) continue;
    if (s.forPeople) {
      out.push(caller.switchedOff.has(s.name) ? { ...s, offForYou: true } : s);
    } else if (caller.adminFullView) {
      out.push(s);
    }
  }
  return out;
}

/**
 * List skills on the host — `find ~/fleet/skills -mindepth 1 -maxdepth 1
 * -type d -printf '%f\n' | sort`. Returns empty array when the directory
 * is missing (not 404 — mirrors Phase 23 "missing = empty state").
 *
 * Distributed skills (`distributed: true`) are left out unless they're meant
 * for people (`for-people: true` — see skillsForCaller), or the caller passes
 * `includeDistributed=1` AND is an admin — then they're all listed with
 * `distributed: true` so the skills window can show them read-only.
 */
router.get(
  "/skills",
  authenticateJWT,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await listInstanceSkills(req, res);
      return;
    }

    // 1. Parse + validate hostId (mirrors global-files.ts L52-60).
    const rawHostId = req.query.hostId;
    if (rawHostId === undefined || rawHostId === "") {
      res.status(400).json({ error: "hostId is required" });
      return;
    }
    const hostId = parseInt(String(rawHostId), 10);
    if (!Number.isFinite(hostId) || hostId <= 0 || !Number.isInteger(hostId)) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }

    // 2. Per-user host isolation — 404 for cross-user / unknown hosts.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    // 3. SSH connect → echo $HOME → find. Same lifecycle as read/write.
    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor skills: SSH connect failed", {
          operation: "skills_editor_skills_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn("skills-editor skills: could not resolve remote HOME", {
          operation: "skills_editor_skills_home",
          hostId,
          remoteHome,
        });
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      const skillsRoot = `${remoteHome}/${SKILL_ROOT_REL}`;
      const escapedSkillsRoot = shellEscape(skillsRoot);
      // -mindepth/-maxdepth 1 restrict to direct-child directories;
      // 2>/dev/null swallows permission / missing errors (empty output → empty skills list).
      // For each skill directory, extract SKILL.md's frontmatter (bytes between
      // the first two `---` lines). Frontmatter-only scoping via awk keeps a
      // `distributed:` line in the body from marking the skill distributed.
      //
      // Each kept skill is emitted as a record: an ASCII record-separator
      // (\036) + the skill name on one line, then its frontmatter lines.
      // The frontmatter rides along so the skill-actions menu can show each
      // skill's one-line description (parseSkillListOutput).
      const listCmd =
        `find ${escapedSkillsRoot} -mindepth 1 -maxdepth 1 -xtype d 2>/dev/null | sort | ` +
        `while read -r dir; do ` +
        // sub(/\r$/) reads CRLF SKILL.md files too — the editor preserves CRLF.
        `  fm=$(awk '{sub(/\\r$/, "")} /^---$/{n++; if(n==2) exit} n==1' "$dir/SKILL.md" 2>/dev/null); ` +
        `  printf '\\036%s\\n%s\\n' "$(basename "$dir")" "$fm"; ` +
        `done`;
      const output = await execWithTimeout(conn, listCmd);
      // Instance-wide skills sit in the same folder and are listed here too
      // (the skill-actions menu needs every skill on the box); the skills
      // window moves them into its instance-wide section client-side.
      const parsed = parseSkillListOutput(output);
      // Fleet-distributed skills are admin-only; a failed admin check lists
      // without them rather than failing the list.
      const isAdmin =
        req.query.includeDistributed === "1" ? await callerIsAdmin(userId).catch(() => false) : false;
      // A skill counts as the shared one only where this host receives
      // shared skills; elsewhere a same-named skill is the user's own.
      const syncedMachine = await syncedMachineFor(hostId, userId).catch(() => null);
      const shared = syncedMachine ? new Set(await sharedSkillNames(syncedMachine.machineId)) : new Set<string>();
      // A shared skill just removed everywhere is still on disk here until the
      // sync deletes it — don't list it as the host's own meanwhile.
      const removing = syncedMachine
        ? new Set(await removingSkillNames(syncedMachine.machineId, hostId))
        : new Set<string>();
      // Phone lookup and switches only matter when a for-people skill is here.
      const anyForPeople = parsed.some((s) => s.distributed && s.forPeople);
      const hasPhone = anyForPeople ? await userHasPhone(userId).catch(() => false) : false;
      const switchedOff = anyForPeople
        ? await skillsSwitchedOff(userId).catch(() => new Set<string>())
        : new Set<string>();
      const skills = skillsForCaller(
        parsed.filter((s) => !removing.has(s.name)),
        { adminFullView: isAdmin, hasPhone, switchedOff },
      ).map((s) => (shared.has(s.name) ? { ...s, shared: true as const } : s));

      sshLogger.info("skills-editor skills: listed", {
        operation: "skills_editor_skills_listed",
        hostId,
        count: skills.length,
        distributed: skills.filter((s) => s.distributed).length,
        forPeople: skills.filter((s) => s.forPeople).length,
        offForYou: skills.filter((s) => s.offForYou).length,
        hasPhone,
        withDescription: skills.filter((s) => s.description !== undefined).length,
        agentOnly: skills.filter((s) => s.userInvocable === false).length,
        userOnly: skills.filter((s) => s.modelInvocable === false).length,
      });
      res.json({ skills });
    } catch (err) {
      sshLogger.error("skills-editor skills: unexpected error", {
        operation: "skills_editor_skills_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// PUT /skills-editor/person-switch  { skill, on }
// ---------------------------------------------------------------------------

/**
 * Switch one of the app's own for-people skills in or out of the caller's own
 * Skills menu. Saved on their account, never in the skill file — so it holds
 * on every machine and across updates, and nobody else's menu changes.
 */
router.put(
  "/person-switch",
  authenticateJWT,
  express.json({ limit: "4kb" }),
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    const { skill, on } = (req.body ?? {}) as { skill?: unknown; on?: unknown };
    if (!isValidSkillName(skill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (typeof on !== "boolean") {
      res.status(400).json({ error: "on must be a boolean" });
      return;
    }
    try {
      await setSkillSwitch(userId, skill, on);
      sshLogger.info("skills-editor person-switch: saved", {
        operation: "skills_editor_person_switch",
        userId,
        skill,
        on,
      });
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof TooManySwitchedOffError) {
        res.status(400).json({ error: err.message });
        return;
      }
      sshLogger.error("skills-editor person-switch: failed", {
        operation: "skills_editor_person_switch_error",
        userId,
        skill,
        error: err instanceof Error ? err.message : "Unknown",
      });
      res.status(500).json({ error: "internal" });
    }
  },
);

// ---------------------------------------------------------------------------
// GET /skills-editor/files?hostId=<n>&skill=<s>
// ---------------------------------------------------------------------------

/**
 * List files inside a skill (recursively, path-relative to the skill root).
 * `find <skillRoot> -type f -printf '%P\n' | sort`. Returns empty array
 * when the skill has no files (or does not exist on the host — mirrors
 * Phase 23's "missing = empty state" posture).
 */
router.get(
  "/files",
  authenticateJWT,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await listInstanceSkillFiles(req, res);
      return;
    }

    // 1. Parse + validate hostId.
    const rawHostId = req.query.hostId;
    if (rawHostId === undefined || rawHostId === "") {
      res.status(400).json({ error: "hostId is required" });
      return;
    }
    const hostId = parseInt(String(rawHostId), 10);
    if (!Number.isFinite(hostId) || hostId <= 0 || !Number.isInteger(hostId)) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }

    // 2. Skill-name AUTH gate — BEFORE any I/O (RESEARCH.md § Pattern 3).
    const rawSkill = req.query.skill;
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    const skill = rawSkill;

    // 3. Per-user host isolation.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor files: SSH connect failed", {
          operation: "skills_editor_files_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn("skills-editor files: could not resolve remote HOME", {
          operation: "skills_editor_files_home",
          hostId,
          remoteHome,
        });
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      const skillRoot = `${remoteHome}/${SKILL_ROOT_REL}/${skill}`;
      const escapedSkillRoot = shellEscape(skillRoot);
      // %P prints the path relative to the starting point (D-05 requirement
      // — a file at `<skill>/tests/basic.py` becomes `tests/basic.py`).
      const listCmd =
        `find -H ${escapedSkillRoot} -type f -printf '%P\\n' 2>/dev/null | sort`;
      const output = await execWithTimeout(conn, listCmd);
      const files = output
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((path) => ({ path }));

      res.json({ files });
    } catch (err) {
      sshLogger.error("skills-editor files: unexpected error", {
        operation: "skills_editor_files_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// POST /skills-editor/read
// ---------------------------------------------------------------------------

/**
 * Read a file inside a skill. Returns { content, mtime, size, isText };
 * content is "" when !isText (frontend renders the "Not a text file"
 * placeholder branch — bandwidth-saving decision, RESEARCH.md § Text
 * Detection). Missing file → { content:"", mtime:0, size:0, isText:true }
 * (cat + stat swallow errors — same posture as Phase 23).
 */
router.post(
  "/read",
  // Auth BEFORE the body parser — unauthenticated attackers shouldn't get to
  // parse an arbitrary-shaped JSON body before we reject them (cheap DoS
  // amplification vector). authenticateJWT reads only from cookie/header,
  // so it works fine with an unread body; Express drains the socket after
  // sending the 401.
  authenticateJWT,
  express.json({ limit: "32kb" }), // hostId + skill + path only
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await readInstanceSkillFile(req, res);
      return;
    }

    // 1. Body validation — 400 BEFORE any I/O.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawHostId = body.hostId;
    const rawSkill = body.skill;
    const rawPath = body.path;

    if (
      typeof rawHostId !== "number" ||
      !Number.isInteger(rawHostId) ||
      rawHostId <= 0
    ) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (!isSafeRelativePath(rawPath)) {
      res.status(400).json({ error: "invalid path" });
      return;
    }
    const hostId = rawHostId;
    const skill = rawSkill;
    const relPath = rawPath;

    // 2. Per-user host isolation.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor read: SSH connect failed", {
          operation: "skills_editor_read_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      // 3. Resolve $HOME because SFTP + single-quoted shell interpolation both
      //    suppress tilde expansion (quick-260805-70q root cause).
      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn("skills-editor read: could not resolve remote HOME", {
          operation: "skills_editor_read_home",
          hostId,
          remoteHome,
        });
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      // 4. Compose absolute path + belt-and-suspenders prefix assertion.
      const paths = buildAbsSkillFilePath(remoteHome, skill, relPath);
      if (!paths) {
        res.status(400).json({ error: "path escape detected" });
        return;
      }
      const { absPath } = paths;

      // 5. Read content + mtime + size via exec channel (same shape as Phase 23).
      const escapedPath = shellEscape(absPath);
      const content = await execWithTimeout(
        conn,
        `cat ${escapedPath} 2>/dev/null || true`,
      );
      const mtime = parseInt(
        (
          await execWithTimeout(
            conn,
            `stat -c '%Y' ${escapedPath} 2>/dev/null || echo 0`,
          )
        ).trim(),
        10,
      );
      const size = parseInt(
        (
          await execWithTimeout(
            conn,
            `stat -c '%s' ${escapedPath} 2>/dev/null || echo 0`,
          )
        ).trim(),
        10,
      );

      const isText = detectIsText(Buffer.from(content, "utf-8"));

      res.json({
        content: isText ? content : "",
        mtime: Number.isFinite(mtime) ? mtime : 0,
        size: Number.isFinite(size) ? size : 0,
        isText,
      });
    } catch (err) {
      sshLogger.error("skills-editor read: unexpected error", {
        operation: "skills_editor_read_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// PUT /skills-editor/write
// ---------------------------------------------------------------------------

/**
 * Save a file inside a skill with optimistic-concurrency mtime check.
 * On mtime drift returns 409 with byte-identical shape to Phase 23:
 *   { error: "mtime mismatch", currentMtime, currentContent }
 * Atomic write goes through writeMarkdownFileAtomic (posix-rename via
 * ext_openssh_rename — do NOT use the plain SFTP rename call directly; see the prologue
 * at identity-artifact-reader.ts L1039-1063 for the EEXIST trap).
 */
router.put(
  "/write",
  authenticateJWT, // BEFORE body parser — see /read for rationale (unauth attackers shouldn't get to send 4MB bodies before we reject them)
  express.json({ limit: "4mb" }), // matches nginx client_max_body_size
  refuseSharedSkillWrites,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await writeInstanceSkillFile(req, res);
      return;
    }

    // 1. Body validation — 400 BEFORE any I/O.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawHostId = body.hostId;
    const rawSkill = body.skill;
    const rawPath = body.path;
    const rawContent = body.content;
    const rawExpectedMtime = body.expectedMtime;

    if (
      typeof rawHostId !== "number" ||
      !Number.isInteger(rawHostId) ||
      rawHostId <= 0
    ) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (!isSafeRelativePath(rawPath)) {
      res.status(400).json({ error: "invalid path" });
      return;
    }
    if (typeof rawContent !== "string") {
      res.status(400).json({ error: "content must be a string" });
      return;
    }
    if (Buffer.byteLength(rawContent, "utf-8") > MAX_CONTENT_BYTES) {
      res.status(400).json({
        error: `content must be ≤${MAX_CONTENT_BYTES} bytes`,
      });
      return;
    }
    if (rawExpectedMtime !== undefined) {
      if (
        typeof rawExpectedMtime !== "number" ||
        !Number.isFinite(rawExpectedMtime) ||
        !Number.isInteger(rawExpectedMtime) ||
        rawExpectedMtime < 0
      ) {
        res.status(400).json({
          error: "expectedMtime must be a non-negative integer when provided",
        });
        return;
      }
    }

    // Marking a skill distributed would lock it (every change route refuses
    // distributed skills, and non-admins stop seeing it) — only the
    // distributor installs those.
    if (rawPath === "SKILL.md" && frontmatterIsDistributed(rawContent)) {
      res.status(400).json({ error: "distributed: true is reserved for the fleet distributor" });
      return;
    }

    const hostId = rawHostId;
    const skill = rawSkill;
    const relPath = rawPath;
    const content = rawContent;
    if (!(await guardSharedLimit(res, { userId, hostId, kind: "skill", name: skill, changes: [{ op: "write", path: relPath, size: Buffer.byteLength(content, "utf-8") }] }))) return;
    const expectedMtime =
      rawExpectedMtime !== undefined
        ? (rawExpectedMtime as number)
        : undefined;

    // 2. Per-user host isolation.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor write: SSH connect failed", {
          operation: "skills_editor_write_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn("skills-editor write: could not resolve remote HOME", {
          operation: "skills_editor_write_home",
          hostId,
          remoteHome,
        });
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      // Distributor-owned skills are read-only — refuse before touching them.
      if (await refuseIfDistributed(conn, remoteHome, skill, res, "skills_editor_write_distributed", hostId)) {
        return;
      }

      // The folder name IS the skill's name — a SKILL.md newly naming
      // something else would leave the two out of step. Renaming goes through
      // POST /rename.
      if (relPath === "SKILL.md") {
        const c = conn;
        const skillMdPath = `${remoteHome}/${SKILL_ROOT_REL}/${skill}/SKILL.md`;
        if (await refuseIfNameMismatch(res, "skill", skill, content, () => readRemoteText(c, skillMdPath))) {
          return;
        }
      }

      const paths = buildAbsSkillFilePath(remoteHome, skill, relPath);
      if (!paths) {
        res.status(400).json({ error: "path escape detected" });
        return;
      }
      const { absPath } = paths;
      const escapedPath = shellEscape(absPath);

      // 3. Optimistic-concurrency check (only when expectedMtime provided).
      //    409 shape locked byte-identical to Phase 23 so frontend can share
      //    the error class (or duplicate — same behavior).
      if (typeof expectedMtime === "number") {
        const currentMtimeStr = (
          await execWithTimeout(
            conn,
            `stat -c '%Y' ${escapedPath} 2>/dev/null || echo 0`,
          )
        ).trim();
        const currentMtime = parseInt(currentMtimeStr, 10) || 0;

        if (currentMtime !== expectedMtime) {
          const currentContent = await execWithTimeout(
            conn,
            `cat ${escapedPath} 2>/dev/null || true`,
          );
          res.status(409).json({
            error: "mtime mismatch",
            currentMtime,
            currentContent,
          });
          return;
        }
      }

      // 4. SFTP atomic write — reuse writeMarkdownFileAtomic (do NOT re-impl).
      try {
        await writeMarkdownFileAtomic(conn, absPath, content);
      } catch (err) {
        sshLogger.error("skills-editor write: SFTP write failed", {
          operation: "skills_editor_write_sftp",
          hostId,
          absPath,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH exec failed" });
        return;
      }

      if (relPath === "SKILL.md") await syncStandin(conn, remoteHome, skill, content, hostId);

      // 5. Re-stat for server-authoritative new mtime.
      const newMtimeStr = (
        await execWithTimeout(
          conn,
          `stat -c '%Y' ${escapedPath} 2>/dev/null || echo 0`,
        )
      ).trim();
      const newMtime = parseInt(newMtimeStr, 10) || 0;

      res.json({ mtime: newMtime });
    } catch (err) {
      sshLogger.error("skills-editor write: unexpected error", {
        operation: "skills_editor_write_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// POST /skills-editor/create
// ---------------------------------------------------------------------------

/**
 * Create a new empty file inside a skill. Rejects duplicates with 409.
 * Subpaths honored per RESEARCH.md § Open Question 2 — mkdir -p on the
 * parent dir before touch, so `tests/basic.py` creates the `tests/` dir
 * if needed. D-09 "at the skill's root" is read as "relative to the
 * skill root", not "flat in the skill root."
 */
router.post(
  "/create",
  authenticateJWT, // BEFORE body parser — see /read for rationale
  express.json({ limit: "32kb" }),
  refuseSharedSkillWrites,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await createInstanceSkillFile(req, res);
      return;
    }

    // 1. Body validation.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawHostId = body.hostId;
    const rawSkill = body.skill;
    const rawPath = body.path;

    if (
      typeof rawHostId !== "number" ||
      !Number.isInteger(rawHostId) ||
      rawHostId <= 0
    ) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (!isSafeRelativePath(rawPath)) {
      res.status(400).json({ error: "invalid path" });
      return;
    }
    const hostId = rawHostId;
    const skill = rawSkill;
    const relPath = rawPath;
    if (!(await guardSharedLimit(res, { userId, hostId, kind: "skill", name: skill, changes: [{ op: "write", path: relPath, size: 0 }] }))) return;

    // 2. Per-user host isolation.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor create: SSH connect failed", {
          operation: "skills_editor_create_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn("skills-editor create: could not resolve remote HOME", {
          operation: "skills_editor_create_home",
          hostId,
          remoteHome,
        });
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      // Distributor-owned skills are read-only — refuse before touching them.
      if (await refuseIfDistributed(conn, remoteHome, skill, res, "skills_editor_create_distributed", hostId)) {
        return;
      }

      const paths = buildAbsSkillFilePath(remoteHome, skill, relPath);
      if (!paths) {
        res.status(400).json({ error: "path escape detected" });
        return;
      }
      const { skillRoot, absPath } = paths;
      const escapedPath = shellEscape(absPath);
      const escapedSkillRoot = shellEscape(skillRoot);

      // 3. Skill-existence gate — the shape says "Creating a brand-new skill
      //    from scratch is out of scope for this cut." Without this guard,
      //    the mkdir -p below silently creates the skill folder for any
      //    novel skill name a caller supplies via the API, violating the
      //    scope contract. Bail 404 if the skill doesn't exist yet.
      const skillDirCheck = (
        await execWithTimeout(
          conn,
          `test -d ${escapedSkillRoot} && echo exists || echo missing`,
        )
      ).trim();
      if (skillDirCheck !== "exists") {
        res.status(404).json({ error: "skill not found" });
        return;
      }

      // 4. Existence check — 409 if target already exists (idempotent-create
      //    is a bug; user would be confused if their "new file" was actually
      //    an unexpected overwrite of an existing one).
      const existsCheck = (
        await execWithTimeout(
          conn,
          `test -e ${escapedPath} && echo exists || echo ok`,
        )
      ).trim();
      if (existsCheck === "exists") {
        res.status(409).json({ error: "file exists" });
        return;
      }

      // 5. Ensure parent dir exists inside the skill (mkdir -p is idempotent,
      //    and the skill-existence gate above guarantees we never create the
      //    skill folder itself here — this only handles subpath dirs).
      const parentDir = absPath.slice(0, absPath.lastIndexOf("/"));
      await execWithTimeout(conn, `mkdir -p ${shellEscape(parentDir)}`);

      // 6. Touch the file.
      await execWithTimeout(conn, `touch ${escapedPath}`);
      if (relPath === "SKILL.md") await syncStandin(conn, remoteHome, skill, "", hostId);

      // 7. Stat for authoritative mtime.
      const mtimeStr = (
        await execWithTimeout(
          conn,
          `stat -c '%Y' ${escapedPath} 2>/dev/null || echo 0`,
        )
      ).trim();
      const mtime = parseInt(mtimeStr, 10) || 0;

      // Echo the request's relPath (not absPath — frontend passed it in).
      res.json({ path: relPath, mtime });
    } catch (err) {
      sshLogger.error("skills-editor create: unexpected error", {
        operation: "skills_editor_create_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// POST /skills-editor/skill      (Phase 113)
// ---------------------------------------------------------------------------

/**
 * Phase 113 D-20 / D-21: Create a brand-new skill folder plus a seed SKILL.md
 * with YAML frontmatter (name + description). The Edit Skills modal's new
 * "+ New skill" flow lands here; the response `{ slug, mtime }` is consumed
 * by the client to auto-select the newly-created skill (D-05).
 *
 * STRIDE 5-layer posture verbatim (same as every other write route in this
 * file — see prologue lines 36-55). Extra note: SKILL.md write uses
 * `writeMarkdownFileAtomic` (SFTP tmp+rename via ext_openssh_rename) so a
 * partial-create window is avoided; on write failure we best-effort
 * `rm -rf` the empty skill folder we just created (Pitfall #8 — otherwise
 * the folder would be left in the legacy "no SKILL.md" shape that D-11
 * forward-only invariant is trying to eliminate).
 */
router.post(
  "/skill",
  authenticateJWT, // BEFORE body parser — see /read for rationale
  express.json({ limit: "32kb" }),
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await createInstanceSkill(req, res, composeSkillMdSeed);
      return;
    }

    // 1. Body validation — 400 BEFORE any I/O.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawHostId = body.hostId;
    const rawSkill = body.skill;
    const rawDescription = body.description;

    if (
      typeof rawHostId !== "number" ||
      !Number.isInteger(rawHostId) ||
      rawHostId <= 0
    ) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    // Blocked command names would be refused when typed in the composer.
    if (isBlockedSkillName(rawSkill)) {
      res.status(400).json({ error: SKILL_NAME_REFUSED_MESSAGE });
      return;
    }
    if (typeof rawDescription !== "string") {
      res.status(400).json({ error: "description must be a string" });
      return;
    }
    const description = rawDescription.trim();
    if (description.length === 0) {
      res.status(400).json({ error: "description is required" });
      return;
    }
    if (Buffer.byteLength(description, "utf-8") > 4096) {
      res.status(400).json({ error: "description must be ≤4096 bytes" });
      return;
    }
    // Multi-line description guard (Pitfall #7 belt-and-suspenders — YAML
    // double-quoted strings CAN escape LF as `\n`, but the seed composer
    // does NOT do that transformation, and window.prompt never produces
    // multi-line input in practice. Reject at the API layer to keep the
    // invariant tight.).
    if (description.includes("\n") || description.includes("\r")) {
      res.status(400).json({ error: "description must be single-line" });
      return;
    }

    const hostId = rawHostId;
    const skill = rawSkill;

    // 2. Per-user host isolation.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      // 3. SSH connect (5s timeout).
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor create-skill: SSH connect failed", {
          operation: "skills_editor_create_skill_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      // 4. Remote HOME resolution — quick-260805-70q defense (Pitfall #4).
      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn(
          "skills-editor create-skill: could not resolve remote HOME",
          {
            operation: "skills_editor_create_skill_home",
            hostId,
            remoteHome,
          },
        );
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      // 5. Compose + belt-and-suspenders prefix assertion on skill ROOT.
      //    The SKILL_NAME_RE gate makes this unreachable, but the invariant
      //    is asserted anyway — this is what the DELETE /skill handler
      //    does for its `rm -rf`, and the same discipline applies to the
      //    `mkdir -p` target here.
      const skillsPrefix = `${remoteHome}/${SKILL_ROOT_REL}/`;
      const skillRoot = `${skillsPrefix}${skill}`;
      if (!skillRoot.startsWith(skillsPrefix)) {
        res.status(400).json({ error: "path escape detected" });
        return;
      }
      const escapedSkillRoot = shellEscape(skillRoot);

      // 6. Existence gate — 409 if the skill folder already exists.
      const dirCheck = (
        await execWithTimeout(
          conn,
          `test -d ${escapedSkillRoot} && echo exists || echo ok`,
        )
      ).trim();
      if (dirCheck === "exists") {
        res.status(409).json({ error: "skill exists" });
        return;
      }

      // 7. mkdir -p the skill root.
      await execWithTimeout(conn, `mkdir -p ${escapedSkillRoot}`);

      // 8. Compose seed + atomic SFTP write. On failure, best-effort cleanup
      //    (Pitfall #8) so a partial-create window is never left on disk.
      const seed = composeSkillMdSeed(skill, description);
      const skillMdPath = `${skillRoot}/SKILL.md`;
      try {
        await writeMarkdownFileAtomic(conn, skillMdPath, seed);
      } catch (err) {
        try {
          await execWithTimeout(conn, `rm -rf ${escapedSkillRoot}`);
        } catch {
          /* best-effort cleanup — if the cleanup fails, the user gets
             a clean 502 retry surface and the operator can inspect. */
        }
        sshLogger.error("skills-editor create-skill: SFTP write failed", {
          operation: "skills_editor_create_skill_sftp",
          hostId,
          skillMdPath,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH exec failed" });
        return;
      }

      await syncStandin(conn, remoteHome, skill, seed, hostId);

      // 9. Stat for authoritative mtime.
      const escapedSkillMdPath = shellEscape(skillMdPath);
      const mtimeStr = (
        await execWithTimeout(
          conn,
          `stat -c '%Y' ${escapedSkillMdPath} 2>/dev/null || echo 0`,
        )
      ).trim();
      const mtime = parseInt(mtimeStr, 10) || 0;

      res.json({ slug: skill, mtime });
    } catch (err) {
      sshLogger.error("skills-editor create-skill: unexpected error", {
        operation: "skills_editor_create_skill_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// POST /skills-editor/rename
// ---------------------------------------------------------------------------

/**
 * Rename a skill: move its folder to the new name, then rewrite SKILL.md's
 * frontmatter `name:` (when it has one) to match. `{ hostId, skill, newName }`
 * → 200 `{ name, mtime }` (mtime = SKILL.md's, 0 when there is none).
 *
 * Optional `content` + `expectedMtime`: the editor's SKILL.md draft, saved
 * into the renamed skill in the same request (its `name:` forced to the new
 * name). `expectedMtime` is checked BEFORE anything moves — 409 with the
 * write route's `mtime mismatch` shape when SKILL.md changed underneath. If
 * the folder moved but the draft couldn't be written: 502 `{ renamed: true }`.
 *
 * 404 when the skill is missing, 409 `{error:"skill exists"}` when the new
 * name is taken. Distributor-owned and instance-wide skills are refused —
 * the distributor / sync would put the old folder straight back.
 */
router.post(
  "/rename",
  authenticateJWT, // BEFORE body parser — see /read for rationale
  express.json({ limit: "32kb" }),
  refuseSharedSkillWrites,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      res.status(400).json({ error: "instance-wide skills can't be renamed" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawHostId = body.hostId;
    const rawSkill = body.skill;
    const rawNewName = body.newName;
    const rawContent = body.content;
    const rawExpectedMtime = body.expectedMtime;

    if (
      typeof rawHostId !== "number" ||
      !Number.isInteger(rawHostId) ||
      rawHostId <= 0
    ) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (!isValidSkillName(rawNewName)) {
      res.status(400).json({ error: "invalid new skill name" });
      return;
    }
    if (isBlockedSkillName(rawNewName)) {
      res.status(400).json({ error: SKILL_NAME_REFUSED_MESSAGE });
      return;
    }
    if (
      rawContent !== undefined &&
      (typeof rawContent !== "string" || Buffer.byteLength(rawContent, "utf-8") > MAX_CONTENT_BYTES)
    ) {
      res.status(400).json({ error: `content must be a string ≤${MAX_CONTENT_BYTES} bytes` });
      return;
    }
    if (
      rawExpectedMtime !== undefined &&
      (typeof rawExpectedMtime !== "number" || !Number.isInteger(rawExpectedMtime) || rawExpectedMtime < 0)
    ) {
      res.status(400).json({ error: "expectedMtime must be a non-negative integer when provided" });
      return;
    }
    if (typeof rawContent === "string" && frontmatterIsDistributed(rawContent)) {
      res.status(400).json({ error: "distributed: true is reserved for the fleet distributor" });
      return;
    }
    const draft = rawContent as string | undefined;
    const expectedMtime = rawExpectedMtime as number | undefined;
    const hostId = rawHostId;
    const skill = rawSkill;
    const newName = rawNewName;
    if (newName === skill) {
      res.status(400).json({ error: "new name is the same as the current name" });
      return;
    }

    // Only where the skill is shared to this host's machine; elsewhere a
    // same-named skill is the user's own.
    const engine = getInstanceWide();
    const sharedHere = engine ? await syncedMachineFor(hostId, userId).catch(() => null) : null;
    if (engine && sharedHere && (await engine.isSharedOn("skill", skill, sharedHere.machineId))) {
      res.status(403).json({ error: "instance-wide skills can't be renamed" });
      return;
    }
    if (engine && sharedHere && (await engine.isSharedOn("skill", newName, sharedHere.machineId))) {
      res.status(409).json({ error: "skill exists" });
      return;
    }

    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor rename: SSH connect failed", {
          operation: "skills_editor_rename_connect",
          hostId,
          skill,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      const remoteHome = (await execWithTimeout(conn, "echo $HOME")).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn("skills-editor rename: could not resolve remote HOME", {
          operation: "skills_editor_rename_home",
          hostId,
          remoteHome,
        });
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      if (await refuseIfDistributed(conn, remoteHome, skill, res, "skills_editor_rename_distributed", hostId)) {
        return;
      }

      const skillsPrefix = `${remoteHome}/${SKILL_ROOT_REL}/`;
      const fromRoot = `${skillsPrefix}${skill}`;
      const toRoot = `${skillsPrefix}${newName}`;
      if (!fromRoot.startsWith(skillsPrefix) || !toRoot.startsWith(skillsPrefix)) {
        res.status(400).json({ error: "path escape detected" });
        return;
      }

      // Stale-draft check before anything moves (same 409 as PUT /write).
      if (expectedMtime !== undefined) {
        const fromSkillMd = shellEscape(`${fromRoot}/SKILL.md`);
        const currentMtime =
          parseInt((await execWithTimeout(conn, `stat -c '%Y' ${fromSkillMd} 2>/dev/null || echo 0`)).trim(), 10) || 0;
        if (currentMtime !== expectedMtime) {
          res.status(409).json({
            error: "mtime mismatch",
            currentMtime,
            currentContent: await readRemoteText(conn, `${fromRoot}/SKILL.md`),
          });
          return;
        }
      }

      // One remote step: refuse a missing source or a taken target, else move.
      // `mv -T` keeps a same-named target directory from swallowing the source.
      const moved = (
        await execWithTimeout(
          conn,
          `if [ ! -d ${shellEscape(fromRoot)} ]; then echo missing; ` +
            `elif [ -e ${shellEscape(toRoot)} ]; then echo exists; ` +
            `else mv -T ${shellEscape(fromRoot)} ${shellEscape(toRoot)} && echo ok; fi`,
        )
      ).trim();
      if (moved === "missing") {
        res.status(404).json({ error: "skill not found" });
        return;
      }
      if (moved === "exists") {
        res.status(409).json({ error: "skill exists" });
        return;
      }
      if (moved !== "ok") {
        sshLogger.error("skills-editor rename: mv failed", {
          operation: "skills_editor_rename_mv",
          hostId,
          skill,
          newName,
          output: moved.slice(0, 200),
        });
        res.status(502).json({ error: "SSH exec failed" });
        return;
      }

      // Keep SKILL.md's `name:` in step with the new folder — on the draft
      // when one came along, else on what's on disk.
      const skillMdPath = `${toRoot}/SKILL.md`;
      const escapedSkillMd = shellEscape(skillMdPath);
      const current = draft ?? (await readRemoteText(conn, skillMdPath));
      const rewritten = withFrontmatterName(current, newName);
      let nameRewritten = false;
      if (draft !== undefined || rewritten !== current) {
        try {
          await writeMarkdownFileAtomic(conn, skillMdPath, rewritten);
          nameRewritten = true;
        } catch (err) {
          // The folder already moved; a stale `name:` is recoverable by hand,
          // a rolled-back rename racing other editors is worse.
          sshLogger.error("skills-editor rename: SKILL.md write failed", {
            operation: "skills_editor_rename_name_write",
            hostId,
            skill,
            newName,
            withDraft: draft !== undefined,
            error: err instanceof Error ? err.message : "Unknown",
          });
          if (draft !== undefined) {
            await removeStandin(conn, remoteHome, skill, hostId);
            await syncStandin(conn, remoteHome, newName, await readRemoteText(conn, skillMdPath), hostId);
            res.status(502).json({ error: "renamed, but the edits couldn't be saved", renamed: true, name: newName });
            return;
          }
        }
      }
      await removeStandin(conn, remoteHome, skill, hostId);
      await syncStandin(conn, remoteHome, newName, nameRewritten ? rewritten : current, hostId);
      const mtime =
        parseInt(
          (await execWithTimeout(conn, `stat -c '%Y' ${escapedSkillMd} 2>/dev/null || echo 0`)).trim(),
          10,
        ) || 0;

      sshLogger.info("skills-editor rename: renamed", {
        operation: "skills_editor_renamed",
        hostId,
        skill,
        newName,
        nameRewritten,
      });
      res.json({ name: newName, mtime });
    } catch (err) {
      sshLogger.error("skills-editor rename: unexpected error", {
        operation: "skills_editor_rename_error",
        hostId,
        skill,
        newName,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// DELETE /skills-editor/file
// ---------------------------------------------------------------------------

/**
 * Delete a single file inside a skill. Idempotent — rm -f swallows the
 * missing-file case, so double-deletes and races both return 200.
 */
router.delete(
  "/file",
  authenticateJWT, // BEFORE body parser — see /read for rationale
  express.json({ limit: "32kb" }),
  refuseSharedSkillWrites,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await deleteInstanceSkillFile(req, res);
      return;
    }

    // 1. Body validation.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawHostId = body.hostId;
    const rawSkill = body.skill;
    const rawPath = body.path;

    if (
      typeof rawHostId !== "number" ||
      !Number.isInteger(rawHostId) ||
      rawHostId <= 0
    ) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (!isSafeRelativePath(rawPath)) {
      res.status(400).json({ error: "invalid path" });
      return;
    }
    // Phase 113 D-10 / D-22: SKILL.md invariant guard — hard-reject the
    // sentinel file. Runs BEFORE resolveHostById so a wrong-user attacker
    // can't distinguish this rejection from an unknown-host 404, and zero
    // SSH cost is incurred either way. Strict exact-string equality: the
    // sibling `SKILL.md.bak` and the nested `nested/SKILL.md` deliberately
    // fall through and delete normally (D-27).
    if (rawPath === "SKILL.md") {
      res.status(400).json({ error: "cannot delete SKILL.md" });
      return;
    }
    const hostId = rawHostId;
    const skill = rawSkill;
    const relPath = rawPath;

    // 2. Per-user host isolation.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor delete-file: SSH connect failed", {
          operation: "skills_editor_delete_file_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn(
          "skills-editor delete-file: could not resolve remote HOME",
          {
            operation: "skills_editor_delete_file_home",
            hostId,
            remoteHome,
          },
        );
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      // Distributor-owned skills are read-only — refuse before touching them.
      if (await refuseIfDistributed(conn, remoteHome, skill, res, "skills_editor_delete_file_distributed", hostId)) {
        return;
      }

      const paths = buildAbsSkillFilePath(remoteHome, skill, relPath);
      if (!paths) {
        res.status(400).json({ error: "path escape detected" });
        return;
      }
      const { absPath } = paths;
      const escapedPath = shellEscape(absPath);

      // rm -f is idempotent — missing target is not an error.
      await execWithTimeout(conn, `rm -f ${escapedPath}`);

      res.json({ ok: true });
    } catch (err) {
      sshLogger.error("skills-editor delete-file: unexpected error", {
        operation: "skills_editor_delete_file_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// DELETE /skills-editor/skill
// ---------------------------------------------------------------------------

/**
 * Delete an entire skill (folder + all contents), then its stand-in.
 *
 * LIFE-CRITICAL: `rm -rf` on the composed skillRoot. The path-safety gate
 * MUST fire before the shell command runs. Two-layer defense:
 *   1. SKILL_NAME_RE regex rejects any name containing `/`, `..`, or shell
 *      metachars — so no user-supplied value can escape the composed root.
 *   2. Post-compose prefix assertion that skillRoot starts with
 *      `${remoteHome}/${SKILL_ROOT_REL}/`. Regex should make this
 *      unreachable, but assert anyway (defense in depth).
 *   3. shellEscape single-quote wraps the value one more time before
 *      interpolation into `rm -rf`.
 */
router.delete(
  "/skill",
  authenticateJWT, // BEFORE body parser — see /read for rationale (extra important on the rm -rf endpoint)
  express.json({ limit: "32kb" }),
  refuseSharedSkillWrites,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await deleteInstanceSkill(req, res);
      return;
    }

    // 1. Body validation — skill only.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawHostId = body.hostId;
    const rawSkill = body.skill;

    if (
      typeof rawHostId !== "number" ||
      !Number.isInteger(rawHostId) ||
      rawHostId <= 0
    ) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(rawSkill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    const hostId = rawHostId;
    const skill = rawSkill;

    // 2. Per-user host isolation.
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }

    let conn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        conn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor delete-skill: SSH connect failed", {
          operation: "skills_editor_delete_skill_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }

      const remoteHome = (
        await execWithTimeout(conn, "echo $HOME")
      ).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        sshLogger.warn(
          "skills-editor delete-skill: could not resolve remote HOME",
          {
            operation: "skills_editor_delete_skill_home",
            hostId,
            remoteHome,
          },
        );
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }

      // Distributor-owned skills are read-only — refuse before touching them.
      if (await refuseIfDistributed(conn, remoteHome, skill, res, "skills_editor_delete_skill_distributed", hostId)) {
        return;
      }

      // 3. Compose skillRoot + belt-and-suspenders prefix assertion.
      //    SKILL_NAME_RE should have made this unreachable, but the rm -rf
      //    is life-critical — assert the invariant regardless.
      const skillsPrefix = `${remoteHome}/${SKILL_ROOT_REL}/`;
      const skillRoot = `${skillsPrefix}${skill}`;
      if (!skillRoot.startsWith(skillsPrefix)) {
        res.status(400).json({ error: "path escape detected" });
        return;
      }

      const escapedSkillRoot = shellEscape(skillRoot);
      await execWithTimeout(conn, `rm -rf ${escapedSkillRoot}`);
      await removeStandin(conn, remoteHome, skill, hostId);

      res.json({ ok: true });
    } catch (err) {
      sshLogger.error("skills-editor delete-skill: unexpected error", {
        operation: "skills_editor_delete_skill_error",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) {
        res.status(500).json({ error: "internal" });
      }
    } finally {
      if (conn) {
        try {
          conn.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  },
);

// ---------------------------------------------------------------------------
// GET /skills-editor/download?hostId=&skill=&path=[&inline=1]
// ---------------------------------------------------------------------------

/**
 * Stream a file inside a skill: a download, or with `inline=1` an in-page
 * source for viewers (media, PDF, text; html / js / svg stay downloads).
 * Range requests are honoured. The resolved file must stay inside the
 * resolved skill directory (symlink-escape check in sendRemoteFileUnderRoot).
 */
router.get(
  "/download",
  authenticateJWT,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await downloadInstanceSkillFile(req, res);
      return;
    }
    const q = req.query as Record<string, unknown>;
    const hostId = typeof q.hostId === "string" ? Number(q.hostId) : NaN;
    if (!Number.isInteger(hostId) || hostId <= 0) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(q.skill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (!isSafeRelativePath(q.path)) {
      res.status(400).json({ error: "invalid path" });
      return;
    }
    const skill = q.skill;
    const relPath = q.path;
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }
    const result = await sendRemoteFileUnderRoot({
      req,
      res,
      host: host as unknown as Parameters<typeof connectOneShot>[0],
      buildPaths: (home) => {
        const paths = buildAbsSkillFilePath(home, skill, relPath);
        return paths ? { root: paths.skillRoot, absPath: paths.absPath } : null;
      },
      inline: q.inline === "1",
    });
    if (!result.ok) {
      sshLogger.warn("skills-editor download failed", {
        operation: "skills_editor_download",
        hostId,
        error: result.error,
      });
    }
  },
);

// ---------------------------------------------------------------------------
// PUT /skills-editor/write-binary?hostId=&skill=&path=   (body: raw bytes)
// ---------------------------------------------------------------------------

/**
 * Replace (or create) a file inside a skill with raw bytes — for binary
 * edits such as an annotated PDF. Atomic temp-file + posix-rename; the
 * target must stay inside the resolved skill directory. Last-write-wins
 * (no mtime check), like the workspace upload.
 */
router.put(
  "/write-binary",
  authenticateJWT, // BEFORE the body parser (see /read)
  express.raw({ type: "application/octet-stream", limit: MAX_BINARY_WRITE_BYTES }),
  refuseSharedSkillWrites,
  async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    if (isInstanceScope(req)) {
      await writeInstanceSkillBinary(req, res);
      return;
    }
    const q = req.query as Record<string, unknown>;
    const hostId = typeof q.hostId === "string" ? Number(q.hostId) : NaN;
    if (!Number.isInteger(hostId) || hostId <= 0) {
      res.status(400).json({ error: "hostId must be a positive integer" });
      return;
    }
    if (!isValidSkillName(q.skill)) {
      res.status(400).json({ error: "invalid skill name" });
      return;
    }
    if (!isSafeRelativePath(q.path)) {
      res.status(400).json({ error: "invalid path" });
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      res.status(400).json({ error: "body must be non-empty application/octet-stream" });
      return;
    }
    const skill = q.skill;
    const relPath = q.path;
    if (!(await guardSharedLimit(res, { userId, hostId, kind: "skill", name: skill, changes: [{ op: "write", path: relPath, size: req.body.length }] }))) return;
    if (relPath === "SKILL.md" && frontmatterIsDistributed(req.body.toString("utf-8"))) {
      res.status(400).json({ error: "distributed: true is reserved for the fleet distributor" });
      return;
    }
    const host = await resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "Host not found" });
      return;
    }
    // Distributor-owned skills are read-only. The SFTP writer opens its own
    // connection, so the check gets a short one of its own; fail closed.
    let checkConn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
    try {
      try {
        checkConn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
      } catch (err) {
        sshLogger.warn("skills-editor write-binary: SSH connect failed", {
          operation: "skills_editor_write_binary_connect",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
        res.status(502).json({ error: "SSH connect failed" });
        return;
      }
      const remoteHome = (await execWithTimeout(checkConn, "echo $HOME")).trim();
      if (!remoteHome || remoteHome.startsWith("~")) {
        res.status(502).json({ error: "could not resolve remote HOME" });
        return;
      }
      if (
        await refuseIfDistributed(
          checkConn,
          remoteHome,
          skill,
          res,
          "skills_editor_write_binary_distributed",
          hostId,
        )
      ) {
        return;
      }
      if (relPath === "SKILL.md") {
        const c = checkConn;
        const skillMdPath = `${remoteHome}/${SKILL_ROOT_REL}/${skill}/SKILL.md`;
        const next = (req.body as Buffer).toString("utf-8");
        if (await refuseIfNameMismatch(res, "skill", skill, next, () => readRemoteText(c, skillMdPath))) {
          return;
        }
      }
    } catch (err) {
      sshLogger.error("skills-editor write-binary: distributed check failed", {
        operation: "skills_editor_write_binary_check",
        hostId,
        error: err instanceof Error ? err.message : "Unknown",
      });
      if (!res.headersSent) res.status(500).json({ error: "internal" });
      return;
    } finally {
      try {
        checkConn?.end();
      } catch {
        /* best-effort cleanup */
      }
    }
    const result = await writeRemoteFileUnderRoot({
      host: host as unknown as Parameters<typeof connectOneShot>[0],
      buildPaths: (home) => {
        const paths = buildAbsSkillFilePath(home, skill, relPath);
        return paths ? { root: paths.skillRoot, absPath: paths.absPath } : null;
      },
      bytes: req.body,
    });
    if ("error" in result) {
      sshLogger.warn("skills-editor write-binary failed", {
        operation: "skills_editor_write_binary",
        hostId,
        error: result.error,
      });
      res.status(result.status).json({ error: result.error });
      return;
    }
    if (relPath === "SKILL.md") {
      // The SFTP writer's connection is gone; the stand-in gets its own.
      let syncConn: Awaited<ReturnType<typeof connectOneShot>> | null = null;
      try {
        syncConn = await connectOneShot(
          host as unknown as Parameters<typeof connectOneShot>[0],
          SSH_CONNECT_TIMEOUT_MS,
        );
        const remoteHome = (await execWithTimeout(syncConn, "echo $HOME")).trim();
        if (remoteHome && !remoteHome.startsWith("~")) {
          await syncStandin(syncConn, remoteHome, skill, (req.body as Buffer).toString("utf-8"), hostId);
        }
      } catch (err) {
        sshLogger.error("skills-editor write-binary: stand-in sync failed", {
          operation: "skills_editor_write_binary_standin",
          hostId,
          error: err instanceof Error ? err.message : "Unknown",
        });
      } finally {
        try {
          syncConn?.end();
        } catch {
          /* best-effort cleanup */
        }
      }
    }
    res.json({ ok: true });
  },
);

// Generic 500 fallback error handler — sanitizes upstream detail so we
// never leak stderr / remote paths / credential fragments in the response.
// Mirrors global-files-read-write.ts L503-518.
router.use(
  (
    err: Error,
    _req: Request,
    res: Response,
    _next: express.NextFunction,
  ) => {
    sshLogger.error("skills-editor: unhandled error", {
      operation: "skills_editor_error",
      error: err?.message,
    });
    return res.status(500).json({ error: "internal" });
  },
);

export default router;
