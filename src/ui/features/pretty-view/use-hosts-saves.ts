// Saves of a shared item's hosts that haven't answered yet.
//
// A save can wait on the server behind a host's sync for half a minute, and
// the hosts dialog closes as soon as Save is pressed. So every roles or
// skills window shows the picked lists straight away, keeps showing them over
// any list fetched while the save waits, says the item's hosts are being
// saved, and goes back to what the server has if the save fails.
//
// Kept outside the windows: a window closed and reopened (or another window
// on the same kind) during the wait still knows about the save.

import { useCallback, useEffect, useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { withSavedLists, type InstanceWideKind, type InstanceWideList, type SharedLists } from "@/api/instance-wide-api";

/** One save in flight: tell it how it ended. `failed` resolves whether the
 *  hosts are now as they were before (false while another save of the item
 *  is still waiting). */
export type HostsSave = {
  saved: (saved: SharedLists, leftHere: boolean) => void;
  failed: () => boolean;
};

type Entry = {
  /** Waiting saves, oldest first. */
  waiting: Array<{ id: number; lists: SharedLists }>;
  /** What the server has as far as the window knows: the lists before the
   *  first waiting save, or the last save that went through. */
  confirmed: SharedLists;
};
type Show = { kind: InstanceWideKind; name: string; lists: SharedLists; leftHere: boolean };

const entries = new Map<string, Entry>();
const showListeners = new Set<(s: Show) => void>();
const storeListeners = new Set<() => void>();
let version = 0;
let nextId = 0;

const keyOf = (kind: InstanceWideKind, name: string) => `${kind}\u0000${name}`;

function changed(show: Show): void {
  version += 1;
  for (const l of showListeners) l(show);
  for (const l of storeListeners) l();
}

function start(kind: InstanceWideKind, name: string, lists: SharedLists, previous: SharedLists): HostsSave {
  const key = keyOf(kind, name);
  const id = ++nextId;
  const entry = entries.get(key) ?? { waiting: [], confirmed: previous };
  entry.waiting.push({ id, lists });
  entries.set(key, entry);
  changed({ kind, name, lists, leftHere: false });

  const settle = (ok: SharedLists | null, leftHere: boolean): boolean => {
    entry.waiting = entry.waiting.filter((w) => w.id !== id);
    if (ok) entry.confirmed = ok;
    const newest = entry.waiting[entry.waiting.length - 1];
    if (newest) {
      changed({ kind, name, lists: newest.lists, leftHere: false });
      return false;
    }
    entries.delete(key);
    changed({ kind, name, lists: entry.confirmed, leftHere: ok ? leftHere : false });
    return true;
  };
  return {
    saved: (saved, leftHere) => void settle(saved, leftHere),
    failed: () => settle(null, false),
  };
}

function subscribe(cb: () => void): () => void {
  storeListeners.add(cb);
  return () => storeListeners.delete(cb);
}

/** Test-only: forget every waiting save. */
export function __resetHostsSavesForTests(): void {
  entries.clear();
  version += 1;
}

export function useHostsSaves(
  kind: InstanceWideKind,
  setList: Dispatch<SetStateAction<InstanceWideList | null>>,
): {
  /** Items with a save still waiting. */
  saving: ReadonlySet<string>;
  /** A save of `name`'s hosts is starting: show `lists` now; `previous` is what the window showed before. */
  start: (name: string, lists: SharedLists, previous: SharedLists) => HostsSave;
  /** A freshly fetched list, with any waiting saves still shown on it. */
  overlay: (list: InstanceWideList) => InstanceWideList;
} {
  const v = useSyncExternalStore(subscribe, () => version, () => version);

  useEffect(() => {
    const onShow = (s: Show): void => {
      if (s.kind !== kind) return;
      setList((prev) => (prev ? withSavedLists(prev, s.name, s.lists, s.leftHere) : prev));
    };
    showListeners.add(onShow);
    return () => {
      showListeners.delete(onShow);
    };
  }, [kind, setList]);

  const saving = useMemo(() => {
    void v;
    const out = new Set<string>();
    for (const [key, e] of entries) {
      const [k, name] = key.split("\u0000");
      if (k === kind && e.waiting.length > 0) out.add(name);
    }
    return out;
  }, [kind, v]);

  const startSave = useCallback(
    (name: string, lists: SharedLists, previous: SharedLists) => start(kind, name, lists, previous),
    [kind],
  );

  const overlay = useCallback(
    (list: InstanceWideList): InstanceWideList => {
      let out = list;
      for (const [key, e] of entries) {
        const [k, name] = key.split("\u0000");
        const newest = e.waiting[e.waiting.length - 1];
        if (k === kind && newest) out = withSavedLists(out, name, newest.lists, false);
      }
      return out;
    },
    [kind],
  );

  return { saving, start: startSave, overlay };
}
