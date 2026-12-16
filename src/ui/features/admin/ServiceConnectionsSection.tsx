/**
 * ServiceConnectionsSection — a service's named connections in Admin →
 * Services (e.g. postgres-query's databases): each one's name, note for
 * agents and state; add, edit (rename, note, replace the connection) and
 * remove; and, per host the service is on for, which ones it may use.
 *
 * The connection itself is write-only like every key: the page never has it.
 */

import { useState } from "react";
import {
  addServiceConnection,
  removeServiceConnection,
  setServiceConnectionMachine,
  updateServiceConnection,
  type ServiceConnection,
  type ServiceConnections,
  type ServiceMachine,
} from "@/api/agent-services-admin-api";
import {
  KitBanner,
  KitButton,
  KitCheckbox,
  KitChip,
  KitField,
  KitInput,
  KitSettingsGroup,
  KitSettingsRow,
  kitConfirm,
} from "@/components/kit";
import { adminErrorMessage, relativeAdminTime } from "./admin-ui";

const STATE: Record<ServiceConnection["state"], { text: string; tone: "ok" | "danger" | "neutral" }> = {
  working: { text: "Working", tone: "ok" },
  failing: { text: "Failing", tone: "danger" },
  unused: { text: "Not used yet", tone: "neutral" },
};

export function ServiceConnectionsSection({
  service,
  connections,
  machines,
  codeWords,
  act,
}: {
  service: string;
  connections: ServiceConnections;
  machines: ServiceMachine[];
  codeWords: (code: string | null) => string;
  /** Run a change, then reload the page; failures show above it. */
  act: (fn: () => Promise<void>, what: string) => Promise<void>;
}) {
  const { noun, items } = connections;
  const [editing, setEditing] = useState<number | null>(null);
  const machineName = new Map(machines.map((m) => [m.machineId, m.name]));
  const hostsOn = machines.filter((m) => m.enabled);
  const now = Date.now();

  const remove = async (c: ServiceConnection) => {
    const n = c.machineIds.length;
    const ok = await kitConfirm({
      title: `Remove ${c.name}?`,
      body: `${n === 0 ? "No host uses it." : `${n} host${n === 1 ? " uses" : "s use"} it, and will lose it at once.`} Its ${connections.valueLabel.toLowerCase()} is deleted; adding it back means entering it again.`,
      confirmLabel: "Remove",
      destructive: true,
    });
    if (ok) await act(() => removeServiceConnection(service, c.id), `remove the ${noun}`);
  };

  return (
    <>
      <KitSettingsGroup
        title={connections.label}
        note={connections.description}
        footer={`Saved ${connections.valueLabel.toLowerCase()}s can't be viewed, only replaced. Agents see each ${noun}'s name and note, never its ${connections.valueLabel.toLowerCase()}.`}
        data-testid="admin-service-connections"
      >
        {items.length === 0 && <KitSettingsRow label={`No ${noun}s yet`} description={`Add one below; agents can't use the service until there is one.`} />}
        {items.map((c) =>
          editing === c.id ? (
            <ConnectionForm
              key={c.id}
              connections={connections}
              initial={c}
              onCancel={() => setEditing(null)}
              onSave={async (v) => {
                await updateServiceConnection(service, c.id, {
                  ...(v.name !== c.name ? { name: v.name } : {}),
                  ...(v.note !== (c.note ?? "") ? { note: v.note } : {}),
                  ...(v.value ? { value: v.value } : {}),
                });
                setEditing(null);
              }}
              act={act}
            />
          ) : (
            <KitSettingsRow
              key={c.id}
              label={c.name}
              stacked
              description={[
                c.note ?? "No note for agents",
                c.isSet === false ? `No ${connections.valueLabel.toLowerCase()} saved` : null,
                c.machineIds.length === 0
                  ? "No host may use it"
                  : `Hosts: ${c.machineIds.map((id) => machineName.get(id) ?? "a removed host").join(", ")}`,
                c.state === "failing" && c.lastFault
                  ? `Last failed ${relativeAdminTime(c.lastFault.at, now)}: ${codeWords(c.lastFault.code)}`
                  : c.lastUsedAt
                  ? `Last used ${relativeAdminTime(c.lastUsedAt, now)}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              data-testid={`admin-service-connection-${c.name}`}
              control={
                <div className="flex items-center gap-2">
                  <KitChip tone={STATE[c.state].tone} dot data-testid={`admin-service-connection-${c.name}-state`}>
                    {STATE[c.state].text}
                  </KitChip>
                  <KitButton size="sm" onClick={() => setEditing(c.id)} data-testid={`admin-service-connection-${c.name}-edit`}>
                    Edit
                  </KitButton>
                  <KitButton size="sm" variant="danger-quiet" onClick={() => void remove(c)} data-testid={`admin-service-connection-${c.name}-remove`}>
                    Remove
                  </KitButton>
                </div>
              }
            />
          ),
        )}
        {editing === null && (
          <ConnectionForm
            connections={connections}
            initial={null}
            onSave={(v) => addServiceConnection(service, v)}
            act={act}
          />
        )}
      </KitSettingsGroup>

      {items.length > 0 && (
        <KitSettingsGroup
          title={`${connections.label} each host may use`}
          footer={`A host's agents can only reach the ${noun}s ticked for it. A host switched off loses its ticks; switched on, it starts with none, unless there's only one ${noun}.`}
          data-testid="admin-service-connection-hosts"
        >
          {hostsOn.length === 0 ? (
            <KitSettingsRow label="The service isn't switched on for any host yet" />
          ) : (
            hostsOn.map((m) => (
              <KitSettingsRow
                key={m.machineId}
                label={m.name}
                control={
                  <div className="flex flex-wrap items-center gap-3">
                    {items.map((c) => (
                      <label key={c.id} className="flex items-center gap-1.5 text-[13px] text-[var(--k-t1)]">
                        <KitCheckbox
                          checked={c.machineIds.includes(m.machineId)}
                          aria-label={`${c.name} on ${m.name}`}
                          data-testid={`admin-service-connection-${c.name}-on-${m.machineId}`}
                          onCheckedChange={(on) =>
                            void act(() => setServiceConnectionMachine(service, c.id, m.machineId, on), "change the host")
                          }
                        />
                        {c.name}
                      </label>
                    ))}
                  </div>
                }
              />
            ))
          )}
        </KitSettingsGroup>
      )}
    </>
  );
}

/** Add a new one (initial null), or edit one: the connection itself is only ever typed, never shown. */
function ConnectionForm({
  connections,
  initial,
  onSave,
  onCancel,
  act,
}: {
  connections: ServiceConnections;
  initial: ServiceConnection | null;
  onSave: (v: { name: string; note: string; value: string }) => Promise<void>;
  onCancel?: () => void;
  act: (fn: () => Promise<void>, what: string) => Promise<void>;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [note, setNote] = useState(initial?.note ?? "");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { noun, valueLabel } = connections;
  const adding = initial === null;
  const testId = adding ? "admin-service-connection-add" : `admin-service-connection-${initial.name}-form`;
  const ready = name.trim() !== "" && (!adding || value.trim() !== "");

  return (
    <form
      className="flex flex-col gap-2.5 px-3.5 py-3 border-t border-[var(--k-hair)]"
      data-testid={testId}
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        setBusy(true);
        setError(null);
        // A refusal (a clashing name, a bad one) stays in the form to fix.
        void onSave({ name: name.trim(), note: note.trim(), value: value.trim() })
          .then(() => {
            setName(adding ? "" : name.trim());
            setNote(adding ? "" : note.trim());
            setValue("");
            return act(async () => {}, "reload");
          })
          .catch((err) => setError(adminErrorMessage(err, `Failed to save the ${noun}.`)))
          .finally(() => setBusy(false));
      }}
    >
      <span className="text-[13px] font-[550] text-[var(--k-t1)]">{adding ? `Add a ${noun}` : `Edit ${initial.name}`}</span>
      {error && <KitBanner tone="danger">{error}</KitBanner>}
      <KitField label="Name" help="What agents call it, e.g. P328. Letters, numbers and dashes.">
        <KitInput size="sm" value={name} disabled={busy} spellCheck={false} onChange={(e) => setName(e.target.value)} data-testid={`${testId}-name`} />
      </KitField>
      <KitField label="Note for agents" help="Optional: what it is, e.g. production, the live data.">
        <KitInput size="sm" value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} data-testid={`${testId}-note`} />
      </KitField>
      <KitField label={valueLabel} help={adding ? connections.valueDescription : `Leave empty to keep the saved one. ${connections.valueDescription}`}>
        <KitInput
          size="sm"
          type="password"
          autoComplete="off"
          value={value}
          disabled={busy}
          spellCheck={false}
          onChange={(e) => setValue(e.target.value)}
          data-testid={`${testId}-value`}
        />
      </KitField>
      <div className="flex gap-2">
        <KitButton size="sm" variant="primary" type="submit" disabled={busy || !ready} data-testid={`${testId}-save`}>
          {adding ? "Add" : "Save"}
        </KitButton>
        {onCancel && (
          <KitButton size="sm" type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </KitButton>
        )}
      </div>
    </form>
  );
}
