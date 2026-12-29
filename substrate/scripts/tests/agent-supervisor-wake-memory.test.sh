#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2317,SC2034
# Covers the memory check before every start (shape-wake-memory-gate):
#
#   WM-01 — wake-room: the person line is one agent plus the buffer, the agent line one more
#           agent on top; room / no-room exit codes
#   WM-02 — wake-room: agents started under a minute ago count as a whole agent still to grow,
#           under five minutes as half of one, older not at all
#   WM-03 — wake-room: per-machine settings from the supervisor's config (a line naming the
#           supervisor's own variables doesn't stop it; leading zeros are decimal); unreadable
#           memory or bad or empty settings → "unknown" (exit 3); bad usage → exit 2
#   WM-04 — run_starts: with room, lined-up starts are made longest-waiting first, each recorded
#           for wake-room
#   WM-05 — run_starts: without room nothing agent-caused starts; each is held and logged once,
#           and a later pass doesn't log it again
#   WM-06 — a person's start (.person-start, or a conversation a person created) goes first and
#           without the check, even with no room; a stale .person-start or "created" note
#           doesn't count
#   WM-07 — a start that waited long enough gets the late note in its inbox; a short wait doesn't
#   WM-08 — the late note for a held scheduled wake-up names it and when it was due
#   WM-09 — a held entry no longer lined up (for ten minutes) is forgotten
#   WM-10 — wake-room missing or unable to read memory → starts go ahead, with one warning
#   WM-11 — note_start keeps only the last five minutes
#   WM-12 — launch_newborns: an agent-made newborn waits for the pass when there's no room; a
#           person's newborn launches anyway
#   WM-13 — static: reconcile lines starts up and makes them at the end of the pass; no start is
#           made inline
#   WM-14 — a crashed check (exit 1 with no "no-room" answer) lets starts go ahead, with a warning
#   WM-15 — a person's start is made when it's lined up, not at the end of the pass
#   WM-16 — a held entry missing for a pass keeps its wait; one missing ten minutes is forgotten
#   WM-17 — a start the app already recorded for a person isn't recorded twice
#   WM-18 — only a "created" note naming a person counts as a person's
#   WM-19 — wake-room person <name> records the start under the lock; asked again it's "already
#           starting"; a fresh .person-start is "already starting"
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/agent-supervisor-wake-memory.test.sh
#   Run from the repo root.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SUPERVISOR="${SUPERVISOR:-$REPO_ROOT/substrate/scripts/agent-supervisor.sh}"
WAKE_ROOM="$REPO_ROOT/substrate/scripts/wake-room"

for f in "$SUPERVISOR" "$WAKE_ROOM"; do
  [ -f "$f" ] || { printf 'FATAL: %s not found\n' "$f" >&2; exit 1; }
done

PASS=0
FAIL=0
FAILURES=()
CURRENT_TEST=""

pass() { PASS=$((PASS+1)); printf 'PASS: %s\n' "$CURRENT_TEST"; }
fail() {
  FAIL=$((FAIL+1))
  FAILURES+=("$CURRENT_TEST: $1")
  printf 'FAIL: %s — %s\n' "$CURRENT_TEST" "$1" >&2
}

SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

export AGENT_SUPERVISOR_LIB_ONLY=1
export AGENT_IDENTITIES_DIR="$SCRATCH/identities"
export AGENT_IDENTITIES_ARCHIVE_DIR="$SCRATCH/identities-archive"
export DORMANCY_STATE_DIR="$SCRATCH/.state"
export AGENT_PROJECTS_DIR="$SCRATCH/projects"
export AGENT_SUPERVISOR_CONF="$SCRATCH/agent-supervisor.conf"
export AGENT_WAKE_ROOM_BIN="$SCRATCH/stub-wake-room"
mkdir -p "$AGENT_IDENTITIES_DIR" "$DORMANCY_STATE_DIR" "$AGENT_PROJECTS_DIR"
: > "$AGENT_SUPERVISOR_CONF"

# meminfo <MB available> — a fake /proc/meminfo for wake-room.
meminfo() { printf 'MemTotal:        4000000 kB\nMemFree:          100000 kB\nMemAvailable:   %d kB\n' $(($1 * 1024)) > "$SCRATCH/meminfo"; }
wr() { WAKE_ROOM_MEMINFO="$SCRATCH/meminfo" bash "$WAKE_ROOM" "$@"; }

# stub wake-room for the supervisor: prints/exits per $SCRATCH/room (room | no-room | unknown)
cat > "$AGENT_WAKE_ROOM_BIN" <<EOF
#!/usr/bin/env bash
v="\$(cat "$SCRATCH/room" 2>/dev/null || echo room)"
[ "\$v" = crash ] && exit 1
echo "\$v free=1 need=2 growing=0"
case "\$v" in room) exit 0 ;; no-room) exit 1 ;; *) exit 3 ;; esac
EOF
chmod +x "$AGENT_WAKE_ROOM_BIN"

# shellcheck source=/dev/null
source "$SUPERVISOR"
log() { printf '%s\n' "$*" >> "$SCRATCH/log.txt"; }
metric() { :; }
STAGGER_SECONDS=0
do_wake() { printf 'wake %s %s\n' "$1" "$3" >> "$SCRATCH/starts.txt"; }
launch() { printf '%s %s\n' "$2" "$1" >> "$SCRATCH/starts.txt"; }
log_created_agents() {
  local note name
  for note in "$IDENTITIES_DIR"/*/.created-by; do
    [ -f "$note" ] || continue
    name="$(basename "$(dirname "$note")")"
    created_by_person "$note" && [ $(( $(date +%s) - $(stat -c %Y "$note") )) -le "$PERSON_START_MAX_AGE" ] \
      && touch "$IDENTITIES_DIR/$name/.person-start"
    rm -f "$note"
  done
}

reset() {
  rm -rf "${AGENT_IDENTITIES_DIR:?}"/* "${DORMANCY_STATE_DIR:?}"/* "$SCRATCH/log.txt" "$SCRATCH/starts.txt"
  mkdir -p "$DORMANCY_STATE_DIR"
  START_QUEUE=()
  SCHEDULE_PEEK_SNAPSHOT=()
  WAKE_ROOM_WARNED_AT=0
  echo room > "$SCRATCH/room"
}
mkid() { mkdir -p "$IDENTITIES_DIR/$1"; : > "$IDENTITIES_DIR/$1/$1.md"; }
held_since() { mkdir -p "$WAKE_HELD_DIR"; printf '%s\n%s\n%s\n' "$2" "$3" "${4:-}" > "$WAKE_HELD_DIR/$1"; }
starts() { cat "$SCRATCH/starts.txt" 2>/dev/null; }
inbox_text() { cat "$IDENTITIES_DIR/$1"/inbox/*.msg 2>/dev/null; }

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="WM-01 person and agent lines"
meminfo 900
p="$(wr person)"; prc=$?
a="$(wr agent)"; arc=$?
if [ "$prc" = 0 ] && [ "$p" = "room free=900 need=850 growing=0" ] \
   && [ "$arc" = 1 ] && [ "$a" = "no-room free=900 need=1200 growing=0" ]; then pass; else fail "person=$prc '$p' agent=$arc '$a'"; fi

CURRENT_TEST="WM-02 agents not yet grown"
now=$(date +%s)
printf '%s a\n%s b\n%s c\nnot-a-line\n' "$((now - 10))" "$((now - 120))" "$((now - 400))" > "$DORMANCY_STATE_DIR/recent-starts"
meminfo 5000
out="$(WAKE_ROOM_NOW=$now wr agent)"
# 350 + 500 + 350 (one more agent) + 350 (a, under a minute) + 175 (b, under five) = 1725
if [ "$out" = "room free=5000 need=1725 growing=2" ]; then pass; else fail "$out"; fi
rm -f "$DORMANCY_STATE_DIR/recent-starts"

CURRENT_TEST="WM-03 settings, unknown, usage"
printf 'WAKE_AGENT_MB=400\nWAKE_BUFFER_MB=1000\n' > "$AGENT_SUPERVISOR_CONF"
meminfo 1300
s="$(wr person)"; src=$?
: > "$AGENT_SUPERVISOR_CONF"
printf 'MemTotal: 1 kB\n' > "$SCRATCH/meminfo"
u="$(wr agent)"; urc=$?
printf 'WAKE_BUFFER_MB=lots\n' > "$AGENT_SUPERVISOR_CONF"
meminfo 5000
b="$(wr agent)"; brc=$?
: > "$AGENT_SUPERVISOR_CONF"
wr sideways >/dev/null 2>&1; xrc=$?
printf 'X="$IDENTITIES_DIR/foo"\nWAKE_AGENT_MB=0350\nWAKE_BUFFER_MB=08\n' > "$AGENT_SUPERVISOR_CONF"
meminfo 5000
o="$(wr person)"; orc=$?
printf 'WAKE_AGENT_MB=\n' > "$AGENT_SUPERVISOR_CONF"
e="$(wr person)"; erc=$?
: > "$AGENT_SUPERVISOR_CONF"
if [ "$src" = 1 ] && [ "$s" = "no-room free=1300 need=1400 growing=0" ] \
   && [ "$urc" = 3 ] && [[ "$u" == unknown* ]] && [ "$brc" = 3 ] && [ "$xrc" = 2 ] \
   && [ "$orc" = 0 ] && [ "$o" = "room free=5000 need=358 growing=0" ] && [ "$erc" = 3 ]; then pass
else fail "settings=$src '$s' unknown=$urc '$u' bad=$brc '$b' usage=$xrc octal=$orc '$o' empty=$erc '$e'"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="WM-04 longest-waiting first, recorded"
reset
mkid alpha; mkid bravo; mkid charlie
now=$(date +%s)
held_since charlie "$((now - 30))" matrix
held_since bravo "$((now - 90))" schedule
want_start alpha alpha wake matrix
want_start bravo bravo wake schedule
want_start charlie charlie recover ""
run_starts
got="$(starts | tr '\n' '|')"
rec="$(awk '{print $2}' "$WAKE_RECENT_STARTS" | tr '\n' ' ')"
if [ "$got" = "wake bravo schedule|recover charlie|wake alpha matrix|" ] && [ "$rec" = "bravo charlie alpha " ] \
   && [ ! -e "$WAKE_HELD_DIR/bravo" ]; then pass; else fail "order='$got' recorded='$rec'"; fi

CURRENT_TEST="WM-05 no room: held, logged once"
reset
mkid alpha; mkid bravo
echo no-room > "$SCRATCH/room"
want_start alpha alpha wake matrix
want_start bravo bravo fresh ""
run_starts
first_log="$(grep -c 'start held' "$SCRATCH/log.txt")"
want_start alpha alpha wake matrix
want_start bravo bravo fresh ""
run_starts
second_log="$(grep -c 'start held' "$SCRATCH/log.txt")"
if [ -z "$(starts)" ] && [ -f "$WAKE_HELD_DIR/alpha" ] && [ -f "$WAKE_HELD_DIR/bravo" ] \
   && [ "$(sed -n 2p "$WAKE_HELD_DIR/bravo")" = fresh ] && [ "$first_log" = 2 ] && [ "$second_log" = 2 ]; then pass
else fail "starts='$(starts)' logs=$first_log/$second_log"; fi

CURRENT_TEST="WM-06 a person's start goes first, unchecked"
reset
mkid alpha; mkid bravo; mkid charlie; mkid delta
echo no-room > "$SCRATCH/room"
now=$(date +%s)
held_since alpha "$((now - 600))" matrix
touch "$IDENTITIES_DIR/bravo/.person-start"
printf '{"user":"ashley"}' > "$IDENTITIES_DIR/charlie/.created-by"
touch -d '20 minutes ago' "$IDENTITIES_DIR/delta/.person-start"
mkid echo
printf '{"user":"ashley"}' > "$IDENTITIES_DIR/echo/.created-by"
touch -d '20 minutes ago' "$IDENTITIES_DIR/echo/.created-by"     # a note the activity log never took
want_start alpha alpha wake matrix
want_start bravo bravo recover ""
want_start charlie charlie fresh ""
want_start delta delta recover ""
want_start echo echo recover ""
run_starts
got="$(starts | sort | tr '\n' '|')"
if [ "$got" = "fresh charlie|recover bravo|" ] && [ -f "$WAKE_HELD_DIR/alpha" ] && [ -f "$WAKE_HELD_DIR/delta" ] \
   && [ -f "$WAKE_HELD_DIR/echo" ] \
   && [ ! -e "$IDENTITIES_DIR/bravo/.person-start" ] && [ ! -e "$IDENTITIES_DIR/charlie/.person-start" ] \
   && [ ! -e "$IDENTITIES_DIR/delta/.person-start" ]; then pass
else fail "starts='$got' charlie-marker=$([ -e "$IDENTITIES_DIR/charlie/.person-start" ] && echo left)"; fi

CURRENT_TEST="WM-07 the late note, only after a long enough wait"
reset
mkid alpha; mkid bravo
now=$(date +%s)
held_since alpha "$((now - 2700))" matrix
held_since bravo "$((now - 30))" matrix
want_start alpha alpha wake matrix
want_start bravo bravo wake matrix
run_starts
note="$(inbox_text alpha)"
if [[ "$note" == *"Started late (alpha)"* ]] && [[ "$note" == *"You started 45m later than you would have, because this machine was short on memory."* ]] \
   && [[ "$note" == *"Relay messages for you waited that long."* ]] && [[ "$note" == *"This is not a message from the user."* ]] \
   && [ -z "$(inbox_text bravo)" ] && grep -q "'alpha' starting after waiting 45m" "$SCRATCH/log.txt"; then pass
else fail "alpha note='$note' bravo note='$(inbox_text bravo)'"; fi

CURRENT_TEST="WM-08 late note for a scheduled wake-up"
reset
mkid alpha
now=$(date +%s)
due=$((now - 2400))
held_since alpha "$((now - 2700))" schedule "spec=standup-check type=daily next_fire=$due overdue_s=-300"
want_start alpha alpha wake schedule
run_starts
note="$(inbox_text alpha)"
want="Your scheduled wake-up standup-check was due at $(date -d "@$due" '+%H:%M %Z') and is running now, 40m late."
if [[ "$note" == *"$want"* ]]; then pass; else fail "note='$note'"; fi

CURRENT_TEST="WM-08b a schedule held while not yet due gets the plain line"
reset
mkid alpha
now=$(date +%s)
held_since alpha "$((now - 600))" schedule "spec=later type=daily next_fire=$((now + 300)) overdue_s=-300"
want_start alpha alpha wake schedule
run_starts
note="$(inbox_text alpha)"
if [[ "$note" == *"A scheduled wake-up of yours waited that long."* ]]; then pass; else fail "note='$note'"; fi

CURRENT_TEST="WM-09 a held entry no longer lined up is forgotten"
reset
mkid alpha; mkid bravo
held_since alpha "$(date +%s)" matrix
touch -d '11 minutes ago' "$WAKE_HELD_DIR/alpha"     # not lined up for ten minutes
want_start bravo bravo wake inbox
run_starts
if [ ! -e "$WAKE_HELD_DIR/alpha" ] && [ "$(starts)" = "wake bravo inbox" ]; then pass; else fail "alpha held=$([ -e "$WAKE_HELD_DIR/alpha" ] && echo yes) starts='$(starts)'"; fi

CURRENT_TEST="WM-10 no working check → starts go ahead, one warning"
reset
mkid alpha; mkid bravo
echo unknown > "$SCRATCH/room"
want_start alpha alpha wake matrix
want_start bravo bravo wake matrix
run_starts
warn1="$(grep -c "memory check before starting agents isn't working" "$SCRATCH/log.txt")"
saved_bin="$WAKE_ROOM_BIN"; WAKE_ROOM_BIN="$SCRATCH/missing"; WAKE_ROOM_WARNED_AT=0
want_start alpha alpha wake matrix
run_starts
WAKE_ROOM_BIN="$saved_bin"
warn2="$(grep -c "not installed" "$SCRATCH/log.txt")"
if [ "$(starts | wc -l)" = 3 ] && [ "$warn1" = 1 ] && [ "$warn2" = 1 ]; then pass; else fail "starts=$(starts | wc -l) warnings=$warn1/$warn2"; fi

CURRENT_TEST="WM-11 note_start keeps five minutes"
reset
now=$(date +%s)
printf '%s old\n%s recent\n' "$((now - 400))" "$((now - 100))" > "$WAKE_RECENT_STARTS"
note_start fresh
got="$(awk '{print $2}' "$WAKE_RECENT_STARTS" | tr '\n' ' ')"
if [ "$got" = "recent fresh " ]; then pass; else fail "$got"; fi

CURRENT_TEST="WM-12 launch_newborns waits for room, except a person's"
reset
mkid agentmade; mkid personmade
printf '{"agent":"someone"}' > "$IDENTITIES_DIR/agentmade/.created-by"
printf '{"user":"ashley"}' > "$IDENTITIES_DIR/personmade/.created-by"
echo no-room > "$SCRATCH/room"
EARLY_WAKE_NAMES="agentmade personmade"    # names no tmux session on this machine has
DRY_RUN=0
launch_newborns
if [ "$(starts)" = "fresh personmade" ] && grep -q "'agentmade' newborn — not launching ahead of reconcile" "$SCRATCH/log.txt"; then pass
else fail "starts='$(starts)'"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="WM-13 static: starts lined up, made at the end of the pass"
body="$(sed -n '/^reconcile() {/,/^}/p' "$SUPERVISOR")"
inline="$(printf '%s\n' "$body" | grep -nE '^\s*(do_wake|launch) "\$name"' || true)"
last_done="$(printf '%s\n' "$body" | grep -n '^  done$' | tail -1 | cut -d: -f1)"
runs="$(printf '%s\n' "$body" | grep -n '^  run_starts$' | cut -d: -f1)"
wants="$(printf '%s\n' "$body" | grep -c 'want_start "\$name"')"
if [ -z "$inline" ] && [ -n "$runs" ] && [ "$runs" -gt "$last_done" ] && [ "$wants" = 3 ]; then pass
else fail "inline='$inline' run_starts@$runs last-done@$last_done want_start=$wants"; fi

CURRENT_TEST="WM-14 a crashed check lets starts go ahead"
reset
mkid alpha
echo crash > "$SCRATCH/room"
want_start alpha alpha wake matrix
run_starts
if [ "$(starts)" = "wake alpha matrix" ] && [ ! -e "$WAKE_HELD_DIR/alpha" ] \
   && grep -q "isn't working (exit 1, no answer)" "$SCRATCH/log.txt"; then pass
else fail "starts='$(starts)' log='$(cat "$SCRATCH/log.txt" 2>/dev/null)'"; fi

CURRENT_TEST="WM-15 a person's start is made when lined up"
reset
mkid alpha; mkid bravo
echo no-room > "$SCRATCH/room"
touch "$IDENTITIES_DIR/bravo/.person-start"
want_start alpha alpha wake matrix
want_start bravo bravo wake matrix
before_run="$(starts)"
queued="${#START_QUEUE[@]}"
run_starts
if [ "$before_run" = "wake bravo matrix" ] && [ "$queued" = 1 ] && [ -f "$WAKE_HELD_DIR/alpha" ]; then pass
else fail "before run_starts='$before_run' queued=$queued"; fi

CURRENT_TEST="WM-16 held entries: a missed pass keeps the wait, ten minutes forgets it"
reset
mkid alpha; mkid bravo
now=$(date +%s)
held_since alpha "$((now - 300))" matrix
held_since bravo "$((now - 900))" matrix
touch -d '11 minutes ago' "$WAKE_HELD_DIR/bravo"
run_starts
if [ -f "$WAKE_HELD_DIR/alpha" ] && [ ! -e "$WAKE_HELD_DIR/bravo" ]; then pass
else fail "alpha=$([ -f "$WAKE_HELD_DIR/alpha" ] && echo kept) bravo=$([ -f "$WAKE_HELD_DIR/bravo" ] && echo kept)"; fi

CURRENT_TEST="WM-17 a start the app recorded isn't recorded twice"
reset
printf '%s alpha\n' "$(date +%s)" > "$WAKE_RECENT_STARTS"
note_start alpha
note_start bravo
got="$(awk '{print $2}' "$WAKE_RECENT_STARTS" | tr '\n' ' ')"
if [ "$got" = "alpha bravo " ]; then pass; else fail "$got"; fi

CURRENT_TEST="WM-18 only a note naming a person counts"
reset
mkid alpha; mkid bravo; mkid charlie
printf '{"agent":"user"}' > "$IDENTITIES_DIR/alpha/.created-by"
printf '{"scheduled":"user"}' > "$IDENTITIES_DIR/bravo/.created-by"
printf '{"user":null}' > "$IDENTITIES_DIR/charlie/.created-by"
r=""
person_start_pending alpha && r="${r}alpha "
person_start_pending bravo && r="${r}bravo "
person_start_pending charlie && r="${r}charlie "
if [ "$r" = "charlie " ]; then pass; else fail "counted: '$r'"; fi

CURRENT_TEST="WM-19 wake-room person <name> records and recognises a start"
reset
mkid alpha; mkid bravo
meminfo 1100
a1="$(wr person alpha)"
b1="$(wr person bravo)"; b1rc=$?
a2="$(wr person alpha)"
touch "$IDENTITIES_DIR/bravo/.person-start"
b2="$(wr person bravo)"
lines="$(wc -l < "$WAKE_RECENT_STARTS")"
if [ "$a1" = "room free=1100 need=850 growing=0" ] && [ "$b1rc" = 1 ] && [ "$b1" = "no-room free=1100 need=1200 growing=1" ] \
   && [ "$a2" = "room already-starting" ] && [ "$b2" = "room already-starting" ] && [ "$lines" = 1 ] \
   && [ -e "$WAKE_RECENT_STARTS.lock" ]; then pass
else fail "a1='$a1' b1=$b1rc '$b1' a2='$a2' b2='$b2' lines=$lines"; fi

# ---------------------------------------------------------------------------------------------
printf '\n===============================\n'
printf 'wake-memory: %d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'Failures:\n'
  for f in "${FAILURES[@]}"; do printf '  - %s\n' "$f"; done
  exit 1
fi
exit 0
