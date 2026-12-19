// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

const engine = {
  isInstanceWide: vi.fn(async () => false),
  findClashes: vi.fn(async () => ({ clashes: [] as string[], unreachable: [] as string[] })),
  createItem: vi.fn(async () => {}),
  masterStore: {
    statFile: vi.fn(async (_k?: string, _n?: string, _rel?: string): Promise<{ mtime: number; size?: number } | null> => ({ mtime: 5 })),
    listFiles: vi.fn(async (): Promise<string[]> => []),
  },
  editMaster: vi.fn(async () => {}),
};
vi.mock("./production.js", () => ({ getInstanceWide: () => engine }));
vi.mock("./admin.js", () => ({ callerIsAdmin: vi.fn(async () => true) }));

const { createInstanceSkill, writeInstanceSkillBinary, createInstanceSkillFile } = await import("./skill-files.js");

function call(body: Record<string, unknown>) {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    json(b: unknown) {
      this.body = b;
      return this;
    },
  };
  return createInstanceSkill(
    { query: {}, body, userId: "u1" } as unknown as Request,
    res as unknown as Response,
    (slug, d) => `---\nname: ${slug}\ndescription: ${d}\n---\n`,
  ).then(() => res);
}

describe("createInstanceSkill (new shared skill)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates it when no machine has a skill by that name", async () => {
    const res = await call({ hostId: 0, skill: "deploy", description: "Ships it" });
    expect(res.statusCode).toBe(200);
    expect(engine.createItem).toHaveBeenCalled();
  });

  it("refuses when a machine already has one — sharing would replace it, no copy kept", async () => {
    engine.findClashes.mockResolvedValueOnce({ clashes: ["bob-laptop"], unreachable: [] });
    const res = await call({ hostId: 0, skill: "deploy", description: "Ships it" });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: "clashes", clashes: ["bob-laptop"] });
    expect(engine.createItem).not.toHaveBeenCalled();
  });

  it("refuses when a machine couldn't be checked", async () => {
    engine.findClashes.mockResolvedValueOnce({ clashes: [], unreachable: ["boreal"] });
    const res = await call({ hostId: 0, skill: "deploy", description: "Ships it" });
    expect(res.statusCode).toBe(409);
    expect(engine.createItem).not.toHaveBeenCalled();
  });

  it("refuses a blocked command name — it would be refused when typed in the composer", async () => {
    const res = await call({ hostId: 0, skill: "compact", description: "Squash it" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: "That name can't be used for a skill." });
    expect(engine.createItem).not.toHaveBeenCalled();
  });
});

describe("editing a shared skill's master copy stays within the limits", () => {
  const MB = 1024 * 1024;
  function res() {
    return {
      statusCode: 200,
      body: undefined as unknown,
      status(c: number) {
        this.statusCode = c;
        return this;
      },
      json(b: unknown) {
        this.body = b;
        return this;
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    engine.isInstanceWide.mockResolvedValue(true);
    engine.masterStore.listFiles.mockResolvedValue(["SKILL.md", "data.bin"]);
    engine.masterStore.statFile.mockImplementation(async (_k?: string, _n?: string, rel?: string) =>
      rel === "data.bin" ? { mtime: 5, size: 20 * MB } : rel === "SKILL.md" ? { mtime: 5, size: 100 } : null,
    );
  });

  it("refuses an upload that would push it past the limit, writing nothing", async () => {
    const r = res();
    await writeInstanceSkillBinary(
      { query: { hostId: "0", skill: "demo", path: "more.bin" }, body: Buffer.alloc(6 * MB), userId: "u1" } as unknown as Request,
      r as unknown as Response,
    );
    expect(r.statusCode).toBe(413);
    expect(r.body).toMatchObject({ code: "shared_limit" });
    expect(engine.editMaster).not.toHaveBeenCalled();
  });

  it("handles a binary body too big to treat as fields (over ~16 MB)", async () => {
    const r = res();
    await writeInstanceSkillBinary(
      { query: { hostId: "0", skill: "demo", path: "more.bin" }, body: Buffer.alloc(20 * MB), userId: "u1" } as unknown as Request,
      r as unknown as Response,
    );
    expect(r.statusCode).toBe(413);
    expect(r.body).toMatchObject({ code: "shared_limit" });
  });

  it("lets a smaller replacement through even when the skill is already over", async () => {
    engine.masterStore.statFile.mockImplementation(async (_k?: string, _n?: string, rel?: string) =>
      rel === "data.bin" ? { mtime: 5, size: 30 * MB } : rel === "SKILL.md" ? { mtime: 5, size: 100 } : null,
    );
    const r = res();
    await writeInstanceSkillBinary(
      { query: { hostId: "0", skill: "demo", path: "data.bin" }, body: Buffer.alloc(1 * MB), userId: "u1" } as unknown as Request,
      r as unknown as Response,
    );
    expect(r.statusCode).toBe(200);
    expect(engine.editMaster).toHaveBeenCalled();
  });

  it("refuses a new file past the file-count limit", async () => {
    engine.masterStore.listFiles.mockResolvedValue(Array.from({ length: 2000 }, (_, i) => `f${i}`));
    engine.masterStore.statFile.mockImplementation(async (_k?: string, _n?: string, rel?: string) =>
      rel === "new.md" ? null : { mtime: 5, size: 1 },
    );
    const r = res();
    await createInstanceSkillFile(
      { query: {}, body: { hostId: 0, skill: "demo", path: "new.md" }, userId: "u1" } as unknown as Request,
      r as unknown as Response,
    );
    expect(r.statusCode).toBe(413);
    expect(engine.editMaster).not.toHaveBeenCalled();
  });
});
