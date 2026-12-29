/**
 * Admin → Relay: which machines and agents are opened to each other on the
 * relay. Every machine is walled off by default; each opening works both
 * ways. Adding takes effect at once; removing asks first, since rooms where
 * the two sides talk freeze until it's reopened. The line at the top says
 * whether the relay has confirmed the latest rules. The machine running
 * Takoyaki is outside isolation, and the section says so. Beside "All
 * machines" is the reach limit: the most different agents one agent may
 * message in an hour (shape-relay-reach-limit).
 *
 * Shape: shape-relay-openings-admin (campaign relay-isolation).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  KitBanner,
  KitButton,
  KitChip,
  KitEmpty,
  KitInput,
  KitLoading,
  KitSelect,
  KitSettingsGroup,
  KitSettingsRow,
  KitSwitch,
  kitConfirm,
} from "@/components/kit";
import {
  addRelayOpening,
  getRelayOverview,
  removeRelayOpening,
  setRelayReachLimit,
  type NewRelayOpening,
  type RelayOpening,
  type RelayOpeningEnd,
  type RelayOpeningKind,
  type RelayOverview,
} from "@/api/relay-isolation-api";
import { adminErrorMessage, formatAdminDate } from "./admin-ui";

/** Mirrors the server's bounds (relay-isolation/store.ts). */
const REACH_LIMIT_MIN = 1;
const REACH_LIMIT_MAX = 100;

function ReachLimitRow({
  limit,
  busy,
  onSave,
}: {
  limit: number;
  busy: boolean;
  onSave: (n: number) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(String(limit));
  const [editing, setEditing] = useState(false);
  // Follow the saved value (polls, another admin) while not being edited.
  useEffect(() => {
    if (!editing) setDraft(String(limit));
  }, [limit, editing]);
  const parsed = Number(draft);
  const valid = draft.trim() !== "" && Number.isInteger(parsed) && parsed >= REACH_LIMIT_MIN && parsed <= REACH_LIMIT_MAX;
  const save = async () => {
    if (busy) return;
    if (!valid || parsed === limit) {
      if (valid) setEditing(false);
      return;
    }
    if (await onSave(parsed)) setEditing(false);
  };
  return (
    <>
      <KitSettingsRow
        label="Agents one agent can message"
        description={`The most different agents one agent can message in an hour, ${REACH_LIMIT_MIN} to ${REACH_LIMIT_MAX}. Past it the relay refuses the message: waking many agents at once crashes the machines they run on. A message into a room counts every agent in it. People are never limited.`}
        control={
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <KitInput
              type="number"
              size="sm"
              min={REACH_LIMIT_MIN}
              max={REACH_LIMIT_MAX}
              step={1}
              aria-label="Agents one agent can message in an hour"
              data-testid="relay-reach-limit-input"
              value={draft}
              readOnly={busy}
              invalid={!valid}
              onChange={(e) => {
                setDraft(e.target.value);
                setEditing(true);
              }}
              onBlur={() => void save()}
              onKeyDown={(e) => {
                if (e.key === "Escape" && editing) {
                  e.preventDefault();
                  setDraft(String(limit));
                  setEditing(false);
                }
              }}
              className="w-20 text-right"
            />
            <span className="text-[14px] text-[var(--k-t2)]">{busy ? "saving…" : "an hour"}</span>
          </form>
        }
      />
      {!valid ? (
        <KitBanner tone="danger" data-testid="relay-reach-limit-invalid">
          Enter a whole number from {REACH_LIMIT_MIN} to {REACH_LIMIT_MAX}.
        </KitBanner>
      ) : null}
    </>
  );
}

/** Polls faster while the relay hasn't confirmed the latest rules. */
const POLL_MS = 15_000;
const POLL_PENDING_MS = 2_000;

const KINDS: ReadonlyArray<{ value: RelayOpeningKind; label: string }> = [
  { value: "machine-machine", label: "Two machines" },
  { value: "agent-agent", label: "Two agents" },
  { value: "agent-machine", label: "An agent and a machine" },
];

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function endLabel(e: RelayOpeningEnd): string {
  if (e.type === "machine") return e.name;
  return e.machineName ? `${e.name} (${e.machineName})` : e.name;
}

function StatusLine({ overview }: { overview: RelayOverview }) {
  const s = overview.status;
  if (!s) {
    return (
      <KitBanner tone="warn" data-testid="relay-status">
        Not in effect — relay isolation isn't running on this server, so the relay is still using the last rules it
        was given.
      </KitBanner>
    );
  }
  if (s.inEffect) {
    return (
      <KitBanner tone="ok" data-testid="relay-status">
        In effect — the relay has the latest rules.
      </KitBanner>
    );
  }
  if (s.lastError) {
    const since = s.failingSince ?? s.confirmedAt;
    return (
      <KitBanner tone="warn" data-testid="relay-status">
        Not yet in effect — {since ? `the latest rules haven't reached the relay since ${clock(since)}` : "the latest rules haven't reached the relay yet"}{" "}
        ({s.lastError}). The relay keeps using the last rules it confirmed, and the app keeps trying.
      </KitBanner>
    );
  }
  return (
    <KitBanner tone="info" data-testid="relay-status">
      Not yet in effect — waiting for the relay to confirm the latest change.
    </KitBanner>
  );
}

function OpeningRow({
  opening,
  allOn,
  busy,
  onRemove,
}: {
  opening: RelayOpening;
  allOn: boolean;
  busy: boolean;
  onRemove: () => void;
}) {
  const [a, b] = opening.ends;
  const addressOf = (e: RelayOpeningEnd) => (e.type === "machine" && e.address ? e.address : null);
  const addresses = [addressOf(a), addressOf(b)].filter(Boolean).join(" · ");
  return (
    <KitSettingsRow
      label={
        <>
          {endLabel(a)} ↔ {endLabel(b)}
        </>
      }
      description={
        <>
          {opening.gone || allOn ? (
            <span className="block mb-0.5">
              {opening.gone ? (
                <KitChip tone="warn" data-testid={`relay-opening-gone-${opening.id}`}>
                  No longer exists
                </KitChip>
              ) : (
                <KitChip data-testid={`relay-opening-moot-${opening.id}`}>Not needed while all machines are open</KitChip>
              )}
            </span>
          ) : null}
          {addresses ? <span className="block">{addresses}</span> : null}
          Opened by {opening.openedBy ?? "an admin no longer here"} · {formatAdminDate(opening.openedAt)}
        </>
      }
      control={
        <KitButton
          size="sm"
          variant="danger-quiet"
          busy={busy}
          onClick={onRemove}
          data-testid={`relay-opening-remove-${opening.id}`}
        >
          Remove
        </KitButton>
      }
      data-testid={`relay-opening-${opening.id}`}
    />
  );
}

function AddOpening({
  overview,
  busy,
  onAdd,
}: {
  overview: RelayOverview;
  busy: boolean;
  /** Resolves true when the opening was added. */
  onAdd: (o: NewRelayOpening) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<RelayOpeningKind>("machine-machine");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");

  const pickKind = (k: RelayOpeningKind) => {
    setKind(k);
    setFirst("");
    setSecond("");
  };

  // An agent always reaches its own machine, so that machine isn't offered for it.
  const ownMachine = kind === "agent-machine" ? overview.agents.find((a) => a.mxid === first)?.machineId : undefined;
  const machineOptions = (exclude?: string) =>
    overview.machines
      .filter((m) => m.machineId !== exclude)
      .map((m) => (
        <option key={m.machineId} value={m.machineId}>
          {m.address ? `${m.name} — ${m.address}` : m.name}
        </option>
      ));
  const agentOptions = overview.agents.map((a) => (
    <option key={a.mxid} value={a.mxid}>
      {a.name} — {a.machineName}
    </option>
  ));
  const firstOptions = kind === "machine-machine" ? machineOptions() : agentOptions;
  const secondOptions = kind === "agent-agent" ? agentOptions : machineOptions(ownMachine);
  const firstLabel = kind === "machine-machine" ? "Machine" : "Agent";
  const secondLabel = kind === "agent-agent" ? "Agent" : "Machine";
  const ready =
    first !== "" && second !== "" && (kind === "agent-machine" ? second !== ownMachine : first !== second);

  const submit = async () => {
    if (!ready) return;
    const o: NewRelayOpening =
      kind === "agent-machine" ? { kind, agent: first, machine: second } : { kind, a: first, b: second };
    if (await onAdd(o)) {
      setFirst("");
      setSecond("");
    }
  };

  return (
    <KitSettingsGroup
      title="Add an opening"
      note="Takes effect as soon as the relay has it. It works both ways."
      data-testid="relay-add"
    >
      <KitSettingsRow
        stacked
        label="Kind"
        control={
          <KitSelect
            value={kind}
            onChange={(e) => pickKind(e.target.value as RelayOpeningKind)}
            aria-label="Kind of opening"
            data-testid="relay-add-kind"
          >
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </KitSelect>
        }
      />
      <KitSettingsRow
        stacked
        label={firstLabel}
        control={
          <KitSelect
            value={first}
            onChange={(e) => {
              setFirst(e.target.value);
              if (kind === "agent-machine") setSecond("");
            }} aria-label={`First ${firstLabel.toLowerCase()}`} data-testid="relay-add-first">
            <option value="">Choose…</option>
            {firstOptions}
          </KitSelect>
        }
      />
      <KitSettingsRow
        stacked
        label={secondLabel}
        control={
          <KitSelect value={second} onChange={(e) => setSecond(e.target.value)} aria-label={`Second ${secondLabel.toLowerCase()}`} data-testid="relay-add-second">
            <option value="">Choose…</option>
            {secondOptions}
          </KitSelect>
        }
      />
      <KitSettingsRow
        label=""
        control={
          <KitButton variant="primary" size="sm" disabled={!ready} busy={busy} onClick={() => void submit()} data-testid="relay-add-submit">
            Add opening
          </KitButton>
        }
      />
    </KitSettingsGroup>
  );
}

export function AdminRelayPane() {
  const [overview, setOverview] = useState<RelayOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Only the newest load may land: an older poll answering late must not
  // put back the list as it was before a change.
  const latest = useRef(0);
  const [loaded, setLoaded] = useState(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const next = await getRelayOverview();
      if (mine !== latest.current) return;
      setOverview(next);
      setLoadError(null);
    } catch (err) {
      if (mine !== latest.current) return;
      setLoadError(adminErrorMessage(err, "Couldn't load the relay openings."));
    } finally {
      if (mine === latest.current) setLoaded((n) => n + 1);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The next poll waits for the last one to finish, sooner while the relay hasn't confirmed.
  const pending = overview?.status ? !overview.status.inEffect : false;
  useEffect(() => {
    const timer = setTimeout(() => void load(), pending ? POLL_PENDING_MS : POLL_MS);
    return () => clearTimeout(timer);
  }, [load, pending, loaded]);

  const act = async (key: string, fn: () => Promise<void>, fallback: string): Promise<boolean> => {
    setBusy(key);
    setActionError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setActionError(adminErrorMessage(err, fallback));
      return false;
    } finally {
      setBusy(null);
      await load();
    }
  };

  const remove = async (o: RelayOpening) => {
    const ok = await kitConfirm({
      title: "Remove this opening?",
      body: `${endLabel(o.ends[0])} and ${endLabel(o.ends[1])} will no longer reach each other through it. Rooms where they can currently talk will freeze until it's reopened.`,
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!ok) return;
    await act(`remove-${o.id}`, () => removeRelayOpening(o.id), "Couldn't remove the opening.");
  };

  const toggleAll = async (next: boolean) => {
    if (!overview) return;
    if (next) {
      await act("all", () => addRelayOpening({ kind: "all" }), "Couldn't open all machines.");
      return;
    }
    const all = overview.allMachines;
    if (!all) return;
    const ok = await kitConfirm({
      title: "Close all machines off from each other?",
      body: `Agents will only reach agents on their own machine and the ones the openings below allow. Every room where agents on different machines talk without such an opening will freeze until this is turned back on. If this instance relies on all machines being open, that is most of its rooms.`,
      confirmLabel: "Close them off",
      destructive: true,
    });
    if (!ok) return;
    await act("all", () => removeRelayOpening(all.id), "Couldn't close all machines off.");
  };

  if (!overview) {
    return loadError ? (
      <KitBanner tone="danger" data-testid="relay-load-error">
        {loadError}
      </KitBanner>
    ) : (
      <KitLoading label="Loading relay openings…" />
    );
  }

  const allOn = overview.allMachines !== null;
  return (
    <div className="flex flex-col gap-5" data-testid="admin-relay-pane">
      <StatusLine overview={overview} />
      {loadError ? <KitBanner tone="warn">{loadError}</KitBanner> : null}
      {actionError ? (
        <KitBanner tone="danger" onDismiss={() => setActionError(null)} data-testid="relay-action-error">
          {actionError}
        </KitBanner>
      ) : null}

      <KitSettingsGroup data-testid="relay-all">
        <KitSettingsRow
          label="All machines"
          description={
            allOn
              ? `Every machine's agents can reach every other machine's agents. Opened by ${overview.allMachines?.openedBy ?? "an admin no longer here"} · ${formatAdminDate(overview.allMachines?.openedAt)}`
              : "Off: each machine's agents reach only their own machine, its people, and what the openings below allow."
          }
          control={
            <KitSwitch
              checked={allOn}
              disabled={busy === "all"}
              onCheckedChange={(v) => void toggleAll(v)}
              aria-label="All machines"
              data-testid="relay-all-switch"
            />
          }
        />
        <ReachLimitRow
          limit={overview.reachLimit}
          busy={busy === "reach-limit"}
          onSave={(n) => act("reach-limit", () => setRelayReachLimit(n), "Couldn't change the limit.")}
        />
      </KitSettingsGroup>

      <KitSettingsGroup
        title="Openings"
        note={
          allOn
            ? "Kept as they are while all machines are open; they apply again if that's turned off."
            : "Each one works both ways. People reach agents only on machines they have access to; openings don't change that."
        }
        data-testid="relay-openings"
      >
        {overview.openings.length === 0 ? (
          <KitEmpty title="No openings" body="Every machine's agents are walled off from other machines." />
        ) : (
          overview.openings.map((o) => (
            <OpeningRow
              key={o.id}
              opening={o}
              allOn={allOn}
              busy={busy === `remove-${o.id}`}
              onRemove={() => void remove(o)}
            />
          ))
        )}
      </KitSettingsGroup>

      <AddOpening
        overview={overview}
        busy={busy === "add"}
        onAdd={(o) => act("add", () => addRelayOpening(o), "Couldn't add the opening.")}
      />

      <KitSettingsGroup title="The app's own machine" data-testid="relay-own-machine">
        <KitSettingsRow
          label={overview.takoyakiMachine ? overview.takoyakiMachine.name : "The machine running the app"}
          description="Agents on the machine that runs the app and its relay are outside isolation: that machine holds the relay's admin login. Treat it as admin territory."
        />
      </KitSettingsGroup>
    </div>
  );
}
