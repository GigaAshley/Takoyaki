// Saves of a shared item's hosts that haven't answered yet: shown at once,
// kept over lists fetched meanwhile, put back on failure.

import { describe, it, expect } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { useHostsSaves } from "./use-hosts-saves";
import type { InstanceWideList, SharedLists } from "@/api/instance-wide-api";

const item = (name: string, writeBack: string[]) => ({
  kind: "role" as const,
  name,
  updatedAt: 1,
  behind: 0,
  conflicts: 0,
  hostCount: 2,
  hosts: [],
  targets: "all" as const,
  writeBack,
});
const OLD: SharedLists = { targets: "all", writeBack: ["1"] };

function setup() {
  return renderHook(() => {
    const [list, setList] = useState<InstanceWideList | null>({ isAdmin: true, items: [item("helper", ["1"]), item("other", [])] });
    return { list, setList, saves: useHostsSaves(setList) };
  });
}
const writeBack = (list: InstanceWideList | null, name = "helper") => list?.items.find((i) => i.name === name)?.writeBack;

describe("useHostsSaves", () => {
  it("shows the picked lists at once and marks the item saving until it answers", () => {
    const { result } = setup();
    let save!: ReturnType<typeof result.current.saves.start>;
    act(() => void (save = result.current.saves.start("helper", { targets: "all", writeBack: ["1", "2"] }, OLD)));
    expect(writeBack(result.current.list)).toEqual(["1", "2"]);
    expect(result.current.saves.saving.has("helper")).toBe(true);
    act(() => save.saved({ targets: "all", writeBack: ["1", "2"] }, false));
    expect(writeBack(result.current.list)).toEqual(["1", "2"]);
    expect(result.current.saves.saving.size).toBe(0);
  });

  it("a list fetched while the save waits keeps the picked lists; not after it answers", () => {
    const { result } = setup();
    let save!: ReturnType<typeof result.current.saves.start>;
    act(() => void (save = result.current.saves.start("helper", { targets: "all", writeBack: [] }, OLD)));
    const fetched: InstanceWideList = { isAdmin: true, items: [item("helper", ["1"]), item("other", ["3"])] };
    const shown = result.current.saves.overlay(fetched);
    expect(writeBack(shown)).toEqual([]);
    expect(writeBack(shown, "other")).toEqual(["3"]);
    act(() => save.saved({ targets: "all", writeBack: [] }, false));
    expect(writeBack(result.current.saves.overlay(fetched))).toEqual(["1"]);
  });

  it("a failed save puts the lists from before back", () => {
    const { result } = setup();
    let save!: ReturnType<typeof result.current.saves.start>;
    act(() => void (save = result.current.saves.start("helper", { targets: "all", writeBack: [] }, OLD)));
    act(() => save.failed());
    expect(writeBack(result.current.list)).toEqual(["1"]);
    expect(result.current.saves.saving.size).toBe(0);
  });

  it("an older save answering while a newer one waits doesn't show its lists", () => {
    const { result } = setup();
    let first!: ReturnType<typeof result.current.saves.start>;
    let second!: ReturnType<typeof result.current.saves.start>;
    act(() => void (first = result.current.saves.start("helper", { targets: "all", writeBack: [] }, OLD)));
    act(() => void (second = result.current.saves.start("helper", { targets: "all", writeBack: ["2"] }, { targets: "all", writeBack: [] })));
    act(() => first.saved({ targets: "all", writeBack: [] }, false));
    expect(writeBack(result.current.list)).toEqual(["2"]);
    expect(result.current.saves.saving.has("helper")).toBe(true);
    act(() => second.saved({ targets: "all", writeBack: ["2"] }, false));
    expect(writeBack(result.current.list)).toEqual(["2"]);
    expect(result.current.saves.saving.size).toBe(0);
  });

  it("a save that took the item off this machine drops it once it answers", () => {
    const { result } = setup();
    let save!: ReturnType<typeof result.current.saves.start>;
    act(() => void (save = result.current.saves.start("helper", { targets: ["1"], writeBack: [] }, OLD)));
    expect(result.current.list?.items.map((i) => i.name)).toEqual(["helper", "other"]);
    act(() => save.saved({ targets: ["1"], writeBack: [] }, true));
    expect(result.current.list?.items.map((i) => i.name)).toEqual(["other"]);
  });
});
