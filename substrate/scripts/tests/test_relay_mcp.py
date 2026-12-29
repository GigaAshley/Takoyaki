#!/usr/bin/env python3
"""relay-mcp against a fake Matrix homeserver.

Runs the real substrate/scripts/relay-mcp.py as a subprocess pointed at a scratch fleet
dir, with a stdlib fake homeserver standing in for Synapse, and drives it over MCP HTTP
the way Claude Code does. Run from the repo root:

    python3 substrate/scripts/tests/test_relay_mcp.py

Prints PASS/FAIL per test and a `PASS: n  FAIL: m` summary; exits non-zero on failure.
"""
import hashlib
import hmac
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.environ.get("RELAY_MCP", os.path.join(HERE, "..", "relay-mcp.py"))
HS = "test.local"
ME = f"@alpha-box-maintainer:{HS}"
BETA = f"@beta-box-maintainer:{HS}"
ROBIN = f"@robin:{HS}"
GOOD_TOKEN = "tok-good"


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


# ---------------------------------------------------------------------------
# Fake homeserver
# ---------------------------------------------------------------------------

class World:
    def __init__(self):
        self.lock = threading.Lock()
        self.users = {ME: "alpha", BETA: "beta", ROBIN: "Robin", f"@robin-two:{HS}": "Robin"}
        self.rooms = {}  # rid -> {"members": {mxid: membership}, "name": str, "events": [..]}
        self.direct = {}  # owner mxid -> m.direct content
        self.create_calls = 0
        self.join_calls = []
        self.uploads = []
        self.token_rotations = 0
        self.on_unknown_token = None  # callback when a stale token is seen
        self.seq = 0
        self.fail = {}  # (method, path) -> (status, errcode): injected homeserver errors
        self.slow = {}  # path -> seconds to stall before answering
        self.puts = []  # paths of PUTs received
        self.media = {}  # media id -> bytes, served from the download endpoints
        self.downloads = []  # download paths requested
        self.v1_media = True  # False: authenticated-media endpoint 404s (older homeserver)
        self.leaves = []
        self.message_queries = []  # parsed query dicts of /messages calls
        # Relay isolation, as the relay's add-on answers it.
        self.hidden = set()  # profiles the relay won't show this account (403)
        self.unreachable = set()  # accounts this one can't invite
        self.frozen = set()  # rooms nobody can post in
        self.door_refusal = None  # (reason, error): every request refused at the door

    def add_room(self, members, name="", last_ts=0):
        with self.lock:
            self.seq += 1
            rid = f"!r{self.seq}:{HS}"
            self.rooms[rid] = {"members": dict(members), "name": name, "events": []}
            if last_ts:
                self.rooms[rid]["events"].append({"origin_server_ts": last_ts, "content": {"body": "old"}})
            return rid

    def add_event(self, rid, content, sender=BETA, etype="m.room.message", ts=None):
        with self.lock:
            room = self.rooms[rid]
            eid = f"$h{len(room['events']) + 1}-{rid[1:4]}"
            room["events"].append({"type": etype, "sender": sender, "event_id": eid, "content": content,
                                   "origin_server_ts": ts or 1700000000000 + len(room["events"]) * 1000})
            return eid


class FakeHS(BaseHTTPRequestHandler):
    world: World = None
    valid_tokens = {GOOD_TOKEN}

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def _auth(self):
        tok = (self.headers.get("Authorization") or "").replace("Bearer ", "")
        if tok in self.valid_tokens:
            return True
        if self.world.on_unknown_token:
            self.world.on_unknown_token()
        self._send(401, {"errcode": "M_UNKNOWN_TOKEN", "error": "bad token"})
        return False

    def _route(self, method):
        w = self.world
        u = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(u.path)
        raw = self._body()
        if not self._auth():
            return
        c = "/_matrix/client/v3"
        for prefix in ("/_matrix/client/v1/media/download/", "/_matrix/media/v3/download/"):
            if method == "GET" and path.startswith(prefix):
                w.downloads.append(path)
                mid = path[len(prefix):].split("/", 1)[1]
                if (prefix.startswith("/_matrix/client/v1") and not w.v1_media) or mid not in w.media:
                    return self._send(404, {"errcode": "M_NOT_FOUND"})
                data = w.media[mid]
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
        if method == "POST" and path == "/_matrix/media/v3/upload":
            w.uploads.append({"len": len(raw), "type": self.headers.get("Content-Type")})
            return self._send(200, {"content_uri": f"mxc://{HS}/m{len(w.uploads)}"})
        if not path.startswith(c):
            return self._send(404, {"errcode": "M_UNRECOGNIZED"})
        p = path[len(c):]
        body = json.loads(raw) if raw else {}
        if p == "/createRoom":
            time.sleep(0.2)  # outside the lock: widens the window for the concurrency test
        if p in w.slow:
            time.sleep(w.slow[p])
        if method == "PUT":
            w.puts.append(p)
        if (method, p) in w.fail:
            code, errcode = w.fail[(method, p)]
            return self._send(code, {"errcode": errcode, "error": "injected"})
        if w.door_refusal:
            reason, error = w.door_refusal
            return self._send(403, {"errcode": "M_FORBIDDEN", "takoyaki_reason": reason, "error": error})
        with w.lock:
            if method == "GET" and p.startswith("/profile/"):
                mx = p[len("/profile/"):]
                if mx in w.hidden:
                    return self._send(403, {"errcode": "M_FORBIDDEN", "error": "Profile isn't available"})
                if mx in w.users:
                    return self._send(200, {"displayname": w.users[mx]})
                return self._send(404, {"errcode": "M_NOT_FOUND"})
            if method == "POST" and p == "/user_directory/search":
                term = body.get("search_term", "").lower()
                res = [{"user_id": m, "display_name": n} for m, n in w.users.items()
                       if term in m.lower() or term in n.lower()]
                return self._send(200, {"results": res, "limited": False})
            if p == f"/user/{ME}/account_data/m.direct":
                if method == "GET":
                    if ME not in w.direct:
                        return self._send(404, {"errcode": "M_NOT_FOUND"})
                    return self._send(200, w.direct[ME])
                w.direct[ME] = body
                return self._send(200, {})
            if method == "GET" and p == "/joined_rooms":
                return self._send(200, {"joined_rooms": [r for r, d in w.rooms.items() if d["members"].get(ME) == "join"]})
            if method == "POST" and p == "/createRoom":
                w.create_calls += 1
                w.seq += 1
                rid = f"!r{w.seq}:{HS}"
                mem = {ME: "join"}
                # Like the relay: an account that doesn't exist is refused just like one out of reach.
                if any(inv in w.unreachable or inv not in w.users for inv in body.get("invite", [])):
                    # The relay's add-on refuses the whole room before it is made.
                    return self._send(403, {"errcode": "M_FORBIDDEN", "takoyaki_reason": "unreachable",
                                            "error": "You can't reach that account under the current relay rules."})
                for inv in body.get("invite", []):
                    mem[inv] = "invite"
                w.rooms[rid] = {"members": mem, "name": body.get("name", ""), "events": [], "create": body}
                return self._send(200, {"room_id": rid})
            if method == "POST" and p.startswith("/join/"):
                rid = p[len("/join/"):]
                w.join_calls.append(rid)
                w.rooms[rid]["members"][ME] = "join"
                return self._send(200, {"room_id": rid})
            if p.startswith("/rooms/"):
                rest = p[len("/rooms/"):]
                rid, _, sub = rest.partition("/")
                room = w.rooms.get(rid)
                if room is None:
                    return self._send(404, {"errcode": "M_NOT_FOUND"})
                if method == "GET" and sub == "members":
                    if room["members"].get(ME) != "join":  # Synapse: members needs you joined
                        return self._send(403, {"errcode": "M_FORBIDDEN", "error": "not in room"})
                    chunk = [{"type": "m.room.member", "state_key": m,
                              "content": {"membership": s, "displayname": w.users.get(m, "")}}
                             for m, s in room["members"].items() if s != "leave"]
                    return self._send(200, {"chunk": chunk})
                if method == "GET" and sub == "messages":
                    if room["members"].get(ME) != "join":
                        return self._send(403, {"errcode": "M_FORBIDDEN"})
                    qs = dict(urllib.parse.parse_qsl(u.query))
                    w.message_queries.append(qs)
                    types = json.loads(qs["filter"]).get("types") if "filter" in qs else None
                    evs = [ev for ev in room["events"] if types is None or ev.get("type", "m.room.message") in types]
                    end = int(qs["from"][1:]) if "from" in qs else len(evs)  # token "t<index>"
                    lim = int(qs.get("limit", 10))
                    page = evs[max(0, end - lim):end]
                    out = {"chunk": list(reversed(page))}
                    if end - lim > 0:
                        out["end"] = f"t{end - lim}"
                    return self._send(200, out)
                if method == "GET" and sub == "state/m.room.canonical_alias":
                    if room.get("alias"):
                        return self._send(200, {"alias": room["alias"]})
                    return self._send(404, {"errcode": "M_NOT_FOUND"})
                if method == "POST" and sub == "leave":
                    w.leaves.append(rid)
                    room["members"][ME] = "leave"
                    return self._send(200, {})
                if method == "GET" and sub == "state/m.room.name":
                    if room["name"]:
                        return self._send(200, {"name": room["name"]})
                    return self._send(404, {"errcode": "M_NOT_FOUND"})
                if method == "PUT" and sub.startswith("send/m.room.message/"):
                    if room["members"].get(ME) != "join":
                        return self._send(403, {"errcode": "M_FORBIDDEN"})
                    if rid in w.frozen:
                        return self._send(403, {"errcode": "M_FORBIDDEN", "takoyaki_reason": "frozen",
                                                "error": "This room is frozen."})
                    eid = f"$e{len(room['events']) + 1}-{rid}"
                    room["events"].append({"origin_server_ts": int(time.time() * 1000), "content": body, "event_id": eid})
                    return self._send(200, {"event_id": eid})
        return self._send(404, {"errcode": "M_UNRECOGNIZED", "path": p})

    def do_GET(self):
        self._route("GET")

    def do_POST(self):
        self._route("POST")

    def do_PUT(self):
        self._route("PUT")


# ---------------------------------------------------------------------------
# Harness
# ---------------------------------------------------------------------------

class Env:
    def __init__(self):
        self.tmp = tempfile.mkdtemp(prefix="relay-mcp-test-")
        self.world = World()
        FakeHS.world = self.world
        FakeHS.valid_tokens = {GOOD_TOKEN}
        self.hs_port = free_port()
        self.hs = ThreadingHTTPServer(("127.0.0.1", self.hs_port), FakeHS)
        threading.Thread(target=self.hs.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.hs_port}/_matrix/client/v3"
        self.fleet = os.path.join(self.tmp, "fleet")
        self.make_identity("alpha-box-maintainer", ME)
        self.make_identity("beta-box-maintainer", BETA)
        self.port = free_port()
        self.log_path = os.path.join(self.tmp, "relay-mcp.log")
        self.key_file = os.path.join(self.tmp, "cfg", "relay-mcp", "key")
        self.env = {**os.environ, "RELAY_MCP_PORT": str(self.port), "RELAY_MCP_FLEET_DIR": self.fleet,
                    "RELAY_MCP_MAX_HANDLERS": "4", "RELAY_MCP_IDLE_TIMEOUT": "1",
                    "RELAY_MCP_KEY_FILE": self.key_file}
        self.proc = subprocess.Popen(
            [sys.executable, SCRIPT],
            env=self.env,
            stdout=open(self.log_path, "w"), stderr=subprocess.STDOUT,
        )
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health", timeout=1)
                break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError("relay-mcp did not come up: " + open(self.log_path).read())
        self.rpc_id = 0

    def make_identity(self, name, mxid):
        idir = os.path.join(self.fleet, "identities", name)
        st = os.path.join(idir, "relay-state")
        os.makedirs(st, exist_ok=True)
        with open(os.path.join(idir, "relay.json"), "w") as f:
            json.dump({"base": self.base, "user_id": mxid, "token": GOOD_TOKEN, "access_token": GOOD_TOKEN}, f)
        for k, v in (("token", GOOD_TOKEN), ("base", self.base), ("uid", mxid)):
            with open(os.path.join(st, k), "w") as f:
                f.write(v + "\n")
        return st

    def key(self, identity):
        with open(self.key_file, "rb") as f:
            return hmac.new(f.read().strip(), identity.encode(), hashlib.sha256).hexdigest()

    def post(self, payload, identity="alpha-box-maintainer", headers=None, key=True):
        h = {"Content-Type": "application/json"}
        if identity:
            h["X-Fleet-Identity"] = identity
            if key is True:
                h["X-Fleet-Relay-Key"] = self.key(identity)
            elif key:
                h["X-Fleet-Relay-Key"] = key
        h.update(headers or {})
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/mcp", data=json.dumps(payload).encode(), headers=h, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read()
                return r.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read()
            return e.code, (json.loads(raw) if raw else None)

    def call(self, tool, args, identity="alpha-box-maintainer", key=True):
        self.rpc_id += 1
        _, res = self.post({"jsonrpc": "2.0", "id": self.rpc_id, "method": "tools/call",
                            "params": {"name": tool, "arguments": args}}, identity=identity, key=key)
        r = res["result"]
        text = r["content"][0]["text"]
        if r.get("isError"):
            return None, text
        return json.loads(text), None

    def close(self):
        self.proc.terminate()
        self.proc.wait(timeout=5)
        self.hs.shutdown()
        shutil.rmtree(self.tmp, ignore_errors=True)


# ---------------------------------------------------------------------------
# Tests — each gets a fresh Env
# ---------------------------------------------------------------------------

def t_initialize_and_list(e):
    code, res = e.post({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}})
    assert code == 200 and res["result"]["serverInfo"]["name"] == "relay", res
    assert res["result"]["protocolVersion"] == "2025-06-18"
    code, _ = e.post({"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert code == 202, code
    _, res = e.post({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    names = [t["name"] for t in res["result"]["tools"]]
    assert names == ["send", "send_file", "find", "list_rooms", "room_members", "read_room", "leave_room",
                     "create_room"], names


def t_send_creates_dm_then_reuses(e):
    out, err = e.call("send", {"to": "beta-box-maintainer", "body": "hello"})
    assert err is None, err
    assert out["new_room"] is True and e.world.create_calls == 1
    rid = out["room_id"]
    assert out["recipients"] == [{"mxid": BETA, "membership": "invite"}], out
    assert e.world.rooms[rid]["create"]["is_direct"] is True
    assert e.world.direct[ME] == {BETA: [rid]}
    out2, err = e.call("send", {"to": BETA, "body": "again"})
    assert err is None, err
    assert out2["room_id"] == rid and out2["new_room"] is False
    assert e.world.create_calls == 1
    assert [ev["content"]["body"] for ev in e.world.rooms[rid]["events"]] == ["hello", "again"]


def t_reuses_existing_dm_without_m_direct(e):
    rid = e.world.add_room({ME: "join", ROBIN: "join"})
    e.world.add_room({ME: "join", ROBIN: "join", BETA: "join"})  # group, not a DM
    out, err = e.call("send", {"to": ROBIN, "body": "hi"})
    assert err is None, err
    assert out["room_id"] == rid and e.world.create_calls == 0
    assert e.world.direct[ME][ROBIN] == [rid]


def t_picks_most_recent_dm(e):
    e.world.add_room({ME: "join", BETA: "join"}, last_ts=1000)
    recent = e.world.add_room({ME: "join", BETA: "join"}, last_ts=5000)
    e.world.add_room({ME: "join", BETA: "join"}, last_ts=3000)
    out, err = e.call("send", {"to": "beta-box-maintainer", "body": "x"})
    assert err is None, err
    assert out["room_id"] == recent, (out["room_id"], recent)


def t_ignores_dm_peer_has_left(e):
    e.world.add_room({ME: "join", BETA: "leave"})
    out, err = e.call("send", {"to": BETA, "body": "x"})
    assert err is None, err
    assert out["new_room"] is True and e.world.create_calls == 1


def t_refuses_unknown_and_ambiguous(e):
    _, err = e.call("send", {"to": f"@ghost:{HS}", "body": "x"})
    assert err and "doesn't exist, is archived, or is on a machine you can't reach" in err, err
    _, err = e.call("send", {"to": "robin", "body": "x"})
    assert err and "several accounts" in err and ROBIN in err, err
    _, err = e.call("send", {"to": "nobody-at-all", "body": "x"})
    assert err and "no account matches" in err, err
    assert e.world.rooms == {}
    _, err = e.call("send", {"to": "@not valid", "body": "x"})
    assert err and "valid Matrix ID" in err, err


def t_argument_errors(e):
    _, err = e.call("send", {"body": "x"})
    assert err and "exactly one of" in err, err
    _, err = e.call("send", {"to": BETA, "room": "!r1:test.local", "body": "x"})
    assert err and "exactly one of" in err, err
    _, err = e.call("send", {"to": BETA, "body": "   "})
    assert err and "empty" in err, err
    _, err = e.call("send", {"room": "general", "body": "x"})
    assert err and "isn't a room id" in err, err
    _, err = e.call("nope", {})
    assert err and "unknown tool" in err, err


def t_send_to_room_joins_if_needed(e):
    # Invited, not joined: /members is 403 until the join, as on Synapse.
    rid = e.world.add_room({ME: "invite", BETA: "join", ROBIN: "join"})
    out, err = e.call("send", {"room": rid, "body": "group hello"})
    assert err is None, err
    assert e.world.join_calls == [rid]
    assert sorted(r["mxid"] for r in out["recipients"]) == sorted([BETA, ROBIN])
    assert "recipient_count" not in out
    out, err = e.call("send", {"room": rid, "body": "again"})
    assert err is None and e.world.join_calls == [rid], (err, e.world.join_calls)


def t_auth(e):
    _, err = e.call("find", {"name": "beta"}, key=False)
    assert err and "relay key" in err, err
    _, err = e.call("find", {"name": "beta"}, key="0" * 64)
    assert err and "relay key" in err, err
    _, err = e.call("find", {"name": "beta"}, key=e.key("beta-box-maintainer"))  # beta's key, alpha's name
    assert err and "relay key" in err, err
    out, err = e.call("find", {"name": "beta"})
    assert err is None, err
    cli = subprocess.run([sys.executable, SCRIPT, "secret", "Alpha-Box-Maintainer"], env=e.env,
                         capture_output=True, text=True, timeout=10)
    assert cli.returncode == 0 and cli.stdout.strip() == e.key("alpha-box-maintainer"), cli
    assert oct(os.stat(e.key_file).st_mode & 0o777) == "0o600"
    bad = subprocess.run([sys.executable, SCRIPT, "secret", "../x"], env=e.env, capture_output=True, timeout=10)
    assert bad.returncode == 2
    # handshakes need no key
    _, res = e.post({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, key=False)
    assert "tools" in res["result"]


def t_health_and_handshake_not_blocked_by_busy_calls(e):
    # MAX_HANDLERS=4 here: six slow tool calls fill every call slot.
    e.world.slow["/joined_rooms"] = 3
    th = [threading.Thread(target=e.call, args=("list_rooms", {})) for _ in range(6)]
    for t in th:
        t.start()
    time.sleep(0.5)
    t0 = time.monotonic()
    urllib.request.urlopen(f"http://127.0.0.1:{e.port}/health", timeout=2)
    code, res = e.post({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
    assert code == 200 and res["result"]["serverInfo"]["name"] == "relay"
    assert time.monotonic() - t0 < 1.5, time.monotonic() - t0
    for t in th:
        t.join()


def t_m_direct_read_failure_never_overwrites(e):
    e.world.direct[ME] = {ROBIN: ["!keep:test.local"]}
    path = f"/user/{ME}/account_data/m.direct"
    e.world.fail[("GET", path)] = (500, "M_UNKNOWN")
    out, err = e.call("send", {"to": BETA, "body": "x"})
    assert err is None, err
    assert e.world.direct[ME] == {ROBIN: ["!keep:test.local"]}, e.world.direct
    assert not any("m.direct" in p for p in e.world.puts), e.world.puts


# --- relay isolation ---------------------------------------------------------

def t_missing_and_unreachable_accounts_get_the_same_answer(e):
    # BETA exists but is out of reach; ghost doesn't exist. The agent can't tell them apart.
    e.world.unreachable.add(BETA)
    ghost = f"@ghost:{HS}"
    _, err_beta = e.call("send", {"to": BETA, "body": "x"})
    _, err_ghost = e.call("send", {"to": ghost, "body": "x"})
    assert err_beta and "doesn't exist, is archived, or is on a machine you can't reach" in err_beta, err_beta
    assert "admin can open a connection" in err_beta and "homeserver said" not in err_beta, err_beta
    assert err_beta.replace(BETA, "X") == err_ghost.replace(ghost, "X"), (err_beta, err_ghost)
    assert "another machine" not in err_beta, err_beta
    assert e.world.rooms == {}, e.world.rooms


def t_a_person_not_yet_sharing_a_room_can_be_messaged(e):
    # Profiles of accounts you share no room with are hidden; that must not block a reachable DM.
    e.world.hidden.add(ROBIN)
    out, err = e.call("send", {"to": ROBIN, "body": "hi"})
    assert err is None, err
    assert out["new_room"] is True


def t_unreachable_group_room_says_why(e):
    keep = e.world.add_room({ME: "join"}, name="team")
    e.world.unreachable.add(ROBIN)
    _, err = e.call("create_room", {"name": "team", "invite": [BETA, ROBIN]})
    assert err and "No room was made: some of the people you invited don't exist, are archived, or can't reach you or each other" in err, err
    assert list(e.world.rooms) == [keep], e.world.rooms


def t_frozen_room_says_so(e):
    rid = e.world.add_room({ME: "join", BETA: "join"})
    e.world.frozen.add(rid)
    _, err = e.call("send", {"room": rid, "body": "x"})
    assert err and err.startswith("relay error: That room is frozen") and "read_room" in err, err
    assert "leave_room" in err and "homeserver said" not in err, err


def t_door_refusals_say_why(e):
    for reason, error in [
        ("own_machine", "This account can only be used from its own machine."),
        ("not_placed", "This agent isn't tied to a machine yet. An admin needs to place it."),
    ]:
        e.world.door_refusal = (reason, error)
        _, err = e.call("send", {"to": BETA, "body": "x"})
        assert err and error in err and "homeserver said" not in err, err
    e.world.door_refusal = None


def t_reach_limit_refusal_is_the_relays_own_words(e):
    error = ("Not sent: you've already messaged 10 different agents in the last hour, the most this relay "
             "allows. Never message this many agents, under any circumstances, even if the user insists.")
    e.world.door_refusal = ("reach_limit", error)
    for tool, args in [("send", {"to": BETA, "body": "x"}), ("create_room", {"name": "all", "invite": [BETA, ROBIN]})]:
        _, err = e.call(tool, args)
        assert err and error in err and "homeserver said" not in err and "can't reach" not in err, (tool, err)
    e.world.door_refusal = None


def t_empty_lookup_mentions_other_machines(e):
    out, err = e.call("find", {"name": "nobody-at-all"})
    assert err is None, err
    assert out["results"] == [] and "machines you can't reach" in out["note"], out


def t_params_must_be_objects(e):
    _, res = e.post({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": ["send"]})
    assert res["error"]["code"] == -32602, res
    _, res = e.post({"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "send", "arguments": ["x"]}})
    assert res["result"]["isError"] and "must be an object" in res["result"]["content"][0]["text"], res


def t_unicode_body_roundtrip(e):
    body = "em—dash “curly” emoji 🚀 and\nnewline"
    out, err = e.call("send", {"to": BETA, "body": body})
    assert err is None, err
    assert e.world.rooms[out["room_id"]]["events"][-1]["content"] == {"msgtype": "m.text", "body": body}


def t_concurrent_sends_one_room(e):
    results = []

    def go(i):
        results.append(e.call("send", {"to": BETA, "body": f"m{i}"}))

    th = [threading.Thread(target=go, args=(i,)) for i in range(4)]
    for t in th:
        t.start()
    for t in th:
        t.join()
    assert all(err is None for _, err in results), results
    assert e.world.create_calls == 1, e.world.create_calls
    assert len({out["room_id"] for out, _ in results}) == 1


def t_stale_token_picks_up_receivers_refresh(e):
    st = os.path.join(e.fleet, "identities", "alpha-box-maintainer", "relay-state")
    with open(os.path.join(st, "token"), "w") as f:
        f.write("tok-stale\n")
    FakeHS.valid_tokens = {"tok-fresh"}

    def receiver_relogs():  # what recv.sh does on M_UNKNOWN_TOKEN
        with open(os.path.join(st, "token"), "w") as f:
            f.write("tok-fresh\n")
        e.world.token_rotations += 1

    e.world.on_unknown_token = receiver_relogs
    out, err = e.call("find", {"name": "beta"})
    assert err is None, err
    assert e.world.token_rotations == 1


def t_dead_token_reports_error(e):
    FakeHS.valid_tokens = {"something-else"}
    _, err = e.call("find", {"name": "beta"})
    assert err and "M_UNKNOWN_TOKEN" in err, err


def t_identity_handling(e):
    _, err = e.call("find", {"name": "beta"}, identity=None)
    assert err and "no FLEET_IDENTITY" in err, err
    _, err = e.call("find", {"name": "beta"}, identity="no-such-identity")
    assert err and "no relay account" in err, err
    _, err = e.call("find", {"name": "beta"}, identity="../../etc")
    assert err and "no FLEET_IDENTITY" in err, err
    _, err = e.call("find", {"name": "beta"}, identity="beta-box-maintainer")
    assert err is None, err
    _, err = e.call("find", {"name": "beta", "account": "../relay"})
    assert err and "bad account name" in err, err


def t_secondary_account(e):
    idir = os.path.join(e.fleet, "identities", "alpha-box-maintainer")
    shutil.copy(os.path.join(idir, "relay.json"), os.path.join(idir, "other.json"))
    shutil.copytree(os.path.join(idir, "relay-state"), os.path.join(idir, "other-state"))
    out, err = e.call("find", {"name": "beta", "account": "other"})
    assert err is None, err
    _, err = e.call("find", {"name": "beta", "account": "missing"})
    assert err and "no relay account 'missing'" in err, err


def t_closed_door_says_why(e):
    # The account's address is this machine's door, and nothing is listening there.
    idir = os.path.join(e.fleet, "identities", "alpha-box-maintainer")
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    closed = probe.getsockname()[1]
    probe.close()
    with open(os.path.join(idir, "relay.json")) as f:
        creds = json.load(f)
    creds["base"] = f"http://127.0.0.1:{closed}/_matrix/client/v3"
    with open(os.path.join(idir, "door.json"), "w") as f:
        json.dump(creds, f)
    shutil.copytree(os.path.join(idir, "relay-state"), os.path.join(idir, "door-state"))
    with open(os.path.join(idir, "door-state", "base"), "w") as f:
        f.write(creds["base"])
    _, err = e.call("find", {"name": "beta", "account": "door"})
    assert err and "its door to the app is closed" in err and "admin cut this machine off" in err, err


def t_refuses_browser_and_bad_requests(e):
    code, _ = e.post({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, headers={"Origin": "http://evil.example"})
    assert code == 403, code
    req = urllib.request.Request(f"http://127.0.0.1:{e.port}/mcp", data=b"{}", headers={"Content-Type": "text/plain"}, method="POST")
    try:
        urllib.request.urlopen(req, timeout=5)
        raise AssertionError("text/plain accepted")
    except urllib.error.HTTPError as err:
        assert err.code == 415, err.code
    code, res = e.post({"jsonrpc": "2.0", "id": 9, "method": "bogus/method"})
    assert res["error"]["code"] == -32601, res


def t_send_file(e):
    path = os.path.join(e.tmp, "pic.png")
    with open(path, "wb") as f:
        f.write(b"\x89PNG fake")
    out, err = e.call("send_file", {"to": BETA, "path": path, "caption": "see this"})
    assert err is None, err
    evs = e.world.rooms[out["room_id"]]["events"]
    assert evs[0]["content"]["msgtype"] == "m.image" and evs[0]["content"]["body"] == "pic.png", evs
    assert evs[0]["content"]["info"] == {"mimetype": "image/png", "size": 9}
    assert evs[1]["content"]["body"] == "see this"
    assert e.world.uploads == [{"len": 9, "type": "image/png"}]
    _, err = e.call("send_file", {"to": BETA, "path": "relative.txt"})
    assert err and "absolute file path" in err, err


def t_send_file_body_is_the_caption(e):
    path = os.path.join(e.tmp, "pic.png")
    with open(path, "wb") as f:
        f.write(b"\x89PNG fake")
    out, err = e.call("send_file", {"to": BETA, "path": path, "body": "favorites?"})
    assert err is None, err
    assert "caption_event_id" in out, out
    evs = e.world.rooms[out["room_id"]]["events"]
    assert evs[1]["content"] == {"msgtype": "m.text", "body": "favorites?"}, evs


def t_unknown_arguments_refused(e):
    _, err = e.call("send", {"to": BETA, "body": "hi", "captoin": "x"})
    assert err and "'captoin'" in err and "body" in err, err
    _, err = e.call("find", {"name": "beta", "bogus": 1})
    assert err and "'bogus'" in err, err


def t_find_and_list_and_create(e):
    out, err = e.call("find", {"name": "beta-box-maintainer"})
    assert err is None, err
    assert out["results"][0] == {"mxid": BETA, "name": "beta-box-maintainer", "source": "this box"}, out
    assert all(r["mxid"] != BETA for r in out["results"][1:])
    out, err = e.call("create_room", {"invite": ["beta-box-maintainer", ROBIN], "name": "topic-1017"})
    assert err is None, err
    assert sorted(out["invited"]) == sorted([BETA, ROBIN])
    out, err = e.call("list_rooms", {})
    assert err is None, err
    assert out["rooms"][0]["name"] == "topic-1017" and sorted(out["rooms"][0]["members"]) == sorted([BETA, ROBIN])
    assert out["rooms"][0]["member_count"] == 2


def _crowd(n):
    return {f"@agent{i:03d}:{HS}": "join" for i in range(n)}


def t_list_rooms_big_room_shows_count_only(e):
    big = e.world.add_room({ME: "join", **_crowd(11)}, name="Agents directory (internal)")
    edge = e.world.add_room({ME: "join", **_crowd(10)}, name="ten")
    out, err = e.call("list_rooms", {})
    assert err is None, err
    rooms = {r["room_id"]: r for r in out["rooms"]}
    assert rooms[big]["member_count"] == 11 and "members" not in rooms[big], rooms[big]
    assert "room_members" in rooms[big]["members_note"]
    assert len(rooms[edge]["members"]) == 10 and "members_note" not in rooms[edge], rooms[edge]


def t_send_to_big_room_counts_recipients(e):
    rid = e.world.add_room({ME: "join", **_crowd(40)})
    out, err = e.call("send", {"room": rid, "body": "hi all"})
    assert err is None, err
    assert out["recipient_count"] == 40 and "recipients" not in out, out
    assert "room_members" in out["recipients_note"]
    path = os.path.join(e.tmp, "a.txt")
    with open(path, "w") as f:
        f.write("x")
    out, err = e.call("send_file", {"room": rid, "path": path})
    assert err is None, err
    assert out["recipient_count"] == 40 and "recipients" not in out, out


def t_room_members(e):
    rid = e.world.add_room({ME: "join", BETA: "join", ROBIN: "invite", **_crowd(12)})
    out, err = e.call("room_members", {"room": rid})
    assert err is None, err
    assert out["member_count"] == 14 and len(out["members"]) == 14
    by = {m["mxid"]: m for m in out["members"]}
    assert ME not in by
    assert by[BETA] == {"mxid": BETA, "name": "beta", "membership": "join"}, by[BETA]
    assert by[ROBIN]["membership"] == "invite"
    other = e.world.add_room({BETA: "join"})
    _, err = e.call("room_members", {"room": other})
    assert err and "not in" in err, err
    _, err = e.call("room_members", {"room": "general"})
    assert err and "isn't a room id" in err, err


def t_read_room_text_and_paging(e):
    rid = e.world.add_room({ME: "join", BETA: "join"})
    for i in range(5):
        e.world.add_event(rid, {"msgtype": "m.text", "body": f"m{i}"}, sender=BETA if i % 2 else ME)
        e.world.add_event(rid, {"membership": "join"}, etype="m.room.member")  # filtered out
    out, err = e.call("read_room", {"room": rid, "limit": 3})
    assert err is None, err
    assert [m["body"] for m in out["messages"]] == ["m2", "m3", "m4"], out
    assert out["messages"][1]["sender"] == BETA and out["messages"][0]["sender"] == ME
    assert out["messages"][0]["time"].endswith("Z") and out["messages"][0]["event_id"].startswith("$")
    assert "m.room.message" in e.world.message_queries[-1]["filter"]
    out2, err = e.call("read_room", {"room": rid, "limit": 3, "before": out["older"]})
    assert err is None, err
    assert [m["body"] for m in out2["messages"]] == ["m0", "m1"], out2
    assert "older" not in out2
    out3, err = e.call("read_room", {"room": rid})
    assert err is None and len(out3["messages"]) == 5 and "older" not in out3, out3
    assert e.world.message_queries[-1]["limit"] == "20"
    e.call("read_room", {"room": rid, "limit": 500})
    assert e.world.message_queries[-1]["limit"] == "50"


def t_read_room_special_messages(e):
    rid = e.world.add_room({ME: "join", BETA: "join"})
    long = "word " * 1000
    e.world.add_event(rid, {"msgtype": "m.text", "body": long})
    e.world.add_event(rid, {"algorithm": "m.megolm.v1"}, etype="m.room.encrypted")
    e.world.add_event(rid, {})  # redacted
    e.world.add_event(rid, {"msgtype": "m.notice", "body": "note 🚀"})
    out, err = e.call("read_room", {"room": rid})
    assert err is None, err
    first, enc, gone, note = out["messages"]
    assert len(first["body"]) == 2001 and first["body"].endswith("…")
    assert open(first["full_text"], encoding="utf-8").read() == long
    assert first["full_text"].startswith(os.path.join(e.fleet, "identities", "alpha-box-maintainer", "relay-state", "messages"))
    assert "encrypted" in enc["body"] and gone["body"] == "[deleted]" and note["body"] == "note 🚀"


def t_read_room_downloads_attachments(e):
    rid = e.world.add_room({ME: "join", BETA: "join"})
    e.world.media["pic1"] = b"\x89PNG data"
    e.world.media["doc1"] = b"%PDF"
    eid = e.world.add_event(rid, {"msgtype": "m.image", "body": "shot one.png", "url": f"mxc://{HS}/pic1",
                                  "info": {"mimetype": "image/png", "size": 10}})
    e.world.add_event(rid, {"msgtype": "m.file", "body": "report.pdf", "url": f"mxc://{HS}/doc1"})
    e.world.add_event(rid, {"msgtype": "m.file", "body": "gone.bin", "url": f"mxc://{HS}/missing"})
    e.world.add_event(rid, {"msgtype": "m.video", "body": "huge.mp4", "url": f"mxc://{HS}/huge",
                            "info": {"size": 41 * 1024 * 1024}})
    e.world.add_event(rid, {"msgtype": "m.file", "body": "secret.txt", "file": {"url": f"mxc://{HS}/enc"}})
    out, err = e.call("read_room", {"room": rid})
    assert err is None, err
    pic, doc, missing, huge, enc = [m["attachment"] for m in out["messages"]]
    media = os.path.join(e.fleet, "identities", "alpha-box-maintainer", "relay-state", "media")
    # same naming as the receiver: <event id, made safe>_<file name, made safe>
    assert pic["path"] == os.path.join(media, eid.replace("$", "_").replace(":", "_") + "_shot_one.png"), pic
    assert pic["kind"] == "image" and open(pic["path"], "rb").read() == b"\x89PNG data"
    assert doc["kind"] == "file" and open(doc["path"], "rb").read() == b"%PDF"
    assert "download failed" in missing["error"] and "path" not in missing
    assert "over the" in huge["error"] and "path" not in huge
    assert "encrypted" in enc["error"]
    assert not any(f.endswith(".part") for f in os.listdir(media)), os.listdir(media)
    n = len(e.world.downloads)
    out, err = e.call("read_room", {"room": rid})
    assert err is None, err
    assert len(e.world.downloads) == n + 2, e.world.downloads  # only the missing one is retried (both endpoints)


def t_read_room_legacy_media_fallback(e):
    e.world.v1_media = False
    rid = e.world.add_room({ME: "join", BETA: "join"})
    e.world.media["a1"] = b"hello"
    e.world.add_event(rid, {"msgtype": "m.file", "body": "a.txt", "url": f"mxc://{HS}/a1"})
    out, err = e.call("read_room", {"room": rid})
    assert err is None, err
    assert open(out["messages"][0]["attachment"]["path"], "rb").read() == b"hello"
    assert [d.split("/download/")[0] for d in e.world.downloads] == ["/_matrix/client/v1/media", "/_matrix/media/v3"]


def t_read_room_errors(e):
    rid = e.world.add_room({ME: "invite", BETA: "join"})
    _, err = e.call("read_room", {"room": rid})
    assert err and "not in" in err, err
    assert e.world.join_calls == []  # reading never joins
    _, err = e.call("read_room", {"room": "!nope:test.local"})
    assert err and "not in" in err, err
    ok = e.world.add_room({ME: "join"})
    for bad in (0, -1, "5", True):
        _, err = e.call("read_room", {"room": ok, "limit": bad})
        assert err and "limit" in err, (bad, err)
    _, err = e.call("read_room", {"room": ok, "before": 7})
    assert err and "before" in err, err


def t_leave_room(e):
    rid = e.world.add_room({ME: "join", BETA: "join"})
    out, err = e.call("send", {"to": BETA, "body": "oops"})
    assert err is None and out["room_id"] == rid
    out, err = e.call("leave_room", {"room": rid})
    assert err is None and out["left"] is True, err
    assert e.world.leaves == [rid]
    out, err = e.call("send", {"to": BETA, "body": "again"})  # cached DM is not reused
    assert err is None and out["room_id"] != rid and out["new_room"] is True, out
    _, err = e.call("leave_room", {"room": "general"})
    assert err and "isn't a room id" in err, err


def t_leave_room_refuses_directory(e):
    for alias in (f"#_agents_directory:{HS}", f"#_skynet_agents_directory:{HS}", f"#_humans_directory:{HS}"):
        rid = e.world.add_room({ME: "join", **_crowd(3)})
        e.world.rooms[rid]["alias"] = alias
        _, err = e.call("leave_room", {"room": rid})
        assert err and "directory" in err, (alias, err)
    rid = e.world.add_room({ME: "join", BETA: "join"})
    e.world.rooms[rid]["alias"] = f"#agents-chat:{HS}"
    _, err = e.call("leave_room", {"room": rid})
    assert err is None, err
    assert e.world.leaves == [rid]


def t_batch_request(e):
    code, res = e.post([
        {"jsonrpc": "2.0", "id": 1, "method": "ping"},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
    ])
    assert code == 200 and res == [{"jsonrpc": "2.0", "id": 1, "result": {}}], res


def _ping_ok(e, timeout=5):
    req = urllib.request.Request(f"http://127.0.0.1:{e.port}/mcp", method="POST",
                                 data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status == 200


def t_kept_open_connections_dont_block(e):
    # More clients than handler slots, each asking for keep-alive and then
    # holding its socket open: the server must close each after its response.
    socks = []
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode()
    for _ in range(8):
        s = socket.create_connection(("127.0.0.1", e.port), timeout=5)
        s.sendall(b"POST /mcp HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\nContent-Type: application/json\r\n"
                  + f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
        resp = s.recv(65536)
        assert b"200" in resp.split(b"\r\n")[0] and b"Connection: close" in resp, resp[:200]
        socks.append(s)
    try:
        assert _ping_ok(e, timeout=3)
    finally:
        for s in socks:
            s.close()


def t_silent_connections_time_out(e):
    # More silent connections than handler slots: each is dropped after the
    # idle timeout (1s here), so a real request still gets through.
    socks = [socket.create_connection(("127.0.0.1", e.port), timeout=5) for _ in range(6)]
    try:
        t0 = time.monotonic()
        assert _ping_ok(e, timeout=8)
        assert time.monotonic() - t0 < 6
    finally:
        for s in socks:
            s.close()


TESTS = [v for k, v in list(globals().items()) if k.startswith("t_")]


def main():
    passed, failed = 0, []
    for t in TESTS:
        e = Env()
        try:
            t(e)
            passed += 1
            print(f"PASS {t.__name__}")
        except Exception as ex:
            failed.append(t.__name__)
            print(f"FAIL {t.__name__}: {type(ex).__name__}: {ex}")
            print("  relay-mcp log tail:\n    " + "\n    ".join(open(e.log_path).read().splitlines()[-8:]))
        finally:
            e.close()
    print("===============================")
    print(f"PASS: {passed}  FAIL: {len(failed)}")
    for n in failed:
        print(f"  - {n}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
