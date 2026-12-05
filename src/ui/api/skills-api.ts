import { authApi, handleApiError } from "@/main-axios";

// Phase 44 SKILLED-05: Frontend API helpers for the seven skills-editor endpoints
// landed in Wave 1 (src/backend/database/routes/skills-editor.ts). Mirrors
// global-files-api.ts byte-shape (authApi + handleApiError pattern; typed 409
// error classes for mtime-conflict + already-exists branches).
//
// SkillFileMtimeConflictError is DUPLICATED from GlobalFileMtimeConflictError
// rather than imported — the two features share zero runtime concern (RESEARCH.md
// § Open Question 5). Same posture as Phase 23 duplicating execWithTimeout /
// shellEscape (fourth intentional instance in the codebase).

/**
 * `userInvocable: false` = frontmatter `user-invocable: false` (agent-only).
 * `distributed: true` = frontmatter `distributed: true` (fleet-distributor
 * owned, read-only). Listed for everyone when `forPeople` (meant for people to
 * run — it goes in the Skills menu); the rest only with `includeDistributed`,
 * for admins.
 */
export type SkillEntry = {
  name: string;
  description?: string;
  userInvocable?: false;
  /** `disable-model-invocation: true` — agents won't use it on their own. */
  modelInvocable?: false;
  distributed?: true;
  /** A distributed skill meant for people to run — offered in the Skills menu. */
  forPeople?: true;
  /** Offered only to someone with a phone number on file. */
  needsPhone?: true;
  /** This person switched it out of their Skills menu (saved on their account). */
  offForYou?: true;
  /** This folder is the host's copy of a shared skill (only set on hosts
   *  that receive shared skills). */
  shared?: true;
};

export type SkillFileEntry = { path: string };

export type SkillFileReadResult = {
  content: string;
  mtime: number;
  size: number;
  isText: boolean;
};

export type SkillFileWriteInput = {
  hostId: number;
  skill: string;
  path: string;
  content: string;
  expectedMtime?: number;
};

export type SkillFileWriteResult = { mtime: number };

/**
 * Typed 409 mtime-conflict error.
 * Thrown by writeSkillFile when the backend returns 409 with
 * { error: "mtime mismatch", currentMtime, currentContent }.
 * Byte-shape mirror of GlobalFileMtimeConflictError (Phase 23 GEFM-05);
 * intentionally duplicated rather than imported so the two features stay
 * runtime-decoupled.
 */
export class SkillFileMtimeConflictError extends Error {
  constructor(
    public readonly currentMtime: number,
    public readonly currentContent: string,
  ) {
    super("mtime mismatch");
    this.name = "SkillFileMtimeConflictError";
  }
}

/**
 * Typed 409 file-exists error.
 * Thrown by createSkillFile when the backend returns 409 with
 * { error: "file exists" }.
 */
export class SkillFileAlreadyExistsError extends Error {
  constructor() {
    super("file exists");
    this.name = "SkillFileAlreadyExistsError";
  }
}

/**
 * GET /skills-editor/skills?hostId=<n>
 * Returns the list of skills on the given host (~/.claude/skills/*).
 * Returns [] when the directory doesn't exist (200, not 404 — per SKILLED-01).
 */
export async function listSkills(
  hostId: number,
  opts: { includeDistributed?: boolean } = {},
): Promise<SkillEntry[]> {
  try {
    const response = await authApi.get("/skills-editor/skills", {
      params: opts.includeDistributed ? { hostId, includeDistributed: 1 } : { hostId },
    });
    return (response.data as { skills: SkillEntry[] }).skills;
  } catch (error) {
    handleApiError(error, "list skills for host");
    throw error; // unreachable — handleApiError throws; satisfies TS return type
  }
}

/**
 * PUT /skills-editor/person-switch — switch one of the app's own for-people
 * skills in or out of this person's Skills menu, on every machine they use.
 */
export async function setPersonSkillSwitch(skill: string, on: boolean): Promise<void> {
  try {
    await authApi.put("/skills-editor/person-switch", { skill, on });
  } catch (error) {
    handleApiError(error, "change skill switch");
    throw error; // unreachable
  }
}

/**
 * GET /skills-editor/files?hostId=<n>&skill=<s>
 * Recursively lists files inside a skill. Paths are relative to the skill root
 * (e.g. `SKILL.md`, `tests/basic.py`) per D-05.
 * Returns [] when the skill has zero files.
 */
export async function enumerateSkillFiles(
  hostId: number,
  skill: string,
): Promise<SkillFileEntry[]> {
  try {
    const response = await authApi.get("/skills-editor/files", {
      params: { hostId, skill },
    });
    return (response.data as { files: SkillFileEntry[] }).files;
  } catch (error) {
    handleApiError(error, "list files in skill");
    throw error; // unreachable
  }
}

/**
 * POST /skills-editor/read
 * Reads a file's contents + metadata via SSH. Returns { content, mtime, size, isText }.
 * When !isText, content is "" (backend saves bandwidth; frontend renders placeholder).
 */
export async function readSkillFile(
  hostId: number,
  skill: string,
  path: string,
): Promise<SkillFileReadResult> {
  try {
    const response = await authApi.post("/skills-editor/read", {
      hostId,
      skill,
      path,
    });
    return response.data as SkillFileReadResult;
  } catch (error) {
    handleApiError(error, "read skill file");
    throw error; // unreachable
  }
}

/**
 * GET /skills-editor/download URL — synchronous, no network call. A
 * download link, or with `inline` a streamed src for viewers (media, PDF,
 * text; Range-capable). Relative, like downloadWorkspaceFileUrl: frontend
 * and backend share an origin, and the auth cookie rides along.
 */
export function skillFileUrl(
  hostId: number,
  skill: string,
  path: string,
  opts: { inline?: boolean } = {},
): string {
  return (
    `/skills-editor/download?hostId=${encodeURIComponent(String(hostId))}` +
    `&skill=${encodeURIComponent(skill)}` +
    `&path=${encodeURIComponent(path)}` +
    (opts.inline ? "&inline=1" : "")
  );
}

/**
 * PUT /skills-editor/write-binary — replace a skill file with raw bytes
 * (annotated PDFs etc.). Last-write-wins; no mtime check.
 */
export async function writeSkillFileBinary(
  hostId: number,
  skill: string,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  try {
    await authApi.put("/skills-editor/write-binary", bytes, {
      params: { hostId, skill, path },
      headers: { "Content-Type": "application/octet-stream" },
    });
  } catch (error) {
    handleApiError(error, "write skill file");
    throw error; // unreachable
  }
}

/**
 * PUT /skills-editor/write
 * Writes content to a skill file via SFTP atomic write.
 * If expectedMtime is set and the file changed since the read, throws
 * SkillFileMtimeConflictError (409) with { currentMtime, currentContent }
 * so the caller can offer a reload-and-retry flow.
 */
export async function writeSkillFile(
  input: SkillFileWriteInput,
): Promise<SkillFileWriteResult> {
  try {
    const response = await authApi.put("/skills-editor/write", input);
    return response.data as SkillFileWriteResult;
  } catch (error) {
    const err = error as {
      response?: {
        status?: number;
        data?: { error?: string; currentMtime?: number; currentContent?: string };
      };
    };
    // Only recognize the specific mtime-mismatch 409 shape. If the backend
    // ever adds a different 409 semantic (e.g. "concurrent write in progress")
    // we do NOT want to misinterpret it as a stale-mtime conflict — that
    // would trigger the wrong reload prompt at the user.
    if (
      err?.response?.status === 409 &&
      err.response.data?.error === "mtime mismatch"
    ) {
      throw new SkillFileMtimeConflictError(
        err.response.data?.currentMtime ?? 0,
        err.response.data?.currentContent ?? "",
      );
    }
    handleApiError(error, "write skill file");
    throw error; // unreachable
  }
}

/**
 * POST /skills-editor/create
 * Creates a new empty file inside a skill (subpaths allowed per RESEARCH.md
 * § Open Question 2 — backend mkdir -p's the parent dir before touch).
 * If the file already exists, throws SkillFileAlreadyExistsError (409).
 */
export async function createSkillFile(
  hostId: number,
  skill: string,
  path: string,
): Promise<{ path: string; mtime: number }> {
  try {
    const response = await authApi.post("/skills-editor/create", {
      hostId,
      skill,
      path,
    });
    return response.data as { path: string; mtime: number };
  } catch (error) {
    const err = error as {
      response?: { status?: number; data?: { error?: string } };
    };
    // Only recognize the specific file-exists 409 shape (same defense as
    // writeSkillFile — a future 409 semantic on this endpoint shouldn't
    // misfire as an already-exists dialog).
    if (
      err?.response?.status === 409 &&
      err.response.data?.error === "file exists"
    ) {
      throw new SkillFileAlreadyExistsError();
    }
    handleApiError(error, "create skill file");
    throw error; // unreachable
  }
}

/**
 * DELETE /skills-editor/file
 * Deletes a single file inside a skill (rm -f — idempotent, no error on missing).
 * NOTE: axios requires `data` field for DELETE bodies (DELETE with a body is
 * unusual so axios wraps it explicitly rather than positional-arg).
 */
export async function deleteSkillFile(
  hostId: number,
  skill: string,
  path: string,
): Promise<void> {
  try {
    await authApi.delete("/skills-editor/file", {
      data: { hostId, skill, path },
    });
  } catch (error) {
    handleApiError(error, "delete skill file");
    throw error; // unreachable
  }
}

/**
 * DELETE /skills-editor/skill
 * Deletes an entire skill (rm -rf on the skill folder). Life-critical
 * path-safety gate lives on the backend (SEC-8 test proves the gate fires
 * before any rm dispatches).
 */
export async function deleteSkill(
  hostId: number,
  skill: string,
): Promise<void> {
  try {
    await authApi.delete("/skills-editor/skill", {
      data: { hostId, skill },
    });
  } catch (error) {
    handleApiError(error, "delete skill");
    throw error; // unreachable
  }
}

/**
 * Typed 409 skill-exists error.
 * Thrown by createSkill when the backend returns 409 with { error: "skill exists" }.
 * Byte-shape mirror of SkillFileAlreadyExistsError (Phase 44 SKILLED-05).
 */
export class SkillAlreadyExistsError extends Error {
  constructor() {
    super("skill exists");
    this.name = "SkillAlreadyExistsError";
  }
}

/**
 * POST /skills-editor/skill
 * Creates a new skill folder plus a seed SKILL.md file with YAML frontmatter
 * carrying the name (slug) and description. Backend composes and writes the
 * seed server-side in the same call (D-08 — no round-trip through PUT /write).
 * If the skill folder already exists, throws SkillAlreadyExistsError (409).
 */
export async function createSkill(
  hostId: number,
  name: string,
  description: string,
): Promise<{ slug: string; mtime: number }> {
  try {
    const response = await authApi.post("/skills-editor/skill", {
      hostId,
      skill: name,
      description,
    });
    return response.data as { slug: string; mtime: number };
  } catch (error) {
    const err = error as {
      response?: { status?: number; data?: { error?: string } };
    };
    // Only recognize the specific skill-exists 409 shape — a future 409 semantic
    // on this endpoint should NOT misfire as an already-exists dialog.
    if (
      err?.response?.status === 409 &&
      err.response.data?.error === "skill exists"
    ) {
      throw new SkillAlreadyExistsError();
    }
    handleApiError(error, "create skill");
    throw error; // unreachable — handleApiError throws; satisfies TS return type
  }
}

/** Thrown by renameSkill / renameRoleSkill when the folder moved but the draft sent along couldn't be saved. */
export class RenamedButEditsNotSavedError extends Error {
  constructor(public readonly newName: string) {
    super("renamed, but the edits couldn't be saved");
    this.name = "RenamedButEditsNotSavedError";
  }
}

/**
 * POST /skills-editor/rename
 * Renames a skill's folder and rewrites SKILL.md's frontmatter `name:` to
 * match. With `draft`, that SKILL.md draft is saved into the renamed skill in
 * the same request; `draft.expectedMtime` is checked before anything moves.
 * Throws SkillAlreadyExistsError (409 taken), SkillFileMtimeConflictError (409
 * stale draft — nothing moved) or RenamedButEditsNotSavedError.
 * Returns SKILL.md's new mtime (0 when the skill has none).
 */
export async function renameSkill(
  hostId: number,
  skill: string,
  newName: string,
  draft?: { content: string; expectedMtime: number },
): Promise<{ name: string; mtime: number }> {
  try {
    const response = await authApi.post("/skills-editor/rename", {
      hostId,
      skill,
      newName,
      ...(draft ? { content: draft.content, expectedMtime: draft.expectedMtime } : {}),
    });
    return response.data as { name: string; mtime: number };
  } catch (error) {
    const err = error as {
      response?: {
        status?: number;
        data?: { error?: string; currentMtime?: number; currentContent?: string; renamed?: boolean };
      };
    };
    if (err?.response?.status === 409 && err.response.data?.error === "skill exists") {
      throw new SkillAlreadyExistsError();
    }
    if (err?.response?.status === 409 && err.response.data?.error === "mtime mismatch") {
      throw new SkillFileMtimeConflictError(
        err.response.data?.currentMtime ?? 0,
        err.response.data?.currentContent ?? "",
      );
    }
    if (err?.response?.data?.renamed === true) {
      throw new RenamedButEditsNotSavedError(newName);
    }
    handleApiError(error, "rename skill");
    throw error; // unreachable
  }
}
