// matrix-room-actions-client — the Matrix calls behind a relay room's Leave
// and Rename… menu items, plus the room-state read the sidebar's stacked
// faces use.
//
// Same scaffolding as matrix-admin-client: Node fetch + AbortController
// timeout, encodeURIComponent on every path arg, a discriminated-union
// result, and never logging a token or a request body.
//
// Acting-as rules:
//   - Leave and the name change are sent with the USER's own token
//     (ensureUserToken), so the room shows the user leaving / renaming.
//   - A rights change made as a room member (claiming the room for the
//     instance's admin account) uses a short-lived token for that member.
//   - The instance's admin account joins, grants and leaves with its own
//     token; the user invites it in with theirs.
//   - The room-state read uses the admin token against the admin API, which
//     works whether or not the admin account is in the room.

import { databaseLogger } from "../utils/logger.js";
import { getMatrixAdminCreds } from "./matrix-admin-creds-store.js";
import {
  ensureUserToken,
  loginAsUser,
  ONE_CALL_TOKEN_TTL_MS,
  evictUserToken,
  refusalReason,
} from "./matrix-admin-client.js";

const REQUEST_TIMEOUT_MS = 30_000;

const ERR_CREDS_MISSING = "matrix_admin_creds_missing";
const ERR_NON_2XX = "matrix_room_action_non_2xx";
const ERR_TIMEOUT = "matrix_room_action_timeout";
const ERR_PROXY = "matrix_room_action_proxy_error";
const ERR_MALFORMED = "matrix_room_action_malformed_response";

export type RoomActionErr = {
  ok: false;
  status: number;
  error: string;
  /** On a 429, how long the homeserver asked us to wait. */
  retryAfterMs?: number;
};

/** One state event as the admin room-state API returns it. */
export interface RoomStateEvent {
  type: string;
  state_key?: string;
  sender?: string;
  origin_server_ts?: number;
  content?: Record<string, unknown>;
  event_id?: string;
  /** The state event this one replaced (top level or under `unsigned`). */
  replaces_state?: string;
  unsigned?: { replaces_state?: string };
}

async function timedFetch(
  url: string,
  init: { method: string; token: string; body?: unknown },
  operation: string,
): Promise<{ ok: true; response: Response } | RoomActionErr> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${init.token}`,
        "Content-Type": "application/json",
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return { ok: true, response };
  } catch (err: unknown) {
    clearTimeout(timeoutId);
    if (err instanceof DOMException && err.name === "AbortError") {
      return { ok: false, status: 504, error: ERR_TIMEOUT };
    }
    databaseLogger.error("matrix room action proxy error", err, { operation });
    return { ok: false, status: 502, error: ERR_PROXY };
  }
}

/**
 * Run a client-server call as `mxid` with the cached per-user token,
 * retrying once with a fresh token on 401 (same rule as sendMessageAsUser).
 */
async function asUser(
  mxid: string,
  build: (base: string) => { url: string; method: string; body?: unknown },
  operation: string,
): Promise<{ ok: true; status: number } | RoomActionErr> {
  const creds = await getMatrixAdminCreds();
  if (!creds) return { ok: false, status: 500, error: ERR_CREDS_MISSING };
  const req = build(creds.homeserverBase);
  for (let attempt = 0; attempt < 2; attempt++) {
    const tok = await ensureUserToken(mxid);
    if (tok.ok === false) return tok;
    const res = await timedFetch(
      req.url,
      { method: req.method, token: tok.token, body: req.body },
      operation,
    );
    if (res.ok === false) return res;
    if (res.response.status === 401 && attempt === 0) {
      evictUserToken(mxid);
      continue;
    }
    if (!res.response.ok) {
      // Relay isolation: a change refused because the room is frozen says so.
      const frozen = res.response.status === 403 && (await refusalReason(res.response)) === "frozen";
      return { ok: false, status: res.response.status, error: frozen ? "frozen" : ERR_NON_2XX };
    }
    return { ok: true, status: res.response.status };
  }
  return { ok: false, status: 401, error: ERR_NON_2XX };
}

/** POST /_matrix/client/v3/rooms/{roomId}/leave as the user. */
export async function leaveRoomAsUser(
  mxid: string,
  roomId: string,
): Promise<{ ok: true } | RoomActionErr> {
  const r = await asUser(
    mxid,
    (base) => ({
      url: `${base}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`,
      method: "POST",
      body: {},
    }),
    "matrix_room_leave_as_user",
  );
  return r.ok ? { ok: true } : r;
}

/** PUT the room's m.room.name state event as the user. */
export async function setRoomNameAsUser(
  mxid: string,
  roomId: string,
  name: string,
): Promise<{ ok: true } | RoomActionErr> {
  const r = await asUser(
    mxid,
    (base) => ({
      url: `${base}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.name`,
      method: "PUT",
      body: { name },
    }),
    "matrix_room_set_name_as_user",
  );
  return r.ok ? { ok: true } : r;
}

/**
 * PUT the room's m.room.power_levels as `granterMxid`, using a token minted
 * for this one call and signed out right after (a member's token is never
 * cached here).
 */
export async function putPowerLevelsAs(
  granterMxid: string,
  roomId: string,
  content: Record<string, unknown>,
): Promise<{ ok: true } | RoomActionErr> {
  const creds = await getMatrixAdminCreds();
  if (!creds) return { ok: false, status: 500, error: ERR_CREDS_MISSING };
  const login = await loginAsUser(granterMxid, Date.now() + ONE_CALL_TOKEN_TTL_MS);
  if (login.ok === false) return login;
  try {
    const res = await timedFetch(
      `${creds.homeserverBase}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`,
      { method: "PUT", token: login.accessToken, body: content },
      "matrix_room_put_power_levels_as",
    );
    if (res.ok === false) return res;
    if (!res.response.ok) {
      const err: RoomActionErr = { ok: false, status: res.response.status, error: ERR_NON_2XX };
      if (res.response.status === 429) {
        try {
          const body = (await res.response.json()) as { retry_after_ms?: unknown };
          if (typeof body.retry_after_ms === "number") err.retryAfterMs = body.retry_after_ms;
        } catch {
          // no body — the caller falls back to its own wait
        }
      }
      return err;
    }
    return { ok: true };
  } finally {
    await timedFetch(
      `${creds.homeserverBase}/_matrix/client/v3/logout`,
      { method: "POST", token: login.accessToken, body: {} },
      "matrix_room_one_call_logout",
    );
  }
}

/** The instance's own admin account, or null when no admin is set up. */
export async function getInstanceAdminMxid(): Promise<string | null> {
  const creds = await getMatrixAdminCreds();
  return creds ? creds.userId : null;
}

/** POST /_matrix/client/v3/rooms/{roomId}/invite as the user. */
export async function inviteAsUser(
  mxid: string,
  roomId: string,
  inviteeMxid: string,
): Promise<{ ok: true } | RoomActionErr> {
  const r = await asUser(
    mxid,
    (base) => ({
      url: `${base}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`,
      method: "POST",
      body: { user_id: inviteeMxid },
    }),
    "matrix_room_invite_as_user",
  );
  return r.ok ? { ok: true } : r;
}

/** One client-server call as the instance's admin account. */
async function asAdmin(
  path: string,
  method: string,
  body: unknown,
  operation: string,
): Promise<{ ok: true } | RoomActionErr> {
  const creds = await getMatrixAdminCreds();
  if (!creds) return { ok: false, status: 500, error: ERR_CREDS_MISSING };
  const res = await timedFetch(
    `${creds.homeserverBase}/_matrix/client/v3${path}`,
    { method, token: creds.accessToken, body },
    operation,
  );
  if (res.ok === false) return res;
  if (!res.response.ok) {
    return { ok: false, status: res.response.status, error: ERR_NON_2XX };
  }
  return { ok: true };
}

/** The admin account joins a room it has been invited to. */
export function adminJoinRoom(roomId: string): Promise<{ ok: true } | RoomActionErr> {
  return asAdmin(`/rooms/${encodeURIComponent(roomId)}/join`, "POST", {}, "matrix_room_admin_join");
}

/** The admin account leaves a room (or turns down an invite to it). */
export function adminLeaveRoom(roomId: string): Promise<{ ok: true } | RoomActionErr> {
  return asAdmin(`/rooms/${encodeURIComponent(roomId)}/leave`, "POST", {}, "matrix_room_admin_leave");
}

/** PUT the room's m.room.power_levels as the admin account (must be joined). */
export function putPowerLevelsAsAdmin(
  roomId: string,
  content: Record<string, unknown>,
): Promise<{ ok: true } | RoomActionErr> {
  return asAdmin(
    `/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`,
    "PUT",
    content,
    "matrix_room_put_power_levels_as_admin",
  );
}

/** GET /_synapse/admin/v1/rooms/{roomId}/state — the room's current state. */
export async function getRoomStateAdmin(
  roomId: string,
): Promise<{ ok: true; events: RoomStateEvent[] } | RoomActionErr> {
  const creds = await getMatrixAdminCreds();
  if (!creds) return { ok: false, status: 500, error: ERR_CREDS_MISSING };
  const res = await timedFetch(
    `${creds.homeserverBase}/_synapse/admin/v1/rooms/${encodeURIComponent(roomId)}/state`,
    { method: "GET", token: creds.accessToken },
    "matrix_room_get_state_admin",
  );
  if (res.ok === false) return res;
  if (!res.response.ok) {
    return { ok: false, status: res.response.status, error: ERR_NON_2XX };
  }
  try {
    const parsed = (await res.response.json()) as { state?: unknown };
    if (!Array.isArray(parsed.state)) {
      return { ok: false, status: 502, error: ERR_MALFORMED };
    }
    const events = parsed.state.filter(
      (e): e is RoomStateEvent =>
        e !== null && typeof e === "object" && typeof (e as { type?: unknown }).type === "string",
    );
    return { ok: true, events };
  } catch {
    return { ok: false, status: 502, error: ERR_MALFORMED };
  }
}

/**
 * GET /_synapse/admin/v1/fetch_event/{eventId} — one event by id, whether or
 * not the admin account is in its room. Older homeservers without this
 * endpoint answer non-2xx; callers treat that as "unknown".
 */
export async function fetchEventAdmin(
  eventId: string,
): Promise<{ ok: true; event: RoomStateEvent } | RoomActionErr> {
  const creds = await getMatrixAdminCreds();
  if (!creds) return { ok: false, status: 500, error: ERR_CREDS_MISSING };
  const res = await timedFetch(
    `${creds.homeserverBase}/_synapse/admin/v1/fetch_event/${encodeURIComponent(eventId)}`,
    { method: "GET", token: creds.accessToken },
    "matrix_fetch_event_admin",
  );
  if (res.ok === false) return res;
  if (!res.response.ok) {
    return { ok: false, status: res.response.status, error: ERR_NON_2XX };
  }
  try {
    const parsed = (await res.response.json()) as { event?: unknown };
    const ev = parsed.event;
    if (ev === null || typeof ev !== "object" || typeof (ev as { type?: unknown }).type !== "string") {
      return { ok: false, status: 502, error: ERR_MALFORMED };
    }
    return { ok: true, event: ev as RoomStateEvent };
  } catch {
    return { ok: false, status: 502, error: ERR_MALFORMED };
  }
}
