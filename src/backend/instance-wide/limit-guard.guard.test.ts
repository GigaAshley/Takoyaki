// instance-wide limit guard — where it applies, and what a refusal looks like.
import { describe, it, expect, vi, beforeEach } from "vitest";

const MB = 1024 * 1024;
const engine = {
  isInstanceWide: vi.fn(async () => true),
  isSharedOn: vi.fn(async () => true),
  hostFolderSizes: vi.fn(async (): Promise<Record<string, number> | null> => ({ "helper.md": 20 * MB })),
};
const machineForHostRow = vi.fn();
vi.mock("./production.js", () => ({
  getInstanceWide: vi.fn(() => engine),
  syncedMachineForHostRow: (hostId: number, rowUsername: () => Promise<unknown>) => machineForHostRow(hostId, rowUsername),
}));
vi.mock("../ssh/host-resolver.js", () => ({
  resolveHostById: async (hostId: number) => ({ id: hostId, username: "ubuntu" }),
}));
const warn = vi.fn();
const info = vi.fn();
vi.mock("../utils/logger.js", () => ({
  sshLogger: { warn: (...a: unknown[]) => warn(...a), info: (...a: unknown[]) => info(...a), error: vi.fn() },
}));

import { guardSharedLimit, sharedLimitRefusal } from "./limit-guard.js";

const BIG = [{ op: "write" as const, path: "big.pdf", size: 6 * MB }];
const opts = { userId: "u1", hostId: 6, kind: "role" as const, name: "helper", changes: BIG };

function fakeRes() {
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { res.statusCode = c; return res; }, json(b: unknown) { res.body = b; return res; } };
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  engine.isInstanceWide.mockResolvedValue(true);
  engine.isSharedOn.mockResolvedValue(true);
  engine.hostFolderSizes.mockResolvedValue({ "helper.md": 20 * MB });
  machineForHostRow.mockResolvedValue({ machineId: "6", hostRowIds: ["6"] });
});

describe("guardSharedLimit", () => {
  it("refuses with 413 and the sentence when the change would push a shared role over", async () => {
    const res = fakeRes();
    expect(await guardSharedLimit(res as never, opts)).toBe(false);
    expect(res.statusCode).toBe(413);
    expect(res.body).toEqual({
      error: 'This would make the shared role "helper" 26 MB; shared roles and skills must stay under 25 MB to sync to other machines.',
      code: "shared_limit",
    });
    expect(engine.hostFolderSizes).toHaveBeenCalledWith("role", "helper", "6");
    expect(info).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ operation: "instance_wide_limit_refused" }));
  });

  it("lets a change through that stays under", async () => {
    const res = fakeRes();
    expect(await guardSharedLimit(res as never, { ...opts, changes: [{ op: "write", path: "a", size: 1 * MB }] })).toBe(true);
    expect(res.statusCode).toBe(200);
  });

  it("doesn't apply where the item isn't shared, or this host isn't synced, or doesn't get it", async () => {
    engine.isInstanceWide.mockResolvedValueOnce(false);
    expect(await sharedLimitRefusal(opts)).toBeNull();
    machineForHostRow.mockResolvedValueOnce(null);
    expect(await sharedLimitRefusal(opts)).toBeNull();
    engine.isSharedOn.mockResolvedValueOnce(false);
    expect(await sharedLimitRefusal(opts)).toBeNull();
    expect(engine.hostFolderSizes).not.toHaveBeenCalled();
  });

  it("lets the change through, with a warning, when the folder can't be measured", async () => {
    engine.hostFolderSizes.mockResolvedValueOnce(null);
    expect(await sharedLimitRefusal(opts)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ operation: "instance_wide_limit_unmeasured" }));
    engine.hostFolderSizes.mockRejectedValueOnce(new Error("boom"));
    expect(await sharedLimitRefusal(opts)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ operation: "instance_wide_limit_check_failed" }));
  });

  it("does nothing for a request with no growing change", async () => {
    expect(await sharedLimitRefusal({ ...opts, changes: [] })).toBeNull();
    expect(engine.isInstanceWide).not.toHaveBeenCalled();
  });
});
