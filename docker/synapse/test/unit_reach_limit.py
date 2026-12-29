"""Unit test of the relay add-on's reach limit with a fake clock: what the attack test against a
real relay can't wait for (an hour running out, a hold lapsing), plus the default limit and a
lowered one. Runs without the relay: its modules are stubbed.
    python3 -I docker/synapse/test/unit_reach_limit.py
"""
import os
import sys
import types


def _stub(name, **attrs):
    mod = types.ModuleType(name)
    mod.__dict__.update(attrs)
    sys.modules[name] = mod


class _Err(Exception):
    def __init__(self, *a, **k):
        super().__init__(*a)


_stub("synapse")
_stub("synapse.api")
_stub("synapse.api.errors", AuthError=_Err, SynapseError=_Err,
      Codes=types.SimpleNamespace(FORBIDDEN="M_FORBIDDEN", BAD_JSON="M_BAD_JSON"))
_stub("synapse.http")
_stub("synapse.http.server", DirectServeJsonResource=object)
_stub("synapse.http.servlet", parse_json_object_from_request=None)
_stub("synapse.module_api", NOT_SPAM="NOT_SPAM", ModuleApi=object)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import takoyaki_reach as tr  # noqa: E402

S = "relay.test"
results = []


def check(name, cond, detail=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + (f"  [{detail}]" if detail else ""))


def mx(x):
    return f"@{x}:{S}"


AGENTS = [mx(f"g{i}") for i in range(20)]
SENDER, OTHER = AGENTS[0], AGENTS[1]


def addon(limit=None):
    a = object.__new__(tr.TakoyakiReach)
    a.server = S
    a.version = None
    a.state_path = "/nonexistent/never-written"
    a.reached = {}
    a._last_sweep = 0.0
    t = [1000.0]
    a.clock = lambda: t[0]
    rec = {"version": 1, "agents": AGENTS, "exempt": [mx("svc")], "people": [mx("p")]}
    if limit is not None:
        rec["reach_limit"] = limit
    a.apply(rec, persist=False)
    return a, t


def reach(a, targets, room="!r:x", confirm=True, sender=SENDER):
    refusal = a._over_reach_limit(sender, targets, room)
    if refusal is None and confirm:
        a._confirm_reach(sender, room)
    return refusal


a, t = addon()
check("default limit is 10 for a list without one", a.reach_limit == 10)
ok = all(reach(a, [g], room=f"!{i}:x") is None for i, g in enumerate(AGENTS[1:11]))
check("default: 10 different agents go through", ok)
r = reach(a, [AGENTS[11]])
check("default: the 11th is refused", r is not None and r[1]["takoyaki_reason"] == "reach_limit", r)
check("default: refusal says already messaged 10", r and "already messaged 10 different agents" in r[1]["error"])

a, t = addon(3)
for g in AGENTS[1:4]:
    reach(a, [g])
check("again with the same agents never counts again", reach(a, AGENTS[1:4]) is None)
a.reach_limit = 2
check("after the limit is lowered, already-reached agents still go through", reach(a, [AGENTS[1]]) is None)
r = reach(a, [AGENTS[5]])
check("after the limit is lowered, a new agent is refused", r is not None)
t[0] += 3601
check("an hour after the last reach, the count is free again", reach(a, [AGENTS[5]]) is None)

a, t = addon(2)
r = reach(a, AGENTS[1:5])
check("a room past what's left: refused whole, nothing held", r is not None and a.reached.get(SENDER) == {})
check("  and says it would take the agent past the limit", r and "would take you past 2" in r[1]["error"])

a, t = addon(2)
check("two holds racing each other both count (1)", reach(a, [AGENTS[1]], room="!a:x", confirm=False) is None)
check("two holds racing each other both count (2)", reach(a, [AGENTS[2]], room="!b:x", confirm=False) is None)
check("two holds racing each other both count (3rd refused)", reach(a, [AGENTS[3]], confirm=False) is not None)
a._confirm_reach(SENDER, "!a:x")
t[0] += 61
check("a hold whose post never went out lapses after a minute", reach(a, [AGENTS[3]]) is None)
check("  while the one that went out is kept", reach(a, [AGENTS[4]]) is not None)

a, t = addon(2)
check("a new room's invites held before the room exists",
      a._over_reach_limit(SENDER, [SENDER, AGENTS[1], AGENTS[2]], None) is None)
for g in AGENTS[1:3]:
    a._over_reach_limit(SENDER, [g], "!new:x")
a._confirm_reach(SENDER, "!new:x")
t[0] += 61
check("  are kept once its invites go out", reach(a, [AGENTS[3]]) is not None)

a, t = addon(1)
check("people are never counted", reach(a, [mx("p"), AGENTS[1]]) is None and reach(a, [mx("p")]) is None)
check("people are never limited", all(reach(a, [g], sender=mx("p")) is None for g in AGENTS[1:6]))
check("the relay admin is never limited", all(reach(a, [g], sender=mx("svc")) is None for g in AGENTS[1:6]))

a, t = addon()
for limit in (0, 101, "5", True):
    try:
        a.apply({"version": 99, "agents": AGENTS, "reach_limit": limit}, persist=False)
        bad = False
    except (TypeError, ValueError):
        bad = True
    check(f"a list with limit {limit!r} is refused", bad and a.reach_limit == 10)

print(f"\nunit: {sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
