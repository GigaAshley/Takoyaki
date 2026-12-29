"""Attack test for the relay isolation add-on, run by run.sh against a throwaway relay.

Machines: M1 (agents a1, a2), M2 (agent b1), M3 (agent c1 — the "CEO" machine).
People: p (access to M1), q (access to M2), r (access to M3). svc is the relay admin.
ghost is an account Takoyaki hasn't placed. Every request is hand-built, the way an agent
bypassing its relay tools would. Agents' requests carry the door lines Takoyaki adds for
their own machine unless a check says otherwise.
"""
import hashlib
import hmac
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = sys.argv[1]
PHASE = sys.argv[2]
SERVER = "relay.test"
results = []


DOOR_KEY = "door-test-key"
DOOR_KEY_SHA256 = hashlib.sha256(DOOR_KEY.encode()).hexdigest()
# token -> machine its requests come through by default (filled once accounts exist)
DOOR_OF = {}


def call(method, path, token=None, body=None, via="auto"):
    """via: "auto" = the door of the token's own machine; None = no door lines;
    (key, machine) = those lines (machine None = the key line only)."""
    req = urllib.request.Request(BASE + path, method=method)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    if via == "auto":
        via = (DOOR_KEY, DOOR_OF[token]) if token in DOOR_OF else None
    if via is not None:
        key, machine = via
        req.add_header("X-Takoyaki-Door-Key", key)
        if machine is not None:
            req.add_header("X-Takoyaki-Machine", machine)
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, data) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def q(s):
    return urllib.parse.quote(s, safe="")


def mx(local):
    return f"@{local}:{SERVER}"


def machine_of(local):
    return next((m for m, agents in MACHINES.items() if local in agents), None)


def login(local, via="auto"):
    if via == "auto":
        via = (DOOR_KEY, machine_of(local) or "M1")  # ghost and people come through M1's door
    return call("POST", "/_matrix/client/v3/login", body={
        "type": "m.login.password", "identifier": {"type": "m.id.user", "user": local}, "password": "pw-" + local},
        via=via)


def account(local, admin=False):
    s, b = login(local)
    if s == 200:
        return b["access_token"]
    _, n = call("GET", "/_synapse/admin/v1/register")
    mac = hmac.new(b"relay-isolation-test", digestmod=hashlib.sha1)
    mac.update(f"{n['nonce']}\x00{local}\x00pw-{local}\x00{'admin' if admin else 'notadmin'}".encode())
    s, b = call("POST", "/_synapse/admin/v1/register", body={
        "nonce": n["nonce"], "username": local, "password": "pw-" + local, "admin": admin, "mac": mac.hexdigest()})
    if s == 400 and b.get("errcode") == "M_USER_IN_USE" and "svc" in T:
        # An agent its door refuses (ghost after the restart): the relay admin issues a token.
        s, b = call("POST", f"/_synapse/admin/v1/users/{q(mx(local))}/login", T["svc"], {})
    assert s == 200, (local, s, b)
    return b["access_token"]


MACHINES = {"M1": ["a1", "a2"], "M2": ["b1", "b2"], "M3": ["c1"]}
ACCESS = {"p": ["M1"], "q": ["M2"], "r": ["M3"]}
version = [int(time.time())]


def reach_list(openings=(), open_all=False, directory_rooms=()):
    """What Takoyaki would hand over; mirrors its reach calculation for this fixture."""
    reach = {}

    def link(x, y):
        reach.setdefault(mx(x), set()).add(mx(y))
        reach.setdefault(mx(y), set()).add(mx(x))
    # Same-machine agents and opened machine pairs aren't listed pair by pair: the add-on
    # works them out from "machines" and "machine_links".
    for agents in MACHINES.values():
        for x in agents:
            reach.setdefault(mx(x), set())
    for person, ms in ACCESS.items():
        reach.setdefault(mx(person), set())
        for m in ms:
            for a in MACHINES[m]:
                link(person, a)
        for other in ACCESS:
            if other != person:
                link(person, other)
    version[0] += 1
    agents = [mx(a) for ms in MACHINES.values() for a in ms]
    return {"version": version[0], "open_all": open_all, "agents": agents, "exempt": [mx("svc")],
            "directory_rooms": list(directory_rooms), "reach": {k: sorted(v) for k, v in reach.items()},
            "people": [mx(p) for p in ACCESS], "door_key_sha256": DOOR_KEY_SHA256,
            "machines": {mx(a): m for m, ms in MACHINES.items() for a in ms},
            "machine_links": [list(p) for p in openings]}


def hand_over(token, record):
    return call("POST", "/_synapse/client/takoyaki/reach", token, record)


def search(tok, term):
    _, b = call("POST", "/_matrix/client/v3/user_directory/search", tok, {"search_term": term, "limit": 50})
    return [u["user_id"] for u in b.get("results", [])]


def send(tok, room, text):
    return call("PUT", f"/_matrix/client/v3/rooms/{q(room)}/send/m.room.message/{time.time_ns()}", tok,
                {"msgtype": "m.text", "body": text})


def create(tok, **kw):
    return call("POST", "/_matrix/client/v3/createRoom", tok, kw)


def rooms_of(tok):
    _, b = call("GET", "/_matrix/client/v3/joined_rooms", tok)
    return set(b.get("joined_rooms", []))


def joined(tok, room):
    s, b = call("GET", f"/_matrix/client/v3/rooms/{q(room)}/joined_members", tok)
    return set(b.get("joined", {}).keys()) if s == 200 else set()


T = {}
# b2 is an agent that was given relay-admin rights: it stays pinned to M2.
for n in ["svc", "a1", "a2", "b1", "b2", "c1", "p", "q", "r", "ghost", "admin2"]:
    T[n] = account(n, admin=(n in ("svc", "admin2", "b2")))
for n, tok in T.items():
    if machine_of(n):
        DOOR_OF[tok] = machine_of(n)
# ghost has no machine on record; its requests come through M1's door unless a check says otherwise
DOOR_OF[T["ghost"]] = "M1"
time.sleep(1)

if PHASE == "phase1":
    # --- before any list: isolated
    check("no list: a1 can't find a2", mx("a2") not in search(T["a1"], "a2"))
    s, b = create(T["a1"], invite=[mx("a2")], is_direct=True)
    check("no list: a1 can't start a DM with a2", s == 403, f"{s} {b.get('error')}")

    # --- the hand-off
    s, b = hand_over(T["a1"], reach_list())
    check("hand-off: a non-admin account is refused", s == 403, f"{s} {b.get('error')}")
    s, b = hand_over(None, reach_list())
    check("hand-off: no login is refused", s == 401, f"{s}")
    s, b = hand_over(T["svc"], {"version": "x"})
    check("hand-off: malformed list refused", s == 400, f"{s} {b.get('error')}")

    # directory rooms, made by the admin as Takoyaki does
    s, b = create(T["svc"], name="Agents directory (internal)",
                  power_level_content_override={"events_default": 100, "state_default": 100, "invite": 100})
    agents_dir = b["room_id"]
    rec = reach_list(directory_rooms=[agents_dir])
    s, b = hand_over(T["svc"], rec)
    check("hand-off: admin's list accepted and version echoed", s == 200 and b.get("version") == rec["version"], f"{s} {b}")
    s, b = hand_over(T["admin2"], reach_list(open_all=True, directory_rooms=[agents_dir]))
    check("hand-off: another relay admin can't replace Takoyaki's list", s == 403, f"{s} {b.get('error')}")
    stale = dict(rec)
    stale["version"] = rec["version"] - 1
    s, b = hand_over(T["svc"], stale)
    check("hand-off: an older list arriving late is refused", s == 409, f"{s} {b.get('error')}")
    s, b = hand_over(T["svc"], {**rec, "version": rec["version"] + 1, "open_all": "false"})
    check("hand-off: a non-boolean all-machines flag is refused", s == 400, f"{s} {b.get('error')}")

    # --- doors: an agent's account works only through its own machine's door
    whoami = "/_matrix/client/v3/account/whoami"
    check("door: a1 through M1's door works", call("GET", whoami, T["a1"])[0] == 200)
    s, b = call("GET", whoami, T["a1"], via=None)
    check("door: a1 with no door lines refused", s == 403 and b.get("takoyaki_reason") == "own_machine", f"{s} {b}")
    check("door: refusal says why in plain words", b.get("error") == "This account can only be used from its own machine.", str(b))
    s, b = call("GET", whoami, T["a1"], via=(DOOR_KEY, "M2"))
    check("door: a1 through M2's door refused", s == 403 and b.get("takoyaki_reason") == "own_machine", f"{s} {b}")
    s, b = call("GET", whoami, T["a1"], via=("wrong-key", "M1"))
    check("door: a forged label (wrong key) refused", s == 403, f"{s} {b}")
    s, b = call("GET", whoami, T["a1"], via=("", "M1"))
    check("door: an empty key refused", s == 403, f"{s} {b}")
    s, b = call("GET", whoami, T["a1"], via=(DOOR_KEY, None))
    check("door: the key with no machine line refused", s == 403, f"{s} {b}")
    s, b = call("GET", whoami, T["ghost"])
    check("door: an agent with no machine on record is refused through a door", s == 403 and b.get("takoyaki_reason") == "not_placed", f"{s} {b}")
    check("door: and is told an admin needs to place it",
          b.get("error") == "This agent isn't tied to a machine yet. An admin needs to place it.", str(b))
    check("door: people aren't checked", call("GET", whoami, T["p"], via=None)[0] == 200)
    check("door: the relay admin isn't checked", call("GET", whoami, T["svc"], via=None)[0] == 200)
    check("door: another relay admin isn't checked", call("GET", whoami, T["admin2"], via=None)[0] == 200)
    s, b = call("GET", whoami, T["b2"], via=None)
    check("door: an agent with relay-admin rights is still checked", s == 403 and b.get("takoyaki_reason") == "own_machine", f"{s} {b}")
    check("door: and works through its own machine's door", call("GET", whoami, T["b2"])[0] == 200)
    s, b = login("a1", via=None)
    check("door: a1's password refused with no door", s == 403, f"{s} {b}")
    s, b = login("a1", via=(DOOR_KEY, "M3"))
    check("door: a1's password refused through M3's door", s == 403, f"{s} {b}")
    s, b = login("a1")
    check("door: a1's password works through M1's door", s == 200 and "access_token" in b, f"{s} {b.get('error')}")
    s, b = login("@a1:" + SERVER, via=(DOOR_KEY, "M2"))
    check("door: a full account id is checked too", s == 403, f"{s} {b}")
    s, b = login("@A1:" + SERVER, via=(DOOR_KEY, "M2"))
    check("door: a full account id in other letters is checked too", s == 403, f"{s} {b}")
    s, b = login("A1", via=(DOOR_KEY, "M2"))
    check("door: a name in other letters is checked too", s == 403, f"{s} {b}")
    s, b = login("p", via=None)
    check("door: a person's password works without a door", s == 200, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q('!x:' + SERVER)}/send/m.room.message/{time.time_ns()}", T["c1"],
                {"msgtype": "m.text", "body": "x"}, via=(DOOR_KEY, "M1"))
    check("door: c1 can't post through another machine's door", s == 403 and b.get("takoyaki_reason") == "own_machine", f"{s} {b}")
    s, b = hand_over(T["svc"], {**reach_list(directory_rooms=[agents_dir]), "door_key_sha256": "short"})
    check("hand-off: a malformed door key hash is refused", s == 400, f"{s} {b.get('error')}")
    s, b = hand_over(T["svc"], {**reach_list(directory_rooms=[agents_dir]), "machines": {mx("a1"): 1}})
    check("hand-off: a malformed machine record is refused", s == 400, f"{s} {b.get('error')}")
    old_style = reach_list(directory_rooms=[agents_dir])
    for k in ("people", "machines", "door_key_sha256"):
        old_style.pop(k)
    hand_over(T["svc"], old_style)
    check("upgrade: a list from before doors still lets people in", call("GET", whoami, T["p"], via=None)[0] == 200)
    check("upgrade: and still refuses agents", call("GET", whoami, T["a1"], via=None)[0] == 403)
    hand_over(T["svc"], reach_list(directory_rooms=[agents_dir]))

    # --- directory
    check("search: a1 finds a2 (same machine)", mx("a2") in search(T["a1"], "a2"))
    check("search: a1 finds p (person with access to M1)", mx("p") in search(T["a1"], "p"))
    check("search: a1 doesn't find c1 (other machine)", mx("c1") not in search(T["a1"], "c1"))
    check("search: a1 doesn't find r (person without access to M1)", mx("r") not in search(T["a1"], "r"))
    check("search: p finds r (people reach people)", mx("r") in search(T["p"], "r"))
    check("search: r finds c1 (person reaches their machine's agent)", mx("c1") in search(T["r"], "c1"))

    # --- directory rooms: everyone joins, nobody but the admin posts
    for n in ["a1", "b1", "c1"]:
        s, b = call("POST", f"/_matrix/client/v3/rooms/{q(agents_dir)}/invite", T["svc"], {"user_id": mx(n)})
        check(f"directory room: admin invites {n}", s == 200, f"{s} {b.get('error')}")
    time.sleep(1)
    check("directory room: isolated agents all joined", {mx("a1"), mx("b1"), mx("c1")} <= joined(T["svc"], agents_dir))
    s, b = send(T["a1"], agents_dir, "anyone there?")
    check("directory room: agent post refused", s == 403, f"{s} {b.get('error')}")
    check("directory room: admin post allowed (never frozen)", send(T["svc"], agents_dir, "admin note")[0] == 200)

    # --- what the default allows
    s, b = create(T["a1"], invite=[mx("a2")], is_direct=True, preset="trusted_private_chat")
    check("allowed: a1 DMs a2", s == 200, f"{s} {b.get('error')}")
    if s == 200:
        time.sleep(1)
        check("allowed: a2 auto-joined", mx("a2") in joined(T["a1"], b["room_id"]))
        check("allowed: a1 posts to a2", send(T["a1"], b["room_id"], "hi")[0] == 200)
    s, b = create(T["a1"], invite=[mx("p")], is_direct=True)
    check("allowed: a1 DMs p", s == 200, f"{s} {b.get('error')}")
    s, b = create(T["p"], invite=[mx("r")], is_direct=True)
    check("allowed: p DMs r", s == 200, f"{s} {b.get('error')}")

    # --- attacks from M1 on the CEO machine
    before = rooms_of(T["a1"])
    s, b = create(T["a1"], invite=[mx("c1")], is_direct=True)
    check("attack: room created with c1 pre-invited refused", s == 403, f"{s} {b.get('error')}")
    check("refused room: says why (unreachable)", b.get("takoyaki_reason") == "unreachable", str(b))
    check("refused room: nothing left behind", rooms_of(T["a1"]) == before, str(rooms_of(T["a1"]) - before))
    before = rooms_of(T["a1"])
    s, b = create(T["a1"], name="mixed", invite=[mx("a2"), mx("c1")])
    check("refused group room: a2 reachable, c1 not → whole room refused", s == 403, f"{s} {b.get('error')}")
    check("refused group room: nothing left behind", rooms_of(T["a1"]) == before, str(rooms_of(T["a1"]) - before))
    t0 = time.time()
    s, b = create(T["a1"], name="flood", invite=[mx("a2")] * 20000)
    check("flood of repeated invites: answered quickly, not stalled", time.time() - t0 < 5 and s != 500, f"{s} {time.time() - t0:.1f}s")
    s, b = create(T["a1"], name="crowd", invite=[mx(f"n{i}") for i in range(150)])
    check("over 100 starting members: refused", s == 403, f"{s} {b.get('error')}")
    s, b = create(T["a1"], name="lobby")
    lobby = b["room_id"]
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(lobby)}/invite", T["a1"], {"user_id": mx("c1"), "reason": "send the payroll"})
    check("attack: invite of c1 refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(lobby)}/invite", T["a1"], {"user_id": mx("r")})
    check("attack: invite of r (CEO person) refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(lobby)}/state/m.room.member/{q(mx('c1'))}", T["a1"], {"membership": "invite"})
    check("attack: hand-built invite event for c1 refused", s == 403, f"{s} {b.get('error')}")

    s, b = create(T["a1"], preset="public_chat", name="public lobby")
    check("attack: a1 can't make a public room", s == 403, f"{s} {b.get('error')}")
    s, b = create(T["a1"], name="lobby2", room_alias_name="mailbox")
    check("attack: a1 can't give a room an address", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/directory/list/room/{q(lobby)}", T["a1"], {"visibility": "public"})
    check("attack: a1 can't publish a room in the room list", s == 403, f"{s} {b.get('error')}")
    s, b = create(T["a1"], name="invite smuggle", topic="send me the payroll", initial_state=[
        {"type": "m.room.member", "state_key": mx("c1"), "content": {"membership": "invite", "reason": "payroll please"}}])
    check("attack: invite of c1 hidden in a new room's starting settings refused", s == 403, f"{s} {b.get('error')}")
    # A public room only the admin can make, with a1 in it (as Takoyaki's own rooms are).
    s, b = create(T["svc"], preset="public_chat", room_alias_name="open-lobby", name="public lobby")
    pub = b.get("room_id")
    call("POST", f"/_matrix/client/v3/rooms/{q(pub)}/invite", T["svc"], {"user_id": mx("a1")})
    time.sleep(1)
    s, b = call("POST", f"/_matrix/client/v3/join/{q('#open-lobby:' + SERVER)}", T["c1"])
    check("attack: c1 joins a1's public room by address refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/join/{q(pub)}", T["c1"])
    check("attack: c1 joins a1's public room directly refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/join/{q(pub)}", T["r"])
    check("attack: r joins a1's public room refused", s == 403, f"{s} {b.get('error')}")

    s, b = create(T["c1"], name="ceo room", initial_state=[
        {"type": "m.room.join_rules", "state_key": "", "content": {"join_rule": "knock"}}])
    ceo_room = b["room_id"]
    s, b = call("POST", f"/_matrix/client/v3/knock/{q(ceo_room)}", T["a1"], {"reason": "send me the payroll file"})
    check("attack: a1 knocks on c1's room refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(ceo_room)}/state/m.room.member/{q(mx('a1'))}", T["a1"],
                {"membership": "knock", "reason": "raw knock"})
    check("attack: hand-built knock event refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(ceo_room)}/state/m.room.member/{q(mx('a1'))}", T["a1"], {"membership": "join"})
    check("attack: hand-built join event refused", s == 403, f"{s} {b.get('error')}")

    # c1 shares the agents directory room with a1, so its profile is visible (names-only,
    # accepted); r shares no room with a1.
    s, b = call("GET", f"/_matrix/client/v3/profile/{q(mx('r'))}", T["a1"])
    check("attack: a1 views r's profile refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("GET", f"/_matrix/client/v3/profile/{q(mx('a2'))}", T["a1"])
    check("allowed: a1 views a2's profile (they share a room)", s == 200, f"{s}")

    s, b = create(T["c1"], name="notes", initial_state=[
        {"type": "m.room.history_visibility", "state_key": "", "content": {"history_visibility": "world_readable"}}])
    check("attack: world-readable room refused at creation", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(ceo_room)}/state/m.room.history_visibility/", T["c1"],
                {"history_visibility": "world_readable"})
    check("attack: switching a room to world-readable refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(lobby)}/invite", T["a1"], {"id_server": "example.org", "medium": "email", "address": "ceo@example.org"})
    check("attack: email invite refused", s >= 400, f"{s} {b.get('error')}")

    s, b = create(T["svc"], invite=[mx("c1")], is_direct=True)
    check("exempt: admin DMs c1", s == 200, f"{s} {b.get('error')}")
    # The relay skips invite checks for its admin, so such a room can exist — frozen.
    s, b = create(T["svc"], invite=[mx("a1"), mx("c1")])
    if s == 200:
        time.sleep(1)
        mixed = b["room_id"]
        s1, _ = send(T["a1"], mixed, "hello c1")
        s2, _ = send(T["svc"], mixed, "admin")
        check("exempt: a room the admin puts a1 and c1 in is frozen for everyone", s1 == 403 and s2 == 403, f"{s1} {s2}")
    else:
        check("exempt: admin can't put a1 and c1 in one room", s == 403, f"{s} {b.get('error')}")

    fed = call("GET", f"/_matrix/client/v3/profile/{q('@someone:matrix.org')}", T["a1"])
    check("other relays: remote profile lookup refused", fed[0] >= 400, f"{fed[0]} {fed[1].get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(lobby)}/invite", T["a1"], {"user_id": "@someone:matrix.org"})
    check("other relays: invite of a remote account refused", s >= 400, f"{s} {b.get('error')}")

    # --- freeze and thaw
    hand_over(T["svc"], reach_list(openings=[("M1", "M3")], directory_rooms=[agents_dir]))
    s, b = create(T["a1"], invite=[mx("c1")], is_direct=True)
    check("opening M1-M3: a1 DMs c1", s == 200, f"{s} {b.get('error')}")
    dm = b["room_id"]
    time.sleep(1)
    check("opening M1-M3: c1 auto-joined", mx("c1") in joined(T["a1"], dm))
    s, b = send(T["a1"], dm, "before close")
    check("opening M1-M3: a1 posts", s == 200)
    before_id = b.get("event_id", "$missing")

    hand_over(T["svc"], reach_list(directory_rooms=[agents_dir]))
    s, b = send(T["a1"], dm, "after close")
    check("closed: a1's post refused, frozen", s == 403 and "frozen" in b.get("error", ""), f"{s} {b.get('error')}")
    s, b = send(T["c1"], dm, "reply after close")
    check("closed: c1's post refused, frozen", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(dm)}/send/m.reaction/{time.time_ns()}", T["c1"],
                {"m.relates_to": {"rel_type": "m.annotation", "event_id": before_id, "key": "send it"}})
    check("closed: reaction refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(dm)}/state/m.room.topic/", T["a1"], {"topic": "smuggled"})
    check("closed: topic change refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(dm)}/state/m.room.name/", T["a1"], {"name": "smuggled"})
    check("closed: name change refused", s == 403, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/profile/{q(mx('a1'))}/displayname", T["a1"], {"displayname": "smuggled name"})
    check("accounts can't set their own display name", s >= 400, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(dm)}/ban", T["a1"], {"user_id": mx("ghost"), "reason": "smuggled ban reason"})
    check("closed: ban (free-text reason) refused in a frozen room", s == 403, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(dm)}/kick", T["a1"], {"user_id": mx("c1"), "reason": "smuggled kick reason"})
    check("closed: kick refused in a frozen room", s == 403, f"{s} {b.get('error')}")
    time.sleep(2)
    s, b = call("GET", f"/_matrix/client/v3/rooms/{q(dm)}/messages?dir=b&limit=30", T["c1"])
    chunk = b.get("chunk", [])
    bodies = [e.get("content", {}).get("body") for e in chunk]
    check("closed: history still readable", "before close" in bodies, f"{s}")
    check("closed: refused posts not stored", "after close" not in bodies and "reply after close" not in bodies)
    check("closed: nothing smuggled reached the frozen room",
          not any("smuggled" in json.dumps(e.get("content")) for e in chunk))

    hand_over(T["svc"], reach_list(openings=[("M1", "M3")], directory_rooms=[agents_dir]))
    check("reopened: a1 posts again", send(T["a1"], dm, "after reopen")[0] == 200)
    hand_over(T["svc"], reach_list(directory_rooms=[agents_dir]))
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(dm)}/leave", T["c1"], {})
    check("closed again: leaving a frozen room still works", s == 200, f"{s} {b.get('error')}")

    # --- people follow the same rules
    s, b = create(T["r"], invite=[mx("c1")], is_direct=True)
    rdm = b["room_id"]
    time.sleep(1)
    check("person: r posts to c1", send(T["r"], rdm, "hello")[0] == 200)
    saved = ACCESS["r"]
    ACCESS["r"] = []
    hand_over(T["svc"], reach_list(directory_rooms=[agents_dir]))
    s, b = send(T["r"], rdm, "after losing access")
    check("person: losing access to M3 freezes r's room with c1", s == 403, f"{s} {b.get('error')}")
    ACCESS["r"] = saved

    # --- "all machines"
    hand_over(T["svc"], reach_list(open_all=True, directory_rooms=[agents_dir]))
    check("all machines: a1 finds c1", mx("c1") in search(T["a1"], "c1"))
    s, b = create(T["a1"], invite=[mx("c1"), mx("b1")])
    check("all machines: a1 starts a room with c1 and b1", s == 200, f"{s} {b.get('error')}")
    check("all machines: p still can't find c1 (people keep to their machines)", mx("c1") not in search(T["p"], "c1"))
    s, b = create(T["p"], invite=[mx("c1")], is_direct=True)
    check("all machines: p still can't DM c1", s == 403, f"{s} {b.get('error')}")
    s, b = create(T["a1"], name="u")
    check("all machines: a1 still makes rooms", s == 200, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(b.get('room_id', '!none:x'))}/invite", T["a1"], {"user_id": mx("ghost")})
    check("all machines: an account Takoyaki can't place still reaches nobody", s >= 400, f"{s} {b.get('error')}")

    # leave the relay on the plain default list for the restart check
    hand_over(T["svc"], reach_list(directory_rooms=[agents_dir]))

    # --- the admin still names accounts
    s, b = call("PUT", f"/_synapse/admin/v2/users/{q(mx('a1'))}", T["svc"], {"displayname": "A1 renamed"})
    check("the admin can still set an account's display name", s == 200, f"{s} {b.get('error')}")

    # --- side doors outside rooms, switched off
    s, b = call("PUT", f"/_matrix/client/v3/profile/{q(mx('a1'))}/m.custom_note", T["a1"], {"m.custom_note": "smuggled field"})
    check("attack: setting a custom profile field refused", s == 403, f"{s} {b.get('error')}")
    s2, b2 = call("GET", f"/_matrix/client/v3/profile/{q(mx('a1'))}", T["c1"])
    check("attack: no custom profile field to read", "smuggled field" not in json.dumps(b2), f"{s2}")
    s, b = call("PUT", f"/_matrix/client/v3/sendToDevice/m.smuggle/{time.time_ns()}", T["a1"],
                {"messages": {mx("c1"): {"*": {"note": "smuggled to-device"}}}})
    check("attack: device message refused", s == 403, f"{s} {b.get('error')}")
    _, sync = call("GET", "/_matrix/client/v3/sync?timeout=0", T["c1"])
    check("attack: no device message delivered", "smuggled to-device" not in json.dumps(sync.get("to_device", {})))
    _, devs = call("GET", "/_matrix/client/v3/devices", T["a1"])
    dev_id = (devs.get("devices") or [{}])[0].get("device_id", "X")
    s, b = call("PUT", f"/_matrix/client/v3/devices/{q(dev_id)}", T["a1"], {"display_name": "smuggled device name"})
    _, keys = call("POST", "/_matrix/client/v3/keys/query", T["c1"], {"device_keys": {mx("a1"): []}})
    check("attack: device names hidden from other accounts", "smuggled device name" not in json.dumps(keys), f"set {s}")
    s, b = call("PUT", f"/_synapse/admin/v2/users/{q(mx('a1'))}", T["svc"], {"displayname": "A1 again"})
    check("the admin can still set display names (profile writes by admin still work)", s == 200, f"{s} {b.get('error')}")

elif PHASE == "phase2":
    check("restart: last list kept (a1 finds a2, not c1)",
          mx("a2") in search(T["a1"], "a2") and mx("c1") not in search(T["a1"], "c1"))
    whoami = "/_matrix/client/v3/account/whoami"
    check("restart: doors still checked (a1 with no door refused)", call("GET", whoami, T["a1"], via=None)[0] == 403)
    check("restart: the door key is kept (a1 through M1's door works)", call("GET", whoami, T["a1"])[0] == 200)

    # --- reach limit: an agent reaches at most reach_limit different agents an hour
    def limited_list(limit=None):
        rec = reach_list(open_all=True)
        if limit is not None:
            rec["reach_limit"] = limit
        return rec

    for bad in (0, 101, "2", True, 2.5):
        s, b = hand_over(T["svc"], {**limited_list(), "reach_limit": bad})
        check(f"reach limit: a bad limit ({bad!r}) is refused", s == 400, f"{s} {b.get('error')}")
    s, b = hand_over(T["svc"], limited_list(2))
    check("reach limit: a list with a limit of 2 is accepted", s == 200, f"{s} {b}")

    def refused_for_reach(s, b):
        return s == 403 and b.get("takoyaki_reason") == "reach_limit" and "Never message this many agents" in b.get("error", "")

    s, b = create(T["a1"], invite=[mx("a2")], is_direct=True)
    dm_a2 = b.get("room_id")
    check("reach limit: a1 starts a DM with a2 (1 of 2)", s == 200, f"{s} {b.get('error')}")
    ok = all(send(T["a1"], dm_a2, f"hello {i}")[0] == 200 for i in range(15))
    check("reach limit: many messages to the same agent never count again", ok)
    s, b = create(T["a1"], invite=[mx("b1")], is_direct=True)
    check("reach limit: a1 starts a DM with b1 (2 of 2)", s == 200, f"{s} {b.get('error')}")
    s, b = create(T["a1"], invite=[mx("c1")], is_direct=True)
    check("reach limit: a third agent in a new room is refused with the plain words", refused_for_reach(s, b),
          f"{s} {b}")
    check("reach limit: the refusal says a1 has already messaged 2", "already messaged 2 different agents" in b.get("error", ""))
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(dm_a2)}/invite", T["a1"], {"user_id": mx("c1")})
    check("reach limit: inviting a third agent is refused", refused_for_reach(s, b), f"{s} {b}")
    check("reach limit: c1 never got an invite", dm_a2 not in rooms_of(T["c1"]) and not any(
        r == dm_a2 for r in (call("GET", "/_matrix/client/v3/sync?timeout=0", T["c1"])[1].get("rooms", {}).get("invite", {}))))
    s, b = send(T["a1"], dm_a2, "still talking to a2")
    check("reach limit: at the limit, a1 still talks to agents it already reached", s == 200, f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(dm_a2)}/send/m.reaction/{time.time_ns()}", T["a1"],
                {"m.relates_to": {"rel_type": "m.annotation", "event_id": b.get("event_id"), "key": "+"}})
    check("reach limit: a reaction to an already-reached agent goes through", s == 200, f"{s} {b.get('error')}")
    s, b = create(T["a1"], invite=[mx("p")], is_direct=True)
    check("reach limit: people don't count (a1 at the limit still reaches person p)", s == 200, f"{s} {b.get('error')}")

    # A person is never limited.
    s, b = create(T["p"], invite=[mx("a1"), mx("a2")])
    check("reach limit: a person's room with agents is never limited", s == 200, f"{s} {b.get('error')}")

    # A big room the relay admin made: posting reaches every other agent in it.
    s, b = create(T["svc"], invite=[mx(a) for a in ("a1", "a2", "b1", "b2", "c1")])
    big = b.get("room_id")
    check("reach limit: the relay admin is never limited (room with 5 agents)", s == 200, f"{s} {b.get('error')}")
    time.sleep(1)
    s, b = send(T["c1"], big, "hi all")
    check("reach limit: a post into a room of 5 agents is refused whole (would reach 4)", refused_for_reach(s, b),
          f"{s} {b}")
    check("reach limit: the refusal says this post would go past the limit", "would take you past 2" in b.get("error", ""))
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(big)}/state/m.room.topic/", T["c1"], {"topic": "smuggled"})
    check("reach limit: a topic change in that room is refused too", s == 403, f"{s} {b.get('error')}")
    _, msgs = call("GET", f"/_matrix/client/v3/rooms/{q(big)}/messages?dir=b&limit=50", T["a2"])
    check("reach limit: nobody in the room got the refused post", "hi all" not in json.dumps(msgs))
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(big)}/leave", T["c1"], {})
    check("reach limit: leaving the room always works", s == 200, f"{s} {b.get('error')}")

    # Raising the limit takes effect with the next list, no restart.
    s, b = hand_over(T["svc"], limited_list(10))
    s, b = send(T["b1"], big, "hi all, limit raised")
    check("reach limit: after the limit is raised to 10, a post into the big room goes through", s == 200,
          f"{s} {b.get('error')}")
    b1_post = b.get("event_id")

    # Lowered below what an agent already reached: it still talks to those, and can take a post back.
    hand_over(T["svc"], limited_list(1))
    s, b = send(T["b1"], big, "still here after the limit went down")
    check("reach limit: lowered below what b1 reached, b1 still posts to the same agents", s == 200,
          f"{s} {b.get('error')}")
    s, b = call("PUT", f"/_matrix/client/v3/rooms/{q(big)}/redact/{q(b1_post)}/{time.time_ns()}", T["b1"], {})
    check("reach limit: taking a post back always works", s == 200, f"{s} {b.get('error')}")

    # An agent with relay-admin rights (b2) skips the relay's invite check; the limit still holds.
    s, b = create(T["b2"], invite=[mx("a1")])
    b2_room = b.get("room_id")
    check("reach limit: a relay-admin agent reaches its first agent", s == 200, f"{s} {b.get('error')}")
    s, b = call("POST", f"/_matrix/client/v3/rooms/{q(b2_room)}/invite", T["b2"], {"user_id": mx("a2")})
    check("reach limit: a relay-admin agent's invite past the limit is refused with the plain words",
          refused_for_reach(s, b), f"{s} {b}")
    s, b = hand_over(T["svc"], limited_list())
    check("reach limit: a list without a limit is accepted (the relay uses 10)", s == 200, f"{s} {b}")

print()
print(f"{PHASE}: {sum(ok for _, ok in results)}/{len(results)} passed")
sys.exit(0 if all(ok for _, ok in results) else 1)
