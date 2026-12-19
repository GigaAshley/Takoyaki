/**
 * Admin → Services: every backend service agents can use, and whether it's
 * working, then each machine's credential for calling them (Revoke cuts a
 * machine off until Issue new). A service opens one level deeper, where an admin:
 *   - picks its settings (e.g. speech to text's provider);
 *   - sets, replaces or removes its keys (never shown back);
 *   - switches it on or off per machine (a machine switched off loses the
 *     service's skill and has its requests refused);
 *   - sees its usage and recent errors over the last 30 days;
 *   - sets each person's key, for services that need one per person;
 *   - for services that act on people's own accounts: the provider app,
 *     and each person's level and connection (ServiceAccountSections);
 *   - for services with named connections (e.g. databases): each one, and
 *     which hosts may use it (ServiceConnectionsSection).
 * Backing routes: src/backend/agent-services/admin/routes.ts.
 */

import { useCallback, useEffect, useState } from "react";
import {
  getAgentService,
  issueMachineCredential,
  listAgentServices,
  revokeMachineCredential,
  removePersonKey,
  removeServiceKey,
  setPersonKey,
  setServiceKey,
  setServiceMachine,
  setServiceSetting,
  type KeyStoreInfo,
  type MachineCredential,
  type ServiceDetail,
  type ServiceState,
  type ServiceSummary,
} from "@/api/agent-services-admin-api";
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
import { AdminBack, adminErrorMessage, formatAdminDate, relativeAdminTime, useEscBack } from "./admin-ui";
import { ServiceKeyRow } from "./ServiceKeyRow";
import { CurrentModels } from "./AdminModelsPane";
import { ServiceAccountSections } from "./ServiceAccountSections";
import { ServiceConnectionsSection } from "./ServiceConnectionsSection";
import { getHoldingOutsideSends, setHoldingOutsideSends } from "@/api/outside-sends-api";

const STATE_CHIP: Record<ServiceState, { text: string; tone: "warn" | "ok" | "danger" }> = {
  not_set_up: { text: "Not set up", tone: "warn" },
  ready: { text: "Ready", tone: "ok" },
  failing: { text: "Failing", tone: "danger" },
};

function StateChip({ state, testId }: { state: ServiceState; testId?: string }) {
  const c = STATE_CHIP[state];
  return (
    <KitChip tone={c.tone} dot data-testid={testId}>
      {c.text}
    </KitChip>
  );
}

/** Error codes an admin reads, in words; anything else shows as the code. */
const CODE_WORDS: Record<string, string> = {
  not_enabled: "not switched on for that host",
  not_configured: "not set up",
  malformed: "a bad request",
  expired: "waited too long in the queue",
  queue_full: "too busy",
  internal: "an error in the server",
  provider_unavailable: "the provider was down or busy",
  provider_rejected: "the provider rejected the key",
  rate_limited: "the provider's rate limit",
  model_gone: "the provider no longer offers the model (change it under Models)",
  placement_error: "the call couldn't be placed",
  queue_error: "the call couldn't be connected",
  timeout: "took too long",
  account_unavailable: "the provider couldn't be reached, or refused the app",
  not_allowed: "the person isn't allowed",
  not_connected: "the person hasn't connected",
  needs_reconnect: "the person needs to reconnect",
};
const codeWords = (code: string | null) => (code ? (CODE_WORDS[code] ?? code) : "unknown");

/** The Admin → Models entry for a service's model, when it has one. */
function serviceModelSlot(s: ServiceDetail): string | null | undefined {
  if (s.name === "image-gen") return "image-service";
  if (s.name === "agent-phone") return "phone-speech";
  if (s.name === "stt") {
    const provider = s.settings.find((x) => x.name === "provider")?.value;
    return provider ? `stt-${provider}` : null;
  }
  return undefined;
}

export function AdminServicesPane({
  selected,
  onSelect,
  onOpenModel,
}: {
  selected: string | null;
  onSelect: (name: string | null) => void;
  /** Go to Admin → Models (on one model, or its list for null). Absent: no link. */
  onOpenModel?: (slot: string | null) => void;
}) {
  return selected ? (
    <AdminServiceView key={selected} name={selected} onBack={() => onSelect(null)} onOpenModel={onOpenModel} />
  ) : (
    <AdminServicesList onOpen={onSelect} />
  );
}

/**
 * The instance's one switch: while it's on, anything a service would send to
 * people outside the organisation waits until the person presses Send on it
 * in their conversation.
 */
function OutsideSendsSwitch() {
  const [holding, setHolding] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getHoldingOutsideSends()
      .then(setHolding)
      .catch((err) => setError(adminErrorMessage(err, "Couldn't read this setting.")));
  }, []);
  async function change(on: boolean) {
    setBusy(true);
    setError(null);
    try {
      setHolding(await setHoldingOutsideSends(on));
    } catch (err) {
      setError(adminErrorMessage(err, "Couldn't change this setting."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <KitSettingsGroup
      footer={error ?? "Levels still decide what each person's agents may do at all. Sends inside the organisation aren't affected."}
    >
      <KitSettingsRow
        label="Ask before sending outside the organisation"
        description="Emails, invitations and anything else a service would send to someone outside the organisation wait until the person presses Send on them in the agent's conversation."
        control={
          <KitSwitch
            checked={holding === true}
            disabled={holding === null || busy}
            aria-label="Ask before sending outside the organisation"
            onCheckedChange={(on) => void change(on)}
            data-testid="admin-outside-sends-switch"
          />
        }
      />
    </KitSettingsGroup>
  );
}

/** Where keys live, and whether that store can be used right now. */
function KeyStoreLine({ store }: { store: KeyStoreInfo }) {
  if (store.problem) {
    return (
      <KitBanner tone="danger" data-testid="admin-services-store">
        Keys can't be read or saved: {store.problem}
      </KitBanner>
    );
  }
  if (store.unreachableSince) {
    return (
      <KitBanner tone="warn" data-testid="admin-services-store">
        {store.label} hasn't answered since {formatAdminDate(store.unreachableSince)}. Services keep using the keys
        last read; this shows what was last read.
      </KitBanner>
    );
  }
  return (
    <p className="text-[13px] text-[var(--k-t3)]" data-testid="admin-services-store">
      Keys are kept in {store.label}.
    </p>
  );
}

function AdminServicesList({ onOpen }: { onOpen: (name: string) => void }) {
  const [data, setData] = useState<{
    keyStore: KeyStoreInfo;
    services: ServiceSummary[];
    machines: MachineCredential[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await listAgentServices());
      setError(null);
    } catch (err) {
      setError(adminErrorMessage(err, "Failed to load services."));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <KitBanner tone="danger" data-testid="admin-services-error">{error}</KitBanner>;
  if (!data) return <KitLoading label="Loading services…" />;
  if (data.services.length === 0) {
    return <KitEmpty title="No services" body="This instance offers no backend services to agents." />;
  }
  const now = Date.now();
  return (
    <div className="flex flex-col gap-5" data-testid="admin-services-list">
      <KeyStoreLine store={data.keyStore} />
      <OutsideSendsSwitch />
      <KitSettingsGroup
        footer="A service is off on every host until you switch it on. Keys are kept encrypted and can never be read back."
      >
        {data.services.map((s) => (
          <KitSettingsRow
            key={s.name}
            label={s.title}
            description={
              s.state === "not_set_up"
                ? `Needs ${s.missing.join(", ")}`
                : s.keyProblem
                ? s.keyProblem
                : s.failingConnections.length > 0
                ? `Failing: ${s.failingConnections.join(", ")}`
                : `On for ${s.machinesOn} of ${s.machinesTotal} host${s.machinesTotal === 1 ? "" : "s"}${
                    s.lastUsedAt ? ` · last used ${relativeAdminTime(s.lastUsedAt, now)}` : ""
                  }`
            }
            control={<StateChip state={s.state} testId={`admin-service-state-${s.name}`} />}
            onClick={() => onOpen(s.name)}
            data-testid={`admin-service-row-${s.name}`}
          />
        ))}
      </KitSettingsGroup>
      <MachineCredentials machines={data.machines} onChanged={load} />
    </div>
  );
}

/** Each machine's credential for calling services: replaced daily, revocable. */
function MachineCredentials({ machines, onChanged }: { machines: MachineCredential[]; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = Date.now();

  const change = async (m: MachineCredential, what: "revoke" | "issue") => {
    if (what === "revoke") {
      const ok = await kitConfirm({
        title: `Revoke ${m.name}'s access to services?`,
        body: "Its agents can't use any service until you issue it a new credential.",
        confirmLabel: "Revoke",
        destructive: true,
      });
      if (!ok) return;
    }
    setBusy(m.machineId);
    setError(null);
    try {
      await (what === "revoke" ? revokeMachineCredential(m.machineId) : issueMachineCredential(m.machineId));
    } catch (err) {
      setError(adminErrorMessage(err, what === "revoke" ? "Failed to revoke the host." : "Failed to issue a new credential."));
    }
    setBusy(null);
    await onChanged();
  };

  const describe = (m: MachineCredential) => {
    if (m.state === "revoked") {
      const when = m.revokedAt ? relativeAdminTime(m.revokedAt, now) : "";
      return `Revoked${when ? ` ${when}` : ""}${m.revokedBy ? ` by ${m.revokedBy}` : ""}`;
    }
    if (m.state === "pending") return "Getting its credential";
    return `Active${m.issuedAt ? ` · replaced ${relativeAdminTime(m.issuedAt, now)}` : ""}`;
  };

  return (
    <KitSettingsGroup
      title="Hosts"
      footer="Each host holds its own credential for calling services, replaced every day. Revoking one cuts its agents off from every service until you issue it a new one."
      data-testid="admin-service-credentials"
    >
      {error && <KitBanner tone="danger">{error}</KitBanner>}
      {machines.length === 0 ? (
        <KitSettingsRow label="No hosts run agents yet" />
      ) : (
        machines.map((m) => (
          <KitSettingsRow
            key={m.machineId}
            label={m.name}
            description={describe(m)}
            data-testid={`admin-service-credential-${m.machineId}`}
            control={
              m.state === "revoked" ? (
                <KitButton
                  size="sm"
                  variant="primary"
                  disabled={busy !== null}
                  onClick={() => void change(m, "issue")}
                  data-testid={`admin-service-credential-issue-${m.machineId}`}
                >
                  Issue new
                </KitButton>
              ) : m.state === "active" ? (
                <KitButton
                  size="sm"
                  variant="danger-quiet"
                  disabled={busy !== null}
                  onClick={() => void change(m, "revoke")}
                  data-testid={`admin-service-credential-revoke-${m.machineId}`}
                >
                  Revoke
                </KitButton>
              ) : undefined
            }
          />
        ))
      )}
    </KitSettingsGroup>
  );
}

function AdminServiceView({
  name,
  onBack,
  onOpenModel,
}: {
  name: string;
  onBack: () => void;
  onOpenModel?: (slot: string | null) => void;
}) {
  const [data, setData] = useState<{ keyStore: KeyStoreInfo; service: ServiceDetail } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  useEscBack(true, onBack);

  const load = useCallback(async () => {
    try {
      setData(await getAgentService(name));
      setError(null);
    } catch (err) {
      setError(adminErrorMessage(err, "Failed to load the service."));
    }
  }, [name]);
  useEffect(() => {
    void load();
  }, [load]);

  /** Run a change, then reload; a failure shows above the page. */
  const act = async (fn: () => Promise<void>, what: string) => {
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(adminErrorMessage(err, `Failed to ${what}.`));
    }
    await load();
  };

  const back = <AdminBack label="Services" onBack={onBack} testId="admin-service-back" />;
  if (error) {
    return (
      <div className="flex flex-col gap-3">
        {back}
        <KitBanner tone="danger">{error}</KitBanner>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex flex-col gap-3">
        {back}
        <KitLoading label="Loading…" />
      </div>
    );
  }

  const { service: s, keyStore } = data;
  const now = Date.now();
  // Keys this setup uses, plus any others still set (so they can be removed).
  const keys = s.keys.filter((k) => k.needed || k.isSet);
  const modelSlot = serviceModelSlot(s);

  return (
    <div className="flex flex-col gap-5" data-testid={`admin-service-view-${s.name}`}>
      <div className="flex flex-col gap-1.5">
        {back}
        <div className="flex items-center gap-2.5 flex-wrap">
          <h2 className="text-[20px] font-semibold text-[var(--k-t1)]">{s.title}</h2>
          <StateChip state={s.state} testId="admin-service-state" />
        </div>
        <p className="text-[13.5px] text-[var(--k-t2)]">{s.description}</p>
        {s.state === "not_set_up" && (
          <p className="text-[13px] text-[var(--k-warn)]">Needs {s.missing.join(", ")} before agents can use it.</p>
        )}
        {s.keyProblem && (
          <p className="text-[13px] text-[var(--k-danger-text)]" data-testid="admin-service-key-problem">
            {s.keyProblem}
          </p>
        )}
        {s.failingConnections.length > 0 && (
          <p className="text-[13px] text-[var(--k-danger-text)]" data-testid="admin-service-failing-connections">
            Failing: {s.failingConnections.join(", ")}. Each clears with its next request that works.
          </p>
        )}
        {s.state === "failing" && !s.keyProblem && s.lastFault && s.failingConnections.length === 0 && (
          <p className="text-[13px] text-[var(--k-danger-text)]" data-testid="admin-service-fault">
            Last failed {relativeAdminTime(s.lastFault.at, now)}: {codeWords(s.lastFault.code)}. It clears with the next
            request that works.
          </p>
        )}
      </div>

      {actionError && <KitBanner tone="danger">{actionError}</KitBanner>}
      <KeyStoreLine store={keyStore} />

      {s.settings.length > 0 && (
        <KitSettingsGroup title="Settings" data-testid="admin-service-settings">
          {s.settings.map((setting) => (
            <KitSettingsRow
              key={setting.name}
              label={setting.label}
              description={setting.description}
              control={
                setting.text ? (
                  <TextSettingControl
                    key={setting.value}
                    name={setting.name}
                    label={setting.label}
                    value={setting.value}
                    placeholder={setting.text.placeholder}
                    onSave={(value) => act(() => setServiceSetting(s.name, setting.name, value), "save the setting")}
                  />
                ) : (
                <KitSelect
                  size="sm"
                  aria-label={setting.label}
                  data-testid={`admin-service-setting-${setting.name}`}
                  value={setting.value}
                  onChange={(e) =>
                    void act(() => setServiceSetting(s.name, setting.name, e.target.value), "save the setting")
                  }
                >
                  {!setting.value && <option value="">Choose…</option>}
                  {setting.options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </KitSelect>
                )
              }
            />
          ))}
        </KitSettingsGroup>
      )}

      {modelSlot !== undefined && onOpenModel && (
        <CurrentModels
          pick={(r) => (modelSlot === null ? r.group === "speech-to-text" && r.inUse : r.id === modelSlot)}
          onOpen={onOpenModel}
          testId="admin-service-model"
        />
      )}

      {keys.length > 0 && (
        <KitSettingsGroup title="Keys" footer="Saved keys can't be viewed, only replaced or removed." data-testid="admin-service-keys">
          <div className="flex flex-col px-3.5">
            {keys.map((k) => (
              <ServiceKeyRow
                key={k.name}
                id={`${s.name}-${k.name}`}
                label={k.label}
                description={k.description}
                isSet={k.isSet}
                updatedAt={k.updatedAt}
                chip={k.needed ? undefined : { text: "Not used with these settings", tone: "neutral" }}
                removeBody={`${s.title} stops working until a new one is saved.`}
                onSave={async (value) => {
                  await setServiceKey(s.name, k.name, value);
                  await load();
                }}
                onClear={async () => {
                  await removeServiceKey(s.name, k.name);
                  await load();
                }}
              />
            ))}
          </div>
        </KitSettingsGroup>
      )}

      {s.connections && (
        <ServiceConnectionsSection service={s.name} connections={s.connections} machines={s.machines} codeWords={codeWords} act={act} />
      )}

      {s.account && (
        <ServiceAccountSections service={s.name} serviceTitle={s.title} account={s.account} act={act} reload={load} />
      )}

      <KitSettingsGroup
        title="Hosts"
        footer="Switched on: the host's agents get the service's skill within a minute. Switched off: the skill is removed and requests are refused."
        data-testid="admin-service-machines"
      >
        {s.machines.length === 0 ? (
          <KitSettingsRow label="No hosts run agents yet" />
        ) : (
          s.machines.map((m) => (
            <KitSettingsRow
              key={m.machineId}
              label={m.name}
              control={
                <KitSwitch
                  checked={m.enabled}
                  aria-label={`${s.title} on ${m.name}`}
                  data-testid={`admin-service-machine-${m.machineId}`}
                  onCheckedChange={(on) =>
                    void act(() => setServiceMachine(s.name, m.machineId, on), "switch the host")
                  }
                />
              }
            />
          ))
        )}
      </KitSettingsGroup>

      <KitSettingsGroup
        title="Recent activity"
        note={
          s.usage.requests === 0
            ? "No requests in the last 30 days."
            : `${s.usage.requests} request${s.usage.requests === 1 ? "" : "s"} in the last 30 days, ${s.usage.failed} failed.`
        }
        data-testid="admin-service-usage"
      >
        {s.usage.byMachine.map((m) => (
          <KitSettingsRow
            key={m.machineId}
            label={m.name}
            description={`Last ${relativeAdminTime(m.lastAt, now)}`}
            value={`${m.requests}${m.failed ? ` · ${m.failed} failed` : ""}`}
          />
        ))}
        {s.usage.approvals && s.usage.approvals.held > 0 && (
          <KitSettingsRow
            label="Waited for approval"
            description="Sends to people outside the organisation that waited for the person to press Send"
            value={`${s.usage.approvals.held} · ${s.usage.approvals.sent} sent · ${s.usage.approvals.notSent} not sent`}
            data-testid="admin-service-approvals"
          />
        )}
        {s.usage.recentErrors.length > 0 && (
          <div className="flex flex-col gap-1 px-3.5 py-2.5 border-t border-[var(--k-hair)]" data-testid="admin-service-errors">
            <span className="text-[12.5px] font-[550] text-[var(--k-t2)]">Recent errors</span>
            {s.usage.recentErrors.map((e, i) => (
              <span key={i} className="text-[12.5px] text-[var(--k-t3)]">
                {relativeAdminTime(e.at, now)} · {e.name} · {codeWords(e.code)}
              </span>
            ))}
          </div>
        )}
      </KitSettingsGroup>

      {s.personKeys && (
        <KitSettingsGroup
          title="People's keys"
          footer="Each person's agents use their own key. Only admins can set them, and people never see them."
          data-testid="admin-service-people"
        >
          <div className="flex flex-col px-3.5">
            {s.personKeys.people.flatMap((p) =>
              s.personKeys!.keys.map((k) => (
                <ServiceKeyRow
                  key={`${p.userId}-${k.name}`}
                  id={`${s.name}-${p.userId}-${k.name}`}
                  label={`${p.username} · ${k.label}`}
                  description={k.description}
                  isSet={p.set[k.name] !== null}
                  updatedAt={p.set[k.name]}
                  unsetNote={k.hasFallback ? "the default key is used" : undefined}
                  removeBody={`${p.username}'s agents will no longer be able to use it.`}
                  onSave={async (value) => {
                    await setPersonKey(s.name, p.userId, k.name, value);
                    await load();
                  }}
                  onClear={async () => {
                    await removePersonKey(s.name, p.userId, k.name);
                    await load();
                  }}
                />
              )),
            )}
          </div>
        </KitSettingsGroup>
      )}
    </div>
  );
}

/** A setting the admin types (e.g. a list of domains): Save appears once it's changed. */
function TextSettingControl({
  name,
  label,
  value,
  placeholder,
  onSave,
}: {
  name: string;
  label: string;
  value: string;
  placeholder: string | null;
  onSave(value: string): Promise<void>;
}) {
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="flex gap-2 items-center"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        void onSave(draft.trim()).finally(() => setBusy(false));
      }}
    >
      <KitInput
        size="sm"
        aria-label={label}
        data-testid={`admin-service-setting-${name}`}
        value={draft}
        disabled={busy}
        spellCheck={false}
        placeholder={placeholder ?? undefined}
        onChange={(e) => setDraft(e.target.value)}
        className="min-w-[200px] w-auto"
      />
      {draft.trim() !== value && (
        <KitButton size="sm" variant="primary" type="submit" disabled={busy} data-testid={`admin-service-setting-${name}-save`}>
          Save
        </KitButton>
      )}
    </form>
  );
}
