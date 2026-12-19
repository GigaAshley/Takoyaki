import { describe, expect, it } from "vitest";
import { recordsMachineId } from "./ids.js";

describe("recordsMachineId — which records go with a box", () => {
  it("is the key machine once known", () => {
    expect(recordsMachineId({ id: 12, machineId: 10, keyMachineId: 30 }, new Set([30]))).toBe("30");
  });
  it("is the old address group until then, so records kept before still match", () => {
    expect(recordsMachineId({ id: 12, machineId: 10, keyMachineId: null }, new Set())).toBe("10");
    expect(recordsMachineId({ id: 12, machineId: null, keyMachineId: null }, new Set())).toBe("12");
  });
  it("is nothing for an untied entry whose old group id a key machine already holds", () => {
    // Say entry 5 anchored group 5, which became key machine 5, and was then
    // pointed at another box: it mustn't pick up machine 5's records.
    expect(recordsMachineId({ id: 5, machineId: 5, keyMachineId: null }, new Set([5]))).toBeNull();
  });
});
