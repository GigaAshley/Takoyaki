/**
 * identity-reactivate — bring an archived agent's chat (Matrix) account back
 * to life so the identity can be un-archived.
 *
 * Asked for by the agent-supervisor on the identity's host when it brings an
 * agent back (an un-archive the machine's front door accepted).
 *
 * Not an agent service: it is the app's own machinery. It rides the agent
 * services' requests (the supervisor sends a `fleet-service` request named
 * "identity-reactivate") and the engine answers it as a core handler,
 * for every machine, never switched, listed or recorded. Wired in
 * agent-services/boot.ts.
 * The chat admin credentials never leave the backend; this is the one narrow
 * thing a host may ask of them.
 *
 * The request names the account and, optionally, the display name to give it
 * back (archiving's erase deletes it). Archiving also erases the account's
 * password on the chat server, so reactivating always sets a new one: the
 * backend generates it and it travels back only in the response to the host
 * that asked. Refused unless the account:
 *   - is currently switched off (never touches a live account's password),
 *   - is not a server admin,
 *   - has at some point been in the agents directory room (joined, or left),
 *   - has never been in the humans directory room.
 * On success the account is also re-joined to the agents directory so the
 * returned identity is recognized as an agent again (best-effort).
 *
 * Accepted gap (shape-unarchive-one-path-supervisor-reactivation.md): no
 * check that the account belongs to the asking host. Host-tagged account
 * names will close it.
 */

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { defineService, fail, ok } from "../agent-services/engine/types.js";
import {
  createOrUpdateUser,
  getRoomMembershipOf,
  getUserAccountStatus,
  setUserDisplayName,
} from "./matrix-admin-client.js";
import { getMatrixAdminCreds } from "./matrix-admin-creds-store.js";
import { extractServerName } from "./username-to-mxid.js";
import { machineIdForHostRow, noteAccountReactivated, recordedMachineOf } from "../relay-isolation/index.js";
import {
  getAgentsRegistryRoomId,
  getHumansRegistryRoomId,
  joinAgentToAgentsRegistry,
} from "../relay-sessions/registry-rooms.js";

/** Matrix localparts are lowercase; the server part is checked separately. */
const ACCOUNT_RE = /^@([a-z0-9._=\-/]{1,200}):([A-Za-z0-9.\-:[\]]{1,255})$/;

export const identityReactivateInput = z.strictObject({
  /** Full chat account id from the archived identity's relay.json, e.g. "@ace:server". */
  account: z.string().regex(ACCOUNT_RE, "must be a full chat account id like @name:server"),
  /** The identity's displayName from its identity file; set on the reactivated account. */
  display_name: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[^\u0000-\u001f\u007f]+$/, "must not contain control characters")
    .optional(),
});

export interface IdentityReactivateResult {
  user_id: string;
  password: string;
}

export interface IdentityReactivateDeps {
  getServerName(): Promise<string | null>;
  getUserAccountStatus: typeof getUserAccountStatus;
  getRoomMembershipOf: typeof getRoomMembershipOf;
  getAgentsRegistryRoomId: typeof getAgentsRegistryRoomId;
  getHumansRegistryRoomId: typeof getHumansRegistryRoomId;
  createOrUpdateUser: typeof createOrUpdateUser;
  setUserDisplayName: typeof setUserDisplayName;
  joinAgentToAgentsRegistry: typeof joinAgentToAgentsRegistry;
  generatePassword(): string;
  /** Relay isolation: the machine on record for an agent account, or null. */
  recordedMachineOf(mxid: string): Promise<string | null>;
  machineIdForHostRow(hostId: number): Promise<string | null>;
  /** Relay isolation: put the switched-back-on account on the reach list now. */
  noteAccountReactivated(): void;
}

const productionDeps: IdentityReactivateDeps = {
  async getServerName() {
    const creds = await getMatrixAdminCreds();
    if (!creds) return null;
    return creds.serverName ?? extractServerName(creds.homeserverBase);
  },
  getUserAccountStatus,
  getRoomMembershipOf,
  getAgentsRegistryRoomId,
  getHumansRegistryRoomId,
  createOrUpdateUser,
  setUserDisplayName,
  joinAgentToAgentsRegistry,
  generatePassword: () => randomBytes(32).toString("base64url"),
  recordedMachineOf,
  machineIdForHostRow,
  noteAccountReactivated,
};

/** Chat-server trouble: the supervisor keeps its flag and asks again later. */
const UNAVAILABLE = "matrix_unavailable";

export function createIdentityReactivateService(
  deps: IdentityReactivateDeps = productionDeps,
) {
  return defineService({
    name: "identity-reactivate",
    title: "Identity reactivate",
    description: "Reactivate an archived agent's chat account for un-archive",
    input: identityReactivateInput,
    ttlMs: 5 * 60 * 1000,
    concurrency: 2,
    serializeBy: (input) => input.account,

    async handle(input, ctx) {
      const account = input.account;
      const logCtx = { account, hostId: ctx.host.id, requestId: ctx.requestId };

      const serverName = await deps.getServerName();
      if (serverName === null) {
        return fail("not_configured", "chat admin credentials are not set up on this server");
      }
      if (account.slice(account.indexOf(":") + 1) !== serverName) {
        return fail("wrong_server", `account is not on this chat server (${serverName})`);
      }

      const status = await deps.getUserAccountStatus(account);
      if (status.ok === false) {
        ctx.log.warn("identity-reactivate: account lookup failed", { ...logCtx, status: status.status, error: status.error });
        return fail(UNAVAILABLE, "couldn't reach the chat server; try again shortly");
      }
      if (!status.exists) return fail("account_not_found", "no such chat account");
      if (status.admin) return fail("admin_account", "admin accounts are never reactivated this way");
      if (!status.deactivated) {
        return fail("account_active", "the chat account is already active, so its password can't be reset this way");
      }

      const agentsRoom = await deps.getAgentsRegistryRoomId();
      const humansRoom = await deps.getHumansRegistryRoomId();
      if (agentsRoom === null || humansRoom === null) {
        return fail("not_configured", "the agents/humans directory rooms are not set up on this server");
      }
      const inHumans = await deps.getRoomMembershipOf(humansRoom, account);
      const inAgents = await deps.getRoomMembershipOf(agentsRoom, account);
      if (inHumans.ok === false || inAgents.ok === false) {
        ctx.log.warn("identity-reactivate: directory lookup failed", logCtx);
        return fail(UNAVAILABLE, "couldn't reach the chat server; try again shortly");
      }
      if (inHumans.membership !== null) {
        return fail("human_account", "this account belongs to a person, not an agent");
      }
      // Agents are force-joined at birth and left on archive; an invite, knock
      // or ban alone doesn't show the account was ever an agent.
      if (inAgents.membership !== "join" && inAgents.membership !== "leave") {
        return fail("not_an_agent", "this account was never in the agents directory, so it can't be confirmed as an agent");
      }

      // Relay isolation: an archived agent's account comes back only on the
      // machine on record for it. Every agent has one (birth, or the admin's
      // one-time placement at upgrade); one without a record isn't brought back.
      const recorded = await deps.recordedMachineOf(account);
      if (recorded === null) {
        ctx.log.warn("identity-reactivate: no machine on record for the account", logCtx);
        return fail("not_placed", "this agent's chat account has no machine on record; an admin needs to place it first");
      }
      if (recorded !== (await deps.machineIdForHostRow(ctx.host.idNum))) {
        ctx.log.warn("identity-reactivate: account lives on another machine", { ...logCtx, recordedMachine: recorded });
        return fail("other_machine", "this agent's chat account belongs to another machine");
      }

      const password = deps.generatePassword();
      const reactivated = await deps.createOrUpdateUser(account, password);
      if (reactivated.ok === false) {
        ctx.log.warn("identity-reactivate: reactivate failed", { ...logCtx, status: reactivated.status, error: reactivated.error });
        return fail(UNAVAILABLE, "the chat server refused to reactivate the account; try again shortly");
      }

      // Best-effort: the account is already back on with the new password, so a
      // failed name write must not fail the request — the box would never get the
      // password, and every retry would then see an active account and be refused.
      if (input.display_name !== undefined) {
        const named = await deps.setUserDisplayName(account, input.display_name);
        if (named.ok === false) {
          ctx.log.warn("identity-reactivate: display name not set (best-effort)", { ...logCtx, status: named.status, error: named.error });
        }
      }

      const joined = await deps.joinAgentToAgentsRegistry(account);
      if (joined.ok === false) {
        ctx.log.warn("identity-reactivate: agents-directory re-join failed (best-effort)", { ...logCtx, status: joined.status, error: joined.error });
      }

      deps.noteAccountReactivated();
      ctx.log.info("identity-reactivate: account reactivated", logCtx);
      return ok<IdentityReactivateResult>({ user_id: account, password });
    },
  });
}

export default createIdentityReactivateService();
