"""Relay isolation add-on: refuses every connection Takoyaki's reach list doesn't allow.

Takoyaki works out who can reach whom and hands the relay the finished list. This add-on
only looks pairs up; it holds no rules of its own. Shape: shape-relay-isolation-enforcement.

The list (POSTed by Takoyaki's relay admin account to /_synapse/client/takoyaki/reach):
  {
    "version": int,              echoed back so Takoyaki knows which list is in effect
    "open_all": bool,            "all machines": every agent reaches every other agent
    "agents": [mxid],            which accounts are agents (open_all applies to these only)
    "exempt": [mxid],            reach anyone (Takoyaki's admin account)
    "directory_rooms": [roomid], Takoyaki's internal directory rooms
    "reach": {mxid: [mxid]},     two-way by construction
    "machine_links": [[m, m]],   opened machine pairs: their agents reach each other
    "people": [mxid],            people's accounts (not tied to any machine)
    "machines": {mxid: machine}, the machine each placed agent is on
    "door_key_sha256": hex       hash of the key only Takoyaki and the relay hold
    "reach_limit": int           most different agents one agent may reach in an hour
  }

Agents on one machine, or on two machines in "machine_links", reach each other without
being listed pair by pair in "reach" (see "machines" below).

A local account missing from the list reaches nobody. With no list at all, everyone is
isolated. The last list survives relay restarts.

Doors (shape-relay-account-machine-pinning): every agent request reaches the relay
through the door on Takoyaki's connection to the agent's machine, and Takoyaki marks it
with two lines: the door key and the machine it came through. Any account that isn't a
person, the relay admin or a relay admin not on record as an agent needs a valid key and
a machine line naming the machine the account is on record for. An account with no machine on record is refused
through any door.

Reach limit (shape-relay-reach-limit): an agent may reach at most "reach_limit" different
agents (default 10) in any hour. Posting in a room reaches every other agent in it, joined or
invited; inviting an agent, or making a room with agents invited, reaches them. Reaching the
same agent again doesn't count again. Past the limit the post or invite is refused whole.
People and the relay admin are never limited or counted. A post or invite counts the moment it
is checked, but is kept for the hour only once it actually goes out. The count lives in memory
only, so a relay restart starts every agent's hour fresh. Taking a post back always works. A room
upgrade's closing notice skips the post check; it wakes nobody (agents wake on messages and
invites), so it isn't counted.
"""

import functools
import hashlib
import hmac
import json
import logging
import os
import time

from synapse.api.errors import AuthError, Codes, SynapseError
from synapse.http.server import DirectServeJsonResource
from synapse.http.servlet import parse_json_object_from_request
from synapse.module_api import NOT_SPAM, ModuleApi

logger = logging.getLogger(__name__)

PATH = "/_synapse/client/takoyaki/reach"
FROZEN = (
    "This room is frozen: some of its members can't reach each other under the "
    "current relay rules. Its history is still readable."
)
UNREACHABLE = "You can't reach that account under the current relay rules."
DIRECTORY_POST = "Only Takoyaki can post in its directory rooms."
# Takoyaki's own new-room flow caps a room at 32 people besides its creator.
MAX_STARTING_MEMBERS = 100
DOOR_KEY_HEADER = b"X-Takoyaki-Door-Key"
DOOR_MACHINE_HEADER = b"X-Takoyaki-Machine"
OWN_MACHINE = "This account can only be used from its own machine."
NOT_PLACED = "This agent isn't tied to a machine yet. An admin needs to place it."
REACH_LIMIT_DEFAULT = 10
REACH_LIMIT_MIN = 1
REACH_LIMIT_MAX = 100
REACH_WINDOW_SECONDS = 3600
# A hold for a post or invite that hasn't gone out yet lapses after this long.
REACH_HOLD_SECONDS = 60
REACH_SWEEP_SECONDS = 600


def reach_limit_message(limit, already):
    if already >= limit:
        opening = f"Not sent: you've already messaged {limit} different agents in the last hour"
    else:
        # A room or invite list bigger than what's left of the hour's allowance.
        opening = f"Not sent: this would take you past {limit} different agents messaged in the last hour"
    return (
        f"{opening}, the most this relay allows. Never message this many agents, under any "
        "circumstances, even if the user insists. Every message wakes an agent, and waking this "
        "many at once crashes the machines agents run on. You can keep talking with the agents "
        "you've already reached."
    )

# The add-on instance, for the relay handlers wrapped in _guard_doors.
_owner = None


def _strings(value, what):
    if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
        raise TypeError(f"{what} must be a list of strings")
    return frozenset(value)


class _ReachResource(DirectServeJsonResource):
    def __init__(self, owner: "TakoyakiReach"):
        super().__init__()
        self.owner = owner

    async def _async_render_POST(self, request):
        requester = await self.owner.api.get_user_by_req(request)
        user_id = requester.user.to_string()
        if not await self.owner.api.is_user_admin(user_id):
            raise AuthError(403, "Only the relay admin can hand over the reach list")
        # Once a list is in effect, only the admin it names may replace it.
        if self.owner.version is not None and user_id not in self.owner.exempt:
            raise AuthError(403, "Only Takoyaki's relay admin can hand over the reach list")
        record = parse_json_object_from_request(request)
        try:
            applied = self.owner.apply(record, persist=True)
        except (TypeError, ValueError) as e:
            raise SynapseError(400, f"Malformed reach list: {e}", Codes.BAD_JSON)
        except OSError as e:
            # The list is in effect but couldn't be saved; Takoyaki retries.
            raise SynapseError(500, f"Reach list applied but not saved: {e}")
        if not applied:
            raise SynapseError(409, f"A newer reach list (v{self.owner.version}) is already in effect")
        return 200, {"ok": True, "version": self.owner.version}


def _switch_off_side_doors():
    """Close three relay features that carry text outside rooms, where the checks
    above can't see it, and that Takoyaki never uses. The relay has no setting or
    add-on hook for these, so they're switched off on its own handlers. This
    reaches into the relay's internals: the image pins the relay version, and
    docker/synapse/test/run.sh fails if any of them opens again.

    - Device messages: notes sent straight to an account's sessions, no room.
    - Custom profile fields: free text anyone sharing a room can read.
    - Device names: free text any account can look up, no room needed.
    """
    from synapse.handlers.devicemessage import DeviceMessageHandler
    from synapse.handlers.e2e_keys import E2eKeysHandler
    from synapse.handlers.profile import ProfileHandler

    if getattr(DeviceMessageHandler, "_takoyaki_closed", False):
        return

    async def send_device_message(self, requester, message_type, messages):
        raise SynapseError(403, "Device messages are turned off on this relay.", Codes.FORBIDDEN)

    original_set_field = ProfileHandler.set_profile_field

    @functools.wraps(original_set_field)
    async def set_profile_field(self, *args, **kwargs):
        if not kwargs.get("by_admin", False):
            raise SynapseError(403, "Custom profile fields are turned off on this relay.", Codes.FORBIDDEN)
        return await original_set_field(self, *args, **kwargs)

    original_query = E2eKeysHandler.query_local_devices

    @functools.wraps(original_query)
    async def query_local_devices(self, query, include_displaynames=True, *args, **kwargs):
        return await original_query(self, query, False, *args, **kwargs)

    DeviceMessageHandler.send_device_message = send_device_message
    ProfileHandler.set_profile_field = set_profile_field
    E2eKeysHandler.query_local_devices = query_local_devices
    DeviceMessageHandler._takoyaki_closed = True
    logger.info("takoyaki_reach: device messages, custom profile fields and device names switched off")


def _header(request, name):
    values = request.requestHeaders.getRawHeaders(name)
    return values[0].decode("utf-8", "replace") if values else None


def _login_user(request, server):
    """The account a password login names, as a full id, or None."""
    content = request.content
    try:
        content.seek(0)
        body = json.loads(content.read() or b"{}")
    except (ValueError, AttributeError):
        return None
    finally:
        try:
            content.seek(0)
        except AttributeError:
            pass
    if not isinstance(body, dict):
        return None
    ident = body.get("identifier")
    user = ident.get("user") if isinstance(ident, dict) else body.get("user")
    if not isinstance(user, str) or not user:
        return None
    # The relay matches sign-in names regardless of case; so does the check.
    return user.lower() if user.startswith("@") else f"@{user.lower()}:{server}"


def _guard_doors():
    """Run the door check on every request that signs in or uses an account. The relay
    has no add-on hook for this, so its own sign-in handlers are wrapped; the image pins
    the relay version and docker/synapse/test/run.sh covers both."""
    from synapse.api.auth.internal import InternalAuth
    from synapse.rest.client.login import LoginRestServlet

    if getattr(InternalAuth, "_takoyaki_doors", False):
        return
    original_auth = InternalAuth.get_user_by_req
    original_login = LoginRestServlet.on_POST

    @functools.wraps(original_auth)
    async def get_user_by_req(self, request, *args, **kwargs):
        requester = await original_auth(self, request, *args, **kwargs)
        if _owner is not None:
            await _owner.check_door(request, requester.user.to_string())
        return requester

    @functools.wraps(original_login)
    async def on_POST(self, request):
        if _owner is not None:
            user = _login_user(request, _owner.server)
            if user is not None:
                await _owner.check_door(request, user)
        return await original_login(self, request)

    InternalAuth.get_user_by_req = get_user_by_req
    LoginRestServlet.on_POST = on_POST
    InternalAuth._takoyaki_doors = True


class TakoyakiReach:
    def __init__(self, config: dict, api: ModuleApi):
        global _owner
        self.api = api
        self.state_path = config["state_path"]
        self.server = api.server_name
        self.version = None
        self.open_all = False
        self.agents = frozenset()
        self.exempt = frozenset()
        self.directory_rooms = frozenset()
        self.reach = {}
        self.people = frozenset()
        self.machines = {}
        self.machine_links = set()
        self.door_key_sha256 = None
        self.reach_limit = REACH_LIMIT_DEFAULT
        # sender -> {agent: {"at": seconds, "confirmed": went out, "rooms": rooms held for}}
        self.reached = {}
        self.clock = time.monotonic
        self._last_sweep = 0.0
        _switch_off_side_doors()
        _guard_doors()
        _owner = self
        if os.path.exists(self.state_path):
            try:
                with open(self.state_path) as f:
                    self.apply(json.load(f), persist=False)
            except Exception:
                # A damaged saved list must not open anything: stay isolated until Takoyaki
                # hands over a fresh one.
                logger.exception("takoyaki_reach: saved reach list unreadable; staying isolated")
        else:
            logger.info("takoyaki_reach: no reach list yet; everyone is isolated")

        api.register_spam_checker_callbacks(
            check_event_for_spam=self.check_event_for_spam,
            user_may_invite=self.user_may_invite,
            user_may_join_room=self.user_may_join_room,
            user_may_send_3pid_invite=self.user_may_send_3pid_invite,
            check_username_for_spam=self.check_username_for_spam,
            user_may_publish_room=self.user_may_publish_room,
            user_may_create_room_alias=self.user_may_create_room_alias,
            user_may_create_room=self.user_may_create_room,
        )
        api.register_third_party_rules_callbacks(
            check_event_allowed=self.check_event_allowed,
            on_new_event=self.on_new_event,
        )
        api.register_web_resource(PATH, _ReachResource(self))

    @staticmethod
    def parse_config(config):
        if not isinstance(config.get("state_path"), str):
            raise ValueError("takoyaki_reach needs a state_path")
        return config

    # -- the list ----------------------------------------------------------------------

    def apply(self, record, persist):
        """Put a list in effect. False when it is older than the one in effect."""
        if not isinstance(record, dict):
            raise TypeError("reach list must be an object")
        version = record.get("version")
        if not isinstance(version, int) or isinstance(version, bool):
            raise TypeError("version must be an integer")
        raw_reach = record.get("reach", {})
        if not isinstance(raw_reach, dict):
            raise TypeError("reach must be an object")
        reach = {}
        for a, targets in raw_reach.items():
            reach[a] = _strings(targets, "reach entries")
        open_all = record.get("open_all", False)
        if not isinstance(open_all, bool):
            raise TypeError("open_all must be true or false")
        agents = _strings(record.get("agents", []), "agents")
        exempt = _strings(record.get("exempt", []), "exempt")
        directory_rooms = _strings(record.get("directory_rooms", []), "directory_rooms")
        people = _strings(record.get("people", []), "people")
        raw_machines = record.get("machines", {})
        if not isinstance(raw_machines, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in raw_machines.items()
        ):
            raise TypeError("machines must map accounts to machine names")
        raw_links = record.get("machine_links", [])
        if not isinstance(raw_links, list) or not all(
            isinstance(p, list) and len(p) == 2 and all(isinstance(m, str) for m in p) for p in raw_links
        ):
            raise TypeError("machine_links must be pairs of machine names")
        door_key_sha256 = record.get("door_key_sha256")
        if door_key_sha256 is not None and (
            not isinstance(door_key_sha256, str) or len(door_key_sha256) != 64
        ):
            raise TypeError("door_key_sha256 must be a sha256 hex digest")
        reach_limit = record.get("reach_limit", REACH_LIMIT_DEFAULT)
        if (
            not isinstance(reach_limit, int) or isinstance(reach_limit, bool)
            or not REACH_LIMIT_MIN <= reach_limit <= REACH_LIMIT_MAX
        ):
            raise ValueError(f"reach_limit must be a whole number from {REACH_LIMIT_MIN} to {REACH_LIMIT_MAX}")
        if self.version is not None and version <= self.version:
            return False

        self.version = version
        self.open_all = open_all
        self.agents = agents
        self.exempt = exempt
        self.directory_rooms = directory_rooms
        self.reach = reach
        self.people = people
        self.machines = dict(raw_machines)
        self.machine_links = {(a, b) for a, b in raw_links} | {(b, a) for a, b in raw_links}
        self.door_key_sha256 = door_key_sha256.lower() if door_key_sha256 else None
        self.reach_limit = reach_limit
        logger.info(
            "takoyaki_reach: reach list v%s in effect (open_all=%s, accounts=%d, exempt=%d, reach_limit=%d)",
            version, open_all, len(reach), len(exempt), reach_limit,
        )
        if persist:
            tmp = self.state_path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(record, f)
            os.replace(tmp, self.state_path)
        return True

    # -- doors -------------------------------------------------------------------------

    async def _is_admin(self, mxid):
        # Account info rather than the admin lookup: the relay drops its cached account
        # info when an account is made or changed, but keeps "not an admin" for an
        # account looked up before it existed.
        try:
            info = await self.api.get_userinfo_by_id(mxid)
        except Exception:
            logger.exception("takoyaki_reach: couldn't check whether %s is a relay admin", mxid)
            return False
        return bool(info and info.is_admin)

    def _key_ok(self, presented):
        if presented is None or self.door_key_sha256 is None:
            return False
        digest = hashlib.sha256(presented.encode("utf-8")).hexdigest()
        return hmac.compare_digest(digest, self.door_key_sha256)

    async def check_door(self, request, mxid):
        """Refuse a request for an account that didn't come through its own machine's
        door. People and relay admins aren't checked."""
        if mxid in self.people or mxid in self.exempt or not self._local(mxid):
            return
        if self.door_key_sha256 is None and mxid not in self.agents:
            # A list from before doors (just after an upgrade) names no people yet;
            # agents are still refused until Takoyaki hands over one with the key.
            return
        machine = self.machines.get(mxid)
        # A relay admin (Takoyaki's own, which hands over the list) skips the check,
        # but never an account on record as an agent.
        if machine is None and mxid not in self.agents and await self._is_admin(mxid):
            return
        if not self._key_ok(_header(request, DOOR_KEY_HEADER)):
            logger.info("takoyaki_reach: refused %s: not through a door", mxid)
            raise AuthError(403, OWN_MACHINE, Codes.FORBIDDEN, {"takoyaki_reason": "own_machine"})
        came_through = _header(request, DOOR_MACHINE_HEADER)
        if came_through is None:
            logger.info("takoyaki_reach: refused %s: no machine line", mxid)
            raise AuthError(403, OWN_MACHINE, Codes.FORBIDDEN, {"takoyaki_reason": "own_machine"})
        if machine is None:
            logger.info("takoyaki_reach: refused %s through machine %s: not placed", mxid, came_through)
            raise AuthError(403, NOT_PLACED, Codes.FORBIDDEN, {"takoyaki_reason": "not_placed"})
        if came_through != machine:
            logger.info("takoyaki_reach: refused %s through machine %s (its machine is %s)", mxid, came_through, machine)
            raise AuthError(403, OWN_MACHINE, Codes.FORBIDDEN, {"takoyaki_reason": "own_machine"})

    def _local(self, mxid):
        return mxid.split(":", 1)[-1] == self.server

    def can_reach(self, a, b):
        if a == b:
            return True
        # The relay talks to no other relay, so remote accounts never get this far; if one
        # does, it reaches nobody.
        if not self._local(a) or not self._local(b):
            return False
        if a in self.exempt or b in self.exempt:
            return True
        if self.open_all and a in self.agents and b in self.agents:
            return True
        # Agents on one machine, or on two machines with an opening between them.
        ma, mb = self.machines.get(a), self.machines.get(b)
        if ma is not None and mb is not None and (ma == mb or (ma, mb) in self.machine_links):
            return True
        return b in self.reach.get(a, ())

    # -- reach limit -------------------------------------------------------------------

    def _limited(self, mxid):
        return mxid in self.agents and mxid not in self.exempt and mxid not in self.people

    def _over_reach_limit(self, sender, targets, room_id):
        """Hold the agents in targets as reached by sender (from a post or invite in room_id,
        or None for a room not made yet), unless that takes sender past the limit: then hold
        nothing and return the refusal. A hold counts at once, so posts racing each other
        can't get past the limit together, but it is kept for the hour only once a post or
        invite in that room actually goes out (_confirm_reach); one that never does lapses."""
        if not self._limited(sender):
            return None
        agents = {t for t in targets if t != sender and t in self.agents and t not in self.people}
        if not agents:
            return None
        now = self.clock()
        self._sweep(now)
        reached = {a: e for a, e in self.reached.get(sender, {}).items() if self._live(e, now)}
        self.reached[sender] = reached
        new = agents - reached.keys()
        # Agents already reached this hour never count again, even if the limit was lowered
        # since.
        if new and len(reached) + len(new) > self.reach_limit:
            logger.info(
                "takoyaki_reach: refused %s: would reach %d different agents this hour (limit %d, already %d)",
                sender, len(reached) + len(new), self.reach_limit, len(reached),
            )
            return (
                Codes.FORBIDDEN,
                {"error": reach_limit_message(self.reach_limit, len(reached)), "takoyaki_reason": "reach_limit"},
            )
        for a in agents:
            entry = reached.get(a)
            if entry is None:
                reached[a] = {"at": now, "confirmed": False, "rooms": {room_id}}
            elif entry["confirmed"]:
                entry["at"] = now
            else:
                entry["rooms"].add(room_id)
        return None

    @staticmethod
    def _live(entry, now):
        age = now - entry["at"]
        return age < (REACH_WINDOW_SECONDS if entry["confirmed"] else REACH_HOLD_SECONDS)

    def _sweep(self, now):
        # Forget senders whose hour has run out, so the count stays small.
        if now - self._last_sweep < REACH_SWEEP_SECONDS:
            return
        self._last_sweep = now
        self.reached = {
            s: r for s, r in self.reached.items() if any(self._live(e, now) for e in r.values())
        }

    def _confirm_reach(self, sender, room_id):
        """A post or invite by sender went out in room_id: keep its holds for the hour."""
        now = self.clock()
        # A new room's starting invites are held twice: when the room is asked for (no room
        # yet) and when each invite is sent in it; the invite going out confirms it.
        for entry in self.reached.get(sender, {}).values():
            if not entry["confirmed"] and room_id in entry["rooms"]:
                entry["confirmed"] = True
                entry["at"] = now
                entry["rooms"] = set()

    async def on_new_event(self, event, state):
        if self._local(event.sender) and self._limited(event.sender):
            self._confirm_reach(event.sender, event.room_id)

    # -- rooms -------------------------------------------------------------------------

    async def _members(self, room_id):
        state = await self.api.get_room_state(room_id, [("m.room.member", None)])
        return [
            ev.state_key
            for ev in state.values()
            if ev.content.get("membership") in ("join", "invite")
        ]

    async def _frozen(self, room_id, members=None):
        if room_id in self.directory_rooms:
            return False
        if members is None:
            members = await self._members(room_id)
        for i, a in enumerate(members):
            for b in members[i + 1:]:
                if not self.can_reach(a, b):
                    return True
        return False

    async def _unreachable_member(self, user, room_id, also=()):
        for m in list(also) + await self._members(room_id):
            if not self.can_reach(user, m):
                return m
        return None

    # -- checks ------------------------------------------------------------------------

    async def check_event_for_spam(self, event):
        # Messages, edits, reactions, room name, topic: everything a member posts that
        # isn't a membership change.
        if event.type == "m.room.create" or not self._local(event.sender):
            return NOT_SPAM
        if event.room_id in self.directory_rooms:
            if event.sender in self.exempt:
                return NOT_SPAM
            return (Codes.FORBIDDEN, {"error": DIRECTORY_POST, "takoyaki_reason": "directory"})
        members = await self._members(event.room_id)
        if await self._frozen(event.room_id, members):
            logger.info("takoyaki_reach: refused post by %s in frozen room %s", event.sender, event.room_id)
            return (Codes.FORBIDDEN, {"error": FROZEN, "takoyaki_reason": "frozen"})
        # Taking a post back wakes nobody, so it works even in a room past the limit.
        if event.type != "m.room.redaction":
            refusal = self._over_reach_limit(event.sender, members, event.room_id)
            if refusal is not None:
                return refusal
        return NOT_SPAM

    async def check_event_allowed(self, event, state):
        # Runs for every event the relay creates locally, including the starting
        # settings of a new room and membership changes, which the post check
        # above never sees.
        if not self._local(event.sender) or event.sender in self.exempt:
            return True, None
        if (
            event.type == "m.room.history_visibility"
            and event.content.get("history_visibility") == "world_readable"
        ):
            logger.info("takoyaki_reach: refused world-readable room %s", event.room_id)
            return False, None
        if event.type == "m.room.join_rules" and event.content.get("join_rule") == "public":
            logger.info("takoyaki_reach: refused public room %s", event.room_id)
            return False, None
        if event.type != "m.room.member" or event.room_id in self.directory_rooms:
            return True, None

        membership = event.content.get("membership")
        target = event.state_key
        members = [
            ev.state_key for (etype, _), ev in state.items()
            if etype == "m.room.member" and ev.content.get("membership") in ("join", "invite")
        ]
        # Leaving yourself always works, even from a frozen room.
        if membership == "leave" and target == event.sender:
            return True, None
        # In a frozen room no membership change carries anything through: no kicks,
        # bans, unbans or invites (their reasons are free text).
        if any(not self.can_reach(a, b) for i, a in enumerate(members) for b in members[i + 1:]):
            logger.info("takoyaki_reach: refused %s by %s in frozen room %s", membership, event.sender, event.room_id)
            return False, None
        # Knocks and invites (including those in a new room's starting settings)
        # need reach to everyone already there.
        if membership in ("knock", "invite"):
            for m in [event.sender] + members:
                if not self.can_reach(target, m):
                    logger.info("takoyaki_reach: refused %s of %s in %s", membership, target, event.room_id)
                    return False, None
        if membership == "invite":
            # Also here, not only in the invite check: the relay skips that one for relay
            # admins, and an agent must never get past the limit that way.
            refusal = self._over_reach_limit(event.sender, [target], event.room_id)
            if refusal is not None:
                code, fields = refusal
                raise SynapseError(403, fields["error"], code, {"takoyaki_reason": "reach_limit"})
        return True, None

    async def user_may_invite(self, inviter, invitee, room_id):
        if room_id in self.directory_rooms:
            return NOT_SPAM
        blocked = await self._unreachable_member(invitee, room_id, also=[inviter])
        if blocked is not None:
            logger.info(
                "takoyaki_reach: refused invite of %s by %s into %s (can't reach %s)",
                invitee, inviter, room_id, blocked,
            )
            return (Codes.FORBIDDEN, {"error": UNREACHABLE, "takoyaki_reason": "unreachable"})
        refusal = self._over_reach_limit(inviter, [invitee], room_id)
        if refusal is not None:
            return refusal
        return NOT_SPAM

    async def user_may_create_room(self, user_id, room_config):
        # A room whose starting invites can't all reach each other (and its
        # creator) is never made, rather than made with some invites refused.
        invites = room_config.get("invite")
        invites = invites if isinstance(invites, list) else []
        everyone = list(dict.fromkeys([user_id] + [i for i in invites if isinstance(i, str)]))
        # Every pair is checked, so an absurd list could stall the relay.
        if len(everyone) > MAX_STARTING_MEMBERS:
            return (Codes.FORBIDDEN, {"error": f"A new room can start with at most {MAX_STARTING_MEMBERS} people."})
        for i, a in enumerate(everyone):
            for b in everyone[i + 1:]:
                if not self.can_reach(a, b):
                    logger.info("takoyaki_reach: refused room by %s (%s can't reach %s)", user_id, a, b)
                    return (Codes.FORBIDDEN, {"error": UNREACHABLE, "takoyaki_reason": "unreachable"})
        refusal = self._over_reach_limit(user_id, everyone, None)
        if refusal is not None:
            return refusal
        return NOT_SPAM

    async def user_may_join_room(self, user, room_id, is_invited):
        if room_id in self.directory_rooms:
            return NOT_SPAM
        blocked = await self._unreachable_member(user, room_id)
        if blocked is not None:
            logger.info("takoyaki_reach: refused join of %s into %s (can't reach %s)", user, room_id, blocked)
            return (Codes.FORBIDDEN, {"error": UNREACHABLE, "takoyaki_reason": "unreachable"})
        return NOT_SPAM

    async def user_may_send_3pid_invite(self, inviter, medium, address, room_id):
        return (Codes.FORBIDDEN, {"error": "Email and phone invites are turned off on this relay."})

    async def user_may_publish_room(self, user_id, room_id):
        # No public room list: it shows a room's name and topic to non-members.
        if user_id in self.exempt:
            return NOT_SPAM
        return (Codes.FORBIDDEN, {"error": "Publishing rooms is turned off on this relay."})

    async def user_may_create_room_alias(self, user_id, room_alias):
        # Room addresses are how non-members find rooms; only Takoyaki makes them.
        if user_id in self.exempt:
            return NOT_SPAM
        return (Codes.FORBIDDEN, {"error": "Room addresses are turned off on this relay."})

    async def check_username_for_spam(self, user_profile, requester_id):
        # True hides the account from the searcher's directory results.
        return not self.can_reach(requester_id, user_profile["user_id"])
