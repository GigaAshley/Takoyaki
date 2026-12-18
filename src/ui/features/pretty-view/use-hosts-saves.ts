// Saves of a shared item's hosts that haven't answered yet.
//
// A save can wait on the server behind a host's sync for half a minute, and
// the hosts dialog closes as soon as Save is pressed. So the window shows the
// picked lists straight away, keeps showing them over any list fetched while
// the save waits, says the item's hosts are being saved, and puts the lists
// from before back if the save fails.

import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { withSavedLists, type InstanceWideList, type SharedLists } from "@/api/instance-wide-api";

/** One save in flight: tell it how it ended. */
export type HostsSave = {
  saved: (saved: SharedLists, leftHere: boolean) => void;
  failed: () => void;
};

export function useHostsSaves(setList: Dispatch<SetStateAction<InstanceWideList | null>>): {
  /** Items with a save still waiting. */
  saving: ReadonlySet<string>;
  /** A save of `name`'s hosts is starting: show `lists` now; `previous` comes back if it fails. */
  start: (name: string, lists: SharedLists, previous: SharedLists) => HostsSave;
  /** A freshly fetched list, with any waiting saves still shown on it. */
  overlay: (list: InstanceWideList) => InstanceWideList;
} {
  // The newest save per item; an older one answering doesn't touch the lists.
  const latest = useRef(new Map<string, { id: number; lists: SharedLists }>());
  const counts = useRef(new Map<string, number>());
  const nextId = useRef(0);
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());

  const count = useCallback((name: string, delta: number): void => {
    const n = (counts.current.get(name) ?? 0) + delta;
    if (n > 0) counts.current.set(name, n);
    else counts.current.delete(name);
    setSaving(new Set(counts.current.keys()));
  }, []);

  const start = useCallback(
    (name: string, lists: SharedLists, previous: SharedLists): HostsSave => {
      const id = ++nextId.current;
      latest.current.set(name, { id, lists });
      count(name, 1);
      setList((prev) => (prev ? withSavedLists(prev, name, lists, false) : prev));
      const settle = (show: SharedLists, leftHere: boolean): void => {
        count(name, -1);
        if (latest.current.get(name)?.id !== id) return;
        latest.current.delete(name);
        setList((prev) => (prev ? withSavedLists(prev, name, show, leftHere) : prev));
      };
      return {
        saved: (saved, leftHere) => settle(saved, leftHere),
        failed: () => settle(previous, false),
      };
    },
    [count, setList],
  );

  const overlay = useCallback((list: InstanceWideList): InstanceWideList => {
    let out = list;
    for (const [name, { lists }] of latest.current) out = withSavedLists(out, name, lists, false);
    return out;
  }, []);

  return { saving, start, overlay };
}
