#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2317,SC2016,SC2034
# Covers the supervisor's part of shape-tray-secrets — secrets given through the tray never go
# into the archive:
#
#   T-01  — delete_identity_secrets removes <iddir>/secrets and everything in it
#   T-02  — no secrets folder: a no-op that succeeds
#   T-03  — a secrets folder that can't be deleted: returns 1 and says so (the retire stops)
#   T-04  — static: retire_identity deletes secrets before the folder move, and stops on failure
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/agent-supervisor-tray-secrets.test.sh
#   Run from the repo root.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SUPERVISOR="${SUPERVISOR:-$REPO_ROOT/substrate/scripts/agent-supervisor.sh}"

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
cleanup() { chmod -R u+w "$SCRATCH" 2>/dev/null; rm -rf "$SCRATCH"; }
trap cleanup EXIT

export AGENT_SUPERVISOR_LIB_ONLY=1
export AGENT_IDENTITIES_DIR="$SCRATCH/identities"
export AGENT_IDENTITIES_ARCHIVE_DIR="$SCRATCH/identities-archive"
export DORMANCY_STATE_DIR="$SCRATCH/.state"
export AGENT_SUPERVISOR_CONF=/dev/null
mkdir -p "$AGENT_IDENTITIES_DIR" "$AGENT_IDENTITIES_ARCHIVE_DIR" "$DORMANCY_STATE_DIR"

# shellcheck source=/dev/null
source "$SUPERVISOR"
LOG="$SCRATCH/log"
log() { printf '%s\n' "$*" >> "$LOG"; }

# ---- T-01 ----
CURRENT_TEST="T-01 secrets folder deleted"
iddir="$AGENT_IDENTITIES_DIR/alpha"
mkdir -p "$iddir/secrets" "$iddir/workspace"
printf 'hunter2' > "$iddir/secrets/db-password"
printf 'key' > "$iddir/secrets/.deploy-key.abc.tmp"
chmod 600 "$iddir/secrets/db-password"
chmod 700 "$iddir/secrets"
if ! delete_identity_secrets alpha "$iddir"; then fail "returned non-zero"
elif [ -e "$iddir/secrets" ]; then fail "secrets folder still there"
elif [ ! -d "$iddir/workspace" ]; then fail "deleted more than the secrets folder"
elif ! grep -q "tray secrets) success" "$LOG"; then fail "no success log line"
else pass; fi

# ---- T-02 ----
CURRENT_TEST="T-02 no secrets folder is a no-op"
mkdir -p "$AGENT_IDENTITIES_DIR/beta"
if delete_identity_secrets beta "$AGENT_IDENTITIES_DIR/beta"; then pass; else fail "returned non-zero"; fi

# ---- T-03 ----
CURRENT_TEST="T-03 undeletable secrets stop the retire"
if [ "$(id -u)" = 0 ]; then
  printf 'SKIP: %s (root can delete anything)\n' "$CURRENT_TEST"
else
  iddir="$AGENT_IDENTITIES_DIR/gamma"
  mkdir -p "$iddir/secrets"
  printf 'x' > "$iddir/secrets/token"
  chmod 500 "$iddir/secrets"
  if delete_identity_secrets gamma "$iddir"; then fail "returned success with the folder still there"
  elif [ ! -e "$iddir/secrets/token" ]; then fail "test setup: the file was deleted anyway"
  elif ! grep -q "tray secrets) FAILED" "$LOG"; then fail "no failure log line"
  else pass; fi
  chmod 700 "$iddir/secrets"
fi

# ---- T-04 ----
CURRENT_TEST="T-04 static: retire deletes secrets before the move and stops on failure"
body="$(declare -f retire_identity)"
del_line="$(printf '%s\n' "$body" | grep -n 'delete_identity_secrets ' | head -1 | cut -d: -f1)"
move_line="$(printf '%s\n' "$body" | grep -n '_retire_identity_move ' | head -1 | cut -d: -f1)"
if [ -z "$del_line" ]; then fail "retire_identity never calls delete_identity_secrets"
elif [ -z "$move_line" ] || [ "$del_line" -ge "$move_line" ]; then fail "secrets (line $del_line) are not deleted before the folder move (line ${move_line:-?})"
elif ! printf '%s\n' "$body" | grep -q 'if ! delete_identity_secrets'; then fail "a failed delete doesn't stop the retire"
else pass; fi

# ---- T-05 ----
CURRENT_TEST="T-05 static: secrets that arrived during the move are deleted from the archive"
if ! declare -f _retire_identity_move | grep -q 'archdir:?}/secrets'; then fail "the folder move never deletes \$archdir/secrets"
else pass; fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf '  %s\n' "${FAILURES[@]}" >&2
  exit 1
fi
exit 0
