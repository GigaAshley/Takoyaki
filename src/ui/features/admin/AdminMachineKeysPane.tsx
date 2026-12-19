/**
 * Admin → Machine keys: every machine as the app knows it, by its SSH key.
 * A machine whose key changed is listed first: the app won't connect to it
 * through any entry that sees the new key until an admin accepts the key
 * here (or keeps the old one). Both name the key the admin was shown. A machine reached at more than one address
 * gets a note, since two separate boxes with one key means one was copied.
 * Any machine can be cut off: its agents lose the relay and services until
 * an admin reconnects it (the machine gets no door, src/backend/doors/).
 *
 * Shapes: shape-host-trust, shape-relay-account-machine-pinning (campaign relay-isolation).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  KitBanner,
  KitButton,
  KitChip,
  KitEmpty,
  KitLoading,
  KitSettingsGroup,
  KitSettingsRow,
  kitConfirm,
} from "@/components/kit";
import {
  acceptMachineKey,
  cutOffMachine,
  getMachineKeys,
  keepMachineKey,
  reconnectMachine,
  type MachineKeyView,
} from "@/api/host-trust-api";
import { adminErrorMessage, formatAdminDate } from "./admin-ui";

const POLL_MS = 15_000;

function entriesLine(m: MachineKeyView): string {
  if (m.entries.length === 0) return "No entries";
  const owners = [...new Set(m.entries.map((e) => e.owner))];
  return `${m.addresses.join(" · ")} · ${owners.length === 1 ? owners[0] : `${owners.length} people`}`;
}

/** Whether the machine's agents can reach the app right now (only machines that run agents get a door). */
function DoorLine({ machine }: { machine: MachineKeyView }) {
  const door = machine.door;
  if (!door) return null;
  const at = (ms: number) => formatAdminDate(new Date(ms).toISOString());
  if (door.state === "open") {
    return (
      <span className="block mb-0.5" data-testid={`machine-door-${machine.machineId}`}>
        <KitChip tone="ok">Agents connected</KitChip> since {at(door.since)}
      </span>
    );
  }
  return (
    <span className="block mb-0.5" data-testid={`machine-door-${machine.machineId}`} title={door.trouble ?? undefined}>
      <KitChip tone="danger">Agents not connected</KitChip>{" "}
      {door.trouble ? "The app can't reach this machine" : "Connecting"}
      {door.nextTryAt ? `; trying again ${at(door.nextTryAt)}` : ""}. Its agents can't use the relay or services until
      then.
    </span>
  );
}

function ChangedRow({
  machine,
  others,
  busy,
  onAccept,
  onKeep,
  onCutOff,
  onReconnect,
}: {
  machine: MachineKeyView;
  others: MachineKeyView[];
  busy: string | null;
  onAccept: () => void;
  onKeep: () => void;
  onCutOff: () => void;
  onReconnect: () => void;
}) {
  const p = machine.pending!;
  const sawIt = machine.entries.filter((e) => p.entryIds.includes(e.id));
  const mergesWith = p.mergesWith ? others.find((m) => m.machineId === p.mergesWith) : undefined;
  return (
    <KitSettingsRow
      label={machine.name}
      description={
        <>
          <span className="block mb-0.5">
            <KitChip tone="warn" data-testid={`machine-key-changed-${machine.machineId}`}>
              Key changed {formatAdminDate(p.since)}
            </KitChip>
          </span>
          <span className="block">{entriesLine(machine)}</span>
          <span className="block break-all">Remembered: {machine.fingerprint}</span>
          <span className="block break-all">Now shows: {p.fingerprint}</span>
          {sawIt.length > 0 ? (
            <span className="block">Seen through: {sawIt.map((e) => `${e.name} (${e.owner})`).join(", ")}</span>
          ) : null}
          {machine.cutOff ? (
            <span className="block" data-testid={`machine-cut-off-${machine.machineId}`}>
              <KitChip tone="danger">Cut off {formatAdminDate(machine.cutOff.at)}</KitChip>
              {machine.cutOff.by ? ` by ${machine.cutOff.by}` : ""}.
            </span>
          ) : null}
          {p.mergesWith ? (
            <span className="block" data-testid={`machine-key-merges-${machine.machineId}`}>
              <KitChip tone="warn">Same key as {mergesWith?.name ?? "another machine"}</KitChip> Accepting makes them one
              machine: everyone with an entry for either gets the other's agents too.
            </span>
          ) : null}
        </>
      }
      control={
        <div className="flex flex-wrap gap-2 justify-end">
          {machine.cutOff ? (
            <KitButton
              size="sm"
              variant="secondary"
              busy={busy === `reconnect-${machine.machineId}`}
              onClick={onReconnect}
              data-testid={`machine-reconnect-${machine.machineId}`}
            >
              Reconnect
            </KitButton>
          ) : (
            <KitButton
              size="sm"
              variant="danger-quiet"
              busy={busy === `cut-off-${machine.machineId}`}
              onClick={onCutOff}
              data-testid={`machine-cut-off-button-${machine.machineId}`}
            >
              Cut off
            </KitButton>
          )}
          <KitButton
            size="sm"
            variant="danger-quiet"
            busy={busy === `keep-${machine.machineId}`}
            onClick={onKeep}
            data-testid={`machine-key-keep-${machine.machineId}`}
          >
            Keep old key
          </KitButton>
          <KitButton
            size="sm"
            busy={busy === `accept-${machine.machineId}`}
            onClick={onAccept}
            data-testid={`machine-key-accept-${machine.machineId}`}
          >
            Accept new key
          </KitButton>
        </div>
      }
      data-testid={`machine-key-${machine.machineId}`}
    />
  );
}

function MachineRow({
  machine,
  busy,
  onCutOff,
  onReconnect,
}: {
  machine: MachineKeyView;
  busy: string | null;
  onCutOff: () => void;
  onReconnect: () => void;
}) {
  const cut = machine.cutOff;
  return (
    <KitSettingsRow
      label={machine.name}
      description={
        <>
          {cut ? (
            <span className="block mb-0.5" data-testid={`machine-cut-off-${machine.machineId}`}>
              <KitChip tone="danger">Cut off {formatAdminDate(cut.at)}</KitChip>
              {cut.by ? ` by ${cut.by}` : ""}. Its agents can't use the relay or services.
            </span>
          ) : (
            <DoorLine machine={machine} />
          )}
          {machine.addresses.length > 1 ? (
            <span className="block mb-0.5" data-testid={`machine-key-two-addresses-${machine.machineId}`}>
              <KitChip tone="warn">Reached at {machine.addresses.length} addresses</KitChip>{" "}
              If these are really separate boxes, one was copied from the other and needs new keys.
            </span>
          ) : null}
          <span className="block">{entriesLine(machine)}</span>
          <span className="block break-all">{machine.fingerprint}</span>
        </>
      }
      control={
        cut ? (
          <KitButton
            size="sm"
            busy={busy === `reconnect-${machine.machineId}`}
            onClick={onReconnect}
            data-testid={`machine-reconnect-${machine.machineId}`}
          >
            Reconnect
          </KitButton>
        ) : (
          <KitButton
            size="sm"
            variant="danger-quiet"
            busy={busy === `cut-off-${machine.machineId}`}
            onClick={onCutOff}
            data-testid={`machine-cut-off-button-${machine.machineId}`}
          >
            Cut off
          </KitButton>
        )
      }
      data-testid={`machine-key-${machine.machineId}`}
    />
  );
}

export function AdminMachineKeysPane() {
  const [machines, setMachines] = useState<MachineKeyView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Only the newest load may land, so a late poll can't undo a change on screen.
  const latest = useRef(0);
  const [loaded, setLoaded] = useState(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await getMachineKeys();
      if (mine !== latest.current) return;
      setMachines(next);
      setLoadError(null);
    } catch (err) {
      if (mine !== latest.current) return;
      setLoadError(adminErrorMessage(err, "Couldn't load the machine keys."));
    } finally {
      if (mine === latest.current) setLoaded((n) => n + 1);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const timer = setTimeout(() => void load(), POLL_MS);
    return () => clearTimeout(timer);
  }, [load, loaded]);

  const act = async (key: string, fn: () => Promise<void>, fallback: string) => {
    setBusy(key);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(adminErrorMessage(err, fallback));
    } finally {
      setBusy(null);
      await load();
    }
  };
  const accept = async (m: MachineKeyView) => {
    const p = m.pending;
    if (!p) return;
    const other = p.mergesWith ? machines?.find((x) => x.machineId === p.mergesWith) : undefined;
    const ok = await kitConfirm({
      title: `Accept ${m.name}'s new key?`,
      body: p.mergesWith
        ? `This is the key ${other?.name ?? "another machine"} already has, so accepting makes them one machine: everyone with an entry for either one will count for the other's agents too. Only accept if they really are the same computer.`
        : "Only accept it if you know why the key changed, for example the machine was reinstalled. From now on the app connects to the machine only while it shows the new key.",
      confirmLabel: p.mergesWith ? "Accept and merge" : "Accept new key",
      destructive: !!p.mergesWith,
    });
    if (!ok) return;
    await act(`accept-${m.machineId}`, () => acceptMachineKey(m.machineId, p.keyHex), "Couldn't accept the new key.");
  };
  const keep = async (m: MachineKeyView) => {
    const p = m.pending;
    if (!p) return;
    await act(`keep-${m.machineId}`, () => keepMachineKey(m.machineId, p.keyHex), "Couldn't keep the old key.");
  };

  const cutOff = async (m: MachineKeyView) => {
    const ok = await kitConfirm({
      title: `Cut ${m.name} off?`,
      body: "Its agents lose the relay and services until you reconnect it. Messages sent to them wait until then.",
      confirmLabel: "Cut off",
      destructive: true,
    });
    if (!ok) return;
    await act(`cut-off-${m.machineId}`, () => cutOffMachine(m.machineId), "Couldn't cut the machine off.");
  };
  const reconnect = async (m: MachineKeyView) => {
    await act(`reconnect-${m.machineId}`, () => reconnectMachine(m.machineId), "Couldn't reconnect the machine.");
  };

  if (!machines) {
    return loadError ? (
      <KitBanner tone="danger" data-testid="machine-keys-load-error">
        {loadError}
      </KitBanner>
    ) : (
      <KitLoading label="Loading machine keys…" />
    );
  }
  const changed = machines.filter((m) => m.pending);
  const rest = machines.filter((m) => !m.pending);
  return (
    <div className="flex flex-col gap-5" data-testid="admin-machine-keys-pane">
      {loadError ? <KitBanner tone="warn">{loadError}</KitBanner> : null}
      {actionError ? (
        <KitBanner tone="danger" onDismiss={() => setActionError(null)} data-testid="machine-keys-action-error">
          {actionError}
        </KitBanner>
      ) : null}
      {changed.length > 0 ? (
        <KitSettingsGroup
          title="Key changed"
          note="The app won't connect through an entry that sees the new key until it's accepted. Keeping the old key turns that new key away for good."
          data-testid="machine-keys-changed"
        >
          {changed.map((m) => (
            <ChangedRow
              key={m.machineId}
              machine={m}
              others={machines}
              busy={busy}
              onAccept={() => void accept(m)}
              onKeep={() => void keep(m)}
              onCutOff={() => void cutOff(m)}
              onReconnect={() => void reconnect(m)}
            />
          ))}
        </KitSettingsGroup>
      ) : null}
      <KitSettingsGroup
        title="Machines"
        note="A machine is known by the key it showed the first time the app connected to it. An entry that has never connected isn't listed and counts for nothing yet."
        data-testid="machine-keys-all"
      >
        {rest.length === 0 ? (
          <KitEmpty title="No machines yet" body="Machines appear here once the app has connected to them." />
        ) : (
          rest.map((m) => (
            <MachineRow
              key={m.machineId}
              machine={m}
              busy={busy}
              onCutOff={() => void cutOff(m)}
              onReconnect={() => void reconnect(m)}
            />
          ))
        )}
      </KitSettingsGroup>
    </div>
  );
}
