import { describe, it, expect } from "vitest";
import { applyChanges, limitRefusal } from "./limit-guard.js";

const MB = 1024 * 1024;

describe("applyChanges", () => {
  const sizes = { "a.md": 10, "dir/x": 20, "dir/sub/y": 30, "other/z": 5 };

  it("writes add or replace a file", () => {
    expect(applyChanges(sizes, [{ op: "write", path: "a.md", size: 99 }])["a.md"]).toBe(99);
    expect(applyChanges(sizes, [{ op: "write", path: "/new/./f", size: 1 }])["new/f"]).toBe(1);
  });

  it("grows a file in place", () => {
    expect(applyChanges(sizes, [{ op: "grow", path: "a.md", bytes: 5 }])["a.md"]).toBe(15);
    expect(applyChanges(sizes, [{ op: "grow", path: "new.md", bytes: 5 }])["new.md"]).toBe(5);
  });

  it("removes a file or a whole folder", () => {
    expect(Object.keys(applyChanges(sizes, [{ op: "remove", path: "dir" }])).sort()).toEqual(["a.md", "other/z"]);
    expect(Object.keys(applyChanges(sizes, [{ op: "remove", path: "a.md" }]))).not.toContain("a.md");
  });

  it("renames a file or a whole folder, without touching look-alike names", () => {
    const next = applyChanges({ ...sizes, "dirt/q": 1 }, [{ op: "rename", from: "dir", to: "moved/dir" }]);
    expect(next).toMatchObject({ "moved/dir/x": 20, "moved/dir/sub/y": 30, "dirt/q": 1 });
    expect(next["dir/x"]).toBeUndefined();
  });

  it("drops what the sync doesn't count", () => {
    const next = applyChanges(sizes, [
      { op: "write", path: "notes.md~", size: 1 },
      { op: "write", path: "repo/.git/pack", size: 1 },
      { op: "write", path: "node_modules/x.js", size: 1 },
      { op: "rename", from: "a.md", to: "a.md.conflict-beta-1" },
    ]);
    expect(Object.keys(next).sort()).toEqual(["dir/sub/y", "dir/x", "other/z"]);
  });
});

describe("limitRefusal", () => {
  it("counts a rename that turns a skipped file into a counted one", () => {
    const before = { "a": 20 * MB, "draft.pdf~": 6 * MB };
    expect(limitRefusal("role", "r", before, [{ op: "rename", from: "draft.pdf~", to: "draft.pdf" }])).toContain("26 MB");
  });

  it("allows growth that stays under", () => {
    expect(limitRefusal("role", "r", { "a": 1 * MB }, [{ op: "write", path: "b", size: 2 * MB }])).toBeNull();
  });

  it("refuses growth past the size limit, naming the size and the limit", () => {
    const msg = limitRefusal("role", "helper", { "a": 20 * MB }, [{ op: "write", path: "big.pdf", size: 6 * MB }]);
    expect(msg).toBe(
      'This would make the shared role "helper" 26 MB; shared roles and skills must stay under 25 MB to sync to other machines.',
    );
  });

  it("refuses growth past the file limit", () => {
    const before: Record<string, number> = {};
    for (let i = 0; i < 2000; i++) before[`f${i}`] = 1;
    expect(limitRefusal("skill", "s", before, [{ op: "write", path: "one-more", size: 0 }])).toContain("2,001 files");
  });

  it("allows anything that doesn't grow a folder already over the limit", () => {
    const before = { "a": 20 * MB, "b": 10 * MB };
    expect(limitRefusal("role", "r", before, [{ op: "remove", path: "a" }])).toBeNull();
    expect(limitRefusal("role", "r", before, [{ op: "write", path: "b", size: 1 }])).toBeNull();
    expect(limitRefusal("role", "r", before, [{ op: "rename", from: "b", to: "c" }])).toBeNull();
    expect(limitRefusal("role", "r", before, [{ op: "write", path: "c", size: 1 }])).not.toBeNull();
  });
});
