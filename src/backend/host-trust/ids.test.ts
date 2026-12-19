import { describe, expect, it } from "vitest";
import { recordsMachineId } from "./ids.js";

describe("recordsMachineId — which records go with a box", () => {
  it("is the key machine once known", () => {
    expect(recordsMachineId({ id: 12, machineId: 10, keyMachineId: 30 })).toBe("30");
  });
  it("is the old address group until then, so records kept before still match", () => {
    expect(recordsMachineId({ id: 12, machineId: 10, keyMachineId: null })).toBe("10");
    expect(recordsMachineId({ id: 12, machineId: null, keyMachineId: null })).toBe("12");
  });
});
