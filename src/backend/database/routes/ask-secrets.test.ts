// shape-tray-secrets: the request that writes a tray secret is checked
// before anything touches a machine, and never echoes the value.
import { describe, it, expect, vi } from "vitest";

vi.mock("../../utils/auth-manager.js", () => ({
  AuthManager: { getInstance: () => ({ createAuthMiddleware: () => (_q: unknown, _s: unknown, n: () => void) => n() }) },
}));

import { validateAskSecretRequest } from "./ask-secrets.js";
import { validateAskPicksFromRequest } from "./compose-drafts.js";

const good = { hostId: 3, identityName: "ava", askId: "db", questionIndex: 0, questionCount: 1, value: "hunter2" };

describe("validateAskSecretRequest", () => {
  it("accepts a well-formed request", () => {
    expect(validateAskSecretRequest(good)).toEqual({ ok: true, value: good });
  });

  it("refuses bad fields without echoing the value", () => {
    const cases: Array<Record<string, unknown>> = [
      { ...good, hostId: 0 },
      { ...good, identityName: "../x" },
      { ...good, askId: "" },
      { ...good, questionIndex: 1 },
      { ...good, questionCount: 5 },
      { ...good, value: "" },
      { ...good, value: 42 },
    ];
    for (const c of cases) {
      const r = validateAskSecretRequest(c);
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain("hunter2");
    }
  });

  it("refuses an oversized secret with 413", () => {
    const r = validateAskSecretRequest({ ...good, value: "x".repeat(64 * 1024 + 1) });
    expect(r).toMatchObject({ ok: false, status: 413 });
  });
});

describe("saved tray picks never hold a typed secret", () => {
  it("drops a typed secret and keeps a delivered one", () => {
    const r = validateAskPicksFromRequest({
      key: "e1:db",
      drafts: [{ kind: "secret", text: "hunter2" }, { kind: "secret-delivered", path: "~/fleet/identities/ava/secrets/db-2" }],
    });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain("hunter2");
    expect(r.ok && r.value?.drafts).toEqual([null, { kind: "secret-delivered", path: "~/fleet/identities/ava/secrets/db-2" }]);
  });
});
