/**
 * Admin → Models: every outside AI model the app uses, grouped by what it's
 * for, and what each is set to. A model opens one level deeper, where an
 * admin picks a replacement from the provider's current list (or types a
 * name), optionally tries it with one tiny real request, and saves — it
 * applies at once. "Back to default" follows the app's default again,
 * including future updates to it.
 * Backing routes: src/backend/models/routes.ts.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  getAdminModelOptions,
  listAdminModels,
  resetAdminModel,
  setAdminModel,
  tryAdminModel,
  type AdminModelOptions,
  type AdminModelRow,
  type AdminModelTry,
} from "@/api/admin-models-api";
import {
  KitBanner,
  KitButton,
  KitChip,
  KitField,
  KitInput,
  KitList,
  KitListRow,
  KitLoading,
  KitSearch,
  KitSettingsGroup,
  KitSettingsRow,
} from "@/components/kit";
import { AdminBack, adminErrorMessage, relativeAdminTime, useEscBack } from "./admin-ui";

const SOURCE_WORDS: Record<AdminModelRow["source"], string> = {
  admin: "chosen by an admin",
  server: "from the server's settings",
  default: "default",
};

/** Long lists stop here until a search narrows them. */
const LIST_LIMIT = 200;

export function AdminModelsPane({
  selected,
  onSelect,
}: {
  selected: string | null;
  onSelect: (slot: string | null) => void;
}) {
  return selected ? (
    <AdminModelView key={selected} slot={selected} onBack={() => onSelect(null)} />
  ) : (
    <AdminModelsList onOpen={onSelect} />
  );
}

function AdminModelsList({ onOpen }: { onOpen: (slot: string) => void }) {
  const [rows, setRows] = useState<AdminModelRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listAdminModels()
      .then((r) => {
        setRows(r);
        setError(null);
      })
      .catch((err) => setError(adminErrorMessage(err, "Failed to load models.")));
  }, []);

  if (error) return <KitBanner tone="danger" data-testid="admin-models-error">{error}</KitBanner>;
  if (!rows) return <KitLoading label="Loading models…" />;

  const groups: Array<{ key: string; label: string; rows: AdminModelRow[] }> = [];
  for (const r of rows) {
    const g = groups.find((x) => x.key === r.group);
    if (g) g.rows.push(r);
    else groups.push({ key: r.group, label: r.groupLabel, rows: [r] });
  }

  return (
    <div className="flex flex-col gap-5" data-testid="admin-models-list">
      {groups.map((g, i) => (
        <KitSettingsGroup
          key={g.key}
          title={g.label}
          footer={
            i === groups.length - 1
              ? "A model nobody has changed follows the app's default, so it moves along when an update changes it."
              : undefined
          }
          data-testid={`admin-models-group-${g.key}`}
        >
          {g.rows.map((r) => (
            <KitSettingsRow
              key={r.id}
              label={r.label}
              description={`${r.providerLabel} · ${r.model} · ${SOURCE_WORDS[r.source]}`}
              control={r.inUse ? undefined : <KitChip data-testid={`admin-model-unused-${r.id}`}>Not in use here</KitChip>}
              onClick={() => onOpen(r.id)}
              data-testid={`admin-model-row-${r.id}`}
            />
          ))}
        </KitSettingsGroup>
      ))}
    </div>
  );
}

function TryResult({ result }: { result: AdminModelTry }) {
  if (result.ok === true) {
    return (
      <KitBanner tone="ok" data-testid="admin-model-try-result">
        It works. {result.detail}
      </KitBanner>
    );
  }
  return failedTry(result);
}

function failedTry(result: Extract<AdminModelTry, { ok: false }>) {
  return (
    <KitBanner tone={result.gone ? "danger" : "warn"} data-testid="admin-model-try-result">
      {result.gone ? "The provider doesn't offer this model. " : "The provider answered with an error. "}
      {result.message}
    </KitBanner>
  );
}

function AdminModelView({ slot, onBack }: { slot: string; onBack: () => void }) {
  const [row, setRow] = useState<AdminModelRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<AdminModelOptions | null>(null);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<"save" | "reset" | "try" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [tried, setTried] = useState<{ model: string; result: AdminModelTry } | null>(null);
  useEscBack(true, onBack);

  useEffect(() => {
    listAdminModels()
      .then((rows) => {
        const r = rows.find((x) => x.id === slot) ?? null;
        if (!r) {
          setError("This model isn't on the list any more.");
          return;
        }
        setRow(r);
        setDraft(r.model);
      })
      .catch((err) => setError(adminErrorMessage(err, "Failed to load the model.")));
    getAdminModelOptions(slot)
      .then(setOptions)
      .catch((err) => setOptions({ ok: false, message: adminErrorMessage(err, "The list couldn't be read."), models: [] }));
  }, [slot]);

  const shown = useMemo(() => {
    const all = options?.models ?? [];
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = words.length ? all.filter((m) => words.every((w) => m.toLowerCase().includes(w))) : all;
    return { hits: hits.slice(0, LIST_LIMIT), more: Math.max(0, hits.length - LIST_LIMIT) };
  }, [options, query]);

  const run = useCallback(
    async (what: "save" | "reset" | "try") => {
      if (!row) return;
      const model = draft.trim();
      setBusy(what);
      setActionError(null);
      setSaved(null);
      try {
        if (what === "try") {
          setTried({ model, result: await tryAdminModel(row.id, model) });
        } else {
          const next = what === "save" ? await setAdminModel(row.id, model) : await resetAdminModel(row.id);
          setRow(next);
          setDraft(next.model);
          setSaved(what === "save" ? `Saved. ${next.label} now uses ${next.model}.` : `Back to the default: ${next.model}.`);
        }
      } catch (err) {
        setActionError(adminErrorMessage(err, what === "try" ? "Couldn't try the model." : "Couldn't save."));
      }
      setBusy(null);
    },
    [row, draft],
  );

  const back = <AdminBack label="Models" onBack={onBack} testId="admin-model-back" />;
  if (error) {
    return (
      <div className="flex flex-col gap-3">
        {back}
        <KitBanner tone="danger">{error}</KitBanner>
      </div>
    );
  }
  if (!row) {
    return (
      <div className="flex flex-col gap-3">
        {back}
        <KitLoading label="Loading…" />
      </div>
    );
  }

  const model = draft.trim();
  const now = Date.now();
  const tryResult = tried && tried.model === model ? tried.result : null;

  return (
    <div className="flex flex-col gap-5" data-testid={`admin-model-view-${row.id}`}>
      <div className="flex flex-col gap-1.5">
        {back}
        <div className="flex items-center gap-2.5 flex-wrap">
          <h2 className="text-[20px] font-semibold text-[var(--k-t1)]">{row.label}</h2>
          {!row.inUse && <KitChip>Not in use here</KitChip>}
        </div>
        <p className="text-[13.5px] text-[var(--k-t2)]" data-testid="admin-model-current">
          {row.providerLabel} · uses <span className="font-mono">{row.model}</span> ({SOURCE_WORDS[row.source]}
          {row.source === "admin" && row.changedAt ? `, ${relativeAdminTime(row.changedAt, now)}` : ""})
        </p>
        {row.source !== "default" && (
          <p className="text-[13px] text-[var(--k-t3)]">
            The default is <span className="font-mono">{row.defaultModel}</span>.
          </p>
        )}
      </div>

      <KitSettingsGroup
        title={options?.ok && !options.live ? "Choices" : `Models ${row.providerLabel} offers now`}
        data-testid="admin-model-options"
      >
        {!options ? (
          <KitLoading label="Asking the provider…" lines={2} />
        ) : options.ok === false ? (
          <KitBanner tone="warn" data-testid="admin-model-options-error">
            {options.message} You can still type a name below.
          </KitBanner>
        ) : (
          <div className="flex flex-col gap-2 p-2">
            {options.models.length > 8 && (
              <KitSearch
                value={query}
                onValueChange={setQuery}
                placeholder="Search models"
                clearable
                data-testid="admin-model-search"
              />
            )}
            <KitList className="max-h-[320px] overflow-y-auto" data-testid="admin-model-list">
              {shown.hits.map((m) => (
                <KitListRow
                  key={m}
                  title={<span className="font-mono text-[13px]">{m}</span>}
                  selected={m === model}
                  trailing={m === row.model ? <KitChip tone="accent">In use</KitChip> : undefined}
                  onActivate={() => setDraft(m)}
                  data-testid={`admin-model-option-${m}`}
                />
              ))}
            </KitList>
            {shown.hits.length === 0 && <p className="px-2 text-[13px] text-[var(--k-t3)]">No models match.</p>}
            {shown.more > 0 && (
              <p className="px-2 text-[13px] text-[var(--k-t3)]">{shown.more} more — search to narrow the list.</p>
            )}
          </div>
        )}
      </KitSettingsGroup>

      <KitField label="Model" help="Pick one above, or type the provider's name for it." htmlFor="admin-model-name">
        <KitInput
          id="admin-model-name"
          mono
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          data-testid="admin-model-input"
        />
      </KitField>

      {tryResult && <TryResult result={tryResult} />}
      {actionError && <KitBanner tone="danger">{actionError}</KitBanner>}
      {saved && (
        <KitBanner tone="ok" data-testid="admin-model-saved">
          {saved}
        </KitBanner>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <KitButton
          variant="primary"
          busy={busy === "save"}
          disabled={busy !== null || !model || (model === row.model && row.source === "admin")}
          onClick={() => void run("save")}
          data-testid="admin-model-save"
        >
          Save
        </KitButton>
        <KitButton
          variant="secondary"
          busy={busy === "try"}
          disabled={busy !== null || !model || row.tryUnavailable !== null}
          title={row.tryUnavailable ?? "Makes one tiny real request with this model (costs at most a cent or two)."}
          onClick={() => void run("try")}
          data-testid="admin-model-try"
        >
          Try
        </KitButton>
        {row.source === "admin" && (
          <KitButton
            variant="plain"
            busy={busy === "reset"}
            disabled={busy !== null}
            onClick={() => void run("reset")}
            data-testid="admin-model-reset"
          >
            Back to default
          </KitButton>
        )}
      </div>
      {row.tryUnavailable && <p className="text-[13px] text-[var(--k-t3)]">Try isn't available: {row.tryUnavailable}</p>}
    </div>
  );
}

/**
 * What model a feature is on right now, with a way to Admin → Models — for
 * the Services and System pages. `pick` chooses the rows shown.
 */
export function CurrentModels({
  pick,
  onOpen,
  title = "Model",
  testId,
}: {
  pick: (row: AdminModelRow) => boolean;
  onOpen: (slot: string | null) => void;
  title?: string;
  testId?: string;
}) {
  const [rows, setRows] = useState<AdminModelRow[] | null>(null);
  useEffect(() => {
    listAdminModels()
      .then(setRows)
      .catch(() => setRows([]));
  }, []);
  const shown = (rows ?? []).filter(pick);
  return (
    <KitSettingsGroup
      title={title}
      footer="Changed under Models, when the provider retires one."
      data-testid={testId}
    >
      {rows === null ? (
        <KitSettingsRow label="Loading…" />
      ) : shown.length === 0 ? (
        <KitSettingsRow
          label="Models"
          control={
            <KitButton size="sm" variant="secondary" onClick={() => onOpen(null)} data-testid={`${testId}-open`}>
              Open Models
            </KitButton>
          }
        />
      ) : (
        shown.map((r) => (
          <KitSettingsRow
            key={r.id}
            label={r.label}
            description={`${r.providerLabel} · ${r.model} · ${SOURCE_WORDS[r.source]}`}
            onClick={() => onOpen(r.id)}
            data-testid={`${testId}-${r.id}`}
          />
        ))
      )}
    </KitSettingsGroup>
  );
}
