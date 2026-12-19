// confirmAndArchiveRole: a long-term agent holding the role locks its archive.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { kitConfirmSpy, kitAlertSpy, archiveRoleSpy, preflightSpy, snapshot } = vi.hoisted(() => ({
  kitConfirmSpy: vi.fn(async (_o: { title: string; body: string; ready?: Promise<{ body?: string }> }) => false),
  kitAlertSpy: vi.fn(async (_o: { title: string; body: string }) => undefined),
  archiveRoleSpy: vi.fn(async () => undefined),
  preflightSpy: vi.fn(async () => ({ role: "sky-uat", displayName: "Sky UAT", agents: [] as unknown[] })),
  snapshot: { list: [] as Array<Record<string, unknown>> },
}));

vi.mock("@/shell/archive-wakeup-check", async (o) =>
  (await import("@/shell/archive-wakeup-check.test-mocks")).archiveWakeupCheck(o),
);
vi.mock("@/components/kit", () => ({ kitConfirm: kitConfirmSpy, kitAlert: kitAlertSpy }));
vi.mock("@/api/role-archive-api", () => ({ archiveRole: archiveRoleSpy, getRoleArchivePreflight: preflightSpy }));
vi.mock("@/api/role-skills-api", () => ({ deleteRoleSkill: vi.fn() }));
vi.mock("@/state/identities-store", () => ({ getIdentitiesSnapshot: () => snapshot.list }));
vi.mock("sonner", () => ({ toast: vi.fn() }));

import { confirmAndArchiveRole } from "./role-actions";
import { resetWakeupCheckMock } from "@/shell/archive-wakeup-check.test-mocks";

const ident = (over: Record<string, unknown>) => ({
  identityKey: "wren",
  displayName: "Wren",
  hostId: 3,
  role: null,
  longTerm: false,
  ...over,
});

beforeEach(() => {
  resetWakeupCheckMock();
  kitConfirmSpy.mockClear();
  kitAlertSpy.mockClear();
  archiveRoleSpy.mockClear();
  preflightSpy.mockClear();
  snapshot.list = [];
});

describe("confirmAndArchiveRole — long-term lock", () => {
  it("a long-term agent on this host holding it: alert naming it, no confirm, no archive", async () => {
    snapshot.list = [ident({ roles: ["box-maintainer", "sky-uat"], longTerm: true })];
    const ok = await confirmAndArchiveRole({ hostId: 3, name: "sky-uat", label: "Sky UAT" });
    expect(ok).toBe(false);
    expect(kitAlertSpy).toHaveBeenCalledExactlyOnceWith({
      title: "Can't archive Sky UAT",
      body: "Wren is a long-term agent. Turn Long-term off, or take this role off it first. Nothing was archived.",
    });
    expect(kitConfirmSpy).not.toHaveBeenCalled();
    expect(preflightSpy).not.toHaveBeenCalled();
    expect(archiveRoleSpy).not.toHaveBeenCalled();
  });

  it("names several long-term holders by count", async () => {
    snapshot.list = [
      ident({ role: "sky-uat", longTerm: true }),
      ident({ identityKey: "lark", displayName: "Lark", role: "sky-uat", longTerm: true }),
    ];
    await confirmAndArchiveRole({ hostId: 3, name: "sky-uat", label: "Sky UAT" });
    expect(kitAlertSpy.mock.calls[0][0].body).toMatch(/^Wren and 1 other are long-term agents\./);
  });

  it("a long-term holder on another host, or a holder that isn't long-term, doesn't lock it", async () => {
    snapshot.list = [
      ident({ hostId: 9, role: "sky-uat", longTerm: true }),
      ident({ identityKey: "lark", displayName: "Lark", role: "sky-uat", longTerm: false }),
    ];
    const ok = await confirmAndArchiveRole({ hostId: 3, name: "sky-uat", label: "Sky UAT" });
    expect(ok).toBe(false); // cancelled at the confirm
    expect(kitAlertSpy).not.toHaveBeenCalled();
    expect(kitConfirmSpy).toHaveBeenCalledTimes(1);
    expect(kitConfirmSpy.mock.calls[0][0].title).toBe("Archive Sky UAT?");
    expect(archiveRoleSpy).not.toHaveBeenCalled();
  });

  it("the machine's list naming a long-term holder the store missed: the confirm says so, and Archive stays greyed out", async () => {
    preflightSpy.mockResolvedValueOnce({
      role: "sky-uat",
      displayName: "Sky UAT",
      agents: [{ name: "wren", displayName: "Wren", task: "", longTerm: true }],
    });
    await confirmAndArchiveRole({ hostId: 3, name: "sky-uat", label: "Sky UAT" });
    const ready = (await kitConfirmSpy.mock.calls[0][0].ready) as { body?: string; blocked?: boolean } | undefined;
    expect(ready?.body).toBe("Wren is a long-term agent. Turn Long-term off, or take this role off it first.");
    expect(ready?.blocked).toBe(true);
  });
});
