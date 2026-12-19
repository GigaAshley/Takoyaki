/**
 * AdminModal — the admin control surface, opened from the crown button in
 * the sidebar footer (apple-ux shape-admin-modals). Only mounted for admins;
 * every call it makes is admin-gated on the backend regardless.
 *
 * Same family as Preferences: "Admin" over a side list, each section opening
 * with a header that says what it's for, settings that save as they change
 * (no Close button — the X closes).
 *
 *   - Users:    everyone, admins first; a user opens one level deeper in the
 *               same window (access, phone, keys, where they're signed in,
 *               their hosts, delete).
 *   - Hosts:    every host Skynet knows about, the ones that need
 *               attention first; a host opens one level deeper, and its
 *               Files (the home folder over SSH) one level below that.
 *   - Relay:    which machines' agents may reach each other on the relay
 *               (openings), and whether the relay has the latest rules.
 *   - Services: the backend services agents use (phone, images, …); a
 *               service opens one level deeper: settings, keys, which
 *               machines may use it, usage, people's keys.
 *   - Models:   every outside AI model the app uses; one opens deeper to
 *               pick a replacement, try it, save it or go back to default.
 *               `initialModel` opens straight on one (from a "no longer
 *               offered" notice).
 *   - Sign-in:  registration / password-reset policy and session length.
 *   - Instance file: the CLAUDE.md every host gets at
 *               /etc/claude-code/CLAUDE.md — read, then Edit.
 *   - System (pinned at the bottom): version, database, log level, voice.
 *
 * "OIDC in use" is decided once here and threaded down: true when an OIDC
 * provider is configured or any existing user signed up through OIDC.
 * Instances without OIDC see no OIDC controls or badges.
 *
 * Leaving the instance file with unsaved edits asks first (switching
 * section, going back on a phone, Esc, the X).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Cpu, FileText, Fingerprint, KeyRound, LogIn, Network, Server, SlidersHorizontal, Users } from "lucide-react";
import {
  Modal,
  ModalBody,
  ModalHead,
  ModalSidebar,
  useModalDrillIn,
  type ModalSidebarTabDef,
} from "@/components/modal";
import { KitSectionHero } from "@/components/kit";
import { getUserList, type AdminUser } from "@/api/user-management-api";
import { getOIDCConfig } from "@/main-axios";
import { adminErrorMessage } from "./admin-ui";
import { AdminUsersPane } from "./AdminUsersPane";
import { AdminSignInPane } from "./AdminSignInPane";
import { AdminSystemPane } from "./AdminSystemPane";
import { AdminHostsPane } from "./AdminHostsPane";
import { AdminHostFilesPane } from "./AdminHostFilesPane";
import { AdminInstanceFilePane } from "./AdminInstanceFilePane";
import { AdminUserView } from "./AdminUserView";
import { AdminServicesPane } from "./AdminServicesPane";
import { AdminModelsPane } from "./AdminModelsPane";
import { AdminRelayPane } from "./AdminRelayPane";
import { AdminMachineKeysPane } from "./AdminMachineKeysPane";

export type AdminTab = "users" | "hosts" | "relay" | "machine-keys" | "services" | "models" | "signin" | "instance-file" | "system";

const SECTIONS: ReadonlyArray<ModalSidebarTabDef<AdminTab>> = [
  { value: "users", label: "Users", Icon: Users },
  { value: "hosts", label: "Hosts", Icon: Server },
  { value: "relay", label: "Relay", Icon: Network },
  { value: "machine-keys", label: "Machine keys", Icon: Fingerprint },
  { value: "services", label: "Services", Icon: KeyRound },
  { value: "models", label: "Models", Icon: Cpu },
  { value: "signin", label: "Sign-in", Icon: LogIn },
  { value: "instance-file", label: "Instance file", Icon: FileText },
  { value: "system", label: "System", Icon: SlidersHorizontal, pinned: true },
];

/** What each section is for — the line under its name. */
const HERO_COPY: Record<AdminTab, string> = {
  users: "Everyone with an account on this instance. Open someone to change their access or sign them out.",
  hosts: "Every host this app connects to, how it's doing, and whether its agents are running.",
  relay: "Which machines' agents can reach each other on the relay. Every machine is walled off unless it's opened here.",
  "machine-keys": "Each machine is known by its SSH key. If a key changes, Takoyaki stops connecting to that machine until you accept the new one here.",
  services: "What agents can ask the server to do for them, with keys only the server holds. Set each one up and choose which hosts may use it.",
  models: "Every outside AI model this app uses. Providers retire models; when one goes, pick its replacement here — it applies at once.",
  signin: "Who can make an account, and how long a sign-in lasts.",
  "instance-file": "Instructions every agent on every host starts with.",
  system: "The version this instance runs, its database, logging and voice services.",
};

/** Asked before leaving a section; resolves false to stay. */
export type AdminLeaveGuard = () => Promise<boolean>;

export interface AdminModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentUserId: string;
  /** Open on Admin → Models with this model's page showing. */
  initialModel?: string | null;
  /** Bumped per request, so asking for the same model again re-opens it. */
  initialModelRequest?: number;
}

export default function AdminModal({
  open,
  onOpenChange,
  currentUserId,
  initialModel = null,
  initialModelRequest = 0,
}: AdminModalProps) {
  const [tab, setTab] = useState<AdminTab>("users");
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [oidcConfigured, setOidcConfigured] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [selectedHostKey, setSelectedHostKey] = useState<string | null>(null);
  const [selectedService, setSelectedService] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  // A host's Files view, one level below its page.
  const [hostFiles, setHostFiles] = useState<{ name: string; hostId: number } | null>(null);
  // Kept here so going into a user and back keeps what was typed.
  const [userQuery, setUserQuery] = useState("");
  const rawDrill = useModalDrillIn<AdminTab>(tab, false, open);

  // The instance file and a user's page (an unsaved phone number) register
  // this while they hold unsaved edits.
  const leaveGuard = useRef<AdminLeaveGuard | null>(null);
  const registerLeaveGuard = useCallback((guard: AdminLeaveGuard | null) => {
    leaveGuard.current = guard;
  }, []);
  const mayLeave = useCallback(async () => (leaveGuard.current ? leaveGuard.current() : true), []);

  /** False when the list couldn't be loaded (the Users list shows why). */
  const loadUsers = useCallback(async (): Promise<boolean> => {
    try {
      const { users: list } = await getUserList();
      setUsers(list);
      setUsersError(null);
      return true;
    } catch (err) {
      setUsersError(adminErrorMessage(err, "Failed to load users."));
      return false;
    }
  }, []);
  // A user page's change was saved; it reads the result from the list, so a
  // list that won't load is its error to show.
  const refreshAfterUserChange = useCallback(async () => {
    if (!(await loadUsers())) {
      throw new Error("Saved, but the user list couldn't be reloaded — close and reopen Admin to see the change.");
    }
  }, [loadUsers]);

  useEffect(() => {
    if (!open) {
      setTab("users");
      setSelectedUserId(null);
      setSelectedHostKey(null);
      setSelectedService(null);
      setSelectedModel(null);
      setHostFiles(null);
      setUserQuery("");
      leaveGuard.current = null;
      return;
    }
    if (initialModel) {
      setTab("models");
      setSelectedModel(initialModel);
    }
    void loadUsers();
    getOIDCConfig()
      .then((cfg) => setOidcConfigured(!!cfg && !!cfg.client_id))
      .catch(() => setOidcConfigured(false));
  }, [open, loadUsers, initialModel, initialModelRequest]);

  const pickTab = useCallback(
    async (next: AdminTab) => {
      if (!(await mayLeave())) return;
      setSelectedUserId(null);
      setSelectedHostKey(null);
      setSelectedService(null);
      setSelectedModel(null);
      setHostFiles(null);
      setTab(next);
    },
    [mayLeave],
  );
  const drill = {
    ...rawDrill,
    // Picking the open section again lands on its top level.
    drillIn: () => {
      void mayLeave().then((ok) => {
        if (!ok) return;
        setSelectedUserId(null);
        setSelectedHostKey(null);
        setSelectedService(null);
        setSelectedModel(null);
        setHostFiles(null);
        rawDrill.drillIn();
      });
    },
    // Back to the section list (phone): a deeper view doesn't stay behind.
    back: () => {
      void mayLeave().then((ok) => {
        if (!ok) return;
        setSelectedUserId(null);
        setSelectedHostKey(null);
        setSelectedService(null);
        setSelectedModel(null);
        setHostFiles(null);
        rawDrill.back();
      });
    },
  };
  // From Services or System: straight to a model (or the Models list).
  const openModel = useCallback((slot: string | null) => {
    setSelectedService(null);
    setSelectedModel(slot);
    setTab("models");
  }, []);
  const leaveUser = useCallback(async () => {
    if (await mayLeave()) setSelectedUserId(null);
  }, [mayLeave]);
  const handleOpenChange = useCallback(
    async (next: boolean) => {
      if (next) return onOpenChange(true);
      if (!(await mayLeave())) return;
      onOpenChange(false);
    },
    [mayLeave, onOpenChange],
  );

  const oidcInUse = oidcConfigured || (users ?? []).some((u) => u.isOidc);
  const selectedUser = users?.find((u) => u.id === selectedUserId) ?? null;
  const adminCount = (users ?? []).filter((u) => u.isAdmin).length;
  const fullscreen = rawDrill.fullscreen;
  const section = SECTIONS.find((s) => s.value === tab)!;
  const deeper =
    (tab === "users" && selectedUser !== null) ||
    (tab === "hosts" && selectedHostKey !== null) ||
    (tab === "services" && selectedService !== null) ||
    (tab === "models" && selectedModel !== null);
  const showHostFiles = tab === "hosts" && selectedHostKey !== null && hostFiles !== null;

  const hero = deeper ? null : (
    <KitSectionHero
      icon={section.Icon ? <section.Icon /> : null}
      title={section.label}
      description={HERO_COPY[tab]}
      className="mb-5"
      data-testid="admin-section-hero"
    />
  );

  // A new level starts at the top, not at the list's scroll position. The
  // body stays mounted across levels so the hosts list keeps what it loaded.
  const paneRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (paneRef.current) paneRef.current.scrollTop = 0;
  }, [selectedUserId, selectedHostKey, selectedService, selectedModel]);

  const body =
    tab === "instance-file" ? (
      <AdminInstanceFilePane hero={hero} registerLeaveGuard={registerLeaveGuard} />
    ) : (
      <>
        {showHostFiles && (
          <AdminHostFilesPane name={hostFiles.name} hostId={hostFiles.hostId} onBack={() => setHostFiles(null)} />
        )}
        {/* Stays mounted (hidden) under a host's Files so back lands straight on
            the host page with what it already loaded. */}
        <ModalBody
          key={tab}
          ref={paneRef}
          data-testid="admin-modal-pane"
          className={showHostFiles ? "hidden" : "pt-1 pb-7"}
        >
          <div className="max-w-[600px] mx-auto">
            {hero}
            {tab === "users" &&
              (selectedUser ? (
                <AdminUserView
                  key={selectedUser.id}
                  user={selectedUser}
                  currentUserId={currentUserId}
                  adminCount={adminCount}
                  oidcInUse={oidcInUse}
                  onBack={() => void leaveUser()}
                  registerLeaveGuard={registerLeaveGuard}
                  onUserChanged={refreshAfterUserChange}
                  onUserDeleted={() => {
                    setSelectedUserId(null);
                    void loadUsers();
                  }}
                />
              ) : (
                <AdminUsersPane
                  users={users}
                  error={usersError}
                  currentUserId={currentUserId}
                  oidcInUse={oidcInUse}
                  query={userQuery}
                  onQueryChange={setUserQuery}
                  onOpenUser={setSelectedUserId}
                />
              ))}
            {tab === "hosts" && (
              <AdminHostsPane
                selectedKey={selectedHostKey}
                onSelect={setSelectedHostKey}
                covered={showHostFiles}
                onOpenFiles={(h) => {
                  if (h.filesHostId !== null) setHostFiles({ name: h.name, hostId: h.filesHostId });
                }}
              />
            )}
            {tab === "relay" && <AdminRelayPane />}
            {tab === "machine-keys" && <AdminMachineKeysPane />}
            {tab === "services" && (
              <AdminServicesPane selected={selectedService} onSelect={setSelectedService} onOpenModel={openModel} />
            )}
            {tab === "models" && <AdminModelsPane selected={selectedModel} onSelect={setSelectedModel} />}
            {tab === "signin" && <AdminSignInPane oidcInUse={oidcInUse} />}
            {tab === "system" && <AdminSystemPane onOpenModels={openModel} />}
          </div>
        </ModalBody>
      </>
    );

  return (
    <Modal
      open={open}
      onOpenChange={(next) => void handleOpenChange(next)}
      // The instance file and the hosts list carry a lot; they get the big size.
      size={tab === "instance-file" || tab === "hosts" ? "editor" : "settings"}
      data-testid="admin-modal"
    >
      {fullscreen && (
        <ModalHead
          title={rawDrill.drilled ? <span className="sr-only">Admin</span> : "Admin"}
          closeTestId="admin-close"
          className={rawDrill.drilled ? "pb-0" : undefined}
        />
      )}
      <ModalSidebar<AdminTab>
        tabs={SECTIONS}
        value={tab}
        onValueChange={(v) => void pickTab(v)}
        testIdPrefix="admin-tab"
        rowTestId="admin-modal-nav"
        backLabel="Admin"
        width={224}
        drill={drill}
        grouped
        header={
          fullscreen ? undefined : (
            <div className="pt-4">
              <div className="px-2.5 pb-3 text-[13px] font-semibold text-[var(--k-t3)]">Admin</div>
            </div>
          )
        }
        className={
          fullscreen
            ? undefined
            : "[&>aside]:border-r [&>aside]:border-[var(--k-hair)] [&>aside]:bg-white/[0.012]"
        }
      >
        {!fullscreen && (
          <ModalHead
            title={<span className="sr-only">Admin</span>}
            closeTestId="admin-close"
            className="pb-0 min-h-[52px]"
          />
        )}
        {/* On a phone the section list replaces the section, so nothing
            behind it keeps polling or listening for Esc. */}
        {fullscreen && !rawDrill.drilled ? null : body}
      </ModalSidebar>
    </Modal>
  );
}
