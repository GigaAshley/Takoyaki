/**
 * Admin → Machine keys: every machine as Takoyaki knows it, by its SSH key.
 * A machine whose key changed is listed first: Takoyaki won't connect to it
 * through any entry that sees the new key until an admin accepts the key
 * here (or keeps the old one). A machine reached at more than one address
 * gets a note, since two separate boxes with one key means one was copied.
 *
 * Shape: shape-host-trust (campaign relay-isolation).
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
import { acceptMachineKey, getMachineKeys, keepMachineKey, type MachineKeyView } from "@/api/host-trust-api";
import { adminErrorMessage, formatAdminDate } from "./admin-ui";

const POLL_MS = 15_000;

function entriesLine(m: MachineKeyView): string {
  if (m.entries.length === 0) return "No entries";
  const owners = [...new Set(m.entries.map((e) => e.owner))];
  return `${m.addresses.join(" · ")} · ${owners.length === 1 ? owners[0] : `${owners.length} people`}`;
}

function ChangedRow({
  machine,
  busy,
  onAccept,
  onKeep,
}: {
  machine: MachineKeyView;
  busy: string | null;
  onAccept: () => void;
  onKeep: () => void;
}) {
  const p = machine.pending!;
  const sawIt = machine.entries.filter((e) => p.entryIds.includes(e.id));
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
        </>
      }
      control={
        <div className="flex flex-wrap gap-2 justify-end">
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

function MachineRow({ machine }: { machine: MachineKeyView }) {
  return (
    <KitSettingsRow
      label={machine.name}
      description={
        <>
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
    const ok = await kitConfirm({
      title: `Accept ${m.name}'s new key?`,
      body: "Only accept it if you know why the key changed, for example the machine was reinstalled. From now on Takoyaki connects to the machine only while it shows the new key.",
      confirmLabel: "Accept new key",
    });
    if (!ok) return;
    await act(`accept-${m.machineId}`, () => acceptMachineKey(m.machineId), "Couldn't accept the new key.");
  };
  const keep = async (m: MachineKeyView) => {
    await act(`keep-${m.machineId}`, () => keepMachineKey(m.machineId), "Couldn't keep the old key.");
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
          note="Takoyaki won't connect through an entry that sees the new key until it's accepted. Everything else about the machine stays as it was."
          data-testid="machine-keys-changed"
        >
          {changed.map((m) => (
            <ChangedRow
              key={m.machineId}
              machine={m}
              busy={busy}
              onAccept={() => void accept(m)}
              onKeep={() => void keep(m)}
            />
          ))}
        </KitSettingsGroup>
      ) : null}
      <KitSettingsGroup
        title="Machines"
        note="A machine is known by the key it showed the first time Takoyaki connected to it. An entry that has never connected isn't listed and counts for nothing yet."
        data-testid="machine-keys-all"
      >
        {rest.length === 0 ? (
          <KitEmpty title="No machines yet" body="Machines appear here once Takoyaki has connected to them." />
        ) : (
          rest.map((m) => <MachineRow key={m.machineId} machine={m} />)
        )}
      </KitSettingsGroup>
    </div>
  );
}
