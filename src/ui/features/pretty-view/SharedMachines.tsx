// Which machines a shared role or skill goes to, and which of them write it
// back. Admins only — the lists say where an item reaches, and only an admin
// can choose that.
//
// MachineListsEditor is the picker: an "Every machine" switch (which includes
// machines added later), then every machine with two ticks, Gets it and
// Writes back. It's shown inside the app's confirm dialogs, by the sharing
// flow (shareWithMachines) and the Machines… flow on a shared item
// (editSharedMachines), which also ask the follow-up questions: every machine
// ticked one by one, machines losing it, same-named folders being replaced.

import { useState } from "react";
import { Download, Upload } from "lucide-react";
import type { HostsSave } from "./use-hosts-saves";
import { KitCell, KitCheckbox, KitChip, KitSettingsGroup, KitSettingsRow, KitSwitch, kitAlert, kitConfirm } from "@/components/kit";
import {
  clashLines,
  listSharedMachines,
  previewMachines,
  previewPromote,
  promote,
  promoteConfirmText,
  removeInstanceWide,
  saveMachines,
  type InstanceWideKind,
  type SharedLists,
  type SharedMachine,
} from "@/api/instance-wide-api";

function byName(a: SharedMachine, b: SharedMachine): number {
  return a.hostName.localeCompare(b.hostName, undefined, { sensitivity: "base" });
}

function sameLists(a: SharedLists, b: SharedLists): boolean {
  const key = (l: SharedLists) =>
    JSON.stringify([l.targets === "all" ? "all" : [...l.targets].sort(), [...l.writeBack].sort()]);
  return key(a) === key(b);
}

function gets(lists: SharedLists, id: string): boolean {
  return lists.targets === "all" || lists.targets.includes(id);
}

const COLUMNS = [
  { label: "Gets it", icon: <Download />, hint: "The host has a copy, kept in step" },
  {
    label: "Writes back",
    icon: <Upload />,
    hint: "Edits made on the host reach its other hosts. Without it, edits made there are replaced by the shared copy.",
  },
];

export function MachineListsEditor({
  machines,
  initial,
  onChange,
  pinnedMachineId,
}: {
  machines: SharedMachine[];
  initial: SharedLists;
  onChange: (lists: SharedLists) => void;
  /** Always gets it (the machine it's being shared from). */
  pinnedMachineId?: string;
}): JSX.Element {
  const [lists, setLists] = useState<SharedLists>(initial);
  const sorted = [...machines].sort(byName);
  const update = (next: SharedLists): void => {
    setLists(next);
    onChange(next);
  };
  const everyMachine = lists.targets === "all";
  const ticked = everyMachine ? sorted.map((m) => m.machineId) : (lists.targets as string[]);

  const setEvery = (on: boolean): void => {
    // Turning it off starts from every machine ticked, to untick from.
    update({ ...lists, targets: on ? "all" : sorted.map((m) => m.machineId) });
  };
  const setGets = (id: string, on: boolean): void => {
    const targets = on ? [...new Set([...ticked, id])] : ticked.filter((t) => t !== id);
    update({ targets, writeBack: on ? lists.writeBack : lists.writeBack.filter((w) => w !== id) });
  };
  const setWriteBack = (id: string, on: boolean): void => {
    update({ ...lists, writeBack: on ? [...new Set([...lists.writeBack, id])] : lists.writeBack.filter((w) => w !== id) });
  };

  return (
    <div className="flex flex-col gap-3 text-left" data-testid="shared-machines-editor">
      <KitSettingsGroup>
        <KitSettingsRow
          label="Every host"
          description="Includes hosts added later. They get a copy only — tick Writes back for them once they're here."
          control={
            <KitSwitch
              checked={everyMachine}
              onCheckedChange={setEvery}
              aria-label="Every host"
              data-testid="shared-machines-every"
            />
          }
        />
      </KitSettingsGroup>
      <KitSettingsGroup columns={COLUMNS}>
        {sorted.map((m) => {
          const on = gets(lists, m.machineId);
          const pinned = m.machineId === pinnedMachineId;
          // A fixed list keeps at least one machine.
          const last = !everyMachine && on && ticked.length === 1;
          return (
            <KitSettingsRow
              key={m.machineId}
              label={m.hostName}
              description={
                pinned ? "Shared from here" : m.offline ? <KitChip>offline</KitChip> : undefined
              }
              control={
                <>
                  <KitCell>
                    <KitCheckbox
                      checked={on}
                      disabled={everyMachine || pinned || last}
                      onCheckedChange={(v) => setGets(m.machineId, v)}
                      aria-label={`${m.hostName} gets it`}
                      data-testid={`shared-machines-gets-${m.machineId}`}
                    />
                  </KitCell>
                  <KitCell>
                    <KitCheckbox
                      checked={on && lists.writeBack.includes(m.machineId)}
                      disabled={!on}
                      onCheckedChange={(v) => setWriteBack(m.machineId, v)}
                      aria-label={`${m.hostName} writes back`}
                      data-testid={`shared-machines-writeback-${m.machineId}`}
                    />
                  </KitCell>
                </>
              }
              data-testid={`shared-machines-row-${m.machineId}`}
            />
          );
        })}
      </KitSettingsGroup>
    </div>
  );
}

/**
 * Every machine ticked one by one is still a fixed list: machines added later
 * won't get it. Say so, and offer to switch to every machine. Not asked with
 * a single machine. Cancel keeps the machines as picked.
 */
export async function settleEveryMachineTicked(lists: SharedLists, machines: SharedMachine[]): Promise<SharedLists> {
  if (lists.targets === "all" || machines.length < 2) return lists;
  const picked = new Set(lists.targets);
  if (!machines.every((m) => picked.has(m.machineId))) return lists;
  const include = await kitConfirm({
    title: "Include hosts added later?",
    body: "You've picked every host, but hosts added later won't get this. If you include them, they get a copy only — tick Writes back for them once they're here.",
    confirmLabel: "Include new hosts too",
    cancelLabel: "Just these hosts",
  });
  console.info({ operation: "shared_machines_every_ticked", include });
  return include ? { ...lists, targets: "all" } : lists;
}

function pickIntro(kind: InstanceWideKind): string {
  return `Pick the hosts that get this ${kind} and which of them write back. On a host that doesn't write back, edits made there are replaced by the shared copy.`;
}

/** The picker in a dialog. Resolves the lists, or null when cancelled. */
async function askForLists(opts: {
  title: string;
  intro: string;
  machines: SharedMachine[];
  initial: SharedLists;
  confirmLabel: string;
  pinnedMachineId?: string;
}): Promise<SharedLists | null> {
  // Only machines the picker shows: a machine that left the fleet is
  // dropped here rather than sent back unseen.
  const known = new Set(opts.machines.map((m) => m.machineId));
  const initial: SharedLists = {
    targets: opts.initial.targets === "all" ? "all" : opts.initial.targets.filter((id) => known.has(id)),
    writeBack: opts.initial.writeBack.filter((id) => known.has(id)),
  };
  let picked = initial;
  const ok = await kitConfirm({
    title: opts.title,
    body: (
      <div className="flex flex-col gap-3">
        <p>{opts.intro}</p>
        <MachineListsEditor
          machines={opts.machines}
          initial={initial}
          pinnedMachineId={opts.pinnedMachineId}
          onChange={(l) => (picked = l)}
        />
      </div>
    ),
    confirmLabel: opts.confirmLabel,
  });
  return ok ? picked : null;
}

async function loadMachines(): Promise<SharedMachine[] | null> {
  try {
    return await listSharedMachines();
  } catch (err) {
    void kitAlert({ title: "Couldn't list the hosts", body: err instanceof Error ? err.message : undefined });
    return null;
  }
}

/**
 * "Make instance-wide…": pick the machines, then preview what gets copied and
 * which same-named folders get replaced on them, then share. The machine it's
 * shared from always gets it; nothing writes back until picked. Resolves true
 * once shared.
 */
export async function shareWithMachines(opts: {
  kind: InstanceWideKind;
  name: string;
  label: string;
  hostId: number;
}): Promise<boolean> {
  const kindLabel = opts.kind;
  const machines = await loadMachines();
  if (!machines) return false;
  const source = machines.find((m) => m.hostRowIds.includes(String(opts.hostId)));
  let lists = await askForLists({
    title: `Make ${opts.label} instance-wide?`,
    intro: `${pickIntro(kindLabel)} You can change both later.`,
    machines,
    initial: { targets: "all", writeBack: [] },
    pinnedMachineId: source?.machineId,
    confirmLabel: "Continue",
  });
  if (!lists) return false;
  lists = await settleEveryMachineTicked(lists, machines);
  // Instance-wide means kept in step on more than one machine.
  if (lists.targets !== "all" && lists.targets.length < 2) {
    void kitAlert({
      title: "Pick at least one more host",
      body: `Instance-wide means kept in step on more than one host. Pick another host for this ${kindLabel}, or Every host.`,
    });
    return false;
  }
  try {
    const preview = await previewPromote(opts.kind, opts.name, opts.hostId, lists.targets);
    if (preview.tooLarge) {
      void kitAlert({
        title: `${opts.label} is too big to make instance-wide`,
        body: `It has ${preview.files} files. Clean up its folder first.`,
      });
      return false;
    }
    if (
      !(await kitConfirm({
        title: `Make ${opts.label} instance-wide?`,
        body: promoteConfirmText(kindLabel, opts.name, preview, lists.targets).replace(/^[^\n]*\n\n?/, ""),
        confirmLabel: "Make instance-wide",
      }))
    )
      return false;
    await promote(opts.kind, opts.name, opts.hostId, lists);
    console.info({
      operation: "shared_item_promoted",
      kind: opts.kind,
      name: opts.name,
      hostId: opts.hostId,
      targets: lists.targets === "all" ? "all" : lists.targets.join(","),
      writeBack: lists.writeBack.join(","),
    });
    return true;
  } catch (err) {
    void kitAlert({ title: "Couldn't make it instance-wide", body: err instanceof Error ? err.message : undefined });
    return false;
  }
}

/**
 * "Machines…" on a shared item: change the lists. Machines taken off are
 * named first (with the agents there holding the role); machines added that
 * already have a same-named folder are named before it's replaced. Resolves
 * the saved lists — and whether the machine `hostId` reaches lost the item —
 * or null when nothing changed. Taken down to one machine, it stops being
 * instance-wide instead (after a confirm): that machine keeps its copy as its
 * own, and `saved` is null with `unshared` set.
 */
export async function editSharedMachines(opts: {
  kind: InstanceWideKind;
  name: string;
  label: string;
  /** The host the item is being looked at on. */
  hostId: number | null;
  current: SharedLists;
  /** Names of the agents on a machine holding this role (roles only). */
  agentsOn?: (machine: SharedMachine) => string[];
  /** The save is starting (it can wait on the server): show `lists` until it answers. */
  onSaving?: (lists: SharedLists) => HostsSave;
}): Promise<{ saved: SharedLists | null; leftHere: boolean; unshared?: boolean } | null> {
  const machines = await loadMachines();
  if (!machines) return null;
  let lists = await askForLists({
    title: `Hosts for ${opts.label}`,
    intro: pickIntro(opts.kind),
    machines,
    initial: opts.current,
    confirmLabel: "Save",
  });
  if (!lists || sameLists(lists, opts.current)) return null;
  // Only asked when the machines changed, so a write-back tweak doesn't nag.
  if (!sameLists({ ...lists, writeBack: [] }, { ...opts.current, writeBack: [] })) {
    lists = await settleEveryMachineTicked(lists, machines);
  }

  const losing = machines.filter((m) => gets(opts.current, m.machineId) && !gets(lists!, m.machineId)).sort(byName);
  const here = opts.hostId == null ? undefined : machines.find((m) => m.hostRowIds.includes(String(opts.hostId)));
  const losingLines = losing.map((m) => {
    const agents = opts.agentsOn?.(m) ?? [];
    return agents.length === 0
      ? `${m.hostName}`
      : `${m.hostName}: ${agents.length} conversation${agents.length === 1 ? " involves" : "s involve"} this role there (${agents.join(", ")}) — they'll keep running without it`;
  });

  // Down to one machine: instance-wide means more than one, so it stops
  // being shared and that machine keeps its copy as its own.
  if (lists.targets !== "all" && lists.targets.length === 1) {
    const keep = machines.find((m) => m.machineId === (lists!.targets as string[])[0]);
    if (!keep) return null;
    const body = [
      `Instance-wide means kept in step on more than one host. It stays on ${keep.hostName} as that host's own ${opts.kind}, no longer kept in step, and is deleted from the others along with anything agents saved in it there:`,
      "",
      ...losingLines.map((l) => `• ${l}`),
    ].join("\n");
    if (
      !(await kitConfirm({
        title: `Stop sharing ${opts.label}?`,
        body,
        confirmLabel: "Stop sharing",
        destructive: true,
      }))
    )
      return null;
    try {
      await removeInstanceWide(opts.kind, opts.name, keep.machineId);
      console.info({ operation: "shared_item_unshared", kind: opts.kind, name: opts.name, keptOn: keep.machineId });
      return { saved: null, leftHere: here !== undefined && here.machineId !== keep.machineId, unshared: true };
    } catch (err) {
      void kitAlert({ title: "Couldn't stop sharing it", body: err instanceof Error ? err.message : undefined });
      return null;
    }
  }

  if (losing.length > 0) {
    const lines = losingLines;
    const body = [
      `It will be deleted from ${losing.length === 1 ? "this host" : "these hosts"}, along with anything agents saved in it there:`,
      "",
      ...lines.map((l) => `• ${l}`),
    ].join("\n");
    if (
      !(await kitConfirm({
        title: `Take ${opts.label} off ${losing.length === 1 ? losing[0].hostName : `${losing.length} hosts`}?`,
        body,
        confirmLabel: "Take it off",
        destructive: true,
      }))
    )
      return null;
  }

  let pending: HostsSave | null = null;
  try {
    const clashes = await previewMachines(opts.kind, opts.name, lists.targets);
    const warn = clashLines(opts.kind, opts.name, clashes);
    if (
      warn.length > 0 &&
      !(await kitConfirm({
        title: `Replace same-named ${opts.kind}s?`,
        body: warn.join("\n").trim(),
        confirmLabel: "Replace them",
        destructive: true,
      }))
    )
      return null;
    const leftHere = here !== undefined && losing.includes(here);
    pending = opts.onSaving?.(lists) ?? null;
    const saved = await saveMachines(opts.kind, opts.name, lists);
    pending?.saved(saved, leftHere);
    console.info({
      operation: "shared_item_machines_saved",
      kind: opts.kind,
      name: opts.name,
      targets: saved.targets === "all" ? "all" : saved.targets.join(","),
      writeBack: saved.writeBack.join(","),
      removedFrom: losing.map((m) => m.machineId).join(","),
    });
    return { saved, leftHere };
  } catch (err) {
    // Shown as picked while it waited: back to what the server has.
    const asTheyWere = pending?.failed();
    const reason = err instanceof Error ? err.message : undefined;
    const after = !pending
      ? undefined
      : asTheyWere
        ? "The hosts are as they were."
        : "Another change to these hosts is still being saved.";
    void kitAlert({ title: "Couldn't save the hosts", body: [reason, after].filter(Boolean).join("\n\n") || undefined });
    return null;
  }
}
