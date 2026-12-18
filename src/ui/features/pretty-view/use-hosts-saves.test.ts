// Saves of a shared item's hosts that haven't answered yet: shown at once,
// kept over lists fetched meanwhile, back to what the server has on failure,
// and known to every window of the kind (one closed and reopened included).

import { describe, it, expect, afterEach } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { useHostsSaves, __resetHostsSavesForTests, type HostsSave } from "./use-hosts-saves";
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
const lists = (...writeBack: string[]): SharedLists => ({ targets: "all", writeBack });
const P = lists("1");
const X = lists();
const Y = lists("2");

function window_() {
  return renderHook(() => {
    const [list, setList] = useState<InstanceWideList | null>({ isAdmin: true, items: [item("helper", ["1"]), item("other", [])] });
    return { list, setList, saves: useHostsSaves("role", setList) };
  });
}
const writeBack = (list: InstanceWideList | null, name = "helper") => list?.items.find((i) => i.name === name)?.writeBack;

afterEach(() => __resetHostsSavesForTests());

describe("useHostsSaves", () => {
  it("shows the picked lists at once and marks the item saving until it answers", () => {
    const { result } = window_();
    let save!: HostsSave;
    act(() => void (save = result.current.saves.start("helper", lists("1", "2"), P)));
    expect(writeBack(result.current.list)).toEqual(["1", "2"]);
    expect(result.current.saves.saving.has("helper")).toBe(true);
    act(() => save.saved(lists("1", "2"), false));
    expect(writeBack(result.current.list)).toEqual(["1", "2"]);
    expect(result.current.saves.saving.size).toBe(0);
  });

  it("a list fetched while the save waits keeps the picked lists; not after it answers", () => {
    const { result } = window_();
    let save!: HostsSave;
    act(() => void (save = result.current.saves.start("helper", X, P)));
    const fetched: InstanceWideList = { isAdmin: true, items: [item("helper", ["1"]), item("other", ["3"])] };
    const shown = result.current.saves.overlay(fetched);
    expect(writeBack(shown)).toEqual([]);
    expect(writeBack(shown, "other")).toEqual(["3"]);
    act(() => void save.saved(X, false));
    expect(writeBack(result.current.saves.overlay(fetched))).toEqual(["1"]);
  });

  it("a failed save puts the lists from before back, and says they're as they were", () => {
    const { result } = window_();
    let save!: HostsSave;
    act(() => void (save = result.current.saves.start("helper", X, P)));
    let asTheyWere = false;
    act(() => void (asTheyWere = save.failed()));
    expect(asTheyWere).toBe(true);
    expect(writeBack(result.current.list)).toEqual(["1"]);
    expect(result.current.saves.saving.size).toBe(0);
  });

  it("two saves waiting, older succeeds then newer succeeds: the newer stays shown throughout", () => {
    const { result } = window_();
    let a!: HostsSave;
    let b!: HostsSave;
    act(() => void (a = result.current.saves.start("helper", X, P)));
    act(() => void (b = result.current.saves.start("helper", Y, X)));
    act(() => a.saved(X, false));
    expect(writeBack(result.current.list)).toEqual(["2"]);
    expect(result.current.saves.saving.has("helper")).toBe(true);
    act(() => b.saved(Y, false));
    expect(writeBack(result.current.list)).toEqual(["2"]);
    expect(result.current.saves.saving.size).toBe(0);
  });

  it("two saves waiting, both fail (older first): back to what the server had before either", () => {
    const { result } = window_();
    let a!: HostsSave;
    let b!: HostsSave;
    act(() => void (a = result.current.saves.start("helper", X, P)));
    act(() => void (b = result.current.saves.start("helper", Y, X)));
    let first = true;
    act(() => void (first = a.failed()));
    expect(first).toBe(false); // another save still waiting
    expect(writeBack(result.current.list)).toEqual(["2"]);
    let second = false;
    act(() => void (second = b.failed()));
    expect(second).toBe(true);
    expect(writeBack(result.current.list)).toEqual(["1"]);
  });

  it("newer fails while older waits: the older stays shown and protected, then settles", () => {
    const { result } = window_();
    let a!: HostsSave;
    let b!: HostsSave;
    act(() => void (a = result.current.saves.start("helper", X, P)));
    act(() => void (b = result.current.saves.start("helper", Y, X)));
    act(() => void b.failed());
    expect(writeBack(result.current.list)).toEqual([]);
    const fetched: InstanceWideList = { isAdmin: true, items: [item("helper", ["1"])] };
    expect(writeBack(result.current.saves.overlay(fetched))).toEqual([]);
    expect(result.current.saves.saving.has("helper")).toBe(true);
    act(() => void a.failed());
    expect(writeBack(result.current.list)).toEqual(["1"]);
    expect(result.current.saves.saving.size).toBe(0);
  });

  it("older succeeds, newer fails: shows what the older saved", () => {
    const { result } = window_();
    let a!: HostsSave;
    let b!: HostsSave;
    act(() => void (a = result.current.saves.start("helper", X, P)));
    act(() => void (b = result.current.saves.start("helper", Y, X)));
    act(() => a.saved(X, false));
    act(() => void b.failed());
    expect(writeBack(result.current.list)).toEqual([]);
  });

  it("a window closed and reopened during the wait still shows the save, and hears how it ends", () => {
    const first = window_();
    let save!: HostsSave;
    act(() => void (save = first.result.current.saves.start("helper", X, P)));
    first.unmount();
    const second = window_();
    expect(second.result.current.saves.saving.has("helper")).toBe(true);
    const fetched: InstanceWideList = { isAdmin: true, items: [item("helper", ["1"])] };
    expect(writeBack(second.result.current.saves.overlay(fetched))).toEqual([]);
    act(() => void second.result.current.setList(second.result.current.saves.overlay(fetched)));
    act(() => void save.failed());
    expect(writeBack(second.result.current.list)).toEqual(["1"]);
    expect(second.result.current.saves.saving.size).toBe(0);
  });

  it("a save that took the item off this machine drops it once it answers", () => {
    const { result } = window_();
    let save!: HostsSave;
    act(() => void (save = result.current.saves.start("helper", { targets: ["1"], writeBack: [] }, P)));
    expect(result.current.list?.items.map((i) => i.name)).toEqual(["helper", "other"]);
    act(() => save.saved({ targets: ["1"], writeBack: [] }, true));
    expect(result.current.list?.items.map((i) => i.name)).toEqual(["other"]);
  });
});
