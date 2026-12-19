#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2317,SC2034
# Covers the supervisor's unused-desktop check — an awake agent whose desktop has gone unused is
# asked about it, and nothing is ever closed for it:
#
#   ID-01 — snapshot_desktops reads which desktops are up (escaped names); desktop_running falls
#           back to serve.pid without systemd
#   ID-02 — no desktop running → nothing sent, state cleared; a desktop with no mark yet starts
#           its clock instead of being reported
#   ID-03 — used recently → nothing; unused past IDLE_DESKTOP_MINUTES → one notice with how long,
#           the memory it holds, how to close it, when to keep it, NO_REPLY and the cadence;
#           nothing is stopped
#   ID-04 — a person viewing or controlling it counts as use (and restarts the clock)
#   ID-05 — an agent about to go dormant anyway is skipped; exempt, background work or mid-turn
#           is told
#   ID-06 — cadence: still unused → again only after IDLE_DESKTOP_REMIND_MINUTES; used since the
#           notice → due again as soon as it goes unused for IDLE_DESKTOP_MINUTES
#   ID-07 — not again until the agent has replied; not while a dialog shows or a compaction runs
#   ID-08 — DRY_RUN sends nothing; no memory figure when it can't be read
#   ID-09 — static: reconcile snapshots desktops and reminds next to the background work check
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/agent-supervisor-idle-desktop.test.sh
#   Run from the repo root.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SUPERVISOR="${SUPERVISOR:-$REPO_ROOT/substrate/scripts/agent-supervisor.sh}"

if [ ! -f "$SUPERVISOR" ]; then
  printf 'FATAL: supervisor not found at %s\n' "$SUPERVISOR" >&2
  exit 1
fi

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
export AGENT_SYSTEMCTL_BIN="$SCRATCH/stub-systemctl"
export AGENT_SS_BIN="$SCRATCH/stub-ss"
SYSTEMCTL_CALLS="$SCRATCH/systemctl.calls"
mkdir -p "$AGENT_IDENTITIES_DIR" "$DORMANCY_STATE_DIR" "$AGENT_PROJECTS_DIR"

# stub systemctl — `list-units` prints $SCRATCH/units.txt; `show -p MemoryCurrent` prints
# $SCRATCH/mem/<unit> (or [not set]); anything else (a stop, say) is recorded.
cat > "$AGENT_SYSTEMCTL_BIN" <<EOF
#!/usr/bin/env bash
case " \$* " in
  *" list-units "*) cat "$SCRATCH/units.txt" 2>/dev/null ;;
  *" show "*) u="\${!#}"; cat "$SCRATCH/mem/\$u" 2>/dev/null || echo '[not set]' ;;
  *) printf '%s\n' "\$*" >> "$SYSTEMCTL_CALLS" ;;
esac
exit 0
EOF
chmod +x "$AGENT_SYSTEMCTL_BIN"

# stub ss — prints $SCRATCH/ss.txt (a connected VNC viewer when non-empty).
cat > "$AGENT_SS_BIN" <<EOF
#!/usr/bin/env bash
cat "$SCRATCH/ss.txt" 2>/dev/null
exit 0
EOF
chmod +x "$AGENT_SS_BIN"

# shellcheck source=/dev/null
source "$SUPERVISOR"
log() { printf '%s\n' "$*" >> "$SCRATCH/log.txt"; }
metric() { :; }
DORMANCY=on

# tmux stub: every capture shows $PANE.
MIDTURN_PANE=$'❯ \n────────\n  ⏵⏵ bypass permissions on · esc to interrupt'
REST_PANE=$'❯ \n────────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'
REST_BG_PANE=$'❯ \n────────\n  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage'
PANE="$MIDTURN_PANE"
tmux() { printf '%s\n' "$PANE"; }
timeout() { shift 3; "$@"; }   # the supervisor wraps commands in timeout -k N M

AGENT=web-agent
UNIT='agent-desktop@web\x2dagent.service'
BUNIT='agent-browser@web\x2dagent.service'
DDIR="$AGENT_IDENTITIES_DIR/$AGENT/desktop"
SESSION="$SCRATCH/session.jsonl"
main_session_file() { printf '%s' "$SESSION"; }

agent_replies() {   # an assistant entry stamped now
  sleep 0.01
  jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" \
    '{type:"assistant",timestamp:$ts,message:{role:"assistant",content:[{type:"text",text:"NO_REPLY"}]}}' >> "$SESSION"
}

reset_world() {
  rm -rf "${AGENT_IDENTITIES_DIR:?}"/* "${DORMANCY_STATE_DIR:?}"/* "$SCRATCH/mem" "$SCRATCH/ss.txt" "$SYSTEMCTL_CALLS"
  : > "$SESSION"; : > "$SCRATCH/log.txt"
  mkdir -p "$DDIR" "$SCRATCH/mem"
  echo 101 > "$DDIR/display"
  printf '%s loaded active running Agent desktop\n' "$UNIT" > "$SCRATCH/units.txt"
  echo 26066944 > "$SCRATCH/mem/$UNIT"
  echo 529080320 > "$SCRATCH/mem/$BUNIT"
  PANE="$MIDTURN_PANE"
  DRY_RUN=0
  snapshot_desktops
}
unused_for() { touch -d "$1 ago" "$DDIR/last-used"; }
inbox_files() { find "$AGENT_IDENTITIES_DIR/$AGENT/inbox/" -name '*.msg' 2>/dev/null | grep -c .; }
inbox_text() { cat "$AGENT_IDENTITIES_DIR/$AGENT/inbox/"*.msg 2>/dev/null; }
deliver() { rm -f "$AGENT_IDENTITIES_DIR/$AGENT/inbox/"*.msg; }
sent_ago() {   # pretend the last notice went out <minutes> ago
  local e=$(( $(date +%s) - $1 * 60 ))
  printf '%s\n%s\n' "$e" "$(date -u -d "@$e" +%Y-%m-%dT%H:%M:%S.000Z)" > "$DORMANCY_STATE_DIR/$AGENT.desktop-notice"
}
remind() { remind_idle_desktop "$AGENT" "$AGENT" "${1:-0}"; }

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-01 snapshot_desktops + desktop_running (systemd and serve.pid fallback)"
reset_world
printf '%s loaded active running x\nagent-desktop@other.service loaded activating start x\nskynet.service loaded active running x\n' "$UNIT" > "$SCRATCH/units.txt"
snapshot_desktops
ok=1
[ "$DESKTOP_SNAPSHOT_OK" = 1 ] && [ "${DESKTOP_UNIT_UP[$AGENT]:-}" = 1 ] && [ "${DESKTOP_UNIT_UP[other]:-}" = 1 ] || ok=0
desktop_running "$AGENT" || ok=0
mkdir -p "$AGENT_IDENTITIES_DIR/other/desktop"; desktop_running other && ok=0   # never allocated (no display)
: > "$SCRATCH/units.txt"; snapshot_desktops; desktop_running "$AGENT" && ok=0
DESKTOP_SNAPSHOT_OK=0
sleep 300 & spid=$!
echo "$spid" > "$DDIR/serve.pid"; desktop_running "$AGENT" || ok=0
kill "$spid" 2>/dev/null; wait "$spid" 2>/dev/null; desktop_running "$AGENT" && ok=0
if [ "$ok" = 1 ]; then pass; else fail "$(declare -p DESKTOP_UNIT_UP) ok=$DESKTOP_SNAPSHOT_OK"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-02 no desktop → nothing, state cleared; no mark yet → clock starts, nothing sent"
reset_world
: > "$SCRATCH/units.txt"; snapshot_desktops
sent_ago 300
remind
ok=1
[ "$(inbox_files)" = 0 ] && [ ! -e "$DORMANCY_STATE_DIR/$AGENT.desktop-notice" ] || ok=0
reset_world
remind
[ "$(inbox_files)" = 0 ] && [ -f "$DDIR/last-used" ] || ok=0
[ $(( $(date +%s) - $(stat -c %Y "$DDIR/last-used") )) -lt 5 ] || ok=0
if [ "$ok" = 1 ]; then pass; else fail "state/mark handling wrong"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-03 used recently → nothing; unused 45m → one notice; nothing stopped"
reset_world
unused_for '30 minutes'; remind
ok=1; [ "$(inbox_files)" = 0 ] || ok=0
unused_for '45 minutes'; remind
[ "$(inbox_files)" = 1 ] || ok=0
t="$(inbox_text)"
for want in "Unused desktop check ($AGENT) — delivered by agent-supervisor" \
            "not a message from the user" \
            "running unused for 45m" \
            "at least 529 MB" \
            "run agent-desktop down" \
            "browser sign-ins kept" \
            "tabs, half-filled forms, unsaved work" \
            "someone still needs to use something on it" \
            "exactly NO_REPLY" \
            "every 2 hours"; do
  printf '%s' "$t" | grep -qF "$want" || { ok=0; printf '  missing: %s\n' "$want" >&2; }
done
[ "$(printf '%s' "$t" | grep -c '</task-notification>')" = 1 ] || ok=0
printf '%s' "$t" | grep -qF "unless the user" && ok=0                # never brought to the user
[ ! -s "$SYSTEMCTL_CALLS" ] || ok=0                              # nothing stopped
[ -f "$DORMANCY_STATE_DIR/$AGENT.desktop-notice" ] || ok=0
if [ "$ok" = 1 ]; then pass; else fail "notice wrong: $t"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-04 a person viewing or controlling counts as use"
reset_world
unused_for '3 hours'
echo 'ESTAB 0 0 127.0.0.1:16001 127.0.0.1:40000' > "$SCRATCH/ss.txt"
remind
ok=1; [ "$(inbox_files)" = 0 ] || ok=0
[ $(( $(date +%s) - $(stat -c %Y "$DDIR/last-used") )) -lt 5 ] || ok=0   # clock restarted
rm -f "$SCRATCH/ss.txt"; remind; [ "$(inbox_files)" = 0 ] || ok=0
unused_for '3 hours'; touch "$DDIR/control-lock"; remind
[ "$(inbox_files)" = 0 ] || ok=0
if [ "$ok" = 1 ]; then pass; else fail "viewing/control not counted as use"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-05 about to go dormant → skipped; exempt, background work, mid-turn → told"
ok=1
reset_world; unused_for '45 minutes'; PANE="$REST_PANE"; remind
[ "$(inbox_files)" = 0 ] || ok=0                                 # dormancy will take it
remind 1; [ "$(inbox_files)" = 1 ] || ok=0                       # always-on
reset_world; unused_for '45 minutes'; PANE="$REST_PANE"; DORMANCY=off; remind
[ "$(inbox_files)" = 1 ] || ok=0                                 # no dormancy on this box
DORMANCY=on
reset_world; unused_for '45 minutes'; PANE="$REST_BG_PANE"; remind
[ "$(inbox_files)" = 1 ] || ok=0                                 # kept awake by background work
reset_world; unused_for '45 minutes'; remind
[ "$(inbox_files)" = 1 ] || ok=0                                 # busy with other work
if [ "$ok" = 1 ]; then pass; else fail "dormancy skip wrong"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-06 cadence: unused → every 2 hours; used since the notice → due at 40m again"
reset_world
unused_for '3 hours'; sent_ago 60; agent_replies
remind
ok=1; [ "$(inbox_files)" = 0 ] || ok=0                           # 1h since the last one
sent_ago 121; agent_replies; remind
[ "$(inbox_files)" = 1 ] || ok=0                                 # 2h → again
deliver; agent_replies
unused_for '45 minutes'; sent_ago 50; agent_replies; remind      # used 5 min after the notice
[ "$(inbox_files)" = 1 ] || ok=0
deliver; agent_replies
unused_for '20 minutes'; remind                                  # used again since → quiet
[ "$(inbox_files)" = 0 ] || ok=0
if [ "$ok" = 1 ]; then pass; else fail "cadence wrong: $(cat "$SCRATCH/log.txt")"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-07 not until the agent replied; not on a dialog or during a compaction"
reset_world
unused_for '45 minutes'; remind; deliver                         # sent, not answered
sed -i "1s/.*/$(( $(date +%s) - 3 * 3600 ))/" "$DORMANCY_STATE_DIR/$AGENT.desktop-notice"
unused_for '5 hours'; remind
ok=1; [ "$(inbox_files)" = 0 ] || ok=0                           # no pile-up
agent_replies; remind; [ "$(inbox_files)" = 1 ] || ok=0
reset_world; unused_for '45 minutes'
PANE=$'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to select · Esc to cancel'; remind
[ "$(inbox_files)" = 0 ] || ok=0
PANE="$MIDTURN_PANE"; : > "$AGENT_IDENTITIES_DIR/$AGENT/.compacting"; remind
[ "$(inbox_files)" = 0 ] || ok=0
rm -f "$AGENT_IDENTITIES_DIR/$AGENT/.compacting"; remind
[ "$(inbox_files)" = 1 ] || ok=0
if [ "$ok" = 1 ]; then pass; else fail "guards wrong"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-08 DRY_RUN sends nothing; unknown memory → no figure"
reset_world; unused_for '45 minutes'; DRY_RUN=1; remind
ok=1; [ "$(inbox_files)" = 0 ] && grep -qF "DRY_RUN would send '$AGENT' an unused desktop check" "$SCRATCH/log.txt" || ok=0
reset_world; unused_for '45 minutes'; rm -f "$SCRATCH/mem/"*; remind
[ "$(inbox_files)" = 1 ] || ok=0
inbox_text | grep -qF "MB of memory" && ok=0
if [ "$ok" = 1 ]; then pass; else fail "dry-run / memory handling wrong"; fi

# ---------------------------------------------------------------------------------------------
CURRENT_TEST="ID-09 static: reconcile snapshots desktops and reminds beside the background check"
body="$(sed -n '/^reconcile() {/,/^}/p' "$SUPERVISOR")"
snap_line="$(printf '%s\n' "$body" | grep -n '^  snapshot_desktops' | cut -d: -f1)"
loop_line="$(printf '%s\n' "$body" | grep -n 'for name in "\${IDENTITIES\[@\]}"' | cut -d: -f1)"
bg_line="$(printf '%s\n' "$body" | grep -n 'remind_background_work "\$name" "\$actual" "\$exempt"' | cut -d: -f1)"
desk_line="$(printf '%s\n' "$body" | grep -n 'remind_idle_desktop "\$name" "\$actual" "\$exempt"' | cut -d: -f1)"
if [ -n "$snap_line" ] && [ -n "$desk_line" ] && [ "$snap_line" -lt "$loop_line" ] && [ "$desk_line" = $((bg_line + 1)) ]; then
  pass
else
  fail "snap=$snap_line loop=$loop_line bg=$bg_line desk=$desk_line"
fi

# ---------------------------------------------------------------------------------------------
printf '\n===============================\n'
printf 'idle-desktop: %d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'Failures:\n'
  for f in "${FAILURES[@]}"; do printf '  - %s\n' "$f"; done
  exit 1
fi
exit 0
