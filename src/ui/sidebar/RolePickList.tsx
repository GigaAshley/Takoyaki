// RolePickList — the new-conversation dialog's roles, as a list in the
// dialog itself (apple-ux shape-creation-and-search-dialogs) instead of a
// drop-down.
//
// One group per machine (titled only when there are several), each starting
// with "No roles", then that machine's roles: picture, name, the role's
// one-line description, a check when picked. Several roles can be picked;
// what picking means (No roles is exclusive, a role from another machine
// moves the agent there) is the caller's — this only reports the next list
// of picked values. A search box appears once there are more than eight
// roles; "New role…" sits at the bottom. Rows are toggle buttons
// (aria-pressed) so the picked state reaches screen readers too.
//
// Machines first (`machinesFirst`, with several machines): the list opens on
// one row per machine — its name and how many roles it has, what's picked
// there, or that it's loading / can't be reached — and tapping one shows that
// machine's roles as above, with "‹ Machines" back. Search always spans every
// machine, grouped as before; clearing it returns to the view it left.

import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronLeft, CircleDashed, Plus } from "lucide-react";
import {
  KitAvatar,
  KitEmpty,
  KitLoading,
  KitSearch,
  KitSettingsGroup,
  KitSettingsRow,
} from "@/components/kit";

export interface RolePickItem {
  value: string;
  label: string;
  /** Shown after the label (e.g. "· shared"); not part of the role's name. */
  tag?: string;
  description?: string;
  avatarSrc?: string | null;
  /** The "No roles" entry of its machine. */
  noRoles?: boolean;
  /** The role's colour — a picked row is tinted with it (pane variant). */
  hue?: number;
}

export interface RolePickGroup {
  key: string;
  /** Shown only when there is more than one group. */
  title: string;
  items: RolePickItem[];
  /** Machines first: the machine's roles haven't arrived / it can't be reached. */
  status?: "loading" | "unreachable";
  /** Unreachable: names of what's still picked there (its roles aren't listed to read them from). */
  pickedNames?: string[];
}

/** More roles than this and the list gets a search box. */
const SEARCH_FROM = 8;

export function RolePickList({
  groups,
  value,
  onChange,
  onNewRole,
  loading,
  disabled,
  variant = "dialog",
  machinesFirst = false,
  arrivalKey = null,
  arrivalReady = true,
}: {
  groups: RolePickGroup[];
  value: string[];
  onChange: (next: string[]) => void;
  /** Called with the machine being shown when there is one (machines first). */
  onNewRole?: (groupKey?: string) => void;
  /**
   * Some machine's roles are still arriving. The groups that are there still
   * show (each machine's "No roles" is always pickable); a "Loading roles…"
   * line sits under them until every machine has answered. (Machines first:
   * each machine's row says so instead, and the line shows inside one that's
   * still loading.)
   */
  loading?: boolean;
  disabled?: boolean;
  /**
   * "pane": the list sits in a new-conversation pane's message area — the
   * pane scrolls (no inner scroll box), the search box is always there, and a
   * picked role is tinted with its own colour.
   */
  variant?: "dialog" | "pane";
  /** With several groups, open on a list of the groups (machines) first. */
  machinesFirst?: boolean;
  /** Machines first: the machine to open straight away when the list first shows (a pick made before arriving). */
  arrivalKey?: string | null;
  /** Machines first: the picks made before arriving are in; where to open isn't decided until then. */
  arrivalReady?: boolean;
}): JSX.Element {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  const drill = machinesFirst && groups.length > 1;
  // The machine being shown (machines first); null = the machines list.
  const [openKey, setOpenKey] = useState<string | null>(null);
  // Where it opens is decided once, the first time there are machines to show.
  const [arrivalDecided, setArrivalDecided] = useState(false);
  if (drill && arrivalReady && !arrivalDecided) {
    setArrivalDecided(true);
    if (arrivalKey !== null && groups.some((g) => g.key === arrivalKey && g.status !== "unreachable")) {
      setOpenKey(arrivalKey);
    }
  }
  // A machine that can't be reached (say its fresh answer failed while open) has nothing to show: back to the list.
  const openGroup =
    drill && openKey !== null ? groups.find((g) => g.key === openKey && g.status !== "unreachable") : undefined;
  // Focus follows the move: into a machine → its back link; back → that machine's row.
  const backRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusAfterMoveRef = useRef<string | null>(null);
  useEffect(() => {
    const target = focusAfterMoveRef.current;
    if (target === null) return;
    focusAfterMoveRef.current = null;
    if (target === "back") {
      backRef.current?.focus();
      return;
    }
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(target) : target;
    const row = listRef.current?.querySelector(`[data-testid="role-pick-machine-${escaped}"]`);
    if (row instanceof HTMLButtonElement && !row.disabled) {
      row.focus();
      return;
    }
    // That machine can't be focused (unreachable, or the pane is busy): keep focus in the list.
    const fallback = listRef.current?.closest('[data-testid="role-pick-list"]')?.querySelector("input");
    if (fallback instanceof HTMLElement) fallback.focus();
  }, [openKey]);
  const openMachine = (key: string | null): void => {
    console.log(
      key === null
        ? `[role-pick] back to machines from=${openKey ?? "-"} machines=${groups.length}`
        : `[role-pick] open machine key=${key} machines=${groups.length}`,
    );
    focusAfterMoveRef.current = key === null ? openKey : "back";
    setOpenKey(key);
  };
  const roleCount = groups.reduce((n, g) => n + g.items.filter((i) => !i.noRoles).length, 0);
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return groups;
    return groups
      .map((g) => ({
        ...g,
        items: g.items.filter((i) => {
          if (i.noRoles) return false;
          const hay = `${i.label} ${i.tag ?? ""} ${i.description ?? ""} ${g.title}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        }),
      }))
      .filter((g) => g.items.length > 0);
  }, [groups, query]);

  const searchLabel = t("nav.newSessionSearchRoles", { defaultValue: "Search roles" });
  const noRolesDescription = t("nav.newSessionNoRolesDescription", {
    defaultValue: "A plain agent — give it roles later if you like.",
  });
  const pickedLabel = t("nav.newSessionRolePicked", { defaultValue: "Picked" });

  const toggle = (v: string): void => {
    if (disabled) return;
    onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
  };

  const renderGroup = (g: RolePickGroup, showTitle: boolean): ReactElement => (
    <KitSettingsGroup key={g.key} title={showTitle ? g.title : undefined} data-testid={`role-pick-group-${g.key}`}>
      {g.items.map((i) => {
        const picked = value.includes(i.value);
        return (
          <KitSettingsRow
            key={i.value}
            data-testid={`role-pick-${i.value}`}
            leading={
              i.noRoles ? (
                <span className="size-[34px] rounded-full grid place-items-center text-[var(--k-t3)] shrink-0">
                  <CircleDashed className="size-5" aria-hidden="true" />
                </span>
              ) : (
                <KitAvatar src={i.avatarSrc} fallback={i.label.charAt(0).toUpperCase()} size={34} />
              )
            }
            label={<span className={picked ? "text-[var(--k-acc-text)]" : undefined}>{i.tag ? `${i.label} ${i.tag}` : i.label}</span>}
            description={i.noRoles ? noRolesDescription : i.description || undefined}
            truncate
            chevron={false}
            disabled={disabled}
            onClick={() => toggle(i.value)}
            pressed={picked}
            style={
              variant === "pane" && picked && i.hue !== undefined
                ? { background: `hsla(${i.hue}, 45%, 40%, 0.22)` }
                : undefined
            }
            control={
              picked ? (
                <Check className="size-[18px] text-[var(--k-acc-text)] shrink-0" aria-label={pickedLabel} />
              ) : (
                <span className="size-[18px] shrink-0" aria-hidden="true" />
              )
            }
          />
        );
      })}
    </KitSettingsGroup>
  );

  const machineLine = (g: RolePickGroup): string => {
    const picked = [...g.items.filter((i) => value.includes(i.value)).map((i) => i.label), ...(g.pickedNames ?? [])];
    const pickedLine =
      picked.length > 0
        ? t("nav.newSessionMachinePicked", { defaultValue: "Picked: {{names}}", names: picked.join(", ") })
        : null;
    if (g.status === "unreachable") {
      const unreachable = t("nav.newSessionMachineUnreachable", { defaultValue: "Couldn't reach this machine" });
      // A pick made there before it went quiet still stands — say so.
      return pickedLine ? `${pickedLine} · ${unreachable}` : unreachable;
    }
    if (pickedLine) return pickedLine;
    if (g.status === "loading") return t("nav.newSessionLoadingRoles", { defaultValue: "Loading roles…" });
    const n = g.items.filter((i) => !i.noRoles).length;
    return t("nav.newSessionMachineRoleCount", {
      count: n,
      defaultValue: n === 1 ? "{{count}} role" : "{{count}} roles",
    });
  };

  const loadingLine = (
    <KitLoading
      lines={0}
      label={t("nav.newSessionLoadingRoles", { defaultValue: "Loading roles…" })}
      data-testid="role-pick-loading"
    />
  );

  let body: ReactElement;
  if (drill && !searching && openGroup === undefined) {
    // Machines first: one row per machine.
    body = (
      <KitSettingsGroup data-testid="role-pick-machines">
        {groups.map((g) => (
          <KitSettingsRow
            key={g.key}
            data-testid={`role-pick-machine-${g.key}`}
            label={g.title}
            description={machineLine(g)}
            truncate
            disabled={disabled || g.status === "unreachable"}
            onClick={() => openMachine(g.key)}
          />
        ))}
      </KitSettingsGroup>
    );
  } else if (drill && !searching && openGroup !== undefined) {
    // One machine's roles, as the list shows them without machines first.
    body = (
      <>
        <button
          ref={backRef}
          type="button"
          className="flex items-center gap-1 mb-2 text-[14px] text-[var(--k-acc-text)] disabled:opacity-50"
          onClick={() => openMachine(null)}
          disabled={disabled}
          aria-label={t("nav.newSessionBackToMachinesLabel", { defaultValue: "Back to machines" })}
          data-testid="role-pick-back"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
          {t("nav.newSessionBackToMachines", { defaultValue: "Machines" })}
        </button>
        {renderGroup(openGroup, true)}
        {openGroup.status === "loading" && loadingLine}
      </>
    );
  } else {
    body = (
      <>
        {shown.length === 0 ? (
          loading ? null : searching ? (
            <KitEmpty
              title={t("nav.newSessionNoMatchingRoles", { defaultValue: "No matching roles" })}
              data-testid="role-pick-no-matches"
            />
          ) : (
            <KitEmpty
              title={t("nav.newSessionNoRolesToPick", { defaultValue: "No roles to pick from right now" })}
              data-testid="role-pick-empty"
            />
          )
        ) : (
          shown.map((g) => renderGroup(g, groups.length > 1))
        )}
        {loading && loadingLine}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-3 min-w-0" data-testid="role-pick-list">
      {(roleCount > SEARCH_FROM || (variant === "pane" && roleCount > 0)) && (
        <KitSearch
          value={query}
          onValueChange={setQuery}
          placeholder={searchLabel}
          aria-label={searchLabel}
          disabled={disabled}
          data-testid="role-pick-search"
        />
      )}
      <div
        ref={listRef}
        className={
          variant === "pane"
            ? "-mx-1 px-1"
            : "max-h-[min(46vh,360px)] sm:max-h-[min(58vh,640px)] overflow-y-auto overscroll-contain -mx-1 px-1"
        }
      >
        {body}
        {onNewRole && (
          <KitSettingsGroup className="mt-[22px]">
            <KitSettingsRow
              tone="accent"
              chevron={false}
              leading={
                <span className="size-[34px] rounded-full grid place-items-center shrink-0">
                  <Plus className="size-5" aria-hidden="true" />
                </span>
              }
              label={t("nav.newSessionNewRole", { defaultValue: "New role…" })}
              disabled={disabled}
              onClick={() => onNewRole(searching ? undefined : openGroup?.key)}
              data-testid="role-pick-new-role"
            />
          </KitSettingsGroup>
        )}
      </div>
    </div>
  );
}
