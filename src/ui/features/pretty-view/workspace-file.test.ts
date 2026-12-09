import { describe, it, expect } from "vitest";
import { WORKSPACE_FILE_HOST, workspaceFileAddress, workspaceFileDisplayPath } from "./workspace-file";
import { isValidFileAddress } from "./file-url";

describe("workspace-file", () => {
  it("addresses a file inside an agent's, archived agent's, role's or project's folder", () => {
    expect(workspaceFileAddress({ kind: "identity", identityKey: "ada" }, 3, "a/b.md")).toEqual({
      host: WORKSPACE_FILE_HOST,
      path: "/3/identity/ada/a/b.md",
    });
    expect(workspaceFileAddress({ kind: "archived-identity", identityKey: "ada" }, 3, "b.md").path).toBe(
      "/3/archived-identity/ada/b.md",
    );
    expect(workspaceFileAddress({ kind: "role", roleSlug: "gardener" }, 3, "/x//y.txt/").path).toBe(
      "/3/role/gardener/x/y.txt",
    );
    expect(workspaceFileAddress({ kind: "project", projectSlug: "garden" }, 3, "y.txt").path).toBe(
      "/3/project/garden/y.txt",
    );
  });

  it("is a valid file-pane address", () => {
    const { host, path } = workspaceFileAddress({ kind: "identity", identityKey: "ada" }, 3, "b.md");
    expect(isValidFileAddress(host, path)).toBe(true);
  });

  it("shows where the file lives for Copy path", () => {
    expect(workspaceFileDisplayPath(".workspace", "/3/identity/ada/a/b.md")).toBe("~/fleet/identities/ada/workspace/a/b.md");
    expect(workspaceFileDisplayPath(".workspace", "/3/archived-identity/ada/b.md")).toBe(
      "~/fleet/identities-archive/ada/workspace/b.md",
    );
    expect(workspaceFileDisplayPath(".workspace", "/3/role/gardener/b.md")).toBe("~/fleet/roles/gardener/b.md");
    expect(workspaceFileDisplayPath(".workspace", "/3/project/garden/b.md")).toBe("~/fleet/projects/garden/b.md");
    expect(workspaceFileDisplayPath("Skynet", "/home/ubuntu/b.md")).toBeNull();
    expect(workspaceFileDisplayPath(".workspace", "/3/identity/ada")).toBeNull();
  });
});
