#!/usr/bin/env python3
"""relay-mcp — one MCP server per host that sends relay (Matrix) messages for every identity.

Canonical copy lives in the app's source repo at substrate/scripts/relay-mcp.py and is
distributed to every managed host by the fleet-substrate distributor (see
src/backend/distributor/catalog.ts). Installed per-box at ~/.local/bin/relay-mcp and run
by relay-mcp.service (a user unit). Do NOT hand-edit the installed copy.

Why one per host: an MCP server registered as stdio is spawned once per claude session,
used or not. This one speaks MCP over HTTP on 127.0.0.1, so every session on the box
shares a single small process. agent-supervisor passes each launch a shared config
(~/.claude/relay-mcp.json) whose X-Fleet-Identity header is filled from $FLEET_IDENTITY,
so the server knows which identity is calling. The agent sees tools named
mcp__relay__<tool>.

Trust: a tool call must carry X-Fleet-Relay-Key, an HMAC of the identity name under a host
key (~/.config/relay-mcp/key, mode 0600, created on first use). The supervisor gets each
identity's value from `relay-mcp secret <name>` and puts it in the launch env as
$RELAY_MCP_SECRET, which the shared config expands. So only processes that can read the
owner's files can act as an identity — the same bar as reading its relay.json. Requests
carrying an Origin header are refused (blocks a browser page on this box from driving the
server), and only 127.0.0.1 is bound.

Credentials: per call, from ~/fleet/identities/<name>/<account>-state/{token,base,uid}
(kept current by the supervisor's receiver), falling back to <account>.json. The default
account is "relay". On M_UNKNOWN_TOKEN the state file is re-read once (the receiver may
have just logged back in); the server never logs in itself, so it never races the
receiver over the token file.

Transport: MCP Streamable HTTP, JSON responses only (no SSE), stateless. stdlib only.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("RELAY_MCP_PORT", "7793"))
FLEET = os.path.expanduser(os.environ.get("RELAY_MCP_FLEET_DIR", "~/fleet"))
IDENTITIES = os.path.join(FLEET, "identities")
HTTP_TIMEOUT = 20
# Whole tool call, across every homeserver request it makes.
CALL_DEADLINE = 60
MAX_BODY = 4 * 1024 * 1024
# Files are read into memory; well under the unit's MemoryMax, and uploads run one at a time.
MAX_FILE = 40 * 1024 * 1024
KEY_FILE = os.path.expanduser(os.environ.get("RELAY_MCP_KEY_FILE", "~/.config/relay-mcp/key"))
# Tool calls run at once; more wait their turn. Health checks and handshakes never wait.
MAX_CALLS = int(os.environ.get("RELAY_MCP_MAX_HANDLERS", "16"))
# Cap on rooms inspected when looking for an existing DM with someone.
DM_SCAN_LIMIT = 200
# Rooms with more members than this list a count and point at room_members() instead.
MEMBER_LIST_MAX = int(os.environ.get("RELAY_MCP_MEMBER_LIST_MAX", "10"))
# read_room: messages per call, and how much of one message is returned inline.
READ_DEFAULT = 20
READ_MAX = 50
BODY_INLINE_MAX = 2000
# The fleet's registry rooms (every agent / human account is joined to one). Leaving one
# makes Skynet stop recognising the account, so leave_room refuses them.
REGISTRY_ALIAS_RE = re.compile(r"^#_(?:[a-z0-9]+_)*(?:agents|humans)_directory:")

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
ACCOUNT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
MXID_RE = re.compile(r"^@[a-z0-9._=/+-]+:[A-Za-z0-9.-]+(:[0-9]+)?$")
ROOM_RE = re.compile(r"^![A-Za-z0-9._=/+-]+:[A-Za-z0-9.-]+(:[0-9]+)?$")

SERVER_INFO = {"name": "relay", "version": "1"}
INSTRUCTIONS = (
    "Send and read relay (Matrix) messages as this agent. Use these tools instead of curl. "
    "send() to a person or agent reuses your existing DM room with them, or creates one."
)


def log(msg):
    print(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}", flush=True)


# Relay isolation: what an agent is told when the relay refuses it. Plain words,
# never a server fault, and never whether a hidden account exists.
ASK_FOR_OPENING = (
    "Don't try to get around this. If you need to reach them, tell the person you're working "
    "for: an archived agent can be un-archived, and an admin can open a connection."
)
FROZEN_MSG = (
    "That room is frozen: some of its members can't reach each other under the current relay "
    "rules, so nobody can post in it. Its history is still readable (read_room), and leave_room "
    "still works. It comes back by itself when an admin opens a connection between them, or when "
    "someone leaves and that removes the clash. " + ASK_FOR_OPENING
)
# The relay refuses an account that doesn't exist exactly as it refuses one out of
# reach, and every refusal about a named account says both, so no reply ever tells
# them apart.
DOOR_CLOSED_MSG = (
    "Can't reach the app from this machine right now: its door to the app is closed. That happens "
    "while the app restarts, while this machine's changed key waits for an admin, or if an admin cut "
    "this machine off. Messages wait for you; try again in a few minutes, and if it lasts, tell the user."
)
UNREACHABLE_MSG = "That account doesn't exist, is archived, or is on a machine you can't reach. " + ASK_FOR_OPENING
GROUP_UNREACHABLE_MSG = (
    "No room was made: some of the people you invited don't exist, are archived, or can't reach "
    "you or each other under the current relay rules. " + ASK_FOR_OPENING
)


def hidden_msg(mxid):
    return f"{mxid} doesn't exist, is archived, or is on a machine you can't reach. {ASK_FOR_OPENING}"


class ToolError(Exception):
    """A failure the calling agent should see as a tool error (isError result)."""

    def __init__(self, msg, status=None, errcode=None, reason=None):
        super().__init__(msg)
        self.status = status
        self.errcode = errcode
        # The relay's isolation marker on a refusal: "frozen" or "unreachable".
        self.reason = reason

    @property
    def not_found(self):
        return self.status == 404 or self.errcode == "M_NOT_FOUND"


# ---------------------------------------------------------------------------
# Per-identity keys
# ---------------------------------------------------------------------------

def _host_key():
    """The host key, created (0600, atomically) on first use."""
    try:
        with open(KEY_FILE, "rb") as f:
            key = f.read().strip()
        if key:
            return key
    except FileNotFoundError:
        pass
    os.makedirs(os.path.dirname(KEY_FILE), mode=0o700, exist_ok=True)
    tmp = f"{KEY_FILE}.{os.getpid()}.{secrets.token_hex(4)}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(secrets.token_hex(32).encode())
    try:
        os.link(tmp, KEY_FILE)  # fails if another process won the race; use theirs
    except FileExistsError:
        pass
    finally:
        os.unlink(tmp)
    with open(KEY_FILE, "rb") as f:
        return f.read().strip()


def secret_for(identity):
    return hmac.new(_host_key(), identity.encode(), hashlib.sha256).hexdigest()


def key_ok(identity, presented):
    return bool(presented) and hmac.compare_digest(secret_for(identity), presented)


# ---------------------------------------------------------------------------
# Matrix client, one per (identity, account) per call
# ---------------------------------------------------------------------------

def _read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


class Matrix:
    def __init__(self, identity, account):
        if not NAME_RE.match(identity or ""):
            raise ToolError(f"unknown identity {identity!r}")
        if not ACCOUNT_RE.match(account):
            raise ToolError(f"bad account name {account!r}")
        self.identity = identity
        self.account = account
        self.deadline = time.monotonic() + CALL_DEADLINE
        idir = os.path.join(IDENTITIES, identity)
        self.creds_path = os.path.join(idir, f"{account}.json")
        self.state_dir = os.path.join(idir, f"{account}-state")
        if not os.path.isfile(self.creds_path):
            raise ToolError(f"no relay account '{account}' for identity {identity}")
        self._load()

    def _load(self):
        try:
            with open(self.creds_path, encoding="utf-8") as f:
                creds = json.load(f)
        except (OSError, ValueError) as e:
            raise ToolError(f"can't read {self.creds_path}: {e}")
        self.token = _read(os.path.join(self.state_dir, "token")) or creds.get("access_token") or creds.get("token") or ""
        # relay.json first, as the receiver does: the app rewrites it when the relay's
        # address changes (the machine's door), and the receiver's cache follows.
        self.base = (creds.get("base") or _read(os.path.join(self.state_dir, "base")) or "").rstrip("/")
        self.me = _read(os.path.join(self.state_dir, "uid")) or creds.get("user_id") or ""
        if not (self.token and self.base and self.me):
            raise ToolError(f"relay account '{self.account}' for {self.identity} is missing token/base/user_id")
        self.media_root = self.base.split("/_matrix/")[0]

    def request(self, method, path, body=None, *, raw=None, content_type=None, root=None, retry=True):
        url = (root or self.base) + path
        data = None
        headers = {"Authorization": f"Bearer {self.token}"}
        if raw is not None:
            data = raw
            headers["Content-Type"] = content_type or "application/octet-stream"
        elif body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise ToolError(f"gave up after {CALL_DEADLINE}s — the homeserver is too slow right now")
        try:
            with urllib.request.urlopen(req, timeout=min(HTTP_TIMEOUT, remaining)) as resp:
                payload = resp.read()
                return json.loads(payload) if payload else {}
        except urllib.error.HTTPError as e:
            try:
                err = json.loads(e.read() or b"{}")
            except ValueError:
                err = {}
            if e.code == 401 and err.get("errcode") == "M_UNKNOWN_TOKEN" and retry:
                # The receiver re-logs in on token death; pick up its fresh token once.
                self._load()
                return self.request(method, path, body, raw=raw, content_type=content_type, root=root, retry=False)
            reason = err.get("takoyaki_reason")
            if reason in ("own_machine", "not_placed", "reach_limit") and err.get("error"):
                # The relay's own words: this account only works from its own machine,
                # an admin still has to place this agent, or this agent has reached as
                # many different agents this hour as the relay allows.
                raise ToolError(err["error"], status=e.code, errcode=err.get("errcode"), reason=reason)
            if reason == "frozen":
                raise ToolError(FROZEN_MSG, status=e.code, errcode=err.get("errcode"), reason=reason)
            if reason == "unreachable":
                raise ToolError(UNREACHABLE_MSG, status=e.code, errcode=err.get("errcode"), reason=reason)
            raise ToolError(f"homeserver said {e.code} {err.get('errcode', '')}: {err.get('error', '')}".strip(),
                            status=e.code, errcode=err.get("errcode"))
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            refused = isinstance(getattr(e, "reason", e), ConnectionRefusedError)
            if refused and urllib.parse.urlsplit(self.base).hostname in ("127.0.0.1", "localhost"):
                # The machine's door (a local address on the app's own connection) isn't open.
                raise ToolError(DOOR_CLOSED_MSG)
            raise ToolError(f"can't reach the homeserver at {self.base}: {e}")

    # --- helpers -----------------------------------------------------------

    def member_events(self, room_id):
        """Joined + invited members of a room, as {mxid: member-event content}."""
        q = urllib.parse.quote(room_id, safe="")
        res = self.request("GET", f"/rooms/{q}/members?not_membership=leave")
        out = {}
        for ev in res.get("chunk", []):
            content = ev.get("content") or {}
            if content.get("membership") in ("join", "invite") and ev.get("state_key"):
                out[ev["state_key"]] = content
        return out

    def members(self, room_id):
        """Joined + invited members of a room, as {mxid: membership}."""
        return {m: c["membership"] for m, c in self.member_events(room_id).items()}

    def download(self, mxc, dest):
        """Fetch an mxc:// URL to `dest` (atomically). Raises ToolError on failure."""
        if not mxc.startswith("mxc://") or "/" not in mxc[6:]:
            raise ToolError(f"not a media URL: {mxc!r}")
        server, media_id = mxc[6:].split("/", 1)
        sm = f"{urllib.parse.quote(server, safe='')}/{urllib.parse.quote(media_id, safe='')}"
        last = None
        # Authenticated media first (Synapse 1.120+), then the legacy endpoint.
        for path in (f"/_matrix/client/v1/media/download/{sm}", f"/_matrix/media/v3/download/{sm}"):
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise ToolError("out of time")
            req = urllib.request.Request(self.media_root + path, headers={"Authorization": f"Bearer {self.token}"})
            tmp = f"{dest}.{secrets.token_hex(4)}.part"
            try:
                with urllib.request.urlopen(req, timeout=min(HTTP_TIMEOUT, remaining)) as resp, open(tmp, "wb") as f:
                    size = 0
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        size += len(chunk)
                        if size > MAX_FILE:
                            raise ToolError(f"bigger than {MAX_FILE} bytes")
                        f.write(chunk)
                os.replace(tmp, dest)
                return
            except urllib.error.HTTPError as e:
                last = f"homeserver said {e.code}"
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                last = str(e)
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)
        raise ToolError(last or "download failed")

    def room_name(self, room_id):
        q = urllib.parse.quote(room_id, safe="")
        try:
            return (self.request("GET", f"/rooms/{q}/state/m.room.name") or {}).get("name") or ""
        except ToolError:
            return ""

    def last_activity(self, room_id):
        q = urllib.parse.quote(room_id, safe="")
        try:
            res = self.request("GET", f"/rooms/{q}/messages?dir=b&limit=1")
            chunk = res.get("chunk") or []
            return chunk[0].get("origin_server_ts", 0) if chunk else 0
        except ToolError:
            return 0

    def display_name(self, mxid):
        q = urllib.parse.quote(mxid, safe="")
        try:
            return (self.request("GET", f"/profile/{q}") or {}).get("displayname") or ""
        except ToolError:
            return ""


# ---------------------------------------------------------------------------
# Resolving who "to" means
# ---------------------------------------------------------------------------

def _local_identity_mxid(name):
    """mxid of an identity on this box, read off disk."""
    if not NAME_RE.match(name):
        return None
    path = os.path.join(IDENTITIES, name, "relay.json")
    try:
        with open(path, encoding="utf-8") as f:
            uid = json.load(f).get("user_id")
        return uid if isinstance(uid, str) and MXID_RE.match(uid) else None
    except (OSError, ValueError):
        return None


def _directory(mx, term, limit=20):
    res = mx.request("POST", "/user_directory/search", {"search_term": term, "limit": limit})
    return [
        {"mxid": r.get("user_id"), "name": r.get("display_name") or ""}
        for r in res.get("results", [])
        if isinstance(r.get("user_id"), str)
    ]


def resolve_recipient(mx, to):
    """Turn `to` (an mxid, an identity name, or a person's name) into one verified mxid."""
    to = (to or "").strip()
    if not to:
        raise ToolError("`to` is empty")
    if to.startswith("@"):
        if not MXID_RE.match(to):
            raise ToolError(f"{to!r} isn't a valid Matrix ID")
        # No existence check: the relay refuses an account that doesn't exist the
        # same way as one out of reach (see find_or_create_dm).
        return to
    local = _local_identity_mxid(to.lower())
    if local:
        return local
    hits = _directory(mx, to)
    key = to.lower()
    exact = [h for h in hits if h["mxid"][1:].split(":")[0].lower() == key or h["name"].lower() == key]
    if len(exact) == 1:
        return exact[0]["mxid"]
    pick = exact or hits
    if not pick:
        raise ToolError(f"no account matches {to!r}. Try find(), or pass a full Matrix ID. "
                        f"Accounts on machines you can't reach don't show up.")
    listing = "; ".join(f"{h['mxid']} ({h['name']})" for h in pick[:10])
    raise ToolError(f"{to!r} matches several accounts — pass one Matrix ID as `to`: {listing}")


# One lock per (identity, account): two concurrent sends to the same new peer must not
# each create a DM room.
_dm_locks = {}
_dm_locks_guard = threading.Lock()
# (identity, account, peer) -> room_id. Re-verified on every use.
_dm_cache = {}


def _dm_lock(mx):
    key = (mx.identity, mx.account)
    with _dm_locks_guard:
        return _dm_locks.setdefault(key, threading.Lock())


def _is_dm_with(mx, room_id, peer):
    try:
        mem = mx.members(room_id)
    except ToolError:
        return False
    return mem.get(mx.me) == "join" and peer in mem and set(mem) == {mx.me, peer}


def find_or_create_dm(mx, peer):
    """Existing two-person room with `peer` (most recently active wins), else a new one."""
    if peer == mx.me:
        raise ToolError("that's your own account")
    with _dm_lock(mx):
        ck = (mx.identity, mx.account, peer)
        cached = _dm_cache.get(ck)
        if cached and _is_dm_with(mx, cached, peer):
            return cached, False

        q_me = urllib.parse.quote(mx.me, safe="")
        try:
            direct = mx.request("GET", f"/user/{q_me}/account_data/m.direct") or {}
        except ToolError as e:
            # Absent = empty. Any other failure: unknown, so it must not be written back —
            # the PUT replaces the whole map and would drop every other DM.
            direct = {} if e.not_found else None
            if direct is None:
                log(f"[relay-mcp] m.direct-read-failed identity={mx.identity} error={e}")
        candidates = list(dict.fromkeys((direct or {}).get(peer, [])))
        joined = mx.request("GET", "/joined_rooms").get("joined_rooms", [])
        candidates += [r for r in joined if r not in candidates]

        found = []
        for rid in candidates[:DM_SCAN_LIMIT]:
            if rid in joined and _is_dm_with(mx, rid, peer):
                found.append(rid)
        if found:
            best = max(found, key=mx.last_activity) if len(found) > 1 else found[0]
            _dm_cache[ck] = best
            _remember_direct(mx, direct, peer, best)
            return best, False

        try:
            res = mx.request("POST", "/createRoom", {
                "preset": "trusted_private_chat",
                "is_direct": True,
                "invite": [peer],
            })
        except ToolError as e:
            if e.reason == "unreachable":
                raise ToolError(f"{hidden_msg(peer)} Nothing was sent.", status=e.status, reason=e.reason)
            raise
        rid = res.get("room_id")
        if not rid:
            raise ToolError("createRoom returned no room_id")
        _dm_cache[ck] = rid
        _remember_direct(mx, direct, peer, rid)
        log(f"[relay-mcp] dm-created identity={mx.identity} account={mx.account} peer={peer} room={rid}")
        return rid, True


def _remember_direct(mx, direct, peer, rid):
    if direct is None:
        return
    rooms = direct.get(peer, [])
    if rooms[:1] == [rid]:
        return
    direct = dict(direct)
    direct[peer] = [rid] + [r for r in rooms if r != rid]
    q_me = urllib.parse.quote(mx.me, safe="")
    try:
        mx.request("PUT", f"/user/{q_me}/account_data/m.direct", direct)
    except ToolError as e:
        log(f"[relay-mcp] m.direct-update-failed identity={mx.identity} peer={peer} error={e}")


def resolve_target(mx, args):
    """(room_id, created) from exactly one of `to` / `room`."""
    to, room = args.get("to"), args.get("room")
    if bool(to) == bool(room):
        raise ToolError("pass exactly one of `to` (who) or `room` (a !room:server id)")
    if room:
        if not ROOM_RE.match(room):
            raise ToolError(f"{room!r} isn't a room id (expected !something:server)")
        try:
            joined = mx.members(room).get(mx.me) == "join"
        except ToolError as e:
            if e.status != 403:  # 403 = not a member yet; anything else is a real failure
                raise
            joined = False
        if not joined:
            q = urllib.parse.quote(room, safe="")
            mx.request("POST", f"/join/{q}", {})
        return room, False
    return find_or_create_dm(mx, resolve_recipient(mx, to))


def _recipients(mx, room_id):
    """`recipients` (who else is in the room) for a send result; a count past MEMBER_LIST_MAX."""
    mem = mx.members(room_id)
    others = sorted((m, s) for m, s in mem.items() if m != mx.me)
    if len(others) > MEMBER_LIST_MAX:
        return {"recipient_count": len(others),
                "recipients_note": f"{len(others)} people — call room_members(room) to see them"}
    return {"recipients": [{"mxid": m, "membership": s} for m, s in others]}


def _require_joined(mx, room):
    if not ROOM_RE.match(room or ""):
        raise ToolError(f"{room!r} isn't a room id (expected !something:server)")
    try:
        mem = mx.member_events(room)
    except ToolError as e:
        if e.status in (403, 404):
            raise ToolError(f"you're not in {room}")
        raise
    if (mem.get(mx.me) or {}).get("membership") != "join":
        raise ToolError(f"you're not in {room}")
    return mem


def _safe(s):
    return re.sub(r"[^A-Za-z0-9._-]", "_", s)


def _iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime((ts or 0) / 1000))


def _send_event(mx, room_id, content):
    q = urllib.parse.quote(room_id, safe="")
    txn = secrets.token_hex(8)
    res = mx.request("PUT", f"/rooms/{q}/send/m.room.message/{txn}", content)
    eid = res.get("event_id")
    if not eid:
        raise ToolError("the homeserver accepted the send but returned no event_id")
    return eid


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------

ACCOUNT_PROP = {
    "type": "string",
    "description": "Which of your relay accounts to use (default \"relay\"). Only needed if you hold another, e.g. for a second homeserver.",
}
TO_PROP = {
    "type": "string",
    "description": "Who to message: a Matrix ID (@name:server), an agent's identity name on this box, or a person's name. Your existing DM room with them is reused, or one is created.",
}
ROOM_PROP = {"type": "string", "description": "An existing room id (!something:server), e.g. the room a message came from. Use instead of `to`."}

TOOLS = [
    {
        "name": "send",
        "description": "Send a relay message as you. Give `to` (a person or agent) OR `room` (to reply where a message came from). Returns the room and who is in it.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to": TO_PROP,
                "room": ROOM_PROP,
                "body": {"type": "string", "description": "The message text. Markdown is fine."},
                "account": ACCOUNT_PROP,
            },
            "required": ["body"],
        },
    },
    {
        "name": "send_file",
        "description": "Send a file from this machine as a relay attachment. Same addressing as send.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to": TO_PROP,
                "room": ROOM_PROP,
                "path": {"type": "string", "description": "Absolute path of the file to send."},
                "caption": {"type": "string", "description": "Optional message sent right after the file. `body` is taken as the same thing."},
                "body": {"type": "string", "description": "Same as `caption`."},
                "account": ACCOUNT_PROP,
            },
            "required": ["path"],
        },
    },
    {
        "name": "find",
        "description": "Look up relay accounts by name (agents on this box, then the homeserver directory). Use the Matrix ID it returns; never build one yourself.",
        "inputSchema": {
            "type": "object",
            "properties": {"name": {"type": "string"}, "account": ACCOUNT_PROP},
            "required": ["name"],
        },
    },
    {
        "name": "list_rooms",
        "description": f"Rooms you are in, with their names and members. A room with more than {MEMBER_LIST_MAX} other members shows only a count — use room_members for those.",
        "inputSchema": {"type": "object", "properties": {"account": ACCOUNT_PROP}},
    },
    {
        "name": "room_members",
        "description": "Everyone in a room you are in (Matrix ID, display name, joined or invited).",
        "inputSchema": {
            "type": "object",
            "properties": {"room": {"type": "string", "description": "The room id (!something:server)."}, "account": ACCOUNT_PROP},
            "required": ["room"],
        },
    },
    {
        "name": "read_room",
        "description": "Recent messages in a room you are in, oldest first. Attachments are downloaded and given as local paths to Read. To go further back, call again with `before` set to the `older` value returned.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "room": {"type": "string", "description": "The room id (!something:server)."},
                "limit": {"type": "integer", "description": f"How many messages (default {READ_DEFAULT}, at most {READ_MAX})."},
                "before": {"type": "string", "description": "The `older` value from an earlier read_room, to page back."},
                "account": ACCOUNT_PROP,
            },
            "required": ["room"],
        },
    },
    {
        "name": "leave_room",
        "description": "Leave a room (e.g. one you messaged by mistake, or a finished group room).",
        "inputSchema": {
            "type": "object",
            "properties": {"room": {"type": "string", "description": "The room id (!something:server)."}, "account": ACCOUNT_PROP},
            "required": ["room"],
        },
    },
    {
        "name": "create_room",
        "description": "Create a group room with several people (for one person, just send(to=...)). Give it a short descriptive name like sftp-diagnosis-0610.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "invite": {"type": "array", "items": {"type": "string"}, "description": "Matrix IDs, identity names or people's names."},
                "name": {"type": "string"},
                "account": ACCOUNT_PROP,
            },
            "required": ["invite", "name"],
        },
    },
]


def tool_send(mx, args):
    body = args.get("body")
    if not isinstance(body, str) or not body.strip():
        raise ToolError("`body` is empty")
    room_id, created = resolve_target(mx, args)
    eid = _send_event(mx, room_id, {"msgtype": "m.text", "body": body})
    log(f"[relay-mcp] sent identity={mx.identity} account={mx.account} room={room_id} event={eid} created={created} bodyLen={len(body)}")
    return {"ok": True, "room_id": room_id, "event_id": eid, "new_room": created, **_recipients(mx, room_id)}


def _mime(path):
    import mimetypes
    return mimetypes.guess_type(path)[0] or "application/octet-stream"


# Files are held in memory while uploading; one at a time keeps the peak bounded.
_upload_lock = threading.Lock()


def tool_send_file(mx, args):
    path = args.get("path") or ""
    if not os.path.isabs(path) or not os.path.isfile(path):
        raise ToolError(f"{path!r} isn't an existing absolute file path")
    size = os.path.getsize(path)
    if size > MAX_FILE:
        raise ToolError(f"file is {size} bytes; limit is {MAX_FILE}")
    room_id, created = resolve_target(mx, args)
    name = os.path.basename(path)
    mime = _mime(path)
    with _upload_lock:
        with open(path, "rb") as f:
            data = f.read()
        up = mx.request("POST", f"/_matrix/media/v3/upload?filename={urllib.parse.quote(name)}",
                        raw=data, content_type=mime, root=mx.media_root)
        del data
    mxc = up.get("content_uri")
    if not mxc:
        raise ToolError("upload returned no content_uri")
    msgtype = {"image": "m.image", "audio": "m.audio", "video": "m.video"}.get(mime.split("/")[0], "m.file")
    eid = _send_event(mx, room_id, {"msgtype": msgtype, "url": mxc, "body": name, "info": {"mimetype": mime, "size": size}})
    out = {"ok": True, "room_id": room_id, "event_id": eid, "new_room": created, "file": name}
    caption = args.get("caption")
    if not (isinstance(caption, str) and caption.strip()):
        caption = args.get("body")
    if isinstance(caption, str) and caption.strip():
        out["caption_event_id"] = _send_event(mx, room_id, {"msgtype": "m.text", "body": caption})
    out.update(_recipients(mx, room_id))
    log(f"[relay-mcp] sent-file identity={mx.identity} account={mx.account} room={room_id} event={eid} size={size} mime={mime}")
    return out


def tool_find(mx, args):
    name = (args.get("name") or "").strip()
    if not name:
        raise ToolError("`name` is empty")
    results = []
    local = _local_identity_mxid(name.lower())
    if local:
        results.append({"mxid": local, "name": name.lower(), "source": "this box"})
    for h in _directory(mx, name):
        if h["mxid"] != local:
            results.append({**h, "source": "directory"})
    if not results:
        return {"ok": True, "results": results,
                "note": "Nothing matched. Accounts on machines you can't reach don't show up in lookups."}
    return {"ok": True, "results": results}


def tool_list_rooms(mx, args):
    rooms = []
    for rid in mx.request("GET", "/joined_rooms").get("joined_rooms", [])[:DM_SCAN_LIMIT]:
        try:
            mem = mx.members(rid)
        except ToolError:
            continue
        others = sorted(m for m in mem if m != mx.me)
        room = {"room_id": rid, "name": mx.room_name(rid), "member_count": len(others)}
        if len(others) > MEMBER_LIST_MAX:
            room["members_note"] = f"{len(others)} people — call room_members(room) to see them"
        else:
            room["members"] = others
        rooms.append(room)
    return {"ok": True, "rooms": rooms}


def tool_room_members(mx, args):
    room = args.get("room") or ""
    mem = _require_joined(mx, room)
    members = [{"mxid": m, "name": c.get("displayname") or "", "membership": c["membership"]}
               for m, c in sorted(mem.items()) if m != mx.me]
    return {"ok": True, "room_id": room, "name": mx.room_name(room), "member_count": len(members), "members": members}


_MEDIA_KINDS = {"m.image": "image", "m.file": "file", "m.audio": "audio", "m.video": "video"}


def _attachment(mx, ev, media_dir):
    """Local copy of an event's attachment, named the way the receiver names it (so a file
    it already downloaded is reused)."""
    c = ev.get("content") or {}
    name = c.get("filename") or c.get("body") or ""
    out = {"kind": _MEDIA_KINDS[c["msgtype"]], "name": name}
    if c.get("file"):
        out["error"] = "encrypted attachment — can't be opened"
        return out
    mxc = c.get("url") or ""
    stem = _safe(ev.get("event_id") or "")
    safename = _safe(name).lstrip("._")
    dest = os.path.join(media_dir, f"{stem}_{safename}" if safename else stem)
    if not (os.path.isfile(dest) and os.path.getsize(dest) > 0):
        size = (c.get("info") or {}).get("size")
        if isinstance(size, int) and size > MAX_FILE:
            out["error"] = f"{size} bytes — over the {MAX_FILE}-byte limit, not downloaded"
            return out
        try:
            os.makedirs(media_dir, exist_ok=True)
            mx.download(mxc, dest)
        except ToolError as e:
            out["error"] = f"download failed: {e}"
            return out
    out["path"] = dest
    return out


def tool_read_room(mx, args):
    room = args.get("room") or ""
    limit = args.get("limit", READ_DEFAULT)
    if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
        raise ToolError("`limit` must be a whole number, 1 or more")
    limit = min(limit, READ_MAX)
    before = args.get("before")
    if before is not None and not isinstance(before, str):
        raise ToolError("`before` must be the `older` token from an earlier read_room")
    _require_joined(mx, room)
    q = urllib.parse.quote(room, safe="")
    flt = urllib.parse.quote(json.dumps({"types": ["m.room.message", "m.room.encrypted"]}, separators=(",", ":")))
    path = f"/rooms/{q}/messages?dir=b&limit={limit}&filter={flt}"
    if before:
        path += f"&from={urllib.parse.quote(before, safe='')}"
    res = mx.request("GET", path)
    chunk = res.get("chunk") or []
    media_dir = os.path.join(mx.state_dir, "media")
    msg_dir = os.path.join(mx.state_dir, "messages")
    messages = []
    for ev in reversed(chunk):
        c = ev.get("content") or {}
        m = {"event_id": ev.get("event_id"), "sender": ev.get("sender"), "time": _iso(ev.get("origin_server_ts"))}
        if ev.get("type") == "m.room.encrypted":
            m["body"] = "[encrypted — can't be read]"
        elif not c:
            m["body"] = "[deleted]"
        elif c.get("msgtype") in _MEDIA_KINDS:
            m["attachment"] = _attachment(mx, ev, media_dir)
        else:
            body = c.get("body") if isinstance(c.get("body"), str) else ""
            if len(body) > BODY_INLINE_MAX:
                os.makedirs(msg_dir, exist_ok=True)
                full = os.path.join(msg_dir, f"{_safe(ev.get('event_id') or '')}.txt")
                if not os.path.isfile(full):
                    tmp = f"{full}.{secrets.token_hex(4)}"
                    with open(tmp, "w", encoding="utf-8") as f:
                        f.write(body)
                    os.replace(tmp, full)
                m["body"] = body[:BODY_INLINE_MAX] + "…"
                m["full_text"] = full
            else:
                m["body"] = body
        messages.append(m)
    out = {"ok": True, "room_id": room, "messages": messages}
    atts = [m["attachment"] for m in messages if "attachment" in m]
    log(f"[relay-mcp] read identity={mx.identity} account={mx.account} room={room} messages={len(messages)} "
        f"attachments={len(atts)} attachment_errors={sum(1 for a in atts if 'error' in a)} paged={bool(before)}")
    if len(chunk) == limit and res.get("end"):
        out["older"] = res["end"]
    return out


def tool_leave_room(mx, args):
    room = args.get("room") or ""
    if not ROOM_RE.match(room):
        raise ToolError(f"{room!r} isn't a room id (expected !something:server)")
    q = urllib.parse.quote(room, safe="")
    try:
        alias = (mx.request("GET", f"/rooms/{q}/state/m.room.canonical_alias") or {}).get("alias") or ""
    except ToolError as e:
        if not e.not_found and e.status != 403:
            raise
        alias = ""
    if REGISTRY_ALIAS_RE.match(alias):
        raise ToolError("that's the fleet directory room — the app relies on you staying in it")
    mx.request("POST", f"/rooms/{q}/leave", {})
    for k, rid in list(_dm_cache.items()):
        if rid == room:
            _dm_cache.pop(k, None)
    log(f"[relay-mcp] left identity={mx.identity} account={mx.account} room={room}")
    return {"ok": True, "room_id": room, "left": True}


def tool_create_room(mx, args):
    invite = args.get("invite")
    name = (args.get("name") or "").strip()
    if not isinstance(invite, list) or not invite:
        raise ToolError("`invite` must list at least one person")
    if not name:
        raise ToolError("`name` is empty")
    mxids = list(dict.fromkeys(resolve_recipient(mx, str(p)) for p in invite))
    # The relay refuses the whole room, making nothing, when anyone in it can't
    # reach the others; the refusal says so in plain words.
    try:
        res = mx.request("POST", "/createRoom", {"preset": "private_chat", "name": name, "invite": mxids})
    except ToolError as e:
        if e.reason == "unreachable":
            raise ToolError(GROUP_UNREACHABLE_MSG, status=e.status, reason=e.reason)
        raise
    rid = res.get("room_id")
    if not rid:
        raise ToolError("createRoom returned no room_id")
    log(f"[relay-mcp] room-created identity={mx.identity} account={mx.account} room={rid} invited={len(mxids)}")
    return {"ok": True, "room_id": rid, "name": name, "invited": mxids}


HANDLERS = {
    "send": tool_send,
    "send_file": tool_send_file,
    "find": tool_find,
    "list_rooms": tool_list_rooms,
    "room_members": tool_room_members,
    "read_room": tool_read_room,
    "leave_room": tool_leave_room,
    "create_room": tool_create_room,
}


# Each tool's accepted arguments, from its schema — anything else is refused
# rather than silently dropped (a misnamed caption would otherwise never send).
TOOL_ARGS = {t["name"]: set(t["inputSchema"].get("properties", {})) for t in TOOLS}


def call_tool(identity, name, args):
    handler = HANDLERS.get(name)
    if not handler:
        return {"content": [{"type": "text", "text": f"unknown tool {name!r}"}], "isError": True}
    started = time.monotonic()
    try:
        unknown = sorted(set(args or {}) - TOOL_ARGS.get(name, set()))
        if unknown:
            raise ToolError(f"{name} doesn't take {', '.join(map(repr, unknown))}; it takes {', '.join(sorted(TOOL_ARGS[name]))}")
        mx = Matrix(identity, (args or {}).get("account") or "relay")
        result = handler(mx, args or {})
        log(f"[relay-mcp] call identity={identity} tool={name} ok=true ms={int((time.monotonic() - started) * 1000)}")
        return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}
    except ToolError as e:
        log(f"[relay-mcp] call identity={identity} tool={name} ok=false ms={int((time.monotonic() - started) * 1000)} error={e}")
        return {"content": [{"type": "text", "text": f"relay error: {e}"}], "isError": True}
    except Exception as e:  # never let one bad call take the server down
        log(f"[relay-mcp] call identity={identity} tool={name} ok=false crash={type(e).__name__}: {e}")
        return {"content": [{"type": "text", "text": f"relay error: internal {type(e).__name__}: {e}"}], "isError": True}


# ---------------------------------------------------------------------------
# MCP over HTTP
# ---------------------------------------------------------------------------

_call_slots = threading.BoundedSemaphore(MAX_CALLS)


def _tool_error(text):
    return {"content": [{"type": "text", "text": f"relay error: {text}"}], "isError": True}


def handle_rpc(identity, key, msg):
    """One JSON-RPC message in, one response dict out (None for notifications)."""
    if not isinstance(msg, dict):
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "invalid request"}}
    mid = msg.get("id")
    method = msg.get("method")
    if mid is None:
        return None  # notification (initialized, cancelled, ...) or a client response
    params = msg.get("params") or {}
    if not isinstance(params, dict):
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "params must be an object"}}
    if method == "initialize":
        result = {
            "protocolVersion": params.get("protocolVersion") or "2025-06-18",
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
            "instructions": INSTRUCTIONS,
        }
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        args = params.get("arguments")
        if not identity:
            result = _tool_error("this session has no FLEET_IDENTITY, so the relay doesn't know who you are")
        elif not key_ok(identity, key):
            log(f"[relay-mcp] auth-refused identity={identity} keyPresent={bool(key)}")
            result = _tool_error("this session's relay key is missing or wrong (it is set when the supervisor launches the session) — use the curl fallback in the agent-relay skill")
        elif args is not None and not isinstance(args, dict):
            result = _tool_error("arguments must be an object")
        else:
            with _call_slots:
                result = call_tool(identity, params.get("name"), args)
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "relay-mcp"
    # A connection that sends nothing is dropped after this many seconds, so it
    # can't hold a handler slot.
    timeout = float(os.environ.get("RELAY_MCP_IDLE_TIMEOUT", "10"))

    def log_message(self, *a):
        pass

    def _reply(self, code, payload=None):
        body = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        # One request per connection: an idle keep-alive connection would pin a
        # handler slot (and its thread) per connected session.
        self.close_connection = True
        self.send_response(code)
        self.send_header("Connection", "close")
        if payload is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _refuse_browser(self):
        if self.headers.get("Origin"):
            self._reply(403, {"error": "browser requests are not accepted"})
            return True
        return False

    def do_GET(self):
        if self.path == "/health":
            self._reply(200, {"ok": True})
            return
        self._reply(405)  # no server-initiated stream

    def do_DELETE(self):
        self._reply(200)  # stateless: nothing to tear down

    def do_POST(self):
        if self._refuse_browser():
            return
        if self.path.split("?")[0] != "/mcp":
            self._reply(404)
            return
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            self._reply(415, {"error": "Content-Type must be application/json"})
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > MAX_BODY:
            self._reply(413)
            return
        try:
            raw = self.rfile.read(n)
        except OSError:  # incl. timeout: body shorter than its Content-Length
            self.close_connection = True
            return
        try:
            msg = json.loads(raw or b"null")
        except ValueError:
            self._reply(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
            return
        identity = (self.headers.get("X-Fleet-Identity") or "").strip().lower()
        if identity and not NAME_RE.match(identity):
            identity = ""
        key = (self.headers.get("X-Fleet-Relay-Key") or "").strip()
        if isinstance(msg, list):
            out = [r for r in (handle_rpc(identity, key, m) for m in msg) if r is not None]
            self._reply(200, out) if out else self._reply(202)
            return
        if isinstance(msg, dict) and msg.get("method") == "initialize":
            log(f"[relay-mcp] session-init identity={identity or '<none>'} client={json.dumps((msg.get('params') or {}).get('clientInfo'))}")
        res = handle_rpc(identity, key, msg)
        self._reply(202) if res is None else self._reply(200, res)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    if sys.argv[1:2] == ["secret"]:
        # For agent-supervisor: this identity's X-Fleet-Relay-Key value.
        name = (sys.argv[2] if len(sys.argv) > 2 else "").strip().lower()
        if not NAME_RE.match(name):
            print("usage: relay-mcp secret <identity>", file=sys.stderr)
            return 2
        print(secret_for(name))
        return 0
    _host_key()
    srv = Server(("127.0.0.1", PORT), Handler)
    log(f"[relay-mcp] listening 127.0.0.1:{PORT} identities={IDENTITIES}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
