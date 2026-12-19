/**
 * instance-wide/skill-files.ts — the skills editor's endpoints, served from the
 * master copy instead of a host. The skills editor routes hand off here when a
 * request carries hostId=0 (the "instance-wide" section of the skills window),
 * so the editor UI talks one contract for both.
 *
 * Reads are open to every signed-in user (shared skills are everyone's to see
 * and use); writes are admin-only and land in the master copy, which the
 * engine then pushes to every machine.
 */
import { isBlockedSkillName, SKILL_NAME_REFUSED_MESSAGE } from "../../types/blocked-commands.js";
import path from "path";
import type { Request, Response } from "express";
import yaml from "js-yaml";
import type { AuthenticatedRequest } from "../../types/index.js";
import { getInstanceWide } from "./production.js";
import { isSafeRelPath, isValidItemName } from "./model.js";
import { COMMON_RESPONSE_HEADERS, dispatchByExtensionOnly } from "../utils/sftp-file-response.js";
import { callerIsAdmin } from "./admin.js";
import { refuseIfNameMismatch } from "../utils/folder-item-name.js";
import { limitRefusal, type FolderChange } from "./limit-guard.js";

export const INSTANCE_HOST_ID = 0;

const MAX_CONTENT_BYTES = 2_000_000;

/** True when the request targets the instance-wide section (hostId=0). */
export function isInstanceScope(req: Request): boolean {
  const raw =
    (req.query as Record<string, unknown>).hostId ??
    ((req.body ?? {}) as Record<string, unknown>).hostId;
  return raw === 0 || raw === "0";
}

function engineOr503(res: Response) {
  const engine = getInstanceWide();
  if (!engine) res.status(503).json({ error: "instance-wide sync is not running" });
  return engine;
}

async function requireAdmin(req: Request, res: Response): Promise<boolean> {
  if (await callerIsAdmin((req as AuthenticatedRequest).userId)) return true;
  res.status(403).json({ error: "instance-wide skills can only be changed by an admin" });
  return false;
}

function isTextBuf(buf: Buffer): boolean {
  const window = buf.subarray(0, Math.min(8192, buf.length));
  for (const b of window) {
    if (b === 0 || b <= 0x08 || (b >= 0x0e && b <= 0x1f)) return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(window);
    return true;
  } catch {
    return false;
  }
}

function args(req: Request): Record<string, unknown> {
  // A binary save's body is the file's raw bytes, not fields — spreading a
  // Buffer would copy every byte as a property (and fails outright past ~16 MB).
  const body = Buffer.isBuffer(req.body) ? {} : ((req.body ?? {}) as Record<string, unknown>);
  return { ...(req.query as Record<string, unknown>), ...body };
}

async function skillOr404(req: Request, res: Response, skill: unknown): Promise<string | null> {
  const engine = getInstanceWide();
  if (!isValidItemName(skill)) {
    res.status(400).json({ error: "invalid skill name" });
    return null;
  }
  if (!engine || !(await engine.isInstanceWide("skill", skill))) {
    res.status(404).json({ error: "skill not found" });
    return null;
  }
  return skill;
}

/** The master copy's SKILL.md text, "" when it has none. */
async function masterText(skill: string): Promise<string> {
  const store = getInstanceWide()!.masterStore;
  if (!(await store.statFile("skill", skill, "SKILL.md"))) return "";
  return (await store.readFile("skill", skill, "SKILL.md")).toString("utf-8");
}

// GET /skills
export async function listInstanceSkills(_req: Request, res: Response): Promise<void> {
  const engine = engineOr503(res);
  if (!engine) return;
  const skills = [];
  for (const name of await engine.listNames("skill")) {
    let description: string | undefined;
    try {
      const text = (await engine.readMasterFile("skill", name, "SKILL.md")).toString("utf-8");
      const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
      const fm = m ? (yaml.load(m[1]) as Record<string, unknown> | null) : null;
      if (fm && typeof fm.description === "string") {
        description = fm.description.replace(/\s+/g, " ").trim() || undefined;
      }
    } catch {
      description = undefined;
    }
    skills.push(description ? { name, description } : { name });
  }
  res.json({ skills });
}

// GET /files
export async function listInstanceSkillFiles(req: Request, res: Response): Promise<void> {
  const skill = await skillOr404(req, res, args(req).skill);
  if (!skill) return;
  const files = await getInstanceWide()!.masterStore.listFiles("skill", skill);
  res.json({ files: files.map((p) => ({ path: p })) });
}

// POST /read
export async function readInstanceSkillFile(req: Request, res: Response): Promise<void> {
  const a = args(req);
  const skill = await skillOr404(req, res, a.skill);
  if (!skill) return;
  if (!isSafeRelPath(a.path)) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  const store = getInstanceWide()!.masterStore;
  const st = await store.statFile("skill", skill, a.path);
  if (!st) {
    res.json({ content: "", mtime: 0, size: 0, isText: true });
    return;
  }
  const buf = await store.readFile("skill", skill, a.path);
  const isText = isTextBuf(buf);
  res.json({ content: isText ? buf.toString("utf-8") : "", mtime: st.mtime, size: st.size, isText });
}

/**
 * The master copy is what goes out to every machine, so an admin's edit here
 * is held to the same limits as an edit on a machine: refused (413,
 * shared_limit) when it would leave the skill over a limit and bigger than it
 * is now. Returns false when it has responded.
 */
async function withinLimits(res: Response, skill: string, changes: FolderChange[]): Promise<boolean> {
  const store = getInstanceWide()!.masterStore;
  const sizes: Record<string, number> = {};
  for (const rel of await store.listFiles("skill", skill)) {
    sizes[rel] = (await store.statFile("skill", skill, rel))?.size ?? 0;
  }
  const refusal = limitRefusal("skill", skill, sizes, changes);
  if (!refusal) return true;
  res.status(413).json({ error: refusal, code: "shared_limit" });
  return false;
}

// PUT /write
export async function writeInstanceSkillFile(req: Request, res: Response): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const a = args(req);
  const skill = await skillOr404(req, res, a.skill);
  if (!skill) return;
  if (!isSafeRelPath(a.path)) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  if (typeof a.content !== "string" || Buffer.byteLength(a.content, "utf-8") > MAX_CONTENT_BYTES) {
    res.status(400).json({ error: "content must be a string ≤2MB" });
    return;
  }
  if (a.path === "SKILL.md" && (await refuseIfNameMismatch(res, "skill", skill, a.content, () => masterText(skill)))) {
    return;
  }
  const rel = a.path;
  const content = a.content;
  const engine = getInstanceWide()!;
  const store = engine.masterStore;
  if (typeof a.expectedMtime === "number") {
    const st = await store.statFile("skill", skill, rel);
    const current = st?.mtime ?? 0;
    if (current !== a.expectedMtime) {
      const currentContent = st ? (await store.readFile("skill", skill, rel)).toString("utf-8") : "";
      res.status(409).json({ error: "mtime mismatch", currentMtime: current, currentContent });
      return;
    }
  }
  if (!(await withinLimits(res, skill, [{ op: "write", path: rel, size: Buffer.byteLength(content, "utf-8") }]))) return;
  await engine.editMaster("skill", skill, (s) => s.writeFile("skill", skill, rel, Buffer.from(content, "utf-8")));
  res.json({ mtime: (await store.statFile("skill", skill, rel))?.mtime ?? 0 });
}

// PUT /write-binary
export async function writeInstanceSkillBinary(req: Request, res: Response): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const a = args(req);
  const skill = await skillOr404(req, res, a.skill);
  if (!skill) return;
  if (!isSafeRelPath(a.path)) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ error: "body must be non-empty application/octet-stream" });
    return;
  }
  const rel = a.path;
  const bytes = req.body;
  if (rel === "SKILL.md" && (await refuseIfNameMismatch(res, "skill", skill, bytes.toString("utf-8"), () => masterText(skill)))) {
    return;
  }
  if (!(await withinLimits(res, skill, [{ op: "write", path: rel, size: bytes.length }]))) return;
  await getInstanceWide()!.editMaster("skill", skill, (s) => s.writeFile("skill", skill, rel, bytes));
  res.json({ ok: true });
}

// POST /create  (new file)
export async function createInstanceSkillFile(req: Request, res: Response): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const a = args(req);
  const skill = await skillOr404(req, res, a.skill);
  if (!skill) return;
  if (!isSafeRelPath(a.path)) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  const rel = a.path;
  const engine = getInstanceWide()!;
  if (await engine.masterStore.statFile("skill", skill, rel)) {
    res.status(409).json({ error: "file exists" });
    return;
  }
  if (!(await withinLimits(res, skill, [{ op: "write", path: rel, size: 0 }]))) return;
  await engine.editMaster("skill", skill, (s) => s.writeFile("skill", skill, rel, Buffer.alloc(0)));
  res.json({ path: rel, mtime: (await engine.masterStore.statFile("skill", skill, rel))?.mtime ?? 0 });
}

// POST /skill  (new instance-wide skill)
export async function createInstanceSkill(req: Request, res: Response, seed: (slug: string, description: string) => string): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const engine = engineOr503(res);
  if (!engine) return;
  const a = args(req);
  if (!isValidItemName(a.skill)) {
    res.status(400).json({ error: "invalid skill name" });
    return;
  }
  // Blocked command names would be refused when typed in the composer.
  if (isBlockedSkillName(a.skill)) {
    res.status(400).json({ error: SKILL_NAME_REFUSED_MESSAGE });
    return;
  }
  if (typeof a.description !== "string" || a.description.trim() === "" || /[\r\n]/.test(a.description)) {
    res.status(400).json({ error: "description is required and must be single-line" });
    return;
  }
  const slug = a.skill;
  if (await engine.isInstanceWide("skill", slug)) {
    res.status(409).json({ error: "skill exists" });
    return;
  }
  // The next sync would replace any same-named skill a machine already has,
  // with no copy kept. Making one of those shared (promote) shows the clash
  // list first; a brand-new one just refuses.
  const { clashes, unreachable } = await engine.findClashes("skill", slug);
  if (clashes.length > 0 || unreachable.length > 0) {
    res.status(409).json({
      error:
        clashes.length > 0
          ? `a skill named "${slug}" already exists on ${clashes.join(", ")} — sharing a new one would replace it; pick another name or make that one shared instead`
          : `couldn't check ${unreachable.join(", ")} for a skill named "${slug}" — try again when it's reachable`,
      code: "clashes",
      clashes,
      unreachable,
    });
    return;
  }
  await engine.createItem("skill", slug, new Map([["SKILL.md", Buffer.from(seed(slug, a.description), "utf-8")]]));
  res.json({ slug, mtime: (await engine.masterStore.statFile("skill", slug, "SKILL.md"))?.mtime ?? 0 });
}

// DELETE /file
export async function deleteInstanceSkillFile(req: Request, res: Response): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const a = args(req);
  const skill = await skillOr404(req, res, a.skill);
  if (!skill) return;
  if (!isSafeRelPath(a.path)) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  if (a.path === "SKILL.md") {
    res.status(400).json({ error: "cannot delete SKILL.md" });
    return;
  }
  const rel = a.path;
  await getInstanceWide()!.editMaster("skill", skill, (s) => s.deleteFile("skill", skill, rel));
  res.json({ ok: true });
}

// DELETE /skill  (remove the instance-wide skill everywhere)
export async function deleteInstanceSkill(req: Request, res: Response): Promise<void> {
  if (!(await requireAdmin(req, res))) return;
  const skill = await skillOr404(req, res, args(req).skill);
  if (!skill) return;
  const result = await getInstanceWide()!.removeItem("skill", skill);
  res.json({ ok: true, ...result });
}

// GET /download — same content-type policy as the host-side file routes:
// only media/PDF/plain-text types render inline; markup and script types are
// always attachments; anything unknown is an octet-stream attachment.
export async function downloadInstanceSkillFile(req: Request, res: Response): Promise<void> {
  const a = args(req);
  const skill = await skillOr404(req, res, a.skill);
  if (!skill) return;
  if (!isSafeRelPath(a.path)) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  const store = getInstanceWide()!.masterStore;
  if (!(await store.statFile("skill", skill, a.path))) {
    res.status(404).json({ error: "file not found" });
    return;
  }
  const abs = store.absolutePath("skill", skill, a.path);
  const ext = path.extname(a.path).slice(1).toLowerCase() || null;
  const dispatch = dispatchByExtensionOnly(ext) ?? {
    contentType: "application/octet-stream",
    disposition: "attachment" as const,
  };
  res.set(COMMON_RESPONSE_HEADERS);
  if (a.inline !== "1" || dispatch.disposition === "attachment") {
    res.attachment(path.basename(a.path));
  }
  // After attachment(), which guesses a type from the name; send() keeps an
  // already-set content-type.
  res.setHeader("content-type", dispatch.contentType);
  res.sendFile(abs, { dotfiles: "allow" });
}
