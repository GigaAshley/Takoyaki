/**
 * spawn-requests/role-worker.ts — processes role requests (`role-create` over
 * the machine's direct route, direct-route.ts). Drains through the same
 * queue as identity births (starter.ts routes on `item.roleRequest`).
 *
 * Does what the new-role dialog does, minus the human picks:
 *   1. Random color hue + the dialog's default voice.
 *   2. Generate ONE avatar (the dialog offers three to choose from; here the
 *      first is taken as-is). Runs BEFORE anything is written, so a failed
 *      generation leaves no half-made role behind.
 *   3. Provision the role folder via createRoleOnHost — same code path as
 *      POST /roles. On a machine several people share, the role is shared
 *      with the person who asked (`asker`), as POST /roles shares it with its
 *      creator; with no asker, with whoever can see the asking agent
 *      (`requested_by`), the rule a roleless spawn follows. When neither can
 *      be worked out nothing is made (`visibility_unresolved`). Worked out
 *      before the avatar, so a refusal costs nothing.
 *   4. Answer {name, created_at} or the failure (writeResponseFile hands it to
 *      the request's caller).
 *
 * Identity births hold a global birth-throttle slot; role creation doesn't
 * (no Matrix account, no tmux session), so this path skips it.
 *
 * The queue is serial and shared with identity births, so the whole request
 * is bounded by ROLE_REQUEST_TIMEOUT_MS. On timeout the worker answers with a
 * failure and moves on; the abandoned attempt may still finish, but its
 * response is suppressed so the requester never sees two answers.
 */

import { systemLogger } from "../utils/logger.js";
import { connectOneShot } from "../ssh/ssh-one-shot.js";
import { getHostSemaphore } from "../ssh/host-semaphore-registry.js";
import {
  isLocalHostId,
  writeMarkdownFileAtomic,
  MIME_TO_AVATAR_EXT,
} from "../claude-session/identity-artifact-reader.js";
import { SSH_CONNECT_TIMEOUT_MS } from "../database/routes/identity-birth-orchestrator.js";
import { generateAvatarImages } from "../database/routes/identity-avatar-batch.js";
import { createRoleOnHost } from "../database/routes/roles-create-core.js";
import { validateRoleDisplayName } from "../utils/role-input-validation.js";
import { listMachinePeople } from "../distributor/machine-people.js";
import { readIdentityFile, readRoleFileByName, IDENTITY_KEY_RE } from "../claude-session/identity-artifact-reader.js";
import { getHostOwnerUserId, readRequesterVisibility, writeResponseFile, writeFailureFile } from "./worker.js";
import type { PendingBirth, RoleSuccessResponse } from "./types.js";

/**
 * Voice every new role gets — same value as the new-role dialog's
 * DEFAULT_ROLE_VOICE (CreateRoleDialog.tsx).
 */
export const DEFAULT_ROLE_VOICE = "Danielle";

/**
 * Wall-clock cap on one role request: avatar draft (30s) + render (60s) +
 * SSH provisioning, with headroom.
 */
export const ROLE_REQUEST_TIMEOUT_MS = 4 * 60 * 1000;

export interface RoleWorkerDeps {
  connectOneShot: typeof connectOneShot;
  writeMarkdownFileAtomic: typeof writeMarkdownFileAtomic;
  generateAvatarImages: typeof generateAvatarImages;
  createRoleOnHost: typeof createRoleOnHost;
  getHostOwnerUserId: (hostIdNum: number) => Promise<string | null>;
  /** Usernames of everyone with access to the machine; null when they can't be read. */
  machinePeople: (hostIdNum: number) => Promise<string[] | null>;
  /** Who can see agent `requestedBy` (undefined = everyone); throws when that can't be read. */
  requesterAudience: (item: PendingBirth, requestedBy: string) => Promise<string[] | undefined>;
  isLocalHostId: (hostId: number) => boolean;
  randomHue: () => number;
  now: () => Date;
  timeoutMs: number;
}

export function buildProductionRoleWorkerDeps(): RoleWorkerDeps {
  return {
    connectOneShot,
    writeMarkdownFileAtomic,
    generateAvatarImages,
    createRoleOnHost,
    getHostOwnerUserId,
    machinePeople: async (hostIdNum) => {
      const people = await listMachinePeople(hostIdNum);
      return people === null ? null : people.map((p) => p.username);
    },
    requesterAudience: readRequesterAudience,
    isLocalHostId,
    randomHue: () => Math.floor(Math.random() * 360),
    now: () => new Date(),
    timeoutMs: ROLE_REQUEST_TIMEOUT_MS,
  };
}

/** Who can see the asking agent, read over its machine's connection. */
async function readRequesterAudience(item: PendingBirth, requestedBy: string): Promise<string[] | undefined> {
  const read = (conn: Awaited<ReturnType<typeof connectOneShot>> | null) =>
    readRequesterVisibility(conn, requestedBy, readIdentityFile, readRoleFileByName);
  if (isLocalHostId(item.hostIdNum)) return read(null);
  const details = item.hostConnDetails;
  if (!details) throw new Error("no connection details for the machine");
  return getHostSemaphore(item.hostIdNum).run(async () => {
    const conn = await connectOneShot(details as Parameters<typeof connectOneShot>[0], SSH_CONNECT_TIMEOUT_MS);
    try {
      return await read(conn);
    } finally {
      try {
        conn.end();
      } catch {
        /* best-effort cleanup */
      }
    }
  });
}

type Audience =
  | { ok: true; users: string[] | undefined }
  | { ok: false; reason: "visibility_unresolved" | "unknown_person"; message: string };

/** Who a new role starts shared with; see the header, step 3. */
async function roleAudience(item: PendingBirth, deps: RoleWorkerDeps): Promise<Audience> {
  const request = item.roleRequest!;
  const people = await deps.machinePeople(item.hostIdNum).catch(() => null);
  if (people === null) {
    return { ok: false, reason: "visibility_unresolved", message: "couldn't read who uses this machine — nothing was created" };
  }
  if (people.length < 2) return { ok: true, users: undefined };
  if (request.asker !== undefined) {
    if (!people.includes(request.asker)) {
      return { ok: false, reason: "unknown_person", message: `${request.asker} isn't someone on this machine` };
    }
    return { ok: true, users: [request.asker] };
  }
  const by = request.requested_by;
  if (by !== undefined && IDENTITY_KEY_RE.test(by)) {
    try {
      return { ok: true, users: await deps.requesterAudience(item, by) };
    } catch (err) {
      systemLogger.warn("role-request worker: couldn't read who can see the requester", {
        operation: "role_request_requester_unreadable",
        uuid: item.uuid,
        hostId: item.hostIdNum,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        ok: false,
        reason: "visibility_unresolved",
        message: `couldn't work out who can see ${by} — nothing was created`,
      };
    }
  }
  return {
    ok: false,
    reason: "visibility_unresolved",
    message: "several people use this machine: name the person who asked (asker) — nothing was created",
  };
}

export const processRoleRequest = async (
  item: PendingBirth,
  deps: RoleWorkerDeps,
): Promise<void> => {
  if (!item.roleRequest) return;

  const state = { timedOut: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), deps.timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      doRoleRequest(item, deps, state).then(() => "done" as const),
      timeout,
    ]);
    if (outcome === "timeout") {
      state.timedOut = true;
      systemLogger.warn("role-request worker: timed out — abandoning attempt", {
        operation: "role_request_timeout",
        uuid: item.uuid,
        hostId: item.hostIdNum,
        timeoutMs: deps.timeoutMs,
      });
      await writeFailureFile(item, deps, {
        reason: "role_create_failed",
        message:
          "timed out — the role may still have been created; check ~/fleet/roles/ before retrying",
      });
    }
  } finally {
    clearTimeout(timer);
  }
};

const doRoleRequest = async (
  item: PendingBirth,
  deps: RoleWorkerDeps,
  state: { timedOut: boolean },
): Promise<void> => {
  const request = item.roleRequest!;

  // After a timeout the requester already has its answer; a late finish
  // only logs.
  const respond = async (
    write: () => Promise<void>,
    outcome: string,
  ): Promise<void> => {
    if (state.timedOut) {
      systemLogger.warn("role-request worker: finished after timeout — response suppressed", {
        operation: "role_request_late_finish",
        uuid: item.uuid,
        outcome,
      });
      return;
    }
    await write();
  };

  systemLogger.info("role-request worker: processing", {
    operation: "role_request_worker_start",
    uuid: item.uuid,
    hostId: item.hostIdNum,
    roleName: request.name,
    requested_by: request.requested_by ?? null,
  });

  // The scan already validated the name; re-derive for the slug.
  const nameCheck = validateRoleDisplayName(request.name);
  if (nameCheck.ok === false) {
    await respond(
      () => writeFailureFile(item, deps, {
        reason: "malformed",
        message: nameCheck.error.replace(/^displayName/, "name"),
      }),
      "failure",
    );
    return;
  }

  // Null means the host vanished between scan and drain.
  const ownerUserId = await deps.getHostOwnerUserId(item.hostIdNum);
  if (!ownerUserId) {
    await respond(() => writeFailureFile(item, deps, {
      reason: "role_create_failed",
      message: "host is no longer registered",
    }), "failure");
    return;
  }

  const audience = await roleAudience(item, deps);
  if (audience.ok === false) {
    const { reason, message } = audience;
    await respond(() => writeFailureFile(item, deps, { reason, message }), "failure");
    return;
  }
  const users = audience.users;

  const colorHue = deps.randomHue();

  // Avatar first — nothing is written if this fails.
  let avatar: { ext: string; bytes: Buffer };
  try {
    const generated = await deps.generateAvatarImages(
      {
        name: nameCheck.displayName,
        title: nameCheck.displayName,
        brief: request.description,
        colorHue,
      },
      1,
    );
    if (generated.ok === false) {
      systemLogger.warn("role-request worker: avatar generation failed", {
        operation: "role_request_avatar_failed",
        uuid: item.uuid,
        status: generated.status,
        error: generated.error,
      });
      await respond(() => writeFailureFile(item, deps, { reason: "avatar_failed", message: generated.error }), "failure");
      return;
    }
    const image = generated.images[0];
    const ext = image ? MIME_TO_AVATAR_EXT[image.mime] : undefined;
    if (!image || !ext) {
      throw new Error(`unexpected avatar output (mime ${image?.mime ?? "none"})`);
    }
    avatar = { ext, bytes: image.bytes };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    systemLogger.warn("role-request worker: avatar generation threw", {
      operation: "role_request_avatar_failed",
      uuid: item.uuid,
      error: message,
    });
    await respond(() => writeFailureFile(item, deps, { reason: "avatar_failed", message }), "failure");
    return;
  }

  const input = {
    baseSlug: nameCheck.slug,
    displayName: nameCheck.displayName,
    description: request.description,
    colorHue,
    voice: DEFAULT_ROLE_VOICE,
    users,
    avatar,
  };
  const logCtx = { hostId: item.hostIdNum, source: "role-request" as const };

  let createdName: string | null = null;
  try {
    if (deps.isLocalHostId(item.hostIdNum)) {
      const result = await deps.createRoleOnHost(null, input, logCtx);
      if (result.ok === true) createdName = result.name;
    } else {
      const hostDetails = item.hostConnDetails;
      if (!hostDetails) {
        systemLogger.error("role-request worker: hostConnDetails missing on REMOTE item", {
          operation: "role_request_conn_details_missing",
          uuid: item.uuid,
          hostIdNum: item.hostIdNum,
        });
      } else {
        await getHostSemaphore(item.hostIdNum).run(async () => {
          const conn = await deps.connectOneShot(
            hostDetails as Parameters<typeof connectOneShot>[0],
            SSH_CONNECT_TIMEOUT_MS,
          );
          try {
            const result = await deps.createRoleOnHost(conn, input, logCtx);
            if (result.ok === true) createdName = result.name;
          } finally {
            try {
              conn.end();
            } catch {
              /* best-effort cleanup */
            }
          }
        });
      }
    }
  } catch (err) {
    systemLogger.warn("role-request worker: provisioning threw", {
      operation: "role_request_create_threw",
      uuid: item.uuid,
      hostId: item.hostIdNum,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (createdName === null) {
    await respond(() => writeFailureFile(item, deps, { reason: "role_create_failed" }), "failure");
    return;
  }

  const success: RoleSuccessResponse = {
    name: createdName,
    created_at: deps.now().toISOString(),
  };
  systemLogger.info("role-request worker: role created", {
    operation: "role_request_created",
    uuid: item.uuid,
    hostId: item.hostIdNum,
    name: createdName,
  });
  await respond(
    () => writeResponseFile(item, deps, "success", JSON.stringify(success, null, 2)),
    "success",
  );
};
