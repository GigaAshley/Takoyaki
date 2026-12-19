import { describe, it, expect } from "vitest";
import { resolveWorkspaceErrorCopy, SHARED_LIMIT_PREFIX, WORKSPACE_ERROR_COPY } from "./workspace-error-copy";

describe("resolveWorkspaceErrorCopy", () => {
  it("shows a shared-limit refusal's sentence as written", () => {
    const sentence = 'This would make the shared role "helper" 26 MB; shared roles and skills must stay under 25 MB to sync to other machines.';
    expect(resolveWorkspaceErrorCopy(SHARED_LIMIT_PREFIX + sentence)).toEqual({ heading: "Too big to share", body: sentence });
  });

  it("still maps known classes, and anything else to the generic copy", () => {
    expect(resolveWorkspaceErrorCopy("path_traversal")).toBe(WORKSPACE_ERROR_COPY.path_traversal);
    expect(resolveWorkspaceErrorCopy("something new")).toBe(WORKSPACE_ERROR_COPY.generic);
    expect(resolveWorkspaceErrorCopy(undefined)).toBe(WORKSPACE_ERROR_COPY.generic);
  });
});
