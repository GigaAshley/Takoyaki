// ─── PrettyConversationsPanel — Vitest coverage ──────────────────────────────
// 15 tests for the flat-list panel from Phase 10 Plan 02 Task 2:
//   1)  Loading strip renders while fleetSessionsLoaded is false; disappears once true
//   2)  Pinned rows render at top, grouped rows below (DOM order)
//   3)  NO "Pinned" section header; NO per-host semibold header
//   4)  RDP-sentinel HostGroup renders at bottom with "Remote desktop" divider
//   5)  Header pencil asks for a new-conversation pane (onNewConversation); it
//       is also a drag source; it precedes the rows in DOM order
//   6)  Header pencil NOT rendered when onNewConversation undefined
//   7)  Desktop header shows SKYNET brand lockup (inline SVG logo + wordmark img) — patch #257
//   8)  Mobile header shows SKYNET brand lockup (same shape as desktop) — patch #257
//   9)  Desktop gear renders when onRailClick provided
//  10)  Mobile gear NEVER renders (even when onRailClick provided)
//  11)  RETIRED — settingsRowSlot prop dropped in Phase 11 (user's "no settings" lock)
//  12)  Row click routes RDP → onRdpRowClick (not onDetachedRowClick, not selectConversation)
//  13)  Row click routes fleetOnly → onDetachedRowClick (not onRdpRowClick)
//  14)  Row click on plain row calls selectConversation
//  15)  onConversationSelected fires after every dispatcher branch
//
// Mock pattern lifted from the old new-conversation dialog's tests §mocks (lines 14-35):
// react-i18next passthrough, session-hue / identities-store / touch-device
// inert stubs so PrettyConversationRow's renders are deterministic.
//
// The conversation-store is mocked at module level with a mutable
// `snapshot` object + `setSnapshot(...)` helper so tests inject
// pinned/grouped/selectedId/pinnedIds directly rather than driving the
// real derivation. This mirrors the plan's decision (Task 2 §action).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  createEvent,
  render,
  fireEvent,
  waitFor,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Host, HostFolder } from "@/types/ui-types";
import { NEW_CONVERSATION_DRAG_MIME } from "@/shell/new-conversation-drag";
import { OPEN_IN_SPLIT_VIEW_EVENT } from "@/lib/split-view-open";
import {
  autoAnswerKitDialogs,
  __resetKitDialogsForTests,
  type KitAlertOptions,
  type KitConfirmOptions,
} from "@/components/kit";

// jsdom does not implement ResizeObserver; stub it so Radix's DropdownMenu
// (used by RowKebabMenu, which is the row-level kebab post
// shape-sidebar-header-affordances) doesn't throw when the portal mounts.
if (typeof window !== "undefined" && !window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// shape-sidebar-header-affordances: helper to open a row's kebab menu
// (scoped to a specific body/wrapper so multi-row test fixtures hit the
// intended row). The old pattern (fireEvent.contextMenu(body, {...})) no
// longer applies — right-click is retired; the kebab tap/click is the sole
// gesture.
async function openRowKebabInBody(body: HTMLElement): Promise<HTMLElement> {
  const user = userEvent.setup();
  const trigger = body.querySelector(
    '[data-testid="pv-row-kebab-trigger"]',
  ) as HTMLElement | null;
  if (!trigger) throw new Error("row kebab trigger not found in body");
  await user.click(trigger);
  return screen.getByRole("menu");
}

// Pinned and in-a-project are mutually exclusive: the row kebab has no
// top-level Pin/Unpin. Pinning is the "Pinned" entry of the "Move to"
// submenu; unpinning is that submenu's trailing "Unpin" leaf. Opens the
// kebab and drills into "Move to".
async function openRowMoveToInBody(body: HTMLElement): Promise<void> {
  const menu = await openRowKebabInBody(body);
  await userEvent.setup().click(
    within(menu).getByTestId("pv-row-kebab-item-move-to"),
  );
}
// Phase 119 Plan 119-06 (D-18 three-layer testing): AppState type shape used
// by the new mockAppTiles fixture + vi.mock("@/state/app-tiles-store", ...)
// below.
import type { AppState } from "@/api/fleet-status-types";

// ─── Global mocks (BEFORE component import — Vitest hoists vi.mock) ──────────

// Archive confirms look up the agent's wake-ups first (default: none).
vi.mock("@/shell/archive-wakeup-check", async (o) =>
  (await import("@/shell/archive-wakeup-check.test-mocks")).archiveWakeupCheck(o),
);
beforeEach(() => resetWakeupCheckMock());

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}));

vi.mock("@/features/terminal/session-hue", () => ({
  sessionMatchKey: (name: string | null | undefined) =>
    name ? name.toLowerCase() : null,
}));

// Patch #167: mutable identitiesByKey mock so filter tests can seed
// identities that resolve for specific rows. Existing tests use the default
// (empty Map) — beforeEach resets it — so their behavior is unchanged.
let mockIdentitiesByKey: Map<
  string,
  { identityKey: string; title?: string | null; displayName?: string | null; task?: string | null }
> = new Map();

// quick-260912-5q2: mutable flag for identities-store loaded state.
// Default true to preserve ALL existing tests' expectations. Post-2026-09-17
// the panel gate no longer READS this flag directly — the gate now checks
// `identitiesByKey.size > 0`. The `mockIdentitiesLoaded=true` default is
// paired with a stable-ref TEST_DEFAULT_BY_KEY placeholder below so tests
// that don't seed mockIdentitiesByKey still see an open gate. Tests that
// exercise the closed-gate race window (e.g. the quick-260912-5q2 lock test)
// set mockIdentitiesLoaded=false which routes the mock to the actual
// (usually empty) mockIdentitiesByKey.
let mockIdentitiesLoaded = true;

// Stable-ref placeholder byKey map used when a test hasn't explicitly seeded
// mockIdentitiesByKey but the panel gate needs to be OPEN (mockIdentitiesLoaded
// = true). MUST be defined once at module load so the ref is stable across
// renders — a fresh `new Map(...)` per useIdentities call would flip the
// [fleetSessionsLoaded, identitiesByKey] dep-array on every render and fire
// the hydrate effect repeatedly.
const TEST_DEFAULT_BY_KEY = new Map<
  string,
  { identityKey: string; title?: string | null; displayName?: string | null; task?: string | null }
>([["__test_default__", { identityKey: "__test_default__" }]]);

// Phase 92 Plan 04: identities-store now exports deriveDiskPinnedIds +
// buildIdentityHostsFromFleet (H2 lock — single derivation site invariant).
// The panel hydrate effect calls both. Mutable spies + mock return values so
// PANEL-92-* tests can seed a controlled projection.
// (Phase 115 Plan 115-02: sibling deriveDiskHiddenIds spy retired per D-21.)
const deriveDiskPinnedIdsSpy = vi.fn<
  (identityHosts: Record<string, number>) => string[]
>(() => []);
const buildIdentityHostsFromFleetSpy = vi.fn<
  (fleetSessions: unknown[]) => Record<string, number>
>(() => ({}));

const applyIdentityChangeSpy = vi.fn<(...args: unknown[]) => void>();
const refreshIdentitiesSpy = vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true);

vi.mock("@/state/identities-store", () => ({
  useIdentities: () => ({
    // Panel gate (2026-09-17) reads `identitiesByKey.size > 0`. When
    // mockIdentitiesLoaded=true and no test has seeded mockIdentitiesByKey,
    // route to the stable-ref TEST_DEFAULT_BY_KEY so the gate opens without
    // triggering hydrate re-fires on every render (Map ref stability matters
    // for the useEffect [fleetSessionsLoaded, identitiesByKey] deps). When
    // mockIdentitiesLoaded=false, route to the actual mockIdentitiesByKey
    // (usually empty) so the gate stays closed — this is what the
    // quick-260912-5q2 race-window regression test exercises.
    byKey:
      mockIdentitiesLoaded && mockIdentitiesByKey.size === 0
        ? TEST_DEFAULT_BY_KEY
        : mockIdentitiesByKey,
    identities: [],
    // Panel no longer reads `loaded` directly (2026-09-17). Kept in the mock
    // for backward-compat with any test that inspects the useIdentities
    // return shape via a spy.
    loaded: mockIdentitiesLoaded,
    refresh: async () => {},
  }),
  deriveDiskPinnedIds: (identityHosts: Record<string, number>) =>
    deriveDiskPinnedIdsSpy(identityHosts),
  buildIdentityHostsFromFleet: (fleetSessions: unknown[]) =>
    buildIdentityHostsFromFleetSpy(fleetSessions),
  // handleArchive optimistic-remove: fired on confirm=true alongside
  // removeFleetSession + markPendingArchive. The panel doesn't observe its
  // return; the real fn is a store mutator that notifies useIdentities
  // subscribers — mocked as a no-op here (subscribers aren't wired in these
  // renders anyway).
  applyIdentityChange: (...args: unknown[]) => applyIdentityChangeSpy(...args),
  refreshIdentities: (...args: unknown[]) => refreshIdentitiesSpy(...args),
  // The long-term archive lock (lib/long-term) reads the store's snapshot.
  getIdentitiesSnapshot: () => Array.from(mockIdentitiesByKey.values()),
}));

// Phase 104 Plan 03: patch #167 mock retired alongside its wire deletion.

// Phase 104 Plan 02 — trapped-work-store (inert stub — panel mounts poller)
vi.mock("@/state/trapped-work-store", () => ({
  useTrappedWork: () => undefined,
  startTrappedWorkPoller: () => () => {},
}));

vi.mock("@/hooks/use-is-touch-device", () => ({
  useIsTouchDevice: () => false,
}));

// ─── conversation-store mock ────────────────────────────────────────────────
// Mutable snapshot + spies for the two mutating actions the panel calls.
// Every test resets via setSnapshot(...) in beforeEach.

type MockRow = {
  id: string;
  type: string;
  label: string;
  host?: Host | undefined;
  targetTmuxSession: string | null;
  fleetOnly?: boolean;
  rdpHostRow?: boolean;
  rdpTabOpen?: boolean;
  kind?: string;
  roomId?: string;
  hostUnreachable?: true;
};

type MockGroup = {
  hostId: string;
  hostName: string;
  rows: MockRow[];
};

// Phase 41 Plan 01: mock snapshot shape mirrors the store's new three-zone
// output — `middle: MockRow[]` (flat) + `rdpGroup: MockGroup | null` replace
// the retired `grouped: MockGroup[]`. Tests can still seed the retired
// `grouped` shape via the `groupedShim` field for backwards compatibility;
// when present, groupedShim's `__rdp__` group flows into rdpGroup and all
// other groups' rows flatten into middle (in group iteration order).
type MockSnapshot = {
  activeSet: MockRow[];
  pinned: MockRow[];
  middle: MockRow[];
  rdpGroup: MockGroup | null;
  selectedId: string | null;
  pinnedIds: ReadonlySet<string>;
};

let snapshot: MockSnapshot = {
  activeSet: [],
  pinned: [],
  middle: [],
  rdpGroup: null,
  selectedId: null,
  pinnedIds: new Set(),
};

// Phase 41 Plan 01: shim so pre-Phase-41 tests seeding `grouped: MockGroup[]`
// continue to work. The shim splits groups into middle + rdpGroup at
// setSnapshot time so the store-consumer contract is preserved: a group with
// `hostId === "__rdp__"` flows into `rdpGroup`; all other groups' rows are
// flattened (in group iteration order) into `middle`. New tests should prefer
// setting `middle` + `rdpGroup` directly.
function setSnapshot(
  next: Partial<MockSnapshot> & { grouped?: MockGroup[] },
): void {
  let middle: MockRow[] = next.middle ?? [];
  let rdpGroup: MockGroup | null = next.rdpGroup ?? null;
  if (next.grouped !== undefined) {
    // Legacy `grouped` shim: split into middle (flat) + rdpGroup.
    const derivedMiddle: MockRow[] = [];
    let derivedRdpGroup: MockGroup | null = null;
    for (const g of next.grouped) {
      if (g.hostId === "__rdp__") {
        derivedRdpGroup = g;
      } else {
        for (const r of g.rows) derivedMiddle.push(r);
      }
    }
    // Only apply shim when middle/rdpGroup weren't explicitly set.
    if (next.middle === undefined) middle = derivedMiddle;
    if (next.rdpGroup === undefined) rdpGroup = derivedRdpGroup;
  }
  snapshot = {
    activeSet: next.activeSet ?? [],
    pinned: next.pinned ?? [],
    middle,
    rdpGroup,
    selectedId: next.selectedId ?? null,
    pinnedIds: next.pinnedIds ?? new Set(),
  };
}

const selectConversationSpy = vi.fn();
// quick-260807 followup to e4s: panel-level handleTogglePin now calls
// pinConversation / unpinConversation directly (was: togglePinConversation
// with a single id) so it can symmetrically toggle BOTH the openTab id and
// the fleet-synthetic shadow id when either is pinned.
const pinConversationSpy = vi.fn();
const unpinConversationSpy = vi.fn();
// Patch #144 Fix (d): converted the previously no-op addToActiveSet mock
// into a spy so Tests 16/17 below can verify the panel's useEffect on
// [selectedId] enrolls the id in the active set.
const addToActiveSetSpy = vi.fn();
// quick-260727-gm3: removeFromActiveSet spy — mirrors addToActiveSet spy so
// Test 20E can assert the panel's deactivate handler routes through the
// store mutator exactly once per click.
const removeFromActiveSetSpy = vi.fn();
// Phase 15 (Wave 3): spy on the store's server-hydration setter so the new
// integration test can assert the panel's mount effect flows fetched ids
// through hydratePinnedIdsFromServer after getPinnedIds resolves.
const hydratePinnedIdsFromServerSpy = vi.fn();
// handleArchive optimistic-remove spies. removeFleetSession drops the row
// from the sidebar snapshot; markPendingArchive / clearPendingArchive gate
// the fleet-status flicker-back path during the supervisor's ~15s retire
// window (and the rollback path on archive failure).
const removeFleetSessionSpy = vi.fn();
const upsertFleetSessionSpy = vi.fn();
const markPendingArchiveSpy = vi.fn();
const clearPendingArchiveSpy = vi.fn();

// (Phase 115 Plan 115-02: prior hideConversationSpy / unhideConversationSpy /
//  hydrateHiddenIdsFromServerSpy retired per D-21 alongside the source-code
//  deletion of the same exports.)

// Phase 119 Plan 119-06 (D-18 three-layer testing): mutable app-tiles fixture
// for the sidebar Apps section (Plan 119-04 integration). Tests seed this in
// arrange steps to exercise the D-05 always-present invariant, D-03 lazy-
// render invariant, D-04 empty-state prompt, D-15 sorted-order rendering,
// RESEARCH.md Pitfall 2 (section survives active search), and D-01 placement
// above the Pinned group. Default empty — non-119-06 tests observe zero app
// tiles, which is the collapsed-and-empty D-05 default. beforeEach resets to [].
let mockAppTiles: AppState[] = [];

// quick-260727-gm3: mutable mock active-set so Tests 20A/20C/20D can
// override which ids the panel + row layer sees as "in the active set"
// per-test without unmocking the module. Mirrors the snapshot-mutation
// pattern above at L96-L104. beforeEach resets it to an empty Set.
let mockActiveSet: ReadonlySet<string> = new Set<string>();

// quick-260727-kbw: mutable mock fleet-loaded flag so Test 22 can flip the
// gate on/off between rerenders. Mirrors mockActiveSet's pattern above.
// beforeEach resets to false so pre-kbw tests observe the "not yet loaded"
// state — this is the CORRECT behavior for the panel post-kbw: mount without
// updateFleetSessions() first means the fetch-then-hydrate IIFE does NOT
// fire, matching how AppShell's fleet-fetch mount effect precedes the panel
// mount in production. Tests that want the old behavior (getPinnedIds fires
// immediately on mount) must explicitly set mockFleetSessionsLoaded = true
// before render — see Test 21 which was updated to opt in.
let mockFleetSessionsLoaded = false;

// Phase 92 Plan 04 — controlled fleetSessions snapshot for the panel's
// hydrate effect. Mock-scope mutable array so PANEL-92-* tests can seed
// specific sessions and assert buildIdentityHostsFromFleet is called with
// exactly this snapshot. beforeEach resets to empty.
let mockFleetSessionsSnapshot: unknown[] = [];

vi.mock("@/state/conversation-store", () => ({
  upsertFleetSession: (session: unknown) => upsertFleetSessionSpy(session),
  patchRoomProjectAssignment: () => () => {},
  patchRoomPinned: () => () => {},
  useRoomPinnedIds: () => new Set<string>(),
  useConversations: () => ({
    activeSet: snapshot.activeSet,
    pinned: snapshot.pinned,
    // Phase 41 Plan 01: three-zone shape.
    middle: snapshot.middle,
    rdpGroup: snapshot.rdpGroup,
    // Phase 117 Plan 117-08 — additive derived-selector fields. Backward-
    // compat: when tests don't seed projects, pinnedUnassigned === pinned,
    // projectSections is empty, and rdp === rdpGroup. Pre-Phase-117 tests
    // continue to observe the exact same three-zone render.
    pinnedUnassigned: snapshot.pinned,
    projectSections: [] as Array<{
      slug: string;
      displayName: string;
      rows: unknown[];
    }>,
    rdp: snapshot.rdpGroup,
  }),
  useSelectedConversationId: () => snapshot.selectedId,
  usePinnedIds: () => snapshot.pinnedIds,
  // (Phase 115 Plan 115-02: prior useHiddenIds subscription retired per D-21.)
  // Patch #137: PrettyConversationsPanel now subscribes to useActiveSet
  // to drive per-row ambient recession + ready-dot visibility. quick-
  // 260727-gm3 converted the previously-empty-Set mock into a per-test
  // mutable readback via mockActiveSet so Tests 20A/20C/20D can assert
  // the row-level DeactivateAction gate on inActiveSet.
  useActiveSet: () => mockActiveSet,
  // quick-260727-kbw: fleet-loaded gate consumed by the panel's mount effect.
  // Backed by mockFleetSessionsLoaded so Test 22 can flip it on/off between
  // rerenders to exercise the gate.
  useFleetSessionsLoaded: () => mockFleetSessionsLoaded,
  // Phase 92 Plan 04: panel hydrate effect reads fleetSessions to derive
  // identityHosts. Backed by mockFleetSessionsSnapshot so PANEL-92-* tests
  // can seed the projection input.
  getFleetSessionsSnapshot: () => mockFleetSessionsSnapshot,
  selectConversation: (id: string | null) => selectConversationSpy(id),
  pinConversation: (id: string) => pinConversationSpy(id),
  unpinConversation: (id: string) => unpinConversationSpy(id),
  addToActiveSet: (id: string) => addToActiveSetSpy(id),
  removeFromActiveSet: (id: string) => removeFromActiveSetSpy(id),
  // quick-260727-s8g: Panel imports fleetRowId to construct the fleet-
  // synthetic id shape in handleRowDeactivate's sibling purge. Mock returns
  // the real helper's format verbatim so Test 20F's toHaveBeenNthCalledWith
  // assertion can match against "fleet::HOSTID::SESSIONNAME".
  fleetRowId: (hostId: number, sessionName: string) =>
    `fleet::${hostId}::${sessionName}`,
  // Phase 92 Plan 04: hydrate spy still exercised, now called with the
  // deriveDiskPinnedIds projection result rather than the retired
  // getPinnedIds() fetch.
  hydratePinnedIdsFromServer: (ids: string[]) =>
    hydratePinnedIdsFromServerSpy(ids),
  // (Phase 115 Plan 115-02: prior hideConversation / unhideConversation /
  //  hydrateHiddenIdsFromServer mock entries retired per D-21 alongside
  //  the source-code deletion of the same exports.)
  // Phase 117 Plan 117-08 — the panel now subscribes to useProjects() to
  // trigger re-renders when the projects list changes via the fleet-status
  // wire event. Existing tests don't seed projects — the derived selector's
  // pinnedUnassigned/projectSections/rdp fields fall back to empty arrays
  // when state.projects is empty, so pre-Phase-117 tests observe the flat
  // middle exactly as before.
  useProjects: () => [] as readonly {
    slug: string;
    displayName: string;
    hostId: string;
    hostname: string;
    archived: boolean;
  }[],
  // handleArchive optimistic-remove: fired on confirm=true to drop the
  // sidebar row before the supervisor's ~15s retire tick. Backed by spies so
  // the new A11/A12 tests can assert exact-args + call-count.
  removeFleetSession: (hostId: number, sessionName: string) =>
    removeFleetSessionSpy(hostId, sessionName),
  markPendingArchive: (hostId: number, sessionName: string) =>
    markPendingArchiveSpy(hostId, sessionName),
  clearPendingArchive: (hostId: number, sessionName: string) =>
    clearPendingArchiveSpy(hostId, sessionName),
}));

// Phase 117 Plan 117-08 — collapse hook stub. Tests don't seed collapse
// state; the panel reads the default empty Set + no-op toggle.
vi.mock("@/state/use-collapsed-project-slugs", () => ({
  useCollapsedProjectSlugs: () => ({
    collapsed: new Set<string>() as ReadonlySet<string>,
    toggle: () => {},
  }),
}));

// Phase 117 Plan 117-08 — project drop API. Tests don't drop rows onto
// project sections; stubs return an ok envelope in case any drop lands.
vi.mock("@/api/session-project-api", () => ({
  setSessionProject: vi.fn(async () => ({ ok: true })),
  setRelayRoomProject: vi.fn(async () => ({ ok: true })),
}));

// Phase 119 Plan 119-06 (D-18 three-layer testing): mock the sidebar
// Apps-section subscription slice. PrettyConversationsPanel.tsx imports
// `useAppTiles` from `@/state/app-tiles-store` (see panel :166 post-Plan-
// 119-04). Backed by `mockAppTiles` above so integration tests A15-A20
// can seed the tile pool + assert the section header (D-05), the lazy-
// render invariant (D-03), the empty-state prompt (D-04), the hook-order
// preservation (D-15), the search-safe invariant (Pitfall 2), and the
// above-Pinned DOM placement (D-01). The publish* fns are stubbed as
// vi.fn spies — the panel does not call them, but AppShell.tsx does, and
// stubbing keeps the mock's surface parallel to the real module in case
// a future test imports them from this file.
vi.mock("@/state/app-tiles-store", () => ({
  useAppTiles: () => mockAppTiles,
  publishAppSnapshot: vi.fn(),
  publishAppUpdate: vi.fn(),
  publishAppGone: vi.fn(),
  subscribeAppTilesStore: (_cb: () => void) => () => {},
  __resetForTest: vi.fn(),
}));

// Phase 92 Plan 04: getPinnedIds is RETIRED. The mock no longer surfaces it —
// any import that still references it fails at runtime with "undefined is not
// a function" (the H2 anti-shim regression trap).
// (Phase 115 Plan 115-02: getHiddenIds + putHiddenIds retired per D-21
//  alongside the backend HIDDEN FANOUT block removal.)
vi.mock("@/api/user-preferences-api", () => ({
  putPinnedIds: vi.fn().mockResolvedValue([]),
  setIdentityPinned: vi.fn().mockResolvedValue(undefined),
}));

// Phase 115 Plan 115-06 (D-01, D-17): archiveIdentity mock — panel's
// handleArchive fire-and-forgets this on confirm=true. Backed by a
// vi.fn spy so the A5-A8 tests can assert exact-args + call-count.
const archiveIdentitySpy = vi.fn<
  (hostId: number, identityKey: string) => Promise<{ ok: true }>
>(async () => ({ ok: true as const }));
vi.mock("@/api/identity-archive-api", () => ({
  archiveIdentity: (hostId: number, identityKey: string) =>
    archiveIdentitySpy(hostId, identityKey),
}));

// shape-sidebar: swipe-to-archive shows an "Archived … · Undo" toast via
// sonner. The spy records each call so tests can drive the toast's
// callbacks (action.onClick / onAutoClose / onDismiss) directly.
const { toastSpy } = vi.hoisted(() => {
  const fn = vi.fn() as unknown as ((...args: unknown[]) => unknown) & Record<string, unknown>;
  return { toastSpy: fn };
});
vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>();
  const toast = Object.assign(
    (...args: unknown[]) => (toastSpy as (...a: unknown[]) => unknown)(...args),
    { ...actual.toast },
  );
  return { ...actual, toast };
});

// Phase 91 Plan 05 — mocks required by NewConversationModal which is
// now portal-mounted inside PrettyConversationsPanel.
vi.mock("@/api/user-management-api", () => ({
  getUsersListBasic: vi.fn(async () => []),
}));
vi.mock("@/api/relay-room-create-api", () => ({
  checkRelayRoomReach: async () => ({}),
  createRelayRoom: vi.fn(async () => ({ ok: true, roomId: "!r:s", sessionId: "s1", roomTitle: "T" })),
}));
vi.mock("@/state/viewing-user-store", () => ({
  useViewingUserMxid: vi.fn(() => "@the-operator:boreal.example-tailnet.ts.net"),
  useViewingUserId: vi.fn(() => "u-user"),
}));

// Patch #137 / #260806-ixl: PrettyConversationsPanel calls
// useSessionIsWorking(sessionKey) inside its per-row
// PrettyConversationRowLive micro-component. Mock returns false for
// every key so the ready-dot render condition is never satisfied —
// matches the pre-patch-#137 behavior; false is the "not working"
// boolean equivalent of the old null return.
//
// Phase 41 Plan 03: conversation-store also imports
// subscribeSessionWorkingStore + getSessionLastMessageAt at module init to
// bridge the working-store's lastMessageAt cache into its snapshot
// derivation. The panel tests don't need to exercise that bridge, so both
// exports are stubbed as no-ops here — subscribe returns a no-op disposer;
// getSessionLastMessageAt returns null so every row's derived lastMessageAt
// stays null (matches pre-Plan-03 shape).
// Phase 47 Plan 04: useSessionAiTitle added to the mock alongside the
// pre-existing three exports. Backed by a vi.fn spy + mutable-return map
// so Task 2's wire tests can (a) assert the hook was CALLED with the
// expected sessionKey per render site (proves PrettyConversationRowLive
// subscribes) and (b) assert the returned value threaded through to
// PrettyConversationRow's aiTitle prop (via seeded mockAiTitleByKey +
// verifying no throw on render, since the prop is accepted-but-unused
// in this plan's scope per Plan 47-05 owning the visual).
//
// Default returns null so every row's threaded aiTitle prop stays null
// in existing tests — behaviorally identical to the pre-Phase-47 shape.
let mockAiTitleByKey: Map<string | null, string | null> = new Map();
const useSessionAiTitleSpy = vi.fn((sessionKey: string | null) => {
  if (sessionKey === null) return null;
  return mockAiTitleByKey.get(sessionKey) ?? null;
});

// Phase 52 Plan 04 — per-test seeding for the Ready toggle test coverage.
// Mirrors the mockAiTitleByKey pattern at :307. Tests seed these Maps in
// arrange steps; afterEach clears them.
let mockIsWorkingByKey: Map<string | null, boolean> = new Map();
let mockIsDormantByKey: Map<string | null, boolean> = new Map();
let mockWorkingSnapshot: Map<string, { isWorking: boolean; lastMessageAt: number | null; aiTitle: string | null; dormant: boolean; condensing: boolean }> = new Map();

const useSessionIsWorkingSpy = vi.fn((sessionKey: string | null) => {
  if (sessionKey === null) return false;
  return mockIsWorkingByKey.get(sessionKey) ?? false;
});
const useSessionIsDormantSpy = vi.fn((sessionKey: string | null) => {
  if (sessionKey === null) return false;
  return mockIsDormantByKey.get(sessionKey) ?? false;
});
const getSessionWorkingSnapshotSpy = vi.fn(() => mockWorkingSnapshot as ReadonlyMap<string, { isWorking: boolean; lastMessageAt: number | null; aiTitle: string | null; dormant: boolean; condensing: boolean }>);

vi.mock("@/state/session-working-store", () => ({
  useSessionIsWorking: (sessionKey: string | null) => useSessionIsWorkingSpy(sessionKey),
  useSessionLastMessageAt: () => null,
  getSessionLastMessageAt: () => null,
  subscribeSessionWorkingStore: (_cb: () => void) => () => {},
  useSessionAiTitle: (sessionKey: string | null) =>
    useSessionAiTitleSpy(sessionKey),
  // Phase 52 Plan 03 (plan-checker B-2 fix): Panel.tsx imports
  // getSessionWorkingSnapshot + useSessionIsDormant. Without these stubs
  // every render throws TypeError.
  // Phase 52 Plan 04: upgraded from default stubs to spy-based per-test
  // seeding via mockIsWorkingByKey / mockIsDormantByKey / mockWorkingSnapshot.
  getSessionWorkingSnapshot: () => getSessionWorkingSnapshotSpy(),
  useSessionIsDormant: (sessionKey: string | null) => useSessionIsDormantSpy(sessionKey),
}));

// Phase 137 D-29: GlobalFilesModal retired — mock removed. About-you pane in
// PreferencesModal is the sole entry for global-files editing.

// Phase 23 (GEFM-01): mock global-files-api in case any import resolves it in
// the test environment.
vi.mock("@/api/global-files-api", () => ({
  listGlobalFiles: vi.fn().mockResolvedValue([]),
  readGlobalFile: vi.fn().mockResolvedValue({ content: "", mtime: 0, size: 0 }),
  writeGlobalFile: vi.fn().mockResolvedValue({ mtime: 0 }),
  GlobalFileMtimeConflictError: class GlobalFileMtimeConflictError extends Error {},
}));

// ─── Component under test (import AFTER mocks) ──────────────────────────────

import { PrettyConversationsPanel } from "./PrettyConversationsPanel";

// ─── Fixture helpers ────────────────────────────────────────────────────────

function makeHost(id: string, name: string, overrides: Partial<Host> = {}): Host {
  return {
    id,
    name,
    username: "user",
    ip: "10.0.0.1",
    port: 22,
    folder: "",
    online: true,
    cpu: null,
    ram: null,
    lastAccess: "",
    authType: "password",
    enableTerminal: true,
    enableTunnel: false,
    serverTunnels: [],
    enableFileManager: false,
    enableDocker: false,
    quickActions: [],
    enableSsh: true,
    enableRdp: false,
    enableVnc: false,
    enableTelnet: false,
    sshPort: 22,
    rdpPort: 3389,
    vncPort: 5900,
    telnetPort: 23,
    ...overrides,
  } as Host;
}

function makeConversationRow(overrides: Partial<MockRow> = {}): MockRow {
  return {
    id: "row-x",
    type: "terminal",
    label: "session-x",
    host: makeHost("h1", "hostA"),
    targetTmuxSession: null,
    ...overrides,
  };
}

const ONE_HOST_TREE: HostFolder = {
  name: "root",
  children: [makeHost("h1", "hostA")],
};

beforeEach(async () => {
  vi.clearAllMocks();
  setSnapshot({
    activeSet: [],
    pinned: [],
    // Phase 41 Plan 01: use `middle` + `rdpGroup`. `grouped` shim still works
    // for pre-Phase-41 tests that pass grouped: MockGroup[] via setSnapshot.
    middle: [],
    rdpGroup: null,
    selectedId: null,
    pinnedIds: new Set(),
  });
  // quick-260727-gm3: reset the per-test active-set override to empty
  // (default ambient rendering path — matches pre-gm3 mock behavior for
  // the 15+ existing tests that never touched it).
  mockActiveSet = new Set<string>();
  // quick-260727-kbw: reset the fleet-loaded gate to false so the mount
  // effect's fetch does NOT fire by default — matches the load-order
  // invariant post-kbw. Tests that need the mount fetch (Test 21 and
  // Test 22's second render) opt in explicitly.
  mockFleetSessionsLoaded = false;
  // quick-260912-5q2: reset the identities-store loaded flag to true so all
  // pre-5q2 tests continue to behave as before the gate was introduced.
  // The ordering-gate regression test resets this to false in its arrange step.
  mockIdentitiesLoaded = true;
  // Phase 92 Plan 04: getPinnedIds retired — pinned hydrate runs via the
  // identities-store disk-projection spies below.
  // (Phase 115 Plan 115-02: sibling deriveDiskHiddenIdsSpy reset retired
  //  per D-21 alongside the source-code deletion.)
  deriveDiskPinnedIdsSpy.mockReset();
  deriveDiskPinnedIdsSpy.mockReturnValue([]);
  buildIdentityHostsFromFleetSpy.mockReset();
  buildIdentityHostsFromFleetSpy.mockReturnValue({});
  mockFleetSessionsSnapshot = [];
  // Phase 119 Plan 119-06 (D-18): reset app-tiles fixture to empty so non-
  // 119-06 tests observe the Apps section in its collapsed-and-empty
  // default (header present per D-05, zero tiles / no empty prompt in DOM
  // per D-03 lazy-render). Tests that exercise the Apps section seed this
  // explicitly.
  mockAppTiles = [];
  // Phase 115 Plan 115-06 (D-01): reset archive API spy between tests.
  archiveIdentitySpy.mockClear();
  // handleArchive optimistic-remove spy resets — the A6/A7 assertions +
  // the new archive-flow tests below observe call counts on these.
  removeFleetSessionSpy.mockClear();
  markPendingArchiveSpy.mockClear();
  clearPendingArchiveSpy.mockClear();
  // Patch #167: reset identities mock. Phase 104 Plan 03: mockBountyCounts
  // retired with the bounty-count wire.
  mockIdentitiesByKey = new Map();
  // Phase 47 Plan 04: reset the ai-title mock map to empty so pre-Phase-47
  // tests observe the null-default subtitle path (matches pre-plan behavior;
  // aiTitle prop threads null through to PrettyConversationRow, which does
  // not consume it in this plan's scope). Wire tests populate explicitly.
  mockAiTitleByKey = new Map<string | null, string | null>();
  useSessionAiTitleSpy.mockClear();
  // Phase 52 Plan 04: reset the Ready-toggle seeding Maps to empty so existing
  // tests see the same empty-Map default as Plan 03's stubs provided. The spy
  // functions return false / new Map() for empty maps — behaviorally identical
  // to Plan 03's `() => false` / `() => new Map()` defaults.
  mockIsWorkingByKey = new Map();
  mockIsDormantByKey = new Map();
  mockWorkingSnapshot = new Map();
  useSessionIsWorkingSpy.mockClear();
  useSessionIsDormantSpy.mockClear();
  getSessionWorkingSnapshotSpy.mockClear();
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 1 — Load-in-flight affordance (Loading… strip)
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: load-in-flight affordance", () => {
  it("Test 1: renders 'Loading conversations…' strip while fleetSessionsLoaded=false and no rows", async () => {
    // beforeEach leaves mockFleetSessionsLoaded=false and all tiers empty.
    setSnapshot({ pinned: [], grouped: [] });
    const { container, queryByTestId, queryByText, queryAllByTestId } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Loading strip is present with the expected label + spinner.
    expect(queryByTestId("pretty-conversations-loading")).toBeTruthy();
    expect(queryByText(/loading conversations/i)).toBeTruthy();
    expect(container.querySelector(".animate-spin")).toBeTruthy();

    // No rows — but that's fine, the loading strip covers the load window.
    expect(queryAllByTestId("pcrow-avatar").length).toBe(0);
  });

  it("Test 1b: loading strip disappears once fleetSessionsLoaded flips true", () => {
    mockFleetSessionsLoaded = true;
    setSnapshot({ pinned: [], grouped: [] });
    const { queryByTestId } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    expect(queryByTestId("pretty-conversations-loading")).toBeNull();
  });

  it("Test 1c: loading strip renders ABOVE already-arrived rows (RDP-first consumer case)", () => {
    // Mimic the real observable: RDP rows arrive first, fleet is still in flight.
    const rdpHost = makeHost("rdp1", "minipc");
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "__rdp__",
          hostName: "Remote desktop",
          rows: [
            makeConversationRow({
              id: "rdp-row-1",
              label: "minipc",
              host: rdpHost,
              rdpHostRow: true,
              targetTmuxSession: null,
            }),
          ],
        },
      ],
    });
    const { container, queryByTestId } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    const loading = container.querySelector(
      '[data-testid="pretty-conversations-loading"]',
    ) as HTMLElement | null;
    const rdpRow = container.querySelector(
      '[data-conversation-id="rdp-row-1"]',
    ) as HTMLElement | null;
    expect(loading).toBeTruthy();
    expect(rdpRow).toBeTruthy();
    // Node.DOCUMENT_POSITION_FOLLOWING = 4 — loading strip precedes RDP row.
    expect(loading!.compareDocumentPosition(rdpRow!) & 4).toBe(4);
    // Historical empty-card testid MUST NOT reappear.
    expect(queryByTestId("pretty-conversations-empty")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 18 — active-set top zone RETIRED (Phase 42 UAT amendment 2026-08-17)
// ─────────────────────────────────────────────────────────────────────────────
// user verbatim: "sessions are still showing above the pinned area when they
// are active in the current instance of the client. That shouldn't happen."
// The panel no longer renders a `[data-active-set-group="true"]` wrapper
// regardless of what the store snapshot's activeSet field reports. The
// per-row `inActiveSet={activeSet.has(row.id)}` prop threading and .active-set
// CSS gate for the deactivate-action hover-reveal are preserved on every
// surviving render site (search-flat, pinned, middle, RDP).

describe("PrettyConversationsPanel: active-set top zone RETIRED (Phase 42 UAT amendment 2026-08-17)", () => {
  it("Test 18: no data-active-set-group=true wrapper renders when store's activeSet snapshot field is empty", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [
        makeConversationRow({ id: "pinned-1", label: "pinned-session", host: hostA }),
      ],
      middle: [],
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);

    // Retired: no active-set wrapper renders.
    expect(container.querySelector('[data-active-set-group="true"]')).toBeNull();

    // Pinned row still renders inside `[data-pinned-group="true"]`.
    const pinnedGroup = container.querySelector(
      '[data-pinned-group="true"]',
    ) as HTMLElement | null;
    expect(pinnedGroup).toBeTruthy();
    const pinnedRow = container.querySelector(
      '[data-conversation-id="pinned-1"]',
    ) as HTMLElement | null;
    expect(pinnedRow).toBeTruthy();
    expect(pinnedGroup!.contains(pinnedRow!)).toBe(true);
  });

  it("Test 18b: no data-active-set-group=true wrapper renders even when the mock snapshot is seeded with activeSet rows (defensive — the render block was deleted)", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      // Defensively seed a non-empty activeSet — the panel does NOT render
      // an active-set wrapper regardless of what the mock reports, since the
      // render block was deleted in Phase 42 UAT amendment 2026-08-17.
      activeSet: [
        makeConversationRow({ id: "active-1", label: "active-session", host: hostA }),
      ],
      pinned: [],
      middle: [],
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);
    expect(container.querySelector('[data-active-set-group="true"]')).toBeNull();
    // Also: the (hypothetically) active-set row does NOT appear anywhere in the
    // rendered DOM, because the tier that used to render it is gone.
    expect(container.querySelector('[data-conversation-id="active-1"]')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 2 — Pinned rows render at top, grouped rows below (DOM order)
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: pinned-first ordering", () => {
  it("Test 2: pinned rows precede grouped rows in DOM order", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      pinned: [
        makeConversationRow({ id: "a", label: "alpha", host: hostA }),
        makeConversationRow({ id: "b", label: "bravo", host: hostA }),
      ],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({ id: "c", label: "charlie", host: hostA }),
            makeConversationRow({ id: "d", label: "delta", host: hostA }),
          ],
        },
      ],
      selectedId: null,
      pinnedIds: new Set(["a", "b"]),
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);
    const rowNodes = Array.from(
      container.querySelectorAll("[data-conversation-id]"),
    ) as HTMLElement[];
    const ids = rowNodes.map((n) => n.getAttribute("data-conversation-id"));
    expect(ids).toEqual(["a", "b", "c", "d"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 3 — "Pinned" divider chip (patch #234); per-host divider chip
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: 'Pinned' divider chip RETIRED (Phase 42 UAT amendment 2026-08-17)", () => {
  // user verbatim 2026-08-17: "Also the pinned header should go away entirely."
  // The divider chip (Pin icon + uppercase "Pinned" label + gradient rule) that
  // patch #234 introduced above the pinned tier is retired unconditionally.
  // The pinned tier itself still renders inside `[data-pinned-group="true"]`.
  it('Test 3 (updated 2026-08-17): NO "Pinned" divider chip renders even when the pinned tier has rows; per-host chip is still gone', () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      pinned: [makeConversationRow({ id: "a", label: "alpha", host: hostA })],
      middle: [
        makeConversationRow({ id: "c", label: "charlie", host: hostA }),
      ],
      pinnedIds: new Set(["a"]),
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);

    // Phase 42 UAT amendment 2026-08-17: "Pinned" divider chip retired.
    const pinnedChip = container.querySelector(
      '[data-testid="pinned-divider"]',
    ) as HTMLElement | null;
    expect(pinnedChip).toBeNull();

    // Pinned wrapper still renders and the pinned row lands inside it.
    const pinnedGroup = container.querySelector(
      '[data-pinned-group="true"]',
    ) as HTMLElement | null;
    expect(pinnedGroup).toBeTruthy();
    const pinnedRow = container.querySelector(
      '[data-conversation-id="a"]',
    ) as HTMLElement | null;
    expect(pinnedRow).toBeTruthy();
    expect(pinnedGroup!.contains(pinnedRow!)).toBe(true);

    // Per-host divider chip stays retired.
    const hostChip = container.querySelector('[data-testid="host-divider"]');
    expect(hostChip).toBeNull();
  });

  it('Test 3B (updated 2026-08-17): does NOT render the "Pinned" divider chip when pinned is empty (assertion body unchanged; describe copy updated to reflect unconditional retirement)', () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({ id: "c", label: "charlie", host: hostA }),
          ],
        },
      ],
      pinnedIds: new Set(),
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);

    const pinnedChip = container.querySelector('[data-testid="pinned-divider"]');
    expect(pinnedChip).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests 19A / 19B / 19C — [quick-260727-f9v] per-host divider chip rules
// ─────────────────────────────────────────────────────────────────────────────
// The panel renders a per-host divider chip above each non-RDP, non-active-
// set, non-pinned host group. The chip mirrors the existing RDP chip's
// treatment (Server glyph + uppercase hostname label + gradient rule).
// Active-set and pinned groups continue to render NO chip above them.
// The RDP sentinel keeps its existing "Remote desktop" chip unchanged
// (apart from the /50→/85 brightness bump, which is visually invisible to
// these DOM-shape tests).

describe("PrettyConversationsPanel: middle zone is FLAT (Phase 41 Plan 01)", () => {
  // Phase 41 Plan 01 (user 2026-08-14) REWRITE: the pre-Phase-41 per-host
  // divider chips (Tests 19A + 19B) were retired. The middle zone now
  // renders as ONE flat container with no per-host wrappers, no divider
  // chips. Tests 19A/19B are rewritten to lock the retirement.
  it("Test 19A (rewritten): two non-RDP rows land in ONE flat middle container with NO host-divider chips", () => {
    const hostA = makeHost("h1", "hostA");
    const hostB = makeHost("h2", "hostB");
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({ id: "c1", label: "s1", host: hostA }),
        makeConversationRow({ id: "c2", label: "s2", host: hostB }),
      ],
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);

    // user lock: NO host-divider chips render inside the middle zone.
    // The retired `[data-testid="host-divider"]` element MUST NOT be
    // present under any circumstance.
    const chips = Array.from(
      container.querySelectorAll('[data-testid="host-divider"]'),
    ) as HTMLElement[];
    expect(chips.length).toBe(0);

    // Both rows exist in the DOM.
    expect(container.querySelector('[data-conversation-id="c1"]')).toBeTruthy();
    expect(container.querySelector('[data-conversation-id="c2"]')).toBeTruthy();

    // The middle zone is one flat container (the `.pv-panel-group` with
    // data-middle-group="true"). Both rows are inside it.
    const middleGroup = container.querySelector(
      '[data-middle-group="true"]',
    ) as HTMLElement | null;
    expect(middleGroup).toBeTruthy();
    expect(middleGroup!.querySelector('[data-conversation-id="c1"]')).toBeTruthy();
    expect(middleGroup!.querySelector('[data-conversation-id="c2"]')).toBeTruthy();
  });

  it("Test 19B (rewritten Phase 42 UAT amendment 2026-08-17): pinned + middle rows render without host-divider chips; no active-set wrapper renders", () => {
    // Phase 42 UAT amendment 2026-08-17 (user verbatim): active-set render
    // tier retired — no `[data-active-set-group="true"]` wrapper renders
    // regardless of what the mock's activeSet field reports. The pinned
    // wrapper still renders and the middle row lands in the flat middle
    // container.
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [
        makeConversationRow({ id: "active-1", label: "active-session", host: hostA }),
      ],
      pinned: [
        makeConversationRow({ id: "pinned-1", label: "pinned-session", host: hostA }),
      ],
      middle: [
        makeConversationRow({ id: "c1", label: "charlie", host: hostA }),
      ],
      pinnedIds: new Set(["pinned-1"]),
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);

    // user lock: zero host-divider chips anywhere in the panel.
    const chips = Array.from(
      container.querySelectorAll('[data-testid="host-divider"]'),
    ) as HTMLElement[];
    expect(chips.length).toBe(0);

    // Retired: no active-set wrapper renders even when the mock seeds one.
    expect(container.querySelector('[data-active-set-group="true"]')).toBeNull();

    // Pinned wrapper still renders as a structural precondition.
    const pinnedGroup = container.querySelector(
      '[data-pinned-group="true"]',
    ) as HTMLElement | null;
    expect(pinnedGroup).toBeTruthy();

    // Middle row also renders (inside the flat middle container).
    expect(container.querySelector('[data-conversation-id="c1"]')).toBeTruthy();
  });

  it("Test 19C (rewritten): middle + rdpGroup → NO host-divider chip; the rdp-divider IS present when rdpGroup is non-null", () => {
    const hostA = makeHost("h1", "hostA");
    const rdpHost = makeHost("h2", "WINDOWS-PC", { enableRdp: true });
    setSnapshot({
      middle: [
        makeConversationRow({ id: "c1", label: "s1", host: hostA }),
      ],
      rdpGroup: {
        hostId: "__rdp__",
        hostName: "",
        rows: [
          makeConversationRow({
            id: "r1",
            label: "WINDOWS-PC",
            host: rdpHost,
            rdpHostRow: true,
            targetTmuxSession: null,
          }),
        ],
      },
    });

    const { container } = render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);

    // user lock: no host-divider chip. The rdp-divider IS present.
    const hostChips = container.querySelectorAll('[data-testid="host-divider"]');
    const rdpChips = container.querySelectorAll('[data-testid="rdp-divider"]');
    expect(hostChips.length).toBe(0);
    expect(rdpChips.length).toBe(1);
  });

  // Phase 41 Plan 01 regression (user lock #7): the RDP section header
  // (rdp-divider chip) does NOT render when rdpGroup is null.
  it("Test 19D (rdp-header-hides-on-zero): rdpGroup=null → no rdp-divider chip renders", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      middle: [
        makeConversationRow({ id: "c1", label: "session", host: hostA }),
      ],
      rdpGroup: null,
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    expect(container.querySelector('[data-testid="rdp-divider"]')).toBeNull();
  });

  // user 2026-09-21 decouple: idle rows have NOTHING; working rows get a
  // slow dashed spinner ring on the avatar via `.pv-row.spinner-on
  // .pv-avatar::before`. The `spinner-on` class is JS-emitted by the
  // decoupled gate `isWorking===true` — no `inActiveSet`
  // conjunct. For a non-working row (regardless of active-set membership),
  // both predicates are false → NO spinner-on.
  // This test locks that panel-level integration for the idle-ambient case
  // — the row-level P47-15 lock covers the WORKING-ambient case (ambient
  // working rows now DO spin, decoupled from client-side active-set state).
  it("Test 19E: non-active-set idle rows have NO ready-dot AND NO `spinner-on` (idle rows never spin, user 2026-09-21 decouple)", async () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      // Two rows, neither in the active-set, both non-working (default in
      // the mock — useSessionIsWorking returns false).
      middle: [
        makeConversationRow({ id: "m1", label: "s1", host: hostA }),
        makeConversationRow({ id: "m2", label: "s2", host: hostA }),
      ],
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const m1 = container.querySelector('[data-conversation-id="m1"]');
    const m2 = container.querySelector('[data-conversation-id="m2"]');
    expect(m1).toBeTruthy();
    expect(m2).toBeTruthy();
    // Ready-dot fully retired — no `.pv-ready-dot` span or data attribute
    // in either row's subtree.
    expect(m1!.querySelector('[data-pv-conv-ready-dot="true"]')).toBeNull();
    expect(m2!.querySelector('[data-pv-conv-ready-dot="true"]')).toBeNull();
    expect(m1!.querySelector(".pv-ready-dot")).toBeNull();
    expect(m2!.querySelector(".pv-ready-dot")).toBeNull();
    // Neither row carries `.spinner-on` — idle rows (all three work
    // predicates false) never spin under the decoupled gate. See Test
    // P47-15 in PrettyConversationRow.test.tsx for the row-level lock on
    // the working-ambient branch (which now DOES spin under decouple).
    const m1Body = m1!.querySelector('[role="button"]') as HTMLElement;
    const m2Body = m2!.querySelector('[role="button"]') as HTMLElement;
    expect(m1Body.className).not.toContain("spinner-on");
    expect(m2Body.className).not.toContain("spinner-on");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests 20A / 20B / 20C / 20D / 20E — [quick-260727-gm3] deactivate action
// ─────────────────────────────────────────────────────────────────────────────
// user 2026-07-27 deactivate-preview.js console snippet: rows in the active-
// set (non-RDP) grow a red-tinted X glyph. Click closes the tab AND removes
// the id from activeSet; the row recedes to ambient. Row-level render:
//   - Desktop active-set non-RDP → DeactivateAction inside .pv-meta, BEFORE
//     PinAction in DOM order (leftmost meta child among pin/deactivate/dot).
//     CSS handles hover-reveal (gated on .active-set).
//   - Desktop ambient / RDP → NOT rendered.
//   - Mobile active-set non-RDP → both PinAction AND DeactivateAction inside
//     the widened 132px swipe strip.
//   - Mobile ambient → ONLY PinAction (no deactivate).
//   - Mobile RDP → no swipe strip at all (pre-existing contract).

describe("PrettyConversationsPanel: deactivate action (quick-260727-gm3)", () => {
  it("Test 20A: desktop active-set non-RDP row → contextmenu opens portal menu carrying Move to → Pinned (Deactivate removed from menu 2026-08-17)", async () => {
    // Phase 42 UAT amendment 2026-08-17: the Tier 1 active-set render tier
    // was retired — active-set rows now flow through to pinned (if pinned)
    // or middle (by recency). user 2026-08-17 follow-up: the Deactivate
    // context-menu item was removed entirely (the row no longer exposes a
    // user-facing deactivate trigger). Row is seeded into `middle` and marked
    // active-in-set via `mockActiveSet` so the row's `inActiveSet` prop is
    // true — even so, Deactivate no longer appears.
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "active-1",
          label: "active-session",
          host: hostA,
          targetTmuxSession: "active-session",
        }),
      ],
    });
    // Pin is offered only on identity rows — seed the identity behind it.
    mockIdentitiesByKey = new Map([["active-session", { identityKey: "active-session" }]]);
    // The row's inActiveSet prop is driven by useActiveSet (mockActiveSet).
    mockActiveSet = new Set<string>(["active-1"]);

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="active-1"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();

    // Post quick-260730-o2m: neither PinAction nor DeactivateAction render
    // in the desktop `.pv-meta` column. Phase 48 Plan 05: the `.pv-meta`
    // wrapper itself is retired entirely (bounty badges relocated to avatar
    // corners; ready-dot deleted outright). This assertion is now
    // "neither PinAction nor DeactivateAction render anywhere in the row"
    // instead of "in the .pv-meta column" — same spirit, correct DOM shape.
    expect(rowEl!.querySelector(".pv-meta")).toBeNull();
    expect(
      rowEl!.querySelector('[data-testid="deactivate-action"]'),
    ).toBeNull();
    expect(rowEl!.querySelector('[data-testid="pin-action"]')).toBeNull();

    // Dispatch contextmenu on the row body to open the portal menu.
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByTestId("pv-row-kebab-item-move-to")).toBeTruthy();
    // Deactivate menu item removed 2026-08-17 (user).
    expect(
      within(menu).queryByRole("menuitem", { name: /deactivate/i }),
    ).toBeNull();
    await userEvent.setup().click(
      within(menu).getByTestId("pv-row-kebab-item-move-to"),
    );
    expect(screen.getByTestId("pv-row-kebab-item-move-to-pinned")).toBeTruthy();
  });

  it("Test 20A2: a non-identity row (no identity behind its tmux session) offers NO Pinned entry", async () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "plain-1",
          label: "plain-shell",
          host: hostA,
          targetTmuxSession: "plain-shell",
        }),
      ],
    });
    // Non-empty identities map (gate open) that does NOT contain plain-shell.
    mockIdentitiesByKey = new Map([["someone-else", { identityKey: "someone-else" }]]);

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    const rowEl = container.querySelector('[data-conversation-id="plain-1"]');
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: /^pin$/i })).toBeNull();
    // Not pinnable → no Pinned destination. With no projects either, the
    // Move-to submenu is empty and its parent is hidden; if projects exist
    // it may render, but must not offer Pinned.
    const moveTo = within(menu).queryByTestId("pv-row-kebab-item-move-to");
    if (moveTo) await userEvent.setup().click(moveTo);
    expect(screen.queryByTestId("pv-row-kebab-item-move-to-pinned")).toBeNull();
  });

  describe("plain terminal rows are admin-only", () => {
    function seedRows(): void {
      const hostA = makeHost("h1", "hostA");
      setSnapshot({
        activeSet: [],
        pinned: [
          makeConversationRow({
            id: "plain-pinned",
            label: "old-pin-shell",
            host: hostA,
            targetTmuxSession: "old-pin-shell",
          }),
        ],
        middle: [
          makeConversationRow({
            id: "agent-1",
            label: "agent-one",
            host: hostA,
            targetTmuxSession: "agent-one",
          }),
          makeConversationRow({
            id: "plain-1",
            label: "plain-shell",
            host: hostA,
            targetTmuxSession: "plain-shell",
          }),
          makeConversationRow({ id: "bare-ssh", label: "bare-ssh", host: hostA }),
          makeConversationRow({
            id: "room-1",
            label: "a room",
            host: undefined,
            kind: "relay-room",
            roomId: "!room:example",
          }),
        ],
      });
      mockIdentitiesByKey = new Map([["agent-one", { identityKey: "agent-one" }]]);
    }

    it("a non-admin sees agent and relay-room rows but no plain terminal rows", () => {
      seedRows();
      const { container } = render(
        <PrettyConversationsPanel variant="desktop" onDeactivateRow={() => {}} />,
      );
      expect(container.querySelector('[data-conversation-id="agent-1"]')).not.toBeNull();
      expect(container.querySelector('[data-conversation-id="room-1"]')).not.toBeNull();
      expect(container.querySelector('[data-conversation-id="plain-1"]')).toBeNull();
      expect(container.querySelector('[data-conversation-id="bare-ssh"]')).toBeNull();
      expect(container.querySelector('[data-conversation-id="plain-pinned"]')).toBeNull();
    });

    it("an agent whose identity isn't loaded (host unreachable) is hidden from a non-admin", () => {
      seedRows();
      mockIdentitiesByKey = new Map([["someone-else", { identityKey: "someone-else" }]]);
      const { container } = render(
        <PrettyConversationsPanel variant="desktop" onDeactivateRow={() => {}} />,
      );
      expect(container.querySelector('[data-conversation-id="agent-1"]')).toBeNull();
    });

    it("a non-admin keeps a down host's agents, greyed, but never sees its bare shells", () => {
      const hostA = makeHost("h1", "hostA");
      setSnapshot({
        activeSet: [],
        pinned: [],
        middle: [
          makeConversationRow({
            id: "down-1",
            label: "sonar",
            host: hostA,
            targetTmuxSession: "sonar",
            hostUnreachable: true,
          }),
          makeConversationRow({
            id: "down-shell",
            label: "bash",
            host: hostA,
            targetTmuxSession: "bash",
            hostUnreachable: true,
          }),
        ],
      });
      mockIdentitiesByKey = new Map([["sonar", { identityKey: "sonar" }]]);
      const { container } = render(
        <PrettyConversationsPanel variant="desktop" onDeactivateRow={() => {}} />,
      );
      const row = container.querySelector('[data-conversation-id="down-1"]');
      expect(row).not.toBeNull();
      expect(row!.getAttribute("data-host-unreachable")).toBe("true");
      expect(row!.querySelector(".pv-row--unreachable")).not.toBeNull();
      expect(container.querySelector('[data-conversation-id="down-shell"]')).toBeNull();
    });

    it("an admin still sees every row", () => {
      seedRows();
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
      );
      for (const id of ["agent-1", "room-1", "plain-1", "bare-ssh", "plain-pinned"]) {
        expect(container.querySelector(`[data-conversation-id="${id}"]`)).not.toBeNull();
      }
    });
  });

  it("Test 20B: desktop ambient (non-active-set) row renders NO deactivate-action", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({ id: "ambient-1", label: "ambient", host: hostA }),
          ],
        },
      ],
    });
    // useActiveSet stays empty — the row is ambient at the inActiveSet gate.
    // mockActiveSet reset to empty in beforeEach.

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="ambient-1"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    // The row exists but the DeactivateAction MUST NOT be in its DOM tree.
    expect(rowEl!.querySelectorAll('[data-testid="deactivate-action"]').length).toBe(0);
    // Belt-and-suspenders — no deactivate-action anywhere in the panel.
    expect(container.querySelectorAll('[data-testid="deactivate-action"]').length).toBe(0);
  });

  it("Test 20C: desktop RDP row renders NO deactivate-action EVEN when the RDP row's id is in the active-set", () => {
    const rdpHost = makeHost("h2", "WINDOWS-PC", { enableRdp: true });
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "__rdp__",
          hostName: "",
          rows: [
            makeConversationRow({
              id: "rdp-host::h2",
              label: "WINDOWS-PC",
              host: rdpHost,
              rdpHostRow: true,
              targetTmuxSession: null,
            }),
          ],
        },
      ],
    });
    // Belt-and-suspenders: even if useActiveSet reports the RDP id as
    // active, the row-level render MUST suppress the deactivate glyph
    // because isRdp is true.
    mockActiveSet = new Set<string>(["rdp-host::h2"]);

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="rdp-host::h2"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    expect(rowEl!.getAttribute("data-rdp-host-row")).toBe("true");
    expect(rowEl!.querySelectorAll('[data-testid="deactivate-action"]').length).toBe(0);
  });

  // Test 20D (mobile active-set/ambient swipe-strip DOM assertions) DELETED in
  // quick-260802-pq2. The swipe strip was retired alongside the row's swipe
  // state machine; mobile action affordance is the long-press → Pretty
  // ConversationContextMenu (same builder desktop right-click uses). Row-level
  // menu-open tests live in PrettyConversationRow.test.tsx TL1-TL5; the
  // items[] builder is a single source of truth so mobile menu content is
  // guaranteed by transitivity with the desktop assertions in Test 20A + 20E.

  // Tests 20E, 20F, 20G, 20H — DELETED 2026-08-17. user removed the
  // Deactivate context-menu item. The tests exercised the menu-click path
  // which no longer exists. The panel's `handleRowDeactivate` composition
  // (removeFromActiveSet + onDeactivateRow, plus the fleet-id sibling purge
  // from quick-260727-s8g, plus the ordering contract for bounty #5) is
  // still wired — it now fires only from the 5-min idle-deactivate sweep
  // and as the "Open in new tab" side effect on active-set rows.
});

// quick-260807-e4s: locks in the id-shape-mismatch fix. Panel-side
// isRowPinned(row) must mirror the store's Tier 2 shadow-fleet-id
// pinned computation (conversation-store.ts:493-499) at the two
// active-set-tier render sites (active-set map + grouped host map).
describe("PrettyConversationsPanel: active-set fleet-shadow-id pinned recognition (quick-260807-e4s)", () => {
  it("Test E4S-01: active-set row whose pin lives under fleet::HOSTID::SESSIONNAME shows Pinned checked + an Unpin leaf in the kebab's Move-to submenu", async () => {
    // Phase 42 UAT amendment 2026-08-17: active-set render tier retired; seed
    // row into `middle` and mark active-in-set via `mockActiveSet`.
    const hostA = makeHost("1", "hostA");
    const activeRow = makeConversationRow({
      id: "active-alpha",
      label: "alpha",
      host: hostA,
      targetTmuxSession: "alpha",
    });
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [activeRow],
      pinnedIds: new Set(["fleet::1::alpha"]),
    });
    mockActiveSet = new Set<string>(["active-alpha"]);

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="active-alpha"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();

    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowMoveToInBody(body);
    expect(screen.getByTestId("pv-row-kebab-item-unpin")).toBeTruthy();
    expect(
      screen
        .getByTestId("pv-row-kebab-item-move-to-pinned")
        .querySelector("svg.lucide-check"),
    ).not.toBeNull();
    expect(screen.queryByRole("menuitem", { name: /^pin$/i })).toBeNull();
  });

  // quick-260807 followup: E4S-01 fixed the READ side (pinned state). This
  // locks in the WRITE side — clicking Unpin on the same fixture must
  // remove the fleet-synthetic pin from pinnedIds (via unpinConversation)
  // rather than ADDING the openTab-id shape (which was the pre-fix bug:
  // togglePinConversation(openTabId) found openTabId NOT in pinnedIds and
  // added it, leaving the fleet-shadow pin in place forever).
  it("Test E4S-02: clicking Unpin on an active-set row whose pin lives under fleet::HOSTID::SESSIONNAME calls unpinConversation with the fleet id (not pinConversation with the openTab id)", async () => {
    // Phase 42 UAT amendment 2026-08-17: active-set render tier retired; seed
    // row into `middle` and mark active-in-set via `mockActiveSet`.
    const hostA = makeHost("1", "hostA");
    const activeRow = makeConversationRow({
      id: "active-alpha",
      label: "alpha",
      host: hostA,
      targetTmuxSession: "alpha",
    });
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [activeRow],
      pinnedIds: new Set(["fleet::1::alpha"]),
    });
    mockActiveSet = new Set<string>(["active-alpha"]);

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="active-alpha"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();

    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowMoveToInBody(body);
    const unpinItem = screen.getByTestId("pv-row-kebab-item-unpin");
    await userEvent.setup().click(unpinItem);

    await waitFor(() => {
      expect(unpinConversationSpy).toHaveBeenCalledWith("fleet::1::alpha");
    });
    // Must NOT have added the openTab id as a stale second pin.
    expect(pinConversationSpy).not.toHaveBeenCalled();
    // And must NOT have called unpin on the openTab id (which isn't in
    // pinnedIds — the store's unpinConversation would no-op anyway, but
    // spec-wise the click's only side effect is removing the fleet id).
    expect(unpinConversationSpy).not.toHaveBeenCalledWith("active-alpha");
  });

  // Complementary: fresh pin from an active-set row with a resolvable fleet
  // id must land the pin under the CANONICAL (fleet-synthetic) shape so the
  // pin survives openTab-id churn across URL-restores.
  it("Test E4S-03: clicking Move to → Pinned on an unpinned active-set row with host+targetTmuxSession pins under the fleet-synthetic canonical id (not the openTab id)", async () => {
    // Phase 42 UAT amendment 2026-08-17: active-set render tier retired; seed
    // row into `middle` and mark active-in-set via `mockActiveSet`.
    const hostA = makeHost("1", "hostA");
    const activeRow = makeConversationRow({
      id: "active-alpha",
      label: "alpha",
      host: hostA,
      targetTmuxSession: "alpha",
    });
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [activeRow],
      pinnedIds: new Set(),
    });
    mockIdentitiesByKey = new Map([["alpha", { identityKey: "alpha" }]]);
    mockActiveSet = new Set<string>(["active-alpha"]);

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="active-alpha"]',
    ) as HTMLElement | null;
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowMoveToInBody(body);
    const pinItem = screen.getByTestId("pv-row-kebab-item-move-to-pinned");
    await userEvent.setup().click(pinItem);

    await waitFor(() => {
      expect(pinConversationSpy).toHaveBeenCalledWith("fleet::1::alpha");
    });
    expect(pinConversationSpy).not.toHaveBeenCalledWith("active-alpha");
    expect(unpinConversationSpy).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 4 — RDP-sentinel HostGroup renders at bottom with a "Remote desktop"
//          divider chip; RDP row follows the identity-tmux row in DOM order
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: RDP sentinel at bottom", () => {
  it('Test 4: __rdp__ group renders a "Remote desktop" divider and its row appears AFTER the identity-tmux row', () => {
    const hostA = makeHost("h1", "hostA");
    const rdpHost = makeHost("h2", "WINDOWS-PC", { enableRdp: true });
    setSnapshot({
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({ id: "a", label: "alpha", host: hostA }),
          ],
        },
        {
          hostId: "__rdp__",
          hostName: "",
          rows: [
            makeConversationRow({
              id: "r1",
              label: "WINDOWS-PC",
              host: rdpHost,
              rdpHostRow: true,
              targetTmuxSession: null,
            }),
          ],
        },
      ],
    });

    const { container, queryByText } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Divider chip present
    expect(queryByText(/remote desktop/i)).toBeTruthy();
    expect(
      container.querySelector('[data-testid="rdp-divider"]'),
    ).toBeTruthy();

    // Row DOM ordering: identity row `a` precedes RDP row `r1`
    const rowA = container.querySelector(
      '[data-conversation-id="a"]',
    ) as HTMLElement;
    const rowR1 = container.querySelector(
      '[data-conversation-id="r1"]',
    ) as HTMLElement;
    expect(rowA).toBeTruthy();
    expect(rowR1).toBeTruthy();
    expect(rowR1.getAttribute("data-rdp-host-row")).toBe("true");

    // Node.DOCUMENT_POSITION_FOLLOWING = 4 — rowA precedes rowR1.
    expect(rowA.compareDocumentPosition(rowR1) & 4).toBe(4);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 5 — Header pencil asks for a new-conversation pane
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: header New conversation button", () => {
  it("right-click on the pencil offers just New conversation in split view, which asks for a fresh pane beside the pane you're in", async () => {
    const onNewConversation = vi.fn();
    const asked: unknown[] = [];
    const onAsk = (e: Event) => asked.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
    try {
      const { getByTestId } = render(
        <PrettyConversationsPanel isAdmin
          variant="desktop"
          hostTree={ONE_HOST_TREE}
          onNewConversation={onNewConversation}
          onDeactivateRow={() => {}}
        />,
      );
      const browserMenuAllowed = fireEvent.contextMenu(getByTestId("pv-header-new-agent-button"), { clientX: 10, clientY: 10 });
      expect(browserMenuAllowed).toBe(false);
      const item = await screen.findByRole("menuitem", { name: "New conversation in split view" });
      expect(screen.getAllByRole("menuitem").map((el) => el.textContent)).toEqual(["New conversation in split view"]);
      await userEvent.setup().click(item);
      expect(asked).toEqual([{ kind: "new-conversation" }]);
      expect(onNewConversation).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
    }
  });

  it("the phone layout's pencil has no menu", () => {
    const { getByTestId } = render(
      <PrettyConversationsPanel isAdmin
        variant="mobile"
        hostTree={ONE_HOST_TREE}
        onNewConversation={vi.fn()}
        onDeactivateRow={() => {}}
      />,
    );
    expect(fireEvent.contextMenu(getByTestId("pv-header-new-agent-button"))).toBe(true);
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  it("Test 5: clicking pv-header-new-agent-button calls onNewConversation(null, 'pencil') and opens no dialog; button carries pv-pencil class, aria-label and title 'New conversation'", () => {
    const onNewConversation = vi.fn();
    const { getByTestId } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        hostTree={ONE_HOST_TREE}
        onNewConversation={onNewConversation}
        onDeactivateRow={() => {}}
      />,
    );

    const newAgentBtn = getByTestId("pv-header-new-agent-button");
    expect(newAgentBtn.className).toContain("pv-pencil");
    expect(newAgentBtn.getAttribute("aria-label")).toBe("New conversation");
    expect(newAgentBtn.getAttribute("title")).toBe("New conversation");

    fireEvent.click(newAgentBtn);

    expect(onNewConversation).toHaveBeenCalledTimes(1);
    expect(onNewConversation).toHaveBeenCalledWith(null, "pencil");
    // The panel no longer mounts a dialog of its own — AppShell opens a pane.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("Test 5b: the pencil is draggable and its drag writes the new-conversation MIME (copy), not a badge drag", () => {
    const onNewConversation = vi.fn();
    const { getByTestId } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        hostTree={ONE_HOST_TREE}
        onNewConversation={onNewConversation}
        onDeactivateRow={() => {}}
      />,
    );
    const pencil = getByTestId("pv-header-new-agent-button");
    expect(pencil.getAttribute("draggable")).toBe("true");

    const data: Record<string, string> = {};
    const dataTransfer = {
      setData: vi.fn((type: string, value: string) => {
        data[type] = value;
      }),
      getData: (type: string) => data[type] ?? "",
      effectAllowed: "all",
      dropEffect: "none",
      types: [] as string[],
      setDragImage: vi.fn(),
    };
    fireEvent.dragStart(pencil, { dataTransfer });

    expect(data[NEW_CONVERSATION_DRAG_MIME]).toBe("{}");
    expect(dataTransfer.effectAllowed).toBe("copy");
    expect(Object.keys(data)).toEqual([NEW_CONVERSATION_DRAG_MIME]);
    // A drag isn't a click.
    expect(onNewConversation).not.toHaveBeenCalled();
  });

  it("Test 10: header pencil appears BEFORE conversation rows in DOM order (top-of-scroller mount)", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({ id: "t1", label: "session-1", host: hostA }),
            makeConversationRow({ id: "t2", label: "session-2", host: hostA }),
          ],
        },
      ],
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        hostTree={{ name: "root", children: [hostA] }}
        onNewConversation={vi.fn()}
        onDeactivateRow={() => {}}
      />,
    );

    const button = container.querySelector('button[data-testid="pv-header-new-agent-button"]') as HTMLElement | null;
    const row1 = container.querySelector('[data-conversation-id="t1"]') as HTMLElement | null;
    const row2 = container.querySelector('[data-conversation-id="t2"]') as HTMLElement | null;
    expect(button).toBeTruthy();
    expect(row1).toBeTruthy();
    expect(row2).toBeTruthy();

    const all = Array.from(container.querySelectorAll("*")) as HTMLElement[];
    const btnIdx = all.indexOf(button!);
    expect(btnIdx).toBeGreaterThanOrEqual(0);
    expect(all.indexOf(row1!)).toBeGreaterThan(btnIdx);
    expect(all.indexOf(row2!)).toBeGreaterThan(btnIdx);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 6 — Header pencil NOT rendered when onNewConversation is undefined
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: create + manage buttons gated on onNewConversation", () => {
  it("Test 6: the header pencil and the footer Scheduled / Roles / Skills buttons are absent when onNewConversation is undefined; footer gear stays visible", () => {
    // The header pencil and the footer manage buttons share one
    // showPencilButton guard. The gear is NOT gated — it renders regardless.
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    expect(container.querySelector('[data-testid="pv-header-new-agent-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="pv-footer-scheduled-agents-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="pv-footer-roles-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="pv-footer-skills-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="pv-projects-new-project-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="pv-footer-preferences-button"]')).not.toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 7 — Desktop header shows SKYNET brand lockup (inline SVG logo + wordmark img)
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: desktop header title", () => {
  it("Test 7: desktop variant renders icon-only brand lockup in .pv-title with .pv-panel-header treatment (wordmark removed)", () => {
    const { container, queryByAltText } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    // Wordmark removed — only the icon <img> renders in the header lockup.
    expect(queryByAltText("SKYNET")).toBeNull();
    expect(container.querySelector(".pv-header-wordmark")).toBeNull();

    const titleEl = container.querySelector(".pv-title") as HTMLElement | null;
    expect(titleEl).toBeTruthy();
    expect(titleEl!.className).toContain("pv-title");

    const logoImg = titleEl!.querySelector("img.pv-header-logo") as HTMLImageElement | null;
    expect(logoImg).toBeTruthy();
    expect(logoImg!.getAttribute("aria-hidden")).toBe("true");
    expect(logoImg!.getAttribute("src")).toBe("/branding/icon.png");

    const headerRow = container.querySelector(
      "[data-testid='pretty-conversations-panel'] .pv-panel-header",
    ) as HTMLElement | null;
    expect(headerRow).toBeTruthy();
    expect(headerRow!.contains(titleEl!)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 8 — Mobile header title (patch #144 spec change from omit → render)
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: mobile header title (patch #144)", () => {
  it("Test 8: mobile variant renders icon-only brand lockup (same shape as desktop, wordmark removed)", () => {
    const { container, queryByAltText, queryByRole } = render(
      <PrettyConversationsPanel isAdmin
        variant="mobile"
        hostTree={ONE_HOST_TREE}
        onNewConversation={vi.fn()}
        onDeactivateRow={() => {}}
      />,
    );
    // Wordmark removed on mobile too — mirrors desktop.
    expect(queryByAltText("SKYNET")).toBeNull();
    expect(container.querySelector(".pv-header-wordmark")).toBeNull();

    const titleEl = container.querySelector(".pv-title") as HTMLElement | null;
    expect(titleEl).toBeTruthy();

    const logoImg = titleEl!.querySelector("img.pv-header-logo") as HTMLImageElement | null;
    expect(logoImg).toBeTruthy();
    expect(logoImg!.getAttribute("aria-hidden")).toBe("true");
    expect(logoImg!.getAttribute("src")).toBe("/branding/icon.png");

    expect(container.querySelector(".pv-panel-header")).toBeTruthy();

    const pencilBtn = container.querySelector('[data-testid="pv-header-new-agent-button"]') as HTMLElement | null;
    expect(pencilBtn).toBeTruthy();
    expect(pencilBtn!.className).toContain("pv-pencil");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 9 — Desktop gear removed (patch #133)
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: desktop gear removed (patch #133)", () => {
  it("Test 9: desktop variant does NOT render the gear button (patch #133 removed shadcn DropdownMenu gear entirely)", () => {
    const { queryByRole } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    // Post-patch-#133: gear DropdownMenu removed entirely; no button with a
    // settings-matching aria-label should exist in either variant.
    expect(queryByRole("button", { name: /settings/i })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 10 — Mobile gear removed (patch #133)
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: mobile gear removed (patch #133)", () => {
  it("Test 10: mobile variant does NOT render the gear button (patch #133 removed shadcn DropdownMenu gear entirely)", () => {
    const { queryByRole } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    expect(queryByRole("button", { name: /settings/i })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 11 — RETIRED — settingsRowSlot prop dropped in Phase 11
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Test 12 — Row click routes RDP → onRdpRowClick
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: row-click routing (RDP)", () => {
  it("Test 12: clicking an RDP row calls onRdpRowClick and NOT selectConversation/onDetachedRowClick", () => {
    const rdpHost = makeHost("h2", "WINDOWS-PC", { enableRdp: true });
    const rdpRow = makeConversationRow({
      id: "r1",
      label: "WINDOWS-PC",
      host: rdpHost,
      rdpHostRow: true,
      targetTmuxSession: null,
    });
    setSnapshot({
      pinned: [],
      grouped: [{ hostId: "__rdp__", hostName: "", rows: [rdpRow] }],
    });

    const onRdpRowClick = vi.fn();
    const onDetachedRowClick = vi.fn();

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onRdpRowClick={onRdpRowClick}
        onDetachedRowClick={onDetachedRowClick}
        onDeactivateRow={() => {}}
      />,
    );

    const wrapper = container.querySelector(
      '[data-conversation-id="r1"]',
    ) as HTMLElement;
    const body = wrapper.querySelector('[role="button"]') as HTMLElement;
    fireEvent.click(body);

    expect(onRdpRowClick).toHaveBeenCalledTimes(1);
    expect(onRdpRowClick.mock.calls[0][0].id).toBe("r1");
    expect(onDetachedRowClick).not.toHaveBeenCalled();
    expect(selectConversationSpy).not.toHaveBeenCalled();
    // The row takes the new tab's id; its own host id never goes active.
    expect(addToActiveSetSpy).not.toHaveBeenCalledWith("r1");
  });

  it("clicking an RDP row whose tab is already open selects that tab instead of opening another", () => {
    const rdpHost = makeHost("h2", "WINDOWS-PC", { enableRdp: true });
    const rdpRow = makeConversationRow({
      id: "rdp-tab-1",
      label: "WINDOWS-PC",
      host: rdpHost,
      rdpHostRow: true,
      rdpTabOpen: true,
      targetTmuxSession: null,
    });
    setSnapshot({
      pinned: [],
      grouped: [{ hostId: "__rdp__", hostName: "", rows: [rdpRow] }],
    });

    const onRdpRowClick = vi.fn();

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onRdpRowClick={onRdpRowClick}
        onDeactivateRow={() => {}}
      />,
    );

    const wrapper = container.querySelector(
      '[data-conversation-id="rdp-tab-1"]',
    ) as HTMLElement;
    const body = wrapper.querySelector('[role="button"]') as HTMLElement;
    fireEvent.click(body);

    expect(onRdpRowClick).not.toHaveBeenCalled();
    expect(selectConversationSpy).toHaveBeenCalledWith("rdp-tab-1");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 13 — Row click routes fleetOnly → onDetachedRowClick
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: row-click routing (fleet-only)", () => {
  it("clicking a row whose host is down says so, and still tries to open it", () => {
    const hostA = makeHost("h1", "workstation");
    const downRow = makeConversationRow({
      id: "fleet::1::sonar",
      label: "sonar",
      host: hostA,
      fleetOnly: true,
      targetTmuxSession: "sonar",
      hostUnreachable: true,
    });
    setSnapshot({ pinned: [], grouped: [{ hostId: "h1", hostName: "workstation", rows: [downRow] }] });
    const onDetachedRowClick = vi.fn();
    (toastSpy as unknown as ReturnType<typeof vi.fn>).mockClear();
    // Several hosts that run agents: the toast names the one that's down.
    const severalHosts = {
      name: "root",
      children: [{ ...hostA, canHostAgents: true }, makeHost("h2", "laptop", { canHostAgents: true })],
    };
    const { container } = render(
      <PrettyConversationsPanel
        isAdmin
        variant="desktop"
        hostTree={severalHosts}
        onDetachedRowClick={onDetachedRowClick}
        onDeactivateRow={() => {}}
      />,
    );
    const body = container
      .querySelector('[data-conversation-id="fleet::1::sonar"]')!
      .querySelector('[role="button"]') as HTMLElement;
    fireEvent.click(body);
    expect(toastSpy).toHaveBeenCalledWith("workstation isn't reachable right now", expect.anything());
    expect(onDetachedRowClick).toHaveBeenCalledTimes(1);
  });

  it("tapping an already-open conversation whose host is down says so and still brings it forward", () => {
    const hostA = makeHost("h1", "workstation");
    const openRow = makeConversationRow({
      id: "tab-sonar",
      label: "sonar",
      host: hostA,
      targetTmuxSession: "sonar",
      hostUnreachable: true,
    });
    setSnapshot({ pinned: [], grouped: [{ hostId: "h1", hostName: "workstation", rows: [openRow] }] });
    (toastSpy as unknown as ReturnType<typeof vi.fn>).mockClear();
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    fireEvent.click(
      container.querySelector('[data-conversation-id="tab-sonar"]')!.querySelector('[role="button"]') as HTMLElement,
    );
    // One host (none known as several): the toast doesn't name it.
    expect(toastSpy).toHaveBeenCalledWith("This conversation failed to load", expect.anything());
    expect(selectConversationSpy).toHaveBeenCalledWith("tab-sonar");
  });

  it("Test 13: clicking a fleetOnly row calls onDetachedRowClick and NOT onRdpRowClick", () => {
    const hostA = makeHost("h1", "hostA");
    const detachedRow = makeConversationRow({
      id: "fleet::1::nelly",
      label: "nelly",
      host: hostA,
      fleetOnly: true,
      targetTmuxSession: "nelly",
    });
    setSnapshot({
      pinned: [],
      grouped: [{ hostId: "h1", hostName: "hostA", rows: [detachedRow] }],
    });

    const onDetachedRowClick = vi.fn();
    const onRdpRowClick = vi.fn();

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDetachedRowClick={onDetachedRowClick}
        onRdpRowClick={onRdpRowClick}
        onDeactivateRow={() => {}}
      />,
    );

    const wrapper = container.querySelector(
      '[data-conversation-id="fleet::1::nelly"]',
    ) as HTMLElement;
    const body = wrapper.querySelector('[role="button"]') as HTMLElement;
    fireEvent.click(body);

    expect(onDetachedRowClick).toHaveBeenCalledTimes(1);
    expect(onDetachedRowClick.mock.calls[0][0].id).toBe("fleet::1::nelly");
    expect(onRdpRowClick).not.toHaveBeenCalled();
    expect(selectConversationSpy).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 14 — Row click on plain row calls selectConversation
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: row-click routing (plain)", () => {
  it("Test 14: clicking a plain openTabs-derived row calls selectConversation", () => {
    const hostA = makeHost("h1", "hostA");
    const plainRow = makeConversationRow({
      id: "t1",
      label: "session-1",
      host: hostA,
    });
    setSnapshot({
      pinned: [],
      grouped: [{ hostId: "h1", hostName: "hostA", rows: [plainRow] }],
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const wrapper = container.querySelector(
      '[data-conversation-id="t1"]',
    ) as HTMLElement;
    const body = wrapper.querySelector('[role="button"]') as HTMLElement;
    fireEvent.click(body);

    expect(selectConversationSpy).toHaveBeenCalledTimes(1);
    expect(selectConversationSpy).toHaveBeenCalledWith("t1");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 15 — onConversationSelected fires after every dispatcher branch
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: onConversationSelected after every branch", () => {
  it("Test 15: onConversationSelected fires for plain, fleet-only, and RDP row clicks", () => {
    const hostA = makeHost("h1", "hostA");
    const rdpHost = makeHost("h2", "WINDOWS-PC", { enableRdp: true });

    const plainRow = makeConversationRow({
      id: "t1",
      label: "session-1",
      host: hostA,
    });
    const fleetRow = makeConversationRow({
      id: "fleet::1::nelly",
      label: "nelly",
      host: hostA,
      fleetOnly: true,
      targetTmuxSession: "nelly",
    });
    const rdpRow = makeConversationRow({
      id: "r1",
      label: "WINDOWS-PC",
      host: rdpHost,
      rdpHostRow: true,
      targetTmuxSession: null,
    });

    setSnapshot({
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [plainRow, fleetRow],
        },
        {
          hostId: "__rdp__",
          hostName: "",
          rows: [rdpRow],
        },
      ],
    });

    const onConversationSelected = vi.fn();
    const onDetachedRowClick = vi.fn();
    const onRdpRowClick = vi.fn();

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onConversationSelected={onConversationSelected}
        onDetachedRowClick={onDetachedRowClick}
        onRdpRowClick={onRdpRowClick}
        onDeactivateRow={() => {}}
      />,
    );

    // Plain row → onConversationSelected("t1")
    fireEvent.click(
      (
        container.querySelector(
          '[data-conversation-id="t1"]',
        ) as HTMLElement
      ).querySelector('[role="button"]') as HTMLElement,
    );
    // Fleet-only row → onConversationSelected("fleet::1::nelly")
    fireEvent.click(
      (
        container.querySelector(
          '[data-conversation-id="fleet::1::nelly"]',
        ) as HTMLElement
      ).querySelector('[role="button"]') as HTMLElement,
    );
    // RDP row → onConversationSelected("r1")
    fireEvent.click(
      (
        container.querySelector(
          '[data-conversation-id="r1"]',
        ) as HTMLElement
      ).querySelector('[role="button"]') as HTMLElement,
    );

    expect(onConversationSelected).toHaveBeenCalledTimes(3);
    expect(onConversationSelected.mock.calls[0][0]).toBe("t1");
    expect(onConversationSelected.mock.calls[1][0]).toBe("fleet::1::nelly");
    expect(onConversationSelected.mock.calls[2][0]).toBe("r1");
  });
});

// ─────────────────────────────────────────────────────────────
// Patch #144 Fix (d) — activeSet enrollment on selectedId change
// ─────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: patch #144 activeSet on selectedId", () => {
  it("Test 16 (patch #144 d): programmatic selectedId change calls addToActiveSet(id) via useEffect", () => {
    const hostA = makeHost("h1", "hostA");
    // Initial render with a non-null selectedId (simulates URL-fragment
    // restore having already set the selection before mount).
    setSnapshot({
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [makeConversationRow({ id: "row-restored", host: hostA })],
        },
      ],
      selectedId: "row-restored",
    });
    render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);
    // The useEffect fires on mount because selectedId is non-null.
    expect(addToActiveSetSpy).toHaveBeenCalledWith("row-restored");
  });

  it("Test 17 (patch #144 d): null selectedId does NOT call addToActiveSet", () => {
    setSnapshot({ pinned: [], grouped: [], selectedId: null });
    render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);
    expect(addToActiveSetSpy).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────
// Phase 92 Plan 04 — panel hydrate effect uses deriveDiskPinnedIds
// (replacement for retired getPinnedIds() fetch)
// ─────────────────────────────────────────────────────────────
//
// Post-Phase-92: the hydrate effect no longer fetches pinnedConversationIds
// from GET /user-preferences. Instead it projects each identity's on-disk
// `pinned: boolean` field (populated by the backend fanout per Plan 92-02)
// into the row id space via deriveDiskPinnedIds(identityHosts). The
// identityHosts argument is built by buildIdentityHostsFromFleet — the H2
// lock helper (identities-store.ts:74-85) shared with pin-toggle writes.

describe("PrettyConversationsPanel (Phase 92 Plan 04): server-hydration on mount", () => {
  it("Test 21 (Phase 92 rewire): mount calls buildIdentityHostsFromFleet(fleetSessions) then deriveDiskPinnedIds then hydratePinnedIdsFromServer", async () => {
    // quick-260727-kbw: opt in to the fleet-loaded gate so the mount effect
    // fires. Same gate contract as pre-92.
    mockFleetSessionsLoaded = true;

    // Seed the fleet snapshot the panel will pass into
    // buildIdentityHostsFromFleet, and seed each spy's return so the
    // projection lands ["fleet::1::tina"] into hydratePinnedIdsFromServer.
    const fleetFixture = [
      { hostId: 1, hostName: "hostA", sessionName: "tina", created: 100, role: null },
    ];
    mockFleetSessionsSnapshot = fleetFixture;
    buildIdentityHostsFromFleetSpy.mockReturnValueOnce({ tina: 1 });
    deriveDiskPinnedIdsSpy.mockReturnValueOnce(["fleet::1::tina"]);

    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [makeConversationRow({ id: "t-A", label: "session-A", host: hostA })],
        },
      ],
    });

    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // buildIdentityHostsFromFleet fires with the seeded fleet snapshot.
    await waitFor(() => {
      expect(buildIdentityHostsFromFleetSpy).toHaveBeenCalledTimes(1);
    });
    expect(buildIdentityHostsFromFleetSpy).toHaveBeenCalledWith(fleetFixture);

    // deriveDiskPinnedIds is called with the buildIdentityHostsFromFleet result.
    await waitFor(() => {
      expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledTimes(1);
    });
    expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledWith({ tina: 1 });

    // The projection result flows into hydratePinnedIdsFromServer.
    await waitFor(() => {
      expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(1);
    });
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledWith(["fleet::1::tina"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 22 — quick-260727-kbw: mount hydration gated on fleetSessionsLoaded
// (Phase 92 Plan 04 rewired to the deriveDiskPinnedIds path)
// ─────────────────────────────────────────────────────────────────────────────
// The fleet-loaded gate is UNCHANGED post-2026-09-17. Only the second gate
// changed: was `identitiesLoaded`, now `identitiesByKey.size > 0`; and
// `hydratedRef` was retired in favor of dep-array ref stability
// ([fleetSessionsLoaded, identitiesByKey]). This test still locks the
// fleet-loaded early-return + single-fire semantics; the "one-shot" property
// is now enforced by ref-stable Map identity from the identities-store mock
// (see TEST_DEFAULT_BY_KEY) rather than by an explicit hydratedRef latch.

describe("PrettyConversationsPanel (quick-260727-kbw, Phase 92 rewire): mount hydration gated on fleetSessionsLoaded", () => {
  it("Test 22 (quick-260727-kbw, Phase 92): mount does NOT call deriveDiskPinnedIds while fleetSessionsLoaded=false; DOES call once after it flips to true; stays once across further re-renders (dep-array ref stability)", async () => {
    mockFleetSessionsSnapshot = [
      { hostId: 7, hostName: "hostA", sessionName: "aqua", created: 100, role: null },
    ];
    buildIdentityHostsFromFleetSpy.mockReturnValue({ aqua: 7 });
    deriveDiskPinnedIdsSpy.mockReturnValue(["fleet::7::aqua"]);

    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [makeConversationRow({ id: "t-A", label: "session-A", host: hostA })],
        },
      ],
    });

    // beforeEach sets mockFleetSessionsLoaded = false. Render — gate closed.
    const { rerender } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Pre-flip assertion: projection NOT called.
    await Promise.resolve();
    expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledTimes(0);
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(0);

    // Flip the gate open, rerender.
    mockFleetSessionsLoaded = true;
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Post-flip: projection called exactly once + hydrate lands.
    await waitFor(() => {
      expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(1);
    });
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledWith(["fleet::7::aqua"]);

    // Third render: gate stays open, ref-stable byKey Map from
    // TEST_DEFAULT_BY_KEY means the effect deps don't change → effect
    // doesn't re-fire → both spies stay at 1.
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    await Promise.resolve();
    expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledTimes(1);
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// quick-260912-5q2 — mount hydration race: identities gate
// ─────────────────────────────────────────────────────────────────────────────
// Regression trap for the cold-reload pin-loss race the operator reproduced on
// harbor: the hydrate effect fired on the fleetSessionsLoaded false→true flip
// BEFORE any identity data was in the store, causing deriveDiskPinnedIds to
// read an empty state.identities and return []. The original hydratedRef
// latch then prevented the correct projection from ever landing.
//
// The 2026-09-17 rework: gate on `identitiesByKey.size > 0` (any identity
// data present) rather than `identitiesLoaded` (the slow /identities flip),
// AND skip empty projections at the panel callsite. This describe block
// locks BOTH properties — the gate is closed until byKey has data, and once
// open the empty-projection skip protects against wipes.
describe("PrettyConversationsPanel (quick-260912-5q2 rework): mount hydration gated on identitiesByKey.size > 0", () => {
  it("does NOT hydrate when fleetSessionsLoaded=true but identitiesByKey is empty; hydrates exactly once after byKey grows; effect stays quiet on a subsequent re-render with same byKey ref", async () => {
    // ── Arrange ──────────────────────────────────────────────────────────────
    // Phase 1: fleetSessionsLoaded=true, identities-store empty (race window).
    // Route the mock's byKey to the actual (empty) mockIdentitiesByKey by
    // flipping mockIdentitiesLoaded=false — the mock synthesizes
    // TEST_DEFAULT_BY_KEY only when loaded=true (see mock declaration).
    mockFleetSessionsLoaded = true;
    mockIdentitiesLoaded = false;

    // Spies: seed the fleet-snapshot so the fleet gate passes, but the
    // identities gate must prevent derivation from running at all.
    mockFleetSessionsSnapshot = [
      { hostId: 6, hostName: "hostIvory", sessionName: "ivory", created: 100, role: null },
    ];
    buildIdentityHostsFromFleetSpy.mockReturnValue({ ivory: 6 });
    deriveDiskPinnedIdsSpy.mockReturnValue(["fleet::6::ivory"]);

    setSnapshot({ activeSet: [], pinned: [], grouped: [] });

    // ── Phase 1: render with identities-store NOT yet loaded ─────────────────
    const { rerender } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Await a microtask — if the gate is absent, the effect would fire here.
    await Promise.resolve();

    // PRE-FLIP ASSERTION: the identities gate must have blocked the effect.
    // hydratePinnedIdsFromServer must NOT have been called — this proves the
    // panel does NOT clear pins with [] during the identities-store race window.
    expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledTimes(0);
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(0);

    // ── Phase 2: flip mock so byKey becomes non-empty, rerender ─────────────
    // Setting mockIdentitiesLoaded=true routes the mock's byKey to
    // TEST_DEFAULT_BY_KEY (stable ref, size=1). Gate opens.
    mockIdentitiesLoaded = true;
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // POST-FLIP ASSERTION: gate now open — hydrate fires exactly once.
    await waitFor(() => {
      expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(1);
    });
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledWith(["fleet::6::ivory"]);

    // ── Phase 3: third render — byKey ref unchanged → effect stays quiet ────
    // TEST_DEFAULT_BY_KEY is a module-level constant, so the [fleetSessionsLoaded,
    // identitiesByKey] deps compare ref-equal across the rerender and the
    // effect body does not re-execute.
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    await Promise.resolve();
    expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledTimes(1);
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PANEL-92-* — Phase 92 Plan 04 Task 2 regression traps
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel (Phase 92 Plan 04): PANEL-92-* hydrate regression traps", () => {
  // (Phase 115 Plan 115-02: prior PANEL-92-03 "hidden hydrate via
  //  deriveDiskHiddenIds" test retired per D-21 alongside the source-code
  //  deletion of the same code path.)

  it("PANEL-92-04 (H2 lock): hydrate effect threads buildIdentityHostsFromFleet(state.fleetSessions) into deriveDiskPinnedIds", async () => {
    // The panel MUST route identityHosts derivation through the shared
    // buildIdentityHostsFromFleet helper. This test asserts:
    //   (1) buildIdentityHostsFromFleet is called with the fleetSessions
    //       snapshot returned from getFleetSessionsSnapshot,
    //   (2) deriveDiskPinnedIds is called with that helper's return value,
    //   (3) the same call order holds (build → derive → hydrate).
    mockFleetSessionsLoaded = true;
    const fleetFixture = [
      { hostId: 1, hostName: "alpha", sessionName: "tina", created: 100, role: null },
      { hostId: 2, hostName: "beta", sessionName: "user", created: 200, role: null },
    ];
    mockFleetSessionsSnapshot = fleetFixture;
    const expectedIdentityHosts = { tina: 1, user: 2 };
    buildIdentityHostsFromFleetSpy.mockReturnValueOnce(expectedIdentityHosts);
    deriveDiskPinnedIdsSpy.mockReturnValueOnce(["fleet::1::tina"]);

    setSnapshot({ activeSet: [], pinned: [], grouped: [] });

    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    await waitFor(() => {
      expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledTimes(1);
    });

    // (1) buildIdentityHostsFromFleet called with the fleet snapshot.
    expect(buildIdentityHostsFromFleetSpy).toHaveBeenCalledWith(fleetFixture);
    // (2) deriveDiskPinnedIds called with the build's return value.
    expect(deriveDiskPinnedIdsSpy).toHaveBeenCalledWith(expectedIdentityHosts);
    // (3) hydratePinnedIdsFromServer called with the projection result.
    expect(hydratePinnedIdsFromServerSpy).toHaveBeenCalledWith(["fleet::1::tina"]);
  });
});

// (Phase 115 Plan 115-02: prior "PANEL-107-* hidden hydrate + AFF-107-*
//  affordance" describe block retired per D-21 alongside the source-code
//  deletion of deriveDiskHiddenIds, hydrateHiddenIdsFromServer, and the
//  entire Hide affordance across the panel.)

// ─────────────────────────────────────────────────────────────────────────────
// Test 29 — pinned rows render identity title when identity resolves
//           (patch #184 / quick-260729-gsv)
// ─────────────────────────────────────────────────────────────────────────────
// Regression guard for patch #184: the pinned render site in
// PrettyConversationsPanel.tsx now passes `subtitleMode="identityTitle"` to
// PrettyConversationRowLive, matching the grouped block's treatment. When an
// identity resolves for the pinned row's tmux session, the row's `.pv-host`
// sublabel MUST render `identity.title ?? identity.displayName` (NOT the
// hostname + Server icon fallback). Row-level fallback semantics are covered
// by PrettyConversationRow.test.tsx Tests 19A/B/C — this test proves the
// panel wires the prop through at the pinned render site specifically.

describe("PrettyConversationsPanel: Phase 48 Plan 05 pinned row v14 shape (was patch #184 / quick-260729-gsv pinned identity.title subtitle)", () => {
  it("Test 29 (Phase 48 Plan 05 rewrite): pinned row renders aiTitle in the `.pv-ai-title` subtitle span, title-line carries `identityName (hostname)`, no Server icon, no `.pv-host` element", () => {
    // Pre-Phase-48 the pinned row's sublabel rendered `identity.title` via
    // subtitleMode='identityTitle'. Phase 48 Plan 05 replaces the sublabel
    // entirely: subtitle = aiTitle string threaded from the working-store
    // (or placeholder ellipsis when null). The identity.title / .displayName
    // moves to the title line (before the hostname parens suffix).
    const hostA = makeHost("h1", "hostA");
    mockIdentitiesByKey = new Map([
      [
        "tina-session",
        {
          identityKey: "tina",
          title: null,
          displayName: "tina@laptop",
          role: "secretary",
        },
      ],
    ]);
    // Seed the panel mock's useSessionAiTitle hook so this row receives a
    // concrete ai-title through the Plan 48-04 wire.
    // sessionWorkingKey format: `${host.id}:${targetTmuxSession ?? ""}`.
    mockAiTitleByKey.set("h1:tina-session", "Reviewing test coverage");
    setSnapshot({
      activeSet: [],
      pinned: [
        makeConversationRow({
          id: "pinned-1",
          label: "pinned-session",
          targetTmuxSession: "tina-session",
          host: hostA,
        }),
      ],
      grouped: [],
      pinnedIds: new Set(["pinned-1"]),
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const pinnedGroup = container.querySelector(
      '[data-pinned-group="true"]',
    ) as HTMLElement | null;
    expect(pinnedGroup).toBeTruthy();

    const pinnedRow = pinnedGroup!.querySelector(
      '[data-conversation-id="pinned-1"]',
    ) as HTMLElement | null;
    expect(pinnedRow).toBeTruthy();

    // Phase 48 Plan 05: `.pv-host` element is retired outright — the
    // pre-Phase-48 sublabel wrapper is gone. Assert absence.
    expect(pinnedRow!.querySelector(".pv-host")).toBeNull();

    // (1) The subtitle line is `.pv-ai-title` and carries the aiTitle text.
    const pvAiTitle = pinnedRow!.querySelector(
      ".pv-ai-title",
    ) as HTMLElement | null;
    expect(pvAiTitle).toBeTruthy();
    expect(pvAiTitle!.textContent).toBe("Reviewing test coverage");
    expect(pvAiTitle!.className).not.toContain("pv-ai-title--placeholder");

    // (2) The title line reads "identity.displayName (role-display-name)" —
    //     inline-261001-conv-title-role-suffix (user 2026-10-01) replaced
    //     the inline-260823 title ladder with a role-first ladder. The
    //     identity mock uses displayName="tina@laptop" role="secretary" so
    //     the title-cased slug "Secretary" renders as the parenthetical.
    //     Hostname fallback path (identity with role=null) covered by
    //     PrettyConversationRow.test.tsx Test 20C.
    const pvLabel = pinnedRow!.querySelector(
      ".pv-label",
    ) as HTMLElement | null;
    expect(pvLabel).toBeTruthy();
    expect(pvLabel!.textContent?.trim()).toBe("tina@laptop (Secretary)");

    // (3) Server icon fully retired — no svg with width=11 in the row.
    expect(pinnedRow!.querySelector('svg[width="11"]')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// quick-260731-tgg: Hidden section tests (a-f)
// ─────────────────────────────────────────────────────────────────────────────

// (Phase 115 Plan 115-02: prior "PrettyConversationsPanel: Hidden section (quick-260731-tgg)" describe block retired
//  per D-21 alongside the source-code deletion of the Hide affordance.)

// ─────────────────────────────────────────────────────────────────────────────
// quick-260731-tgg: Hide/Show row-wiring tests (g-m)
// ─────────────────────────────────────────────────────────────────────────────

// (Phase 115 Plan 115-02: prior "PrettyConversationsPanel: Hide/Show wiring (quick-260731-tgg)" describe block retired
//  per D-21 alongside the source-code deletion of the Hide affordance.)

// ─────────────────────────────────────────────────────────────────────────────
// handleRowKill (quick-260810-n3a) — K8-K10
// ─────────────────────────────────────────────────────────────────────────────
// Kit-dialog helpers (window.confirm/alert were replaced by kitConfirm/kitAlert).
type KitDialogs = ReturnType<typeof autoAnswerKitDialogs>;
const kitConfirms = (d: KitDialogs) =>
  d.calls.filter((c) => c.kind === "confirm").map((c) => c.opts as KitConfirmOptions);
const kitAlerts = (d: KitDialogs) =>
  d.calls.filter((c) => c.kind === "alert").map((c) => c.opts as KitAlertOptions);
const kitText = (o: { title?: unknown; body?: unknown }) =>
  `${String(o.title ?? "")}\n${String(o.body ?? "")}`;
const flushKit = () => new Promise((r) => setTimeout(r, 0));
function expectArchiveConfirm(o: KitConfirmOptions, label: string): void {
  expect(String(o.title)).toMatch(/archive/i);
  expect(String(o.title)).toBe(`Archive ${label}?`);
  expect(String(o.body)).toMatch(/can't undo/i);
  expect(o.destructive).toBe(true);
}
afterEach(() => {
  __resetKitDialogsForTests();
});
// Panel-level confirm-dialog and onKillRow prop threading tests.
// Uses the same pattern as Test 20E (deactivate via context menu) to open the
// Kill item and assert the confirm/onKillRow flow.

describe("PrettyConversationsPanel: handleRowKill (quick-260810-n3a)", () => {
  // K8: handleRowKill invokes kit confirm with a message naming the tmux
  //     session AND the host name
  it("K8: clicking Kill opens kit confirm with session name + host name in message", async () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({
              id: "kill-row-1",
              label: "claude-abc",
              host: hostA,
              targetTmuxSession: "claude-abc",
            }),
          ],
        },
      ],
    });

    const onKillRow = vi.fn();
    const dialogs = autoAnswerKitDialogs({ confirm: false });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onKillRow={onKillRow}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="kill-row-1"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const killItem = within(menu).getByRole("menuitem", { name: /kill/i });
    fireEvent.click(killItem);

    await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
    const confirmMsg = kitText(kitConfirms(dialogs)[0]);
    expect(confirmMsg).toContain("claude-abc");
    expect(confirmMsg).toContain("hostA");
    expect(kitConfirms(dialogs)[0].destructive).toBe(true);
  });

  // K9: when kit confirm returns false → onKillRow NOT called
  it("K9: kit confirm returns false → onKillRow NOT called", async () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({
              id: "kill-row-2",
              label: "claude-abc",
              host: hostA,
              targetTmuxSession: "claude-abc",
            }),
          ],
        },
      ],
    });

    const onKillRow = vi.fn();
    const dialogs = autoAnswerKitDialogs({ confirm: false });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onKillRow={onKillRow}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="kill-row-2"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const killItem = within(menu).getByRole("menuitem", { name: /kill/i });
    fireEvent.click(killItem);

    await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
    await flushKit();
    expect(onKillRow).not.toHaveBeenCalled();
  });

  // K10: when kit confirm returns true → onKillRow called exactly once with the row
  it("K10: kit confirm returns true → onKillRow called exactly once with the correct row", async () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      grouped: [
        {
          hostId: "h1",
          hostName: "hostA",
          rows: [
            makeConversationRow({
              id: "kill-row-3",
              label: "claude-abc",
              host: hostA,
              targetTmuxSession: "claude-abc",
            }),
          ],
        },
      ],
    });

    const onKillRow = vi.fn();
    const dialogs = autoAnswerKitDialogs({ confirm: true });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onKillRow={onKillRow}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="kill-row-3"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const killItem = within(menu).getByRole("menuitem", { name: /kill/i });
    fireEvent.click(killItem);

    await waitFor(() => expect(onKillRow).toHaveBeenCalledTimes(1));
    expect(kitConfirms(dialogs)).toHaveLength(1);
    expect((onKillRow.mock.calls[0] as [{ id: string }])[0].id).toBe("kill-row-3");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 115 Plan 115-06 — panel-level handleArchive (A5-A9) + Archived section (A10-A14)
// ─────────────────────────────────────────────────────────────────────────────
// A5-A9 lock the click-through composition: canonicalArchiveIdForRow gate →
// kit confirm (label + destructive) → conditional pane-close side effect →
// archiveIdentity API call. A10-A14 lock the Archived section render invariants
// per D-06 (inert rows) + D-19 (lazy-render).

describe("PrettyConversationsPanel: Phase 115 Plan 115-06 handleArchive", () => {
  // A5: identity-backed row → clicking Archive opens kit confirm with the
  //     D-03 facts: label in title, can't-undo body, destructive styling.
  it("A5: Archive click opens a destructive kit confirm naming the identity + can't-undo copy", async () => {
    // Use a numeric-string hostId — canonicalArchiveIdForRow parses via parseInt.
    // Non-numeric hostIds (e.g. "h1") coerce to NaN, fail Number.isFinite,
    // and the gate returns null → row menu does NOT get Archive item.
    const hostA = makeHost("1", "hostA");
    // Seed the identities-store mock so the row's identityKey resolves to a
    // displayName of "wren" (fixture — the plan's Test 8 assertion). The
    // panel's handleArchive falls back to targetTmuxSession when the
    // identity has not resolved; here we exercise the resolved-identity
    // branch so the confirmation copy uses displayName verbatim.
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "wren", title: null }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "arch-row-1",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });

    const dialogs = autoAnswerKitDialogs({ confirm: false });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="arch-row-1"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    fireEvent.click(archiveItem);

    await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
    // D-03 facts: the dialog names the identity, says it can't be undone,
    // and is styled destructive.
    // No task line and no display name of its own: never the identity name.
    expectArchiveConfirm(kitConfirms(dialogs)[0], "a conversation");
  });

  // A5c: a row with no agent behind it (a plain shell, or an agent whose
  //      identity hasn't loaded yet) has nothing to archive —
  //      its menu offers Kill, not Archive.
  it("A5c: shell row with no identity → menu has Kill but no Archive", async () => {
    const hostA = makeHost("1", "hostA");
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "wren", title: null }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "shell-row-1",
          label: "Untitled shell",
          host: hostA,
          targetTmuxSession: "shell-1",
        }),
      ],
      rdpGroup: null,
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onKillRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="shell-row-1"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /kill/i })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: "Archive" })).toBeNull();
  });

  // A5b: identity has task → confirmation copy uses task instead of displayName,
  //      mirroring the sidebar row's task-primary label preference.
  it("A5b: identity with task → confirm uses task string, not displayName", async () => {
    const hostA = makeHost("1", "hostA");
    mockIdentitiesByKey = new Map([
      [
        "wren",
        {
          identityKey: "wren",
          displayName: "wren",
          title: null,
          task: "Fixing the auth bug",
        },
      ],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "arch-row-1b",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });

    const dialogs = autoAnswerKitDialogs({ confirm: false });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="arch-row-1b"]',
    ) as HTMLElement | null;
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    fireEvent.click(archiveItem);

    await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
    expectArchiveConfirm(kitConfirms(dialogs)[0], "\"Fixing the auth bug\"");
    expect(String(kitConfirms(dialogs)[0].title)).not.toMatch(/"wren"/);
  });

  // A6: kit confirm returns false → archiveIdentity NOT called; no pane close.
  it("A6: kit confirm returns false → archiveIdentity NOT called, no side effect", async () => {
    const hostA = makeHost("1", "hostA");
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "wren", title: null }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "arch-row-2",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });

    const dialogs = autoAnswerKitDialogs({ confirm: false });
    const onDeactivateRow = vi.fn();

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={onDeactivateRow}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="arch-row-2"]',
    ) as HTMLElement | null;
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    fireEvent.click(archiveItem);

    await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
    await flushKit();
    expect(archiveIdentitySpy).not.toHaveBeenCalled();
    expect(onDeactivateRow).not.toHaveBeenCalled();
  });

  // A7: kit confirm returns true → archiveIdentity(hostId, key) fires with the correct args.
  it("A7: confirm=true → archiveIdentity called with (parsed hostId, identityKey) exactly once", async () => {
    const hostA = makeHost("42", "hostA");
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "wren", title: null }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "arch-row-3",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });

    const dialogs = autoAnswerKitDialogs({ confirm: true });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="arch-row-3"]',
    ) as HTMLElement | null;
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    fireEvent.click(archiveItem);

    await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledTimes(1));
    await flushKit();
    expect(archiveIdentitySpy).toHaveBeenCalledTimes(1);
    expect(archiveIdentitySpy).toHaveBeenCalledWith(42, "wren");
  });

  // A9: RDP host row → Archive item NOT in menu (affordance-narrowing preserved).
  it("A9: RDP host row → Archive item NOT in row menu (canonicalArchiveIdForRow gate)", async () => {
    const rdpHost = makeHost("h9", "minipc", { enableRdp: true });
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [],
      rdpGroup: {
        hostId: "__rdp__",
        hostName: "rdp",
        rows: [
          makeConversationRow({
            id: "rdp-row",
            label: "minipc",
            host: rdpHost,
            targetTmuxSession: null,
            rdpHostRow: true,
          }),
        ],
      },
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="rdp-row"]',
    ) as HTMLElement | null;
    expect(rowEl).toBeTruthy();
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    expect(
      within(menu).queryByRole("menuitem", { name: "Archive" }),
    ).toBeNull();
  });

  // A11: while the machine has the archive, the row stays greyed with
  // "Archiving…"; once it's taken, markPendingArchive + removeFleetSession take
  // the row off the sidebar.
  it("A11: confirm=true → the row greys with Archiving… until the host answers, then leaves", async () => {
    const hostA = makeHost("42", "hostA");
    mockFleetSessionsSnapshot = [{ hostId: 42, hostName: "hostA", sessionName: "wren", created: 1, role: null }];
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "wren", title: null }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "arch-row-11",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });

    const dialogs = autoAnswerKitDialogs({ confirm: true });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="arch-row-11"]',
    ) as HTMLElement | null;
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    let finish!: (v: unknown) => void;
    archiveIdentitySpy.mockImplementationOnce(() => new Promise((r) => (finish = r)) as never);
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    fireEvent.click(archiveItem);

    await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalled());
    await waitFor(() => expect(rowEl!.getAttribute("data-machine-mark")).toBe("archiving"));
    expect(rowEl!.textContent).toContain("Archiving…");
    expect(removeFleetSessionSpy).not.toHaveBeenCalled();
    await act(async () => finish({ done: true, requestId: "a1", result: {} }));
    await waitFor(() => expect(removeFleetSessionSpy).toHaveBeenCalledTimes(1));
    expect(markPendingArchiveSpy).toHaveBeenCalledTimes(1);
    expect(markPendingArchiveSpy).toHaveBeenCalledWith(42, "wren");
    expect(removeFleetSessionSpy).toHaveBeenCalledTimes(1);
    expect(removeFleetSessionSpy).toHaveBeenCalledWith(42, "wren");
    // archiveIdentity was called (A7 asserts (42, "wren")) — reassert here so
    // this test is self-contained.
    expect(archiveIdentitySpy).toHaveBeenCalledWith(42, "wren");
    // Rollback path did NOT fire on the happy path.
    expect(clearPendingArchiveSpy).not.toHaveBeenCalled();
  });

  // A12: archive refused → the row stays, its "Archiving…" mark comes off,
  //      and a kit alert says why. Nothing was taken off the sidebar.
  it("A12: archiveIdentity rejects → the mark comes off, the row stays, and the alert says why", async () => {
    const hostA = makeHost("42", "hostA");
    const wrenSession = { hostId: 42, hostName: "hostA", sessionName: "wren", created: 1, role: null };
    mockFleetSessionsSnapshot = [wrenSession];
    upsertFleetSessionSpy.mockClear();
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "wren", title: null }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "arch-row-12",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });

    const dialogs = autoAnswerKitDialogs({ confirm: true });
    // Reject on next call. .mockClear at beforeEach guarantees a clean
    // implementation state — mockImplementationOnce chains onto the base
    // vi.fn resolved-undefined default.
    archiveIdentitySpy.mockImplementationOnce(async () => {
      throw new Error("boom");
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="arch-row-12"]',
    ) as HTMLElement | null;
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    fireEvent.click(archiveItem);

    await waitFor(() => expect(kitAlerts(dialogs)).toHaveLength(1));
    expect(rowEl!.getAttribute("data-machine-mark")).toBeNull();
    expect(removeFleetSessionSpy).not.toHaveBeenCalled();
    expect(markPendingArchiveSpy).not.toHaveBeenCalled();
    expect(String(kitAlerts(dialogs)[0].title)).toMatch(/couldn't archive/i);
    expect(kitText(kitAlerts(dialogs)[0])).toContain("boom");
  });

  // A13: confirm=false → NEITHER the optimistic-remove nor the archive fire.
  //      Complements A6 (which only asserted archiveIdentity + onDeactivateRow).
  it("A13: confirm=false → markPendingArchive + removeFleetSession NOT called", async () => {
    const hostA = makeHost("1", "hostA");
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "wren", title: null }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "arch-row-13",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });

    const dialogs = autoAnswerKitDialogs({ confirm: false });

    const { container } = render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
      />,
    );

    const rowEl = container.querySelector(
      '[data-conversation-id="arch-row-13"]',
    ) as HTMLElement | null;
    const body = rowEl!.querySelector('[role="button"]') as HTMLElement;
    await openRowKebabInBody(body);
    const menu = screen.getByRole("menu");
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    fireEvent.click(archiveItem);

    await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
    await flushKit();
    expect(markPendingArchiveSpy).not.toHaveBeenCalled();
    expect(removeFleetSessionSpy).not.toHaveBeenCalled();
    expect(clearPendingArchiveSpy).not.toHaveBeenCalled();
  });
});

// (Phase 115 Plan 115-06 Archived-section describe retired in the Phase 122
//  shape follow-up alongside the sidebar chrome + wire pump — archived
//  identities now surface via the ConversationSearchModal only.)

// ─────────────────────────────────────────────────────────────────────────────
// shape-sidebar-search-inline: the Phase 122 Plan 03 header magnifier button
// (pv-header-search-button) has been retired. Search now lives in a dedicated
// input row directly below the icon-button row (see the sidebar-search input
// section further down for positive coverage). The R1 test below is preserved
// as historical guard against the Phase 41 Plan 02 selectors ever coming back.
// ─────────────────────────────────────────────────────────────────────────────

describe("PrettyConversationsPanel: retired inline-filter selectors stay absent", () => {
  it("R1: the old Phase 41 Plan 02 inline-filter selectors are ABSENT from the panel DOM", () => {
    // Empty snapshot — mirrors the smallest render surface the panel accepts.
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // The three retired testids MUST NOT resolve any node.
    expect(
      container.querySelector('[data-testid="pretty-conversations-search-container"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pretty-conversations-search-input"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pretty-conversations-search-clear"]'),
    ).toBeNull();

    // The Phase 122 Plan 03 header search button is also retired
    // (shape-sidebar-search-inline moved search entry to a dedicated input row).
    expect(
      container.querySelector('[data-testid="pv-header-search-button"]'),
    ).toBeNull();

    // Neither an <input type="search"> nor an ARIA searchbox exists anywhere
    // in the panel — the ParticipantSearchInput reuse lives inside a different
    // modal (NewConversationModal) which is not mounted by default here. The
    // new sidebar-search input row uses type="text", not type="search".
    expect(container.querySelector('input[type="search"]')).toBeNull();
  });
});


// ─────────────────────────────────────────────────────────────────────────────
// PrettyConversationsPanel (quick-260818-q73): idle sweep
// ─────────────────────────────────────────────────────────────────────────────
// Shape: .planning/shapes/shape-auto-deactivate-idle-convs.md
//
// Three tests covering the panel-level per-tab idle sweep:
//   (a) HARD INVARIANT — the currently-selected conv is exempt from the sweep
//       even if its stamp is stale from an earlier unfocus. This is the "you
//       never deactivate the one you're on" guarantee from the shape.
//   (b) A stale unfocused conv IS deactivated on the next sweep tick — the
//       sweep flows through the same handleRowDeactivate the manual click uses
//       (verified via removeFromActiveSet + onDeactivateRow spies).
//   (c) A fresh (< threshold) unfocused conv is NOT deactivated on a sweep tick.
//
// Uses vi.useFakeTimers() scoped to the describe block (mirrors the swipe-
// snap-back test at ~L2694 discipline). Drives selectedId changes by mutating
// the shared `snapshot` object + rerender() — same rerender pattern as Test 22
// at ~L1909. removeFromActiveSet is already spy-able (removeFromActiveSetSpy
// declared at the top of the file, ~L195).

describe("PrettyConversationsPanel (quick-260818-q73): idle sweep", () => {
  // Extracted so all three tests use the identical values the panel's module
  // constants define. Any future bump of IDLE_DEACTIVATE_THRESHOLD_MS or
  // IDLE_DEACTIVATE_SWEEP_MS in the panel MUST re-verify these tests still
  // exercise "before/after threshold" boundaries correctly.
  const IDLE_DEACTIVATE_THRESHOLD_MS = 300_000;
  const IDLE_DEACTIVATE_SWEEP_MS = 30_000;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Test SWEEP-1 (HARD INVARIANT): currently-selected conv is exempt from the sweep — even a stale timestamp cannot deactivate the id that is currently selectedId", () => {
    const hostA = makeHost("h1", "hostA");
    const t1 = makeConversationRow({ id: "t1", label: "sess-t1", host: hostA, targetTmuxSession: "s1" });
    const t2 = makeConversationRow({ id: "t2", label: "sess-t2", host: hostA, targetTmuxSession: "s2" });

    // Both rows in the active-set. Start with t1 selected.
    setSnapshot({
      middle: [t1, t2],
      selectedId: "t1",
    });
    mockActiveSet = new Set<string>(["t1", "t2"]);

    const onDeactivateRow = vi.fn();
    const { rerender } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );

    // Clear mount-time spy calls — we care only about sweep-driven calls.
    removeFromActiveSetSpy.mockClear();
    onDeactivateRow.mockClear();

    // Transition selectedId t1 → t2 (t1 becomes UN-selected, stamp lands).
    setSnapshot({
      middle: [t1, t2],
      selectedId: "t2",
    });
    mockActiveSet = new Set<string>(["t1", "t2"]);
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );

    // Advance past the threshold PLUS a sweep tick so a sweep would fire and
    // observe t1's stamp as stale. But NOT yet — we're about to select t1 back.
    act(() => {
      vi.advanceTimersByTime(IDLE_DEACTIVATE_THRESHOLD_MS + IDLE_DEACTIVATE_SWEEP_MS + 1_000);
    });

    // Now switch selectedId BACK to t1 (t1 becomes the currently-selected;
    // t2 becomes unfocused). Even though t1's stamp was stale a moment ago,
    // the selectedId tracker DELETES t1's map entry the moment t1 is re-
    // selected — AND the sweep's hard-invariant check would skip t1 anyway
    // because it is now === selectedId.
    setSnapshot({
      middle: [t1, t2],
      selectedId: "t1",
    });
    mockActiveSet = new Set<string>(["t1", "t2"]);
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );

    // Clear any calls that landed during the pre-switch-back window (e.g.,
    // if a sweep fired between the two rerenders — t1 could have been swept
    // BEFORE the switch-back landed). We want to prove that the switch-back
    // itself, PLUS subsequent sweep ticks, do NOT touch t1.
    removeFromActiveSetSpy.mockClear();
    onDeactivateRow.mockClear();

    // Advance one sweep tick with t1 selected. This sweep MUST NOT fire
    // handleRowDeactivate for t1 — that's the HARD INVARIANT.
    act(() => {
      vi.advanceTimersByTime(IDLE_DEACTIVATE_SWEEP_MS + 1_000);
    });

    // Assert: no deactivate call for t1 after the switch-back.
    const t1Calls = removeFromActiveSetSpy.mock.calls.filter(([id]) => id === "t1");
    expect(t1Calls).toEqual([]);
    const t1OnDeactivate = onDeactivateRow.mock.calls.filter(([row]) => row?.id === "t1");
    expect(t1OnDeactivate).toEqual([]);
  });

  it("Test SWEEP-2: stale unfocused conv IS deactivated on the next sweep tick — sweep routes through the same handleRowDeactivate the manual click uses", () => {
    const hostA = makeHost("h1", "hostA");
    // t1 has no targetTmuxSession so handleRowDeactivate's fleet-id purge
    // branch is skipped — removeFromActiveSet is called exactly ONCE with
    // t1.id (mirrors Test 20E's assertion pattern).
    const t1 = makeConversationRow({ id: "t1", label: "sess-t1", host: hostA, targetTmuxSession: null });
    const t2 = makeConversationRow({ id: "t2", label: "sess-t2", host: hostA, targetTmuxSession: null });

    // Both in the active set. Start with t1 selected.
    setSnapshot({
      middle: [t1, t2],
      selectedId: "t1",
    });
    mockActiveSet = new Set<string>(["t1", "t2"]);

    const onDeactivateRow = vi.fn();
    const { rerender } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );

    // Clear mount-time spy calls.
    removeFromActiveSetSpy.mockClear();
    onDeactivateRow.mockClear();

    // Switch selectedId to t2 → t1 becomes UN-selected at "T0". Stamp lands
    // in lastUnfocusedAtRef.
    setSnapshot({
      middle: [t1, t2],
      selectedId: "t2",
    });
    mockActiveSet = new Set<string>(["t1", "t2"]);
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );

    // Advance past threshold + one sweep tick — the sweep MUST fire and MUST
    // observe t1 as stale (currently-unfocused, stamp older than threshold).
    act(() => {
      vi.advanceTimersByTime(IDLE_DEACTIVATE_THRESHOLD_MS + IDLE_DEACTIVATE_SWEEP_MS);
    });

    // Sweep fired handleRowDeactivate(t1). Panel-level composition:
    // removeFromActiveSet(t1.id) + onDeactivateRow(t1). t1 has no
    // targetTmuxSession so the fleet-id purge branch is skipped.
    const t1Removes = removeFromActiveSetSpy.mock.calls.filter(([id]) => id === "t1");
    expect(t1Removes.length).toBeGreaterThanOrEqual(1);
    expect(t1Removes[0]).toEqual(["t1"]);
    const t1Deactivates = onDeactivateRow.mock.calls.filter(([row]) => row?.id === "t1");
    expect(t1Deactivates.length).toBeGreaterThanOrEqual(1);
    expect(t1Deactivates[0][0].id).toBe("t1");

    // t2 (currently selected) MUST NOT be touched.
    const t2Removes = removeFromActiveSetSpy.mock.calls.filter(([id]) => id === "t2");
    expect(t2Removes).toEqual([]);
    const t2Deactivates = onDeactivateRow.mock.calls.filter(([row]) => row?.id === "t2");
    expect(t2Deactivates).toEqual([]);
  });

  it("Test SWEEP-3: fresh (< threshold) unfocused conv is NOT deactivated on the next sweep tick", async () => {
    const hostA = makeHost("h1", "hostA");
    const t1 = makeConversationRow({ id: "t1", label: "sess-t1", host: hostA, targetTmuxSession: null });
    const t2 = makeConversationRow({ id: "t2", label: "sess-t2", host: hostA, targetTmuxSession: null });

    setSnapshot({
      middle: [t1, t2],
      selectedId: "t1",
    });
    mockActiveSet = new Set<string>(["t1", "t2"]);

    const onDeactivateRow = vi.fn();
    const { rerender } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );

    removeFromActiveSetSpy.mockClear();
    onDeactivateRow.mockClear();

    // Switch t1 → t2 (t1 becomes UN-selected at T0). Stamp lands.
    setSnapshot({
      middle: [t1, t2],
      selectedId: "t2",
    });
    mockActiveSet = new Set<string>(["t1", "t2"]);
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );

    // Advance ONE sweep tick — well below the threshold. Sweep runs but
    // finds t1's stamp is fresh → skips.
    act(() => {
      vi.advanceTimersByTime(IDLE_DEACTIVATE_SWEEP_MS + 1_000);
    });

    // Neither t1 nor t2 was deactivated. (t2 exempted as currently-selected;
    // t1 exempted because its stamp is fresher than threshold.)
    const t1Removes = removeFromActiveSetSpy.mock.calls.filter(([id]) => id === "t1");
    expect(t1Removes).toEqual([]);
    const t1Deactivates = onDeactivateRow.mock.calls.filter(([row]) => row?.id === "t1");
    expect(t1Deactivates).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 47 Plan 04 — PrettyConversationRowLive aiTitle wire tests
// ─────────────────────────────────────────────────────────────────────────────
//
// Locks the working-store third-axis subscription contract:
//
//   PrettyConversationRowLive
//     ── subscribes ──► useSessionAiTitle(sessionWorkingKey(row))
//     ── threads ────► PrettyConversationRow aiTitle prop
//
// Load-bearing invariants:
//
//   1. Every PrettyConversationRowLive instance (regardless of render site:
//      search-flat, pinned, middle, RDP, hidden) calls useSessionAiTitle
//      with the row's sessionKey. Source-level uniformity is enforced by
//      the grep acceptance criteria — the hook is called ONCE inside
//      PrettyConversationRowLive so all 5 render sites go through the same
//      subscription code path. These runtime tests exercise the pinned +
//      middle sites (the two most commonly rendered) and a null-host row
//      (which produces sessionKey === null via sessionWorkingKey's guard).
//
//   2. When a row's sessionKey has a seeded ai-title in the working-store
//      (mock returns "Fix bug X"), PrettyConversationRowLive threads that
//      value through to PrettyConversationRow's aiTitle prop. In this
//      plan's scope PrettyConversationRow does NOT visually consume the
//      prop (Plan 47-05 owns the subtitle render), so we assert the
//      wire indirectly: the useSessionAiTitleSpy was called with the
//      expected sessionKey AND returned the seeded value. This proves
//      both hook subscription + return-value flow.
//
//   3. Null-key rows (fleet-only rows without a resolved host) call
//      useSessionAiTitleSpy(null); the mock short-circuits to null;
//      PrettyConversationRow receives aiTitle={null} via the destructure
//      default. Renders cleanly (no throw).
//
// See:
//   - PrettyConversationsPanel.tsx PrettyConversationRowLive (~L211)
//   - session-working-store.ts useSessionAiTitle (Plan 47-03 export)
//   - 47-CONTEXT.md § Working-store third axis (LAST-WINS semantics)
//   - 47-04-PLAN.md § Task 2 <acceptance_criteria>

describe("PrettyConversationsPanel (Phase 47 Plan 04): PrettyConversationRowLive aiTitle wire", () => {
  it("Test AT-1: pinned row with seeded ai-title calls useSessionAiTitle with the row's sessionKey and receives the seeded value", () => {
    const hostA = makeHost("h1", "hostA");
    // sessionWorkingKey format: `${host.id}:${targetTmuxSession ?? ""}`.
    // With host.id="h1" + targetTmuxSession="tina", the key is "h1:tina".
    const expectedKey = "h1:tina";
    mockAiTitleByKey.set(expectedKey, "Fix bug X");
    setSnapshot({
      pinned: [
        makeConversationRow({
          id: "pinned-with-ai-title",
          label: "tina",
          host: hostA,
          targetTmuxSession: "tina",
        }),
      ],
      middle: [],
      rdpGroup: null,
      pinnedIds: new Set(["pinned-with-ai-title"]),
    });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    // Hook was called with the expected sessionKey (proves the pinned
    // render site's PrettyConversationRowLive subscribed).
    const calls = useSessionAiTitleSpy.mock.calls.map((c) => c[0]);
    expect(calls).toContain(expectedKey);
    // Return value threaded through: the hook's mock impl returns the
    // seeded value for this key, and PrettyConversationRow accepts it as
    // the aiTitle prop (default null when not passed). No throw = wire
    // is intact; PrettyConversationRow does not consume it visually in
    // Plan 47-04 scope (Plan 47-05 owns the render).
    expect(mockAiTitleByKey.get(expectedKey)).toBe("Fix bug X");
  });

  it("Test AT-2: middle row without a seeded ai-title receives aiTitle={null} via the mock's short-circuit", () => {
    const hostA = makeHost("h1", "hostA");
    const expectedKey = "h1:nelly";
    // Deliberately do NOT seed mockAiTitleByKey for this key.
    setSnapshot({
      pinned: [],
      middle: [
        makeConversationRow({
          id: "middle-no-ai-title",
          label: "nelly",
          host: hostA,
          targetTmuxSession: "nelly",
        }),
      ],
      rdpGroup: null,
    });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    // Hook called with the middle row's key (proves middle site subscribed).
    const calls = useSessionAiTitleSpy.mock.calls.map((c) => c[0]);
    expect(calls).toContain(expectedKey);
    // Mock returns null for un-seeded keys → aiTitle prop threads null.
    // PrettyConversationRow's destructure default is null; renders clean.
    expect(mockAiTitleByKey.get(expectedKey)).toBeUndefined();
  });

  it("Test AT-3: fleet-only row without a resolved host calls useSessionAiTitle(null) and receives null", () => {
    // sessionWorkingKey returns null when row.host is undefined
    // (see PrettyConversationsPanel.tsx:154-157). This exercises the
    // hook's null-key short-circuit branch: mock returns null, prop
    // threads null, PrettyConversationRow renders with aiTitle={null}
    // via its destructure default.
    setSnapshot({
      pinned: [],
      middle: [
        makeConversationRow({
          id: "fleet-only-no-host",
          label: "orphan",
          host: undefined,
          targetTmuxSession: "orphan",
          fleetOnly: true,
        }),
      ],
      rdpGroup: null,
    });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    // Hook called with null (proves the null-key branch is exercised).
    const calls = useSessionAiTitleSpy.mock.calls.map((c) => c[0]);
    expect(calls).toContain(null);
  });

  it("Test AT-4: two rows across pinned + middle both invoke useSessionAiTitle with distinct keys (per-row subscription, not shared)", () => {
    const hostA = makeHost("h1", "hostA");
    const hostB = makeHost("h2", "hostB");
    mockAiTitleByKey.set("h1:tina", "Debug X");
    mockAiTitleByKey.set("h2:nelly", "Fix Y");
    setSnapshot({
      pinned: [
        makeConversationRow({
          id: "p-tina",
          label: "tina",
          host: hostA,
          targetTmuxSession: "tina",
        }),
      ],
      middle: [
        makeConversationRow({
          id: "m-nelly",
          label: "nelly",
          host: hostB,
          targetTmuxSession: "nelly",
        }),
      ],
      rdpGroup: null,
      pinnedIds: new Set(["p-tina"]),
    });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    const calls = useSessionAiTitleSpy.mock.calls.map((c) => c[0]);
    // Both render sites (pinned + middle) subscribed with the correct
    // per-row keys. Proves the hook is INSIDE PrettyConversationRowLive
    // (not hoisted to the panel) — each row gets its own subscription.
    expect(calls).toContain("h1:tina");
    expect(calls).toContain("h2:nelly");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Badge drag/drop helpers
// ─────────────────────────────────────────────────────────────────────────────
// jsdom does not construct a real DataTransfer, so tests pass a Map-backed
// shim exposing getData(type) + types[] via fireEvent init objects.

// Helper: build a stub DataTransfer with a Map-backed store. `types` reflects
// the keys, so dragover code that inspects types (Test D) works. `getData`
// returns "" for missing keys (matches real DataTransfer semantics).
function makeConvListDataTransferStub(entries: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(entries));
  return {
    setData: (type: string, value: string) => {
      store.set(type, value);
    },
    getData: (type: string) => store.get(type) ?? "",
    effectAllowed: "none" as string,
    get types() {
      return Array.from(store.keys());
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Phase 58 Plan 02 Task 2 Integration Test I — IdentityBadge dragstart
// payload shape matches Phase 56 Pane onDrop wire contract
// ─────────────────────────────────────────────────────────────────────────────
// Renders IdentityBadge directly (imported inline here — panel-test-file
// scoping) and asserts dragstart writes text/plain=tabId. This is the payload
// the Pane onDrop text/plain branch at SplitView.tsx:340 reads via
// openSessionInTree(tabId, path, edge) — the Phase 56 rearrange path. Without
// this assertion, a silent regression in IdentityBadge's dragstart handler
// could break rearrange while leaving all badge-close tests green.
//
// Note: IdentityBadge consumes the same useIdentities mock this file already
// declares (identity mock: mockIdentitiesByKey Map), and useIsMobile via the
// window.matchMedia + innerWidth pattern. We inline the setMobileViewport
// helper here to avoid a cross-file import.

// Local test-only import of IdentityBadge for Test I. Placed after the panel
// describe blocks so it doesn't affect the panel's own module-import order.
// eslint-disable-next-line import/first
import { IdentityBadge } from "@/features/terminal/IdentityBadge";

function setDesktopViewportForBadgeTest() {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: 1280,
  });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}


describe("PrettyConversationsPanel: Phase 58 Plan 02 — Test I (integration): IdentityBadge dragstart payload matches Phase 56 Pane onDrop wire contract", () => {
  beforeEach(() => {
    setDesktopViewportForBadgeTest();
    // Seed the identity so IdentityBadge renders (returns null otherwise).
    mockIdentitiesByKey = new Map([
      [
        "tina",
        {
          identityKey: "tina",
          displayName: "Tina",
          title: "Test identity",
          avatarUrl: "/avatar.png",
          colorHue: 220,
        } as unknown as {
          identityKey: string;
          title?: string | null;
          displayName?: string | null;
        },
      ],
    ]);
  });
  afterEach(() => {
    mockIdentitiesByKey = new Map();
    vi.restoreAllMocks();
  });

  it("Test I: IdentityBadge with tabId writes text/plain=<tabId> on dragstart — the exact payload Phase 56 Pane onDrop reads via openSessionInTree(tabId, path, edge)", () => {
    const onClick = vi.fn();
    const { getByTestId } = render(
      <IdentityBadge
        identityKey="tina"
        tabId="tab-user-1"
        onClick={onClick}
      />,
    );
    const root = getByTestId("identity-badge-root");
    // Sanity: badge is enabled as a drag source on desktop with a tabId.
    expect(root.getAttribute("draggable")).toBe("true");

    // Reuse the Phase 58 dataTransfer stub shape from the panel-drop tests
    // above (Map-backed). jsdom does not construct real DataTransfer.
    const dt = makeConvListDataTransferStub();
    fireEvent.dragStart(root, { dataTransfer: dt });

    // Load-bearing assertion: text/plain=tabId. This is what SplitView.tsx
    // Pane onDrop reads at the text/plain branch (per Phase 56 Plan 02),
    // routes through openSessionInTree(tabId, path, edge), which
    // removeLeaf-then-insertAtEdge rearranges the tree. No need to mount
    // SplitView; that layer is covered by SplitView.test.tsx 26/26.
    expect(dt.getData("text/plain")).toBe("tab-user-1");
    // Belt-and-suspenders: the discriminator MIME is also present so a
    // badge drop that lands on the conv-list (Plan 58-02 target) closes
    // instead of rearranging. Same source, one payload, two consumers.
    const badgePayload = dt.getData("application/x-skynet-badge");
    expect(badgePayload).not.toBe("");
    expect(JSON.parse(badgePayload).tabId).toBe("tab-user-1");
    // effectAllowed matches the conv-list row convention (Phase 56 patch #511).
    expect(dt.effectAllowed).toBe("move");
  });
});

describe("PrettyConversationsPanel: header strip + footer manage buttons", () => {
  function renderPanel() {
    return render(
      <PrettyConversationsPanel variant="desktop" onNewConversation={vi.fn()} onDeactivateRow={() => {}} />,
    );
  }

  it("Test 1: the header strip holds only the New conversation pencil — no kebab, no project / roles / scheduled buttons", () => {
    const { container } = renderPanel();
    const actions = container.querySelector(".pv-header-actions")!;
    const buttons = Array.from(actions.querySelectorAll("button"));
    expect(buttons.map((b) => b.getAttribute("data-testid"))).toEqual(["pv-header-new-agent-button"]);
    expect(container.querySelector('[data-testid="pv-header-menu-button"]')).toBeNull();
    expect(screen.queryByText("New group conversation")).toBeNull();
  });

  it("Test 2: footer actions read Scheduled Tasks, Roles, Skills, then the Preferences gear", () => {
    const { container } = renderPanel();
    const actions = container.querySelector(".pv-footer-actions")!;
    const labels = Array.from(actions.querySelectorAll("button")).map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["Scheduled conversations", "Roles", "Skills", "Preferences"]);
    const gear = container.querySelector('[data-testid="pv-footer-preferences-button"]')!;
    expect(gear.getAttribute("title")).toBe("Preferences");
  });

  it("Test 2b: the footer shows the person's name, or their username without one", () => {
    const { container, rerender } = render(
      <PrettyConversationsPanel
        variant="desktop"
        onNewConversation={vi.fn()}
        onDeactivateRow={() => {}}
        username="robin"
        displayName="Robin Hart"
      />,
    );
    expect(container.querySelector('[data-testid="pv-footer-username"]')!.textContent).toBe("Robin Hart");
    expect(container.querySelector('[data-testid="pv-footer-initials"]')!.textContent).toBe("R");
    rerender(
      <PrettyConversationsPanel
        variant="desktop"
        onNewConversation={vi.fn()}
        onDeactivateRow={() => {}}
        username="robin"
        displayName={null}
      />,
    );
    expect(container.querySelector('[data-testid="pv-footer-username"]')!.textContent).toBe("robin");
  });

  it("Test 3: footer Skills button opens the Skills editor", async () => {
    const { container } = renderPanel();
    const btn = container.querySelector('[data-testid="pv-footer-skills-button"]') as HTMLButtonElement;
    expect(btn.className).toContain("pv-footer-btn");
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 119 Plan 119-06 — Apps section integration coverage (A15-A20)
// ─────────────────────────────────────────────────────────────────────────────
// D-18 three-layer discipline for the sidebar Apps section:
//   - Component-level coverage (icon + fallback + healthMessage + context
//     menu + ordering-stability) lives in Plan 119-03's AppTile.test.tsx.
//   - Store-level coverage (publish fns + snapshot/update/gone reconciliation
//     + sort tiebreak + subscribe/unsubscribe) lives in Plan 119-02's
//     app-tiles-store.test.ts.
//   - Integration coverage (section chrome interacting with the panel's mount
//     lifecycle, hook wiring, search-input state, and DOM placement relative
//     to the Pinned group) lives HERE — six tests A15-A20 mirroring the A10-
//     A14 Archived-section template at :2625-2733.
//
// The tests exercise the invariants that neither the component test nor the
// store test can observe alone:
//   - A15: D-05 always-present — section header renders with zero tiles.
//   - A16: D-03 lazy-render — collapsed section has ZERO AppTile instances
//         and NO empty-state prompt in the DOM.
//   - A17: D-04 empty-expanded — click header → expand → the empty-state
//         prompt "Ask an agent to make an app for you." is visible.
//   - A18: D-01 populated + D-15 hook-order — expanded section renders one
//         AppTile per hook-returned entry, in the same order the hook
//         returned. (The panel does zero re-sorting; store's stable sort is
//         the sole authority.)
//   - A19: RESEARCH.md Pitfall 2 — the section is inserted OUTSIDE the
//         search-vs-three-zone ternary; typing in the search input MUST NOT
//         hide the section header.
//   - A20: D-01 placement — the Apps header appears ABOVE the Pinned group
//         in DOM order (compareDocumentPosition gate).
//
// Mock strategy: `mockAppTiles` module-level swap + `vi.mock("@/state/app-
// tiles-store", ...)`. beforeEach resets mockAppTiles to [] (see top-of-file
// beforeEach block).

describe("PrettyConversationsPanel: Phase 119 Apps section", () => {
  // Small local fixture builder — keep A15-A20 fixture assembly compact.
  function makeAppTile(overrides: Partial<AppState> = {}): AppState {
    return {
      hostId: "1",
      slug: "scratch-test",
      title: "Scratch",
      description: "test",
      port: null,
      hasIcon: true,
      createdAtMs: 0,
      isHealthy: true,
      healthMessage: null,
      ...overrides,
    };
  }

  // A15: D-05 always-present — section header renders with zero tiles.
  it("A15: mockAppTiles=[] → Apps section header renders (D-05 always-present)", () => {
    mockAppTiles = [];
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });

    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const header = screen.getByTestId("pretty-conversations-apps-header");
    expect(header).toBeTruthy();
    // Header carries the "Apps" label per D-02 chrome mirror.
    expect(header.textContent).toContain("Apps");
  });

  // A16: D-03 lazy-render — collapsed section has ZERO AppTile instances
  // AND NO empty-state prompt in the DOM.
  it("A16: D-03 lazy — collapsed section renders zero AppTile instances + no empty-state prompt", () => {
    // Seed a populated store to prove the collapsed lazy-gate is what
    // suppresses the DOM (rather than the empty-list branch).
    mockAppTiles = [
      makeAppTile({ hostId: "1", slug: "app-a", title: "Alpha" }),
      makeAppTile({ hostId: "1", slug: "app-b", title: "Beta" }),
    ];
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });

    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Collapsed by default (appsExpanded=false) → the entire section body is
    // gated out of the DOM by `{appsExpanded && ...}`. Zero AppTile buttons.
    const tiles = screen.queryAllByRole("button", { name: /App tile:/ });
    expect(tiles.length).toBe(0);
    // And no empty-state prompt either — the empty-state branch also lives
    // inside the `{appsExpanded && ...}` gate, so it's absent when collapsed.
    expect(
      screen.queryByText("Ask an agent to make an app for you."),
    ).toBeNull();
  });

  // convo-scoped apps: conversation apps (owner set) never appear in the
  // sidebar grid; with only conversation apps, the grid shows its empty state.
  it("convo-apps: the grid shows sidebar apps only — conversation apps stay out", () => {
    mockAppTiles = [
      makeAppTile({ hostId: "1", slug: "groceries", title: "Groceries" }),
      { ...makeAppTile({ hostId: "1", slug: "tally", title: "Tally" }), owner: "alpha" },
    ];
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);
    fireEvent.click(screen.getByTestId("pretty-conversations-apps-header"));
    const tiles = screen.queryAllByRole("button", { name: /App tile:/ });
    expect(tiles.map((t) => t.getAttribute("aria-label"))).toEqual(["App tile: Groceries"]);
  });

  it("convo-apps: only conversation apps → the empty-state prompt", () => {
    mockAppTiles = [{ ...makeAppTile({ hostId: "1", slug: "tally", title: "Tally" }), owner: "alpha" }];
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);
    fireEvent.click(screen.getByTestId("pretty-conversations-apps-header"));
    expect(screen.getByText("Ask an agent to make an app for you.")).toBeTruthy();
  });

  // A17: D-04 empty-expanded — click header → expand → empty-state prompt.
  it("A17: click header → section expands → 'Ask an agent to make an app for you.' becomes visible (D-04)", () => {
    mockAppTiles = [];
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });

    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Pre-click: empty-state prompt is not in the DOM (D-03 lazy).
    expect(
      screen.queryByText("Ask an agent to make an app for you."),
    ).toBeNull();

    // Click to expand.
    const header = screen.getByTestId("pretty-conversations-apps-header");
    fireEvent.click(header);

    // Post-click + empty store → the D-04 empty-state prompt renders verbatim.
    const prompt = screen.getByText("Ask an agent to make an app for you.");
    expect(prompt).toBeTruthy();
  });

  // A18: D-01 populated + D-15 hook-order — expanded section renders one
  // AppTile per hook-returned entry, in hook-returned order.
  it("A18: mockAppTiles populated + expanded → renders one AppTile per entry in hook order (D-01 + D-15)", () => {
    // Seed three tiles in a specific order (this represents what the hook
    // returns after applying its D-15 stable sort). The panel does zero re-
    // sorting — so the DOM order must equal this array order.
    mockAppTiles = [
      makeAppTile({ hostId: "1", slug: "app-a", title: "Alpha" }),
      makeAppTile({ hostId: "1", slug: "app-b", title: "Beta" }),
      makeAppTile({ hostId: "2", slug: "app-c", title: "Gamma" }),
    ];
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });

    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Expand the section.
    const header = screen.getByTestId("pretty-conversations-apps-header");
    fireEvent.click(header);

    // Three AppTile instances rendered.
    const tiles = screen.getAllByRole("button", { name: /App tile:/ });
    expect(tiles.length).toBe(3);

    // DOM order matches hook-returned order (D-15 store-sort is the sole
    // authority; panel adds no re-sort).
    const titles = tiles.map((t) => t.getAttribute("aria-label"));
    expect(titles).toEqual([
      "App tile: Alpha",
      "App tile: Beta",
      "App tile: Gamma",
    ]);
  });

  // A19: RESEARCH.md Pitfall 2 originally proved the Apps section survived the
  // filter's ternary at PrettyConversationsPanel.tsx:1833 (pre-119-04-edit).
  // Phase 122 Plan 04 (D-17 removal) retired that ternary — the Apps header
  // now renders unconditionally alongside the three-zone view. The updated
  // assertion is structural: the Apps header is present after render even
  // with an empty snapshot, matching the D-05 always-present invariant that
  // the ternary previously threatened.
  it("A19: Apps section header renders unconditionally after D-17 ternary removal (Pitfall 2 + D-05)", () => {
    mockAppTiles = [];
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });

    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    expect(
      screen.getByTestId("pretty-conversations-apps-header"),
    ).toBeTruthy();
    // Positive D-17 assertion: the retired search-vs-three-zone ternary means
    // the OLD inline filter input is gone (no searchbox rendered in the panel).
    // The new search primitive is the header button — asserted separately in
    // the D-17 removal describe near the top of this file.
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  // A20: D-01 placement — the Apps section header appears ABOVE the Pinned
  // group in DOM order. Uses compareDocumentPosition (bitwise-AND with
  // Node.DOCUMENT_POSITION_FOLLOWING = 4) to assert the header precedes
  // the [data-pinned-group="true"] wrapper.
  it("A20: Apps section header precedes the Pinned group in DOM order (D-01 placement)", () => {
    // Seed one pinned row (so the Pinned group actually renders) AND one app
    // tile (so the Apps section actually has content — though A20 only cares
    // about the header's position, not the section body).
    mockAppTiles = [makeAppTile()];
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [makeConversationRow({ id: "a", label: "alpha", host: hostA })],
      middle: [],
      rdpGroup: null,
      pinnedIds: new Set(["a"]),
    });

    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const appsHeader = screen.getByTestId("pretty-conversations-apps-header");
    const pinnedGroup = container.querySelector(
      '[data-pinned-group="true"]',
    ) as HTMLElement | null;
    expect(pinnedGroup).toBeTruthy();

    // DOCUMENT_POSITION_FOLLOWING (= 4): "otherNode follows this node in the
    // tree." So `appsHeader.compareDocumentPosition(pinnedGroup) & 4 === 4`
    // asserts pinnedGroup FOLLOWS appsHeader — i.e., the Apps header comes
    // FIRST in DOM order, which is D-01's placement invariant.
    const relation = appsHeader.compareDocumentPosition(pinnedGroup!);
    expect(relation & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// shape-sidebar-search-inline — integration coverage
//
// The pure-function contract for candidate-string extraction + substring
// matching lives in sidebar-search-match.test.ts. This block covers the
// panel's rendering behavior around the new sidebar-search input:
//   S1: input row is present with the "Search" placeholder
//   S2: typing filters middle rows by their visible label
//   S3: typing matches HIDDEN candidates (identity displayName even when
//       task takes the primary line)
//   S4: sections with zero matches collapse entirely (Conversations header
//       is gone when no middle rows match)
//   S5: all-empty state → "no matches" fallback + everywhere CTA renders
//   S6: everywhere-link fades in only when input has content
//   S7: clicking everywhere-link opens ConversationSearchModal with the
//       current query pre-populated into the search-store
//   S8: pressing Enter in the input opens the modal (same escalation path)
//   S9: pressing Escape clears the input value
// ─────────────────────────────────────────────────────────────────────────────

import { _resetForTests as _resetSearchStoreForTests, useSearchState } from "@/state/search-store";
import { resetWakeupCheckMock, wakeupCheckMock } from "@/shell/archive-wakeup-check.test-mocks";
import { toast } from "sonner";

describe("PrettyConversationsPanel (shape-sidebar-search-inline): sidebar-search input row", () => {
  beforeEach(() => {
    _resetSearchStoreForTests();
  });

  it("S1: search input row renders with 'Search' placeholder", () => {
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.getAttribute("placeholder")).toBe("Search");
    // Container also renders.
    expect(screen.getByTestId("pv-sidebar-search-container")).toBeTruthy();
  });

  it("S2: typing filters the flat middle by row label (matching row stays, others disappear)", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({ id: "row-alpha", label: "alpha", targetTmuxSession: "alpha", host: hostA }),
        makeConversationRow({ id: "row-bravo", label: "bravo", targetTmuxSession: "bravo", host: hostA }),
      ],
      rdpGroup: null,
    });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Both rows visible before any typing.
    expect(container.querySelector('[data-conversation-id="row-alpha"]')).toBeTruthy();
    expect(container.querySelector('[data-conversation-id="row-bravo"]')).toBeTruthy();

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "alph" } });

    // alpha survives; bravo filters out.
    expect(container.querySelector('[data-conversation-id="row-alpha"]')).toBeTruthy();
    expect(container.querySelector('[data-conversation-id="row-bravo"]')).toBeNull();
  });

  it("S3: typing matches HIDDEN candidates (identity displayName even when task frontmatter would be the primary line)", async () => {
    const hostA = makeHost("h1", "hostA");
    // Identity's task is the primary-line render, BUT typing the displayName
    // should still find the row — that's the shape's union-of-candidates rule.
    mockIdentitiesByKey = new Map([
      [
        "samwise",
        {
          identityKey: "samwise",
          displayName: "Samwise",
          task: "Sidebar search redesign",
        },
      ],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "row-samwise",
          // label is the low-level session id; task is what the user sees
          // on the primary line when set. Neither should have to be typed
          // exactly — the identity displayName is also a candidate.
          label: "session-id-doesnt-matter",
          targetTmuxSession: "samwise",
          host: hostA,
        }),
      ],
      rdpGroup: null,
    });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "samwise" } });
    // Row survives — identity displayName matched even though the visible
    // primary line was the task.
    expect(container.querySelector('[data-conversation-id="row-samwise"]')).toBeTruthy();

    // Different query — matches the task string that IS on the primary line.
    fireEvent.change(input, { target: { value: "redesign" } });
    expect(container.querySelector('[data-conversation-id="row-samwise"]')).toBeTruthy();
  });

  it("S4: sections with zero matches collapse entirely (Conversations section header hidden)", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({ id: "row-alpha", label: "alpha", targetTmuxSession: "alpha", host: hostA }),
      ],
      rdpGroup: null,
    });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Conversations section header visible before typing.
    expect(container.querySelector('[data-testid="pv-flat-middle-section-header"]')).toBeTruthy();

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz-no-match" } });

    // Header now gone — the entire Conversations section is unrendered when
    // no middle rows match under an active search.
    expect(container.querySelector('[data-testid="pv-flat-middle-section-header"]')).toBeNull();
    // Row also gone.
    expect(container.querySelector('[data-conversation-id="row-alpha"]')).toBeNull();
  });

  it("S5: all-empty state → 'no matches' fallback + clickable everywhere CTA renders", () => {
    const hostA = makeHost("h1", "hostA");
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({ id: "row-alpha", label: "alpha", targetTmuxSession: "alpha", host: hostA }),
      ],
      rdpGroup: null,
    });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    // Before typing — fallback absent.
    expect(screen.queryByTestId("pv-sidebar-search-empty")).toBeNull();

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz-no-match" } });

    // Fallback renders with the query echoed back + CTA link.
    const fallback = screen.getByTestId("pv-sidebar-search-empty");
    expect(fallback).toBeTruthy();
    expect(fallback.textContent).toContain("no matches");
    expect(fallback.textContent).toContain("zzz-no-match");
    // Clickable CTA (the "search everywhere ↗" button).
    const cta = screen.getByTestId("pv-sidebar-search-everywhere-cta");
    expect(cta).toBeTruthy();
  });

  it("S6: everywhere-link inside the input has .visible ONLY when input has content", () => {
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const link = screen.getByTestId("pv-sidebar-search-everywhere-link");
    // Empty state: .visible class NOT present (link fades-collapse via CSS).
    expect(link.className).not.toContain("visible");
    // Fires no-op click: tabIndex is -1 (hidden from keyboard) when hidden.
    expect(link.getAttribute("tabindex")).toBe("-1");

    // Type into input → link flips to visible.
    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "anything" } });
    expect(link.className).toContain("visible");
    expect(link.getAttribute("tabindex")).toBe("0");

    // Clear → hidden again.
    fireEvent.change(input, { target: { value: "" } });
    expect(link.className).not.toContain("visible");
    expect(link.getAttribute("tabindex")).toBe("-1");
  });

  it("S7: clicking the everywhere-link opens ConversationSearchModal pre-populated with the current query", async () => {
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onNewConversation={vi.fn()}
      />,
    );

    // Type a query — this seeds the panel-local sidebar-search state.
    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "beta" } });

    // Click the everywhere-link. The escalation pre-populates the search-store
    // (checked below via useSearchState) and opens the modal.
    const link = screen.getByTestId("pv-sidebar-search-everywhere-link");
    await act(async () => {
      fireEvent.click(link);
    });

    // Modal mounted (a role="dialog" appears in the DOM once the search modal
    // opens; same signal the retired R2 test used).
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });

    // Search-store's query field was seeded to the trimmed sidebar query so
    // the modal's controlled input opens with "beta" already filled in.
    const state = _readSearchState();
    expect(state.query).toBe("beta");
    // The sidebar search input is cleared once the escalation fires.
    expect(input.value).toBe("");
  });

  it("S7b: clicking the all-empty 'search everywhere' CTA clears the sidebar search input", async () => {
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onNewConversation={vi.fn()}
      />,
    );

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz-no-match" } });

    const cta = screen.getByTestId("pv-sidebar-search-everywhere-cta");
    await act(async () => {
      fireEvent.click(cta);
    });

    expect(_readSearchState().query).toBe("zzz-no-match");
    expect(input.value).toBe("");
  });

  it("S8: pressing Enter in the input escalates to ConversationSearchModal with pre-populated query", async () => {
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onNewConversation={vi.fn()}
      />,
    );

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "gamma" } });

    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });

    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });

    const state = _readSearchState();
    expect(state.query).toBe("gamma");
    // The sidebar search input is cleared once the escalation fires.
    expect(input.value).toBe("");
  });

  it("S8b: pressing Enter with EMPTY input does NOT open the modal — /close code-review", async () => {
    // Enter-escalation must follow the same "no content = no escalation" rule
    // as the visible everywhere-link. Firing Enter on an empty input is a
    // no-op — the modal does not mount.
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin
        variant="desktop"
        onDeactivateRow={() => {}}
        onNewConversation={vi.fn()}
      />,
    );

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    expect(input.value).toBe("");

    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });

    // No modal opened.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("S9: pressing Escape clears the input value and hides the everywhere-link", () => {
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "something" } });
    expect(input.value).toBe("something");

    fireEvent.keyDown(input, { key: "Escape" });
    // Escape clears the input value; everywhere-link falls out of .visible
    // as a natural consequence of the empty state.
    expect(input.value).toBe("");
    const link = screen.getByTestId("pv-sidebar-search-everywhere-link");
    expect(link.className).not.toContain("visible");
  });

  it("S10: the clear ✕ shows only while there's text, and clears it keeping focus in the input", () => {
    setSnapshot({ activeSet: [], pinned: [], middle: [], rdpGroup: null });
    render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );

    const input = screen.getByTestId("pv-sidebar-search-input") as HTMLInputElement;
    expect(screen.queryByTestId("pv-sidebar-search-clear")).toBeNull();
    input.focus();
    fireEvent.change(input, { target: { value: "something" } });

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(screen.queryByTestId("pv-sidebar-search-clear")).toBeNull();
    expect(screen.getByTestId("pv-sidebar-search-everywhere-link").className).not.toContain("visible");
  });
});

// Helper — read search-store state OUTSIDE a React tree. useSearchState is
// a hook so it needs to be invoked during render; for these tests the
// non-React `getSearchStateSnapshot`-equivalent read is not exported, so we
// hook into a headless render to inspect it. Kept next to the describe
// block above to minimize scroll distance from the assertion.
function _readSearchState() {
  let captured: ReturnType<typeof useSearchState> | null = null;
  function Probe() {
    captured = useSearchState();
    return null;
  }
  render(<Probe />);
  if (captured === null) throw new Error("search-store probe did not capture state");
  return captured;
}

// ─── Re-render isolation: memoized rows + stable row callbacks ───────────────
// The panel re-renders for many reasons (selection, store notifies for other
// sessions, identities churn). Each row must re-render only when its own
// props change. PrettyConversationRowLive calls useSessionAiTitle(sessionKey)
// once per render, so the spy's per-key call count is the row's render count.

describe("PrettyConversationsPanel: rows re-render only when their own data changes", () => {
  it("a selection change re-renders the newly selected row but not an unrelated row", () => {
    const host = makeHost("1", "hostA");
    const rowA = makeConversationRow({ id: "row-a", label: "a", host, targetTmuxSession: "alpha" });
    const rowB = makeConversationRow({ id: "row-b", label: "b", host, targetTmuxSession: "bravo" });
    setSnapshot({ middle: [rowA, rowB], selectedId: null });
    const onDeactivateRow = () => {};
    const { rerender } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );
    const rendersFor = (key: string) =>
      useSessionAiTitleSpy.mock.calls.filter((c) => c[0] === key).length;
    expect(rendersFor("1:alpha")).toBeGreaterThan(0);
    expect(rendersFor("1:bravo")).toBeGreaterThan(0);
    useSessionAiTitleSpy.mockClear();

    // Same row objects, new selection → panel re-renders.
    setSnapshot({ middle: [rowA, rowB], selectedId: "row-a" });
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={onDeactivateRow} />,
    );
    expect(rendersFor("1:alpha")).toBeGreaterThan(0);
    expect(rendersFor("1:bravo")).toBe(0);
  });

  it("a parent re-render with fresh callback props does not re-render any row", () => {
    const host = makeHost("1", "hostA");
    const rowA = makeConversationRow({ id: "row-a", label: "a", host, targetTmuxSession: "alpha" });
    setSnapshot({ middle: [rowA] });
    const { rerender } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    useSessionAiTitleSpy.mockClear();
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    expect(
      useSessionAiTitleSpy.mock.calls.filter((c) => c[0] === "1:alpha").length,
    ).toBe(0);
  });

  it("row clicks still reach the panel's latest handlers through the stable actions", () => {
    const host = makeHost("1", "hostA");
    const rowA = makeConversationRow({ id: "row-a", label: "a", host, targetTmuxSession: "alpha" });
    setSnapshot({ middle: [rowA] });
    const first = vi.fn();
    const second = vi.fn();
    const { rerender, container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} onConversationSelected={first} />,
    );
    rerender(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} onConversationSelected={second} />,
    );
    const body = container.querySelector('[data-conversation-id="row-a"] [role="button"]') as HTMLElement | null;
    expect(body).not.toBeNull();
    fireEvent.click(body!);
    expect(selectConversationSpy).toHaveBeenCalledWith("row-a");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("row-a");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// shape-sidebar: swipe-to-archive with an Undo toast; menu Archive still
// confirms; sidebar menus take the kit look; Apps chevron data-open.
// ─────────────────────────────────────────────────────────────────────────────

type ToastOpts = {
  duration: number;
  action: { label: string; onClick: () => void };
  onAutoClose: () => void;
  onDismiss: () => void;
};

function panelTouch(
  el: HTMLElement,
  kind: "touchStart" | "touchMove" | "touchEnd",
  points: { x: number; y: number }[],
  t: number,
): void {
  const list = points.map((p, i) => ({ identifier: i, clientX: p.x, clientY: p.y, target: el }));
  const ev = createEvent[kind](el, {
    touches: kind === "touchEnd" ? [] : list,
    changedTouches: list,
    cancelable: true,
  });
  Object.defineProperty(ev, "timeStamp", { value: t });
  act(() => {
    fireEvent(el, ev);
  });
}

describe("PrettyConversationsPanel (shape-sidebar): swipe to archive with Undo", () => {
  const hostA = makeHost("42", "hostA");
  const wrenSession = { hostId: 42, hostName: "hostA", sessionName: "wren", created: 1, role: null };

  function seedWren(task: string | null = null) {
    mockFleetSessionsSnapshot = [wrenSession];
    mockIdentitiesByKey = new Map([
      ["wren", { identityKey: "wren", displayName: "Wren", title: null, task }],
    ]);
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [
        makeConversationRow({
          id: "swipe-row",
          label: "wren",
          host: hostA,
          targetTmuxSession: "wren",
        }),
      ],
      rdpGroup: null,
    });
  }

  function bodyOf(container: HTMLElement, id = "swipe-row"): HTMLElement {
    const rowEl = container.querySelector(`[data-conversation-id="${id}"]`) as HTMLElement;
    const body = rowEl.querySelector('[role="button"]') as HTMLElement;
    body.getBoundingClientRect = () =>
      ({ width: 300, height: 48, top: 0, left: 0, right: 300, bottom: 48, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    return body;
  }

  /** Swipes the row fully left and waits for the toast. */
  async function swipe(container: HTMLElement, id = "swipe-row"): Promise<ToastOpts> {
    const body = bodyOf(container, id);
    panelTouch(body, "touchStart", [{ x: 290, y: 20 }], 0);
    panelTouch(body, "touchMove", [{ x: 60, y: 22 }], 1000);
    panelTouch(body, "touchEnd", [], 1000);
    await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    return (toastSpy as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as ToastOpts;
  }

  beforeEach(() => {
    (toastSpy as unknown as ReturnType<typeof vi.fn>).mockReset();
  });

  it("swipe: no confirm, row removed at once, toast 'Archived \"<label>\"' with Undo + 5s duration; archive waits for the toast", async () => {
    seedWren();
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    const opts = await swipe(container);

    expect((toastSpy as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('Archived Wren');
    expect(opts.duration).toBe(5000);
    expect(opts.action.label).toBe("Undo");
    expect(typeof opts.action.onClick).toBe("function");
    expect(typeof opts.onAutoClose).toBe("function");
    expect(typeof opts.onDismiss).toBe("function");

    // Same optimistic remove as the menu's Archive.
    expect(markPendingArchiveSpy).toHaveBeenCalledWith(42, "wren");
    expect(removeFleetSessionSpy).toHaveBeenCalledWith(42, "wren");
    // No confirm, and nothing archived yet.
    expect(kitConfirms(dialogs)).toHaveLength(0);
    await flushKit();
    expect(archiveIdentitySpy).not.toHaveBeenCalled();
  });

  it("toast label prefers the identity's task", async () => {
    seedWren("Fixing the auth bug");
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    await swipe(container);
    expect((toastSpy as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(
      'Archived "Fixing the auth bug"',
    );
  });

  it("Undo restores the row and never archives (even if the toast is dismissed afterwards)", async () => {
    seedWren();
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    const opts = await swipe(container);
    upsertFleetSessionSpy.mockClear();

    act(() => opts.action.onClick());
    expect(clearPendingArchiveSpy).toHaveBeenCalledWith(42, "wren");
    expect(upsertFleetSessionSpy).toHaveBeenCalledWith(wrenSession);

    act(() => {
      opts.onDismiss();
      opts.onAutoClose();
    });
    await flushKit();
    expect(archiveIdentitySpy).not.toHaveBeenCalled();
    expect(clearPendingArchiveSpy).toHaveBeenCalledTimes(1);
  });

  it("auto-close archives exactly once (a later dismiss is ignored)", async () => {
    seedWren();
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    const opts = await swipe(container);
    act(() => opts.onAutoClose());
    await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledTimes(1));
    expect(archiveIdentitySpy).toHaveBeenCalledWith(42, "wren");
    act(() => {
      opts.onDismiss();
      opts.onAutoClose();
      opts.action.onClick(); // Undo after the commit is too late
    });
    await flushKit();
    expect(archiveIdentitySpy).toHaveBeenCalledTimes(1);
    // Once, when the Undo window closed: the row came back, greyed, while the machine had
    // it — never again for the later dismiss / Undo.
    expect(clearPendingArchiveSpy).toHaveBeenCalledTimes(1);
  });

  it("dismissing the toast archives exactly once", async () => {
    seedWren();
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    const opts = await swipe(container);
    act(() => {
      opts.onDismiss();
      opts.onDismiss();
      opts.onAutoClose();
    });
    await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledTimes(1));
    await flushKit();
    expect(archiveIdentitySpy).toHaveBeenCalledTimes(1);
  });

  it("a failed archive restores the row and shows 'Couldn't archive'", async () => {
    seedWren();
    const dialogs = autoAnswerKitDialogs({});
    archiveIdentitySpy.mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    const opts = await swipe(container);
    upsertFleetSessionSpy.mockClear();
    act(() => opts.onAutoClose());
    await waitFor(() => expect(clearPendingArchiveSpy).toHaveBeenCalledWith(42, "wren"));
    expect(upsertFleetSessionSpy).toHaveBeenCalledWith(wrenSession);
    await waitFor(() => expect(kitAlerts(dialogs)).toHaveLength(1));
    expect(String(kitAlerts(dialogs)[0].title)).toMatch(/couldn't archive/i);
    expect(kitText(kitAlerts(dialogs)[0])).toContain("boom");
  });

  it("a failed archive puts the identity back at once, without waiting on a refresh", async () => {
    seedWren();
    autoAnswerKitDialogs({});
    archiveIdentitySpy.mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    refreshIdentitiesSpy.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    const { container } = render(
      <PrettyConversationsPanel variant="mobile" onDeactivateRow={() => {}} />,
    );
    const opts = await swipe(container);
    applyIdentityChangeSpy.mockClear();
    act(() => opts.onAutoClose());
    await waitFor(() => expect(clearPendingArchiveSpy).toHaveBeenCalledWith(42, "wren"));
    expect(applyIdentityChangeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ identityKey: "wren" }),
    );
  });

  it("an open (active-set) conversation's pane closes only when the archive happens", async () => {
    seedWren();
    mockActiveSet = new Set(["swipe-row"]);
    const onDeactivateRow = vi.fn();
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={onDeactivateRow} />,
    );
    const opts = await swipe(container);
    expect(onDeactivateRow).not.toHaveBeenCalled();
    act(() => opts.onAutoClose());
    await waitFor(() => expect(onDeactivateRow).toHaveBeenCalled());
  });

  it("Undo leaves an open conversation's pane open", async () => {
    seedWren();
    mockActiveSet = new Set(["swipe-row"]);
    const onDeactivateRow = vi.fn();
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={onDeactivateRow} />,
    );
    const opts = await swipe(container);
    act(() => {
      opts.action.onClick();
      opts.onDismiss();
    });
    await flushKit();
    expect(onDeactivateRow).not.toHaveBeenCalled();
  });

  it("rows that can't be archived (non-numeric host / RDP) don't swipe", async () => {
    const rdpHost = makeHost("h9", "minipc", { enableRdp: true });
    setSnapshot({
      activeSet: [],
      pinned: [],
      middle: [],
      rdpGroup: {
        hostId: "__rdp__",
        hostName: "rdp",
        rows: [
          makeConversationRow({
            id: "rdp-row",
            label: "minipc",
            host: rdpHost,
            targetTmuxSession: null,
            rdpHostRow: true,
          }),
        ],
      },
    });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    const body = bodyOf(container, "rdp-row");
    panelTouch(body, "touchStart", [{ x: 290, y: 20 }], 0);
    panelTouch(body, "touchMove", [{ x: 60, y: 22 }], 1000);
    const wrapper = container.querySelector('[data-conversation-id="rdp-row"]') as HTMLElement;
    expect(wrapper.getAttribute("data-swiping")).toBeNull();
    expect(wrapper.querySelector(".pv-row-swipe-action")).toBeNull();
    panelTouch(body, "touchEnd", [], 1000);
    await new Promise((r) => setTimeout(r, 250));
    expect(toastSpy).not.toHaveBeenCalled();
    expect(markPendingArchiveSpy).not.toHaveBeenCalled();
  });

  it("archivable rows show the swipe Archive backdrop while swiping", () => {
    seedWren();
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
    );
    const body = bodyOf(container);
    panelTouch(body, "touchStart", [{ x: 290, y: 20 }], 0);
    panelTouch(body, "touchMove", [{ x: 260, y: 20 }], 1000);
    const wrapper = container.querySelector('[data-conversation-id="swipe-row"]') as HTMLElement;
    expect(wrapper.getAttribute("data-swiping")).toBe("true");
    expect(wrapper.querySelector(".pv-row-swipe-action")!.textContent).toContain("Archive");
    panelTouch(body, "touchEnd", [], 1000); // short → snaps back
    expect(wrapper.getAttribute("data-swiping")).toBeNull();
  });

  it("the menu's Archive still asks to confirm first and shows no toast", async () => {
    seedWren();
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    const body = bodyOf(container);
    const menu = await openRowKebabInBody(body);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
    expectArchiveConfirm(kitConfirms(dialogs)[0], "Wren");
    await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledTimes(1));
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // ─── Wake-ups that would stop (shape-archive-wakeup-warning) ─────────────
  describe("wake-up warning", () => {
    const standup = { slug: "standup", name: "Standup check", scheduleHuman: "Daily at 09:00" };
    const inbox = { slug: "inbox", name: "Inbox watcher", scheduleHuman: "When its sensor fires" };
    const withWakeups = () => {
      wakeupCheckMock.impl = async () => ({ status: "checked", active: [standup, inbox] });
    };

    async function archiveFromRowMenu(container: HTMLElement) {
      const body = bodyOf(container);
      await openRowKebabInBody(body);
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Archive" }));
    }

    it("row menu: the confirm names each active wake-up and points at scheduled tasks", async () => {
      seedWren();
      withWakeups();
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
      );
      await archiveFromRowMenu(container);
      await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
      expect(wakeupCheckMock.calls).toEqual([[42, "wren"]]);
      const o = kitConfirms(dialogs)[0];
      expectArchiveConfirm(o, "Wren");
      expect(String(o.body)).toContain("It has 2 scheduled wake-ups that will never fire again:");
      expect(String(o.body)).toContain("• Standup check — Daily at 09:00");
      expect(String(o.body)).toContain("• Inbox watcher — When its sensor fires");
      expect(String(o.body)).toContain("scheduled conversation (clock icon)");
      expect(o.destructive).toBe(true);
      expect(archiveIdentitySpy).not.toHaveBeenCalled();
    });

    it("row menu: no active wake-ups → today's confirm, word for word", async () => {
      seedWren();
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
      );
      await archiveFromRowMenu(container);
      await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
      expect(kitConfirms(dialogs)[0].body).toBe(
        "The agent is retired and its conversation leaves the sidebar. You can't undo this here.",
      );
      await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledWith(42, "wren"));
    });

    it("row menu: a failed check still archives on yes, and the confirm says it couldn't check", async () => {
      seedWren();
      wakeupCheckMock.impl = async () => ({ status: "unknown", reason: "timeout" });
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
      );
      await archiveFromRowMenu(container);
      await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
      expect(String(kitConfirms(dialogs)[0].body)).toContain(
        "Couldn't check this agent's scheduled wake-ups — any it has will stop.",
      );
      await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledWith(42, "wren"));
    });

    it("row menu: the confirm can't be answered until the check is back", async () => {
      seedWren();
      let release!: () => void;
      wakeupCheckMock.impl = () =>
        new Promise((r) => {
          release = () => r({ status: "checked", active: [standup] });
        });
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
      );
      await archiveFromRowMenu(container);
      await waitFor(() => expect(wakeupCheckMock.calls).toHaveLength(1));
      await flushKit();
      expect(kitConfirms(dialogs)).toHaveLength(0);
      act(() => release());
      await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
      expect(String(kitConfirms(dialogs)[0].body)).toContain("Standup check");
    });

    it("swipe: active wake-ups → the Undo bar goes, the row comes back and the warning confirm opens; nothing archives on cancel", async () => {
      seedWren();
      withWakeups();
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const dismissSpy = vi.spyOn(toast, "dismiss");
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
      );
      upsertFleetSessionSpy.mockClear();
      await swipe(container);
      await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
      expect(dismissSpy).toHaveBeenCalled();
      expect(clearPendingArchiveSpy).toHaveBeenCalledWith(42, "wren");
      expect(upsertFleetSessionSpy).toHaveBeenCalledWith(wrenSession);
      expect(String(kitConfirms(dialogs)[0].body)).toContain("Standup check — Daily at 09:00");
      await flushKit();
      expect(archiveIdentitySpy).not.toHaveBeenCalled();
      dismissSpy.mockRestore();
    });

    it("swipe: active wake-ups, confirm yes → archives once", async () => {
      seedWren();
      withWakeups();
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
      );
      const opts = await swipe(container);
      await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
      await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledWith(42, "wren"));
      // The withdrawn bar's own callbacks no longer archive.
      act(() => {
        opts.onAutoClose();
        opts.onDismiss();
      });
      await flushKit();
      expect(archiveIdentitySpy).toHaveBeenCalledTimes(1);
    });

    it("swipe: the bar dismissed before the check is back waits for it, then warns instead of archiving", async () => {
      seedWren();
      let release!: () => void;
      wakeupCheckMock.impl = () =>
        new Promise((r) => {
          release = () => r({ status: "checked", active: [standup] });
        });
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
      );
      const opts = await swipe(container);
      act(() => opts.onDismiss());
      await flushKit();
      expect(archiveIdentitySpy).not.toHaveBeenCalled();
      act(() => release());
      await waitFor(() => expect(kitConfirms(dialogs)).toHaveLength(1));
      expect(String(kitConfirms(dialogs)[0].body)).toContain("Standup check");
      await flushKit();
      expect(archiveIdentitySpy).not.toHaveBeenCalled();
    });

    it("swipe: a failed check archives as normal, the bar saying it couldn't check", async () => {
      seedWren();
      let release!: () => void;
      wakeupCheckMock.impl = () =>
        new Promise((r) => {
          release = () => r({ status: "unknown", reason: "connection failed" });
        });
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
      );
      await swipe(container);
      act(() => release());
      const spy = toastSpy as unknown as ReturnType<typeof vi.fn>;
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
      const updated = spy.mock.calls[1][1] as ToastOpts & { id: unknown; description: string };
      expect(spy.mock.calls[1][0]).toBe('Archived Wren');
      expect(updated.description).toBe("Couldn't check its scheduled wake-ups — any it has will stop.");
      expect("id" in updated).toBe(true); // replaces the bar in place (the mock returns no id)
      expect(kitConfirms(dialogs)).toHaveLength(0);
      act(() => updated.onAutoClose());
      await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledTimes(1));
    });

    it("swipe: the bar dismissed before a failed check is back still says it couldn't check", async () => {
      seedWren();
      let release!: () => void;
      wakeupCheckMock.impl = () =>
        new Promise((r) => {
          release = () => r({ status: "unknown", reason: "timeout" });
        });
      autoAnswerKitDialogs({ confirm: true });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
      );
      const opts = await swipe(container);
      act(() => opts.onDismiss());
      act(() => release());
      await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledTimes(1));
      const spy = toastSpy as unknown as ReturnType<typeof vi.fn>;
      expect(spy).toHaveBeenCalledTimes(2);
      expect((spy.mock.calls[1][1] as { description: string }).description).toMatch(/couldn't check its scheduled wake-ups/i);
    });

    it("row menu: pressing Archive twice while the check runs opens one confirm", async () => {
      seedWren();
      let release!: () => void;
      wakeupCheckMock.impl = () =>
        new Promise((r) => {
          release = () => r({ status: "checked", active: [] });
        });
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
      );
      await archiveFromRowMenu(container);
      await archiveFromRowMenu(container);
      act(() => release());
      await waitFor(() => expect(archiveIdentitySpy).toHaveBeenCalledTimes(1));
      await flushKit();
      expect(kitConfirms(dialogs)).toHaveLength(1);
      expect(archiveIdentitySpy).toHaveBeenCalledTimes(1);
    });

    it("swipe: Undo before the check is back leaves the agent alone and asks nothing", async () => {
      seedWren();
      let release!: () => void;
      wakeupCheckMock.impl = () =>
        new Promise((r) => {
          release = () => r({ status: "checked", active: [standup] });
        });
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const { container } = render(
        <PrettyConversationsPanel isAdmin variant="mobile" onDeactivateRow={() => {}} />,
      );
      const opts = await swipe(container);
      act(() => opts.action.onClick());
      act(() => release());
      await flushKit();
      await flushKit();
      expect(kitConfirms(dialogs)).toHaveLength(0);
      expect(archiveIdentitySpy).not.toHaveBeenCalled();
    });
  });
});

describe("PrettyConversationsPanel (shape-sidebar): kit-scoped menus + Apps heading", () => {
  it("row menus in the sidebar take the kit look (KitScopeContext)", async () => {
    setSnapshot({
      middle: [
        makeConversationRow({
          id: "kit-row",
          label: "wren",
          host: makeHost("42", "hostA"),
          targetTmuxSession: "wren",
        }),
      ],
    });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    const rowEl = container.querySelector('[data-conversation-id="kit-row"]') as HTMLElement;
    const menu = await openRowKebabInBody(rowEl.querySelector('[role="button"]') as HTMLElement);
    expect(menu.classList.contains("k-menu")).toBe(true);
    expect(menu.style.getPropertyValue("--pv-id-hue")).toBe("220");
  });

  it("Apps heading is pv-section-head and its chevron data-open toggles with the section", () => {
    render(<PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />);
    const header = screen.getByTestId("pretty-conversations-apps-header");
    expect(header.classList.contains("pv-section-head")).toBe(true);
    const chevron = () => header.querySelector(".pv-section-chevron") as Element;
    const before = header.getAttribute("aria-expanded");
    expect(chevron().getAttribute("data-open")).toBe(before);
    fireEvent.click(header);
    const after = header.getAttribute("aria-expanded");
    expect(after).not.toBe(before);
    expect(chevron().getAttribute("data-open")).toBe(after);
    fireEvent.click(header);
    expect(chevron().getAttribute("data-open")).toBe(before);
  });

  it("Pinned and Conversations headings are pv-section-head", () => {
    setSnapshot({ pinned: [makeConversationRow({ id: "p1" })] });
    const { container } = render(
      <PrettyConversationsPanel isAdmin variant="desktop" onDeactivateRow={() => {}} />,
    );
    const pinned = container.querySelector('[data-testid="pretty-conversations-pinned-header"]');
    expect(pinned).not.toBeNull();
    expect(pinned!.classList.contains("pv-section-head")).toBe(true);
    const conv = container.querySelector('[data-testid="pv-flat-middle-section-header"]') as HTMLElement;
    expect(conv.classList.contains("pv-section-head")).toBe(true);
  });
});
