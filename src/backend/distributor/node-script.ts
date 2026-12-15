/**
 * node-script.ts — The host-side bash that moves one host's agent user onto
 * the Node pin (node-pin.ts), plus the parser for its one-line result.
 *
 * PURE-LIB: string building + parsing only. The Node reconciler ships this
 * script to the host — over the substrate SSH channel for remote hosts,
 * through the host's systemd --user manager for the co-located host — and
 * parses what comes back.
 *
 * LAYOUT (all in the box user's home; root only for missing system libraries):
 *   ~/.local/share/node/versions/<v>/   one official build per version
 *   ~/.local/bin/{node,npm,npx}         links into the pinned version's bin/
 *   versions/<v>/lib/node_modules/npm/npmrc
 *             prefix=<home>/.local      npm's builtin config in each build:
 *                                       global installs land in ~/.local/lib
 *                                       + ~/.local/bin, outside every version
 *                                       folder, so they survive a switch.
 *                                       Kept out of ~/.npmrc: that file is the
 *                                       user's, a prefix there outranks this
 *                                       one, and nvm refuses to run while it
 *                                       holds a prefix line.
 *
 * Side effect of that prefix: `npm i -g npm` fails (EEXIST on ~/.local/bin/
 * npm, the pin's link) — npm moves with the pin, not by hand.
 *
 * WHAT THE SCRIPT DOES (args: $1 = pin, $2 = optional result-file path):
 *   1. Machines the official build can't serve → `action=skipped` with a
 *      reason (not-linux, unsupported-arch, musl, no-glibc, old-glibc). The
 *      reconciler treats skipped as settled: no retry, no alert.
 *   2. node, npm and npx already link into versions/<pin> → make sure the
 *      build's npm prefix is set, `action=none`. The cheap path every converged host
 *      takes.
 *   3. versions/<pin> already on disk and its node reports the pin →
 *      repoint the links → `action=relinked`. Rollback takes this path.
 *   4. Otherwise, after preflighting disk space (a disk-full write truncates
 *      ~/.claude.json fleet-wide — refuse below NODE_MIN_FREE_KB instead), a
 *      downloader, tar and a SHA-256 tool: download the release's
 *      SHASUMS256.txt and the build for this chip, refuse any build whose
 *      hash doesn't match, unpack into a staging folder, check its node
 *      reports the pin, move it into place and link it → `action=installed`.
 *      If that node can't load a shared library (arm64 builds need
 *      libatomic.so.1) and the library's package is known, install it with
 *      apt-get/dnf as root or passwordless sudo and check again; otherwise
 *      `action=failed reason=missing-library` naming the library and why it
 *      couldn't be installed. Any other verify failure carries what node
 *      printed.
 *   5. After a relink/install, prune versions/ down to the pin plus the
 *      version the links pointed at before this run (rollback with no
 *      download), keeping any version a running process is executing.
 *
 * An existing non-link ~/.local/bin/node|npm|npx (a hand-placed binary) is
 * moved aside to <name>.pre-pin (or .pre-pin.<epoch>.<pid> when that is
 * taken), never deleted. Node installed system-wide is never touched — the
 * pinned links simply come first on PATH. A `prefix=` the user set in
 * ~/.npmrc outranks the build's and stays their choice.
 *
 * OUTPUT: exactly one `NODE_RESULT ...` line on stdout (download and unpack
 * chatter goes to ~/.cache/fleet-node/install.log). When $2 is given the
 * same line is also written there atomically (tmp + mv). Always exits 0;
 * failure is in the line. Grammar: pin-result.ts.
 *
 * FLEET_NODE_DIST overrides the download base (tests only).
 */
import { buildRemotePinCommand, parsePinResult, type PinResult } from "./pin-result.js";

export const NODE_RESULT_PREFIX = "NODE_RESULT";

/** Refuse to install below this much free space in $HOME (KiB). A build is
 *  ~30 MB to download and ~200 MB unpacked; 1 GiB leaves headroom. */
export const NODE_MIN_FREE_KB = 1024 * 1024;

/** Hard ceiling on one reconcile run (seconds). */
export const NODE_INSTALL_TIMEOUT_S = 900;

/** Ceiling per download. Two downloads (checksum list + build) plus the
 *  unpack fit inside NODE_INSTALL_TIMEOUT_S, which is also about what the
 *  co-located host's unit is capped at. */
export const NODE_DOWNLOAD_TIMEOUT_S = 360;

export const NODE_DIST_URL = "https://nodejs.org/dist";

/** Oldest glibc the official Linux builds of the pinned line run on
 *  (BUILDING.md, x64 + arm64 Tier 1). */
export const NODE_MIN_GLIBC = "2.28";

/**
 * The script body. Static — the pin and result path arrive as argv so the
 * same bytes run on every host and nothing is interpolated into shell code.
 */
export const NODE_RECONCILE_SCRIPT = `#!/bin/bash
set -u
PIN="\${1:-}"
RESULT_FILE="\${2:-}"
DIST="\${FLEET_NODE_DIST:-${NODE_DIST_URL}}"
BIN_DIR="$HOME/.local/bin"
VDIR="$HOME/.local/share/node/versions"
TARGET="$VDIR/$PIN"
WORK="$HOME/.cache/fleet-node"
LOG="$WORK/install.log"
TOOLS="npm npx node"

emit() {
  line="NODE_RESULT $*"
  printf '%s\\n' "$line"
  if [ -n "$RESULT_FILE" ]; then
    mkdir -p "$(dirname "$RESULT_FILE")" 2>/dev/null
    printf '%s\\n' "$line" > "$RESULT_FILE.tmp.$$" && mv -f "$RESULT_FILE.tmp.$$" "$RESULT_FILE"
  fi
  exit 0
}

clean() { printf '%s' "$1" | tr '\\r\\n\\t' '   ' | cut -c1-300; }

if ! printf '%s' "$PIN" | grep -Eq '^[0-9]+\\.[0-9]+\\.[0-9]+$'; then
  emit "action=failed wanted=invalid found=unknown reason=bad-pin detail=pin must be MAJOR.MINOR.PATCH"
fi

# ---- machines the official build can't serve: skipped, never retried ----
if [ "$(uname -s)" != "Linux" ]; then
  emit "action=skipped wanted=$PIN found=unknown reason=not-linux detail=$(clean "$(uname -s)")"
fi
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) emit "action=skipped wanted=$PIN found=unknown reason=unsupported-arch detail=no official build for $(clean "$(uname -m)")" ;;
esac
# glibc decides; a musl loader merely installed beside it (apt install musl)
# doesn't make this a musl machine.
GLIBC="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')"
if [ -z "$GLIBC" ]; then
  if ldd --version 2>&1 | head -n1 | grep -qi musl || ls /lib/ld-musl-* >/dev/null 2>&1; then
    emit "action=skipped wanted=$PIN found=unknown reason=musl detail=official builds need glibc"
  fi
  emit "action=skipped wanted=$PIN found=unknown reason=no-glibc detail=could not read the glibc version"
fi
if ! printf '%s\\n%s\\n' "${NODE_MIN_GLIBC}" "$GLIBC" | sort -V -C 2>/dev/null; then
  emit "action=skipped wanted=$PIN found=unknown reason=old-glibc detail=glibc $(clean "$GLIBC") is older than ${NODE_MIN_GLIBC}"
fi

# Compare canonical paths so a symlinked $HOME can't make a converged host
# look unconverged.
canon() { readlink -f "$1" 2>/dev/null || printf '%s' "$1"; }
VDIR_R="$(canon "$VDIR")"

# What node the links pointed at before this run.
CUR=""
if [ -L "$BIN_DIR/node" ]; then
  CUR="$(canon "$BIN_DIR/node")"
  case "$CUR" in
    "$VDIR_R"/*/bin/node) FOUND="\${CUR#"$VDIR_R"/}"; FOUND="\${FOUND%%/*}" ;;
    *) FOUND="unmanaged" ;;
  esac
elif [ -e "$BIN_DIR/node" ]; then
  FOUND="unmanaged"
else
  FOUND="none"
fi

link_ok() {
  [ -L "$BIN_DIR/$1" ] && [ -e "$TARGET/bin/$1" ] && [ "$(canon "$BIN_DIR/$1")" = "$(canon "$TARGET/bin/$1")" ]
}
on_pin() {
  for t in $TOOLS; do link_ok "$t" || return 1; done
  [ -x "$TARGET/bin/node" ]
}

# Global installs go outside every version folder: npm's builtin config in
# the build ($1) points them at ~/.local.
NPM_NOTE=""
builtin_npmrc() { printf '%s' "$1/lib/node_modules/npm/npmrc"; }
ensure_npm_prefix() {
  f="$(builtin_npmrc "$1")"
  grep -qxF "prefix=$HOME/.local" "$f" 2>/dev/null && return 0
  if [ -d "$(dirname "$f")" ] && printf 'prefix=%s\\n' "$HOME/.local" > "$f.fleet-tmp.$$" 2>/dev/null && mv -f "$f.fleet-tmp.$$" "$f" 2>/dev/null; then
    NPM_NOTE=", npm prefix set"
  else
    rm -f "$f.fleet-tmp.$$" 2>/dev/null
    NPM_NOTE=", could not set npm prefix"
  fi
}

if on_pin; then
  ensure_npm_prefix "$TARGET"
  emit "action=none wanted=$PIN found=$PIN detail=already on pin$NPM_NOTE"
fi

# The version the links pointed at before this run — kept by the prune step
# so a rollback is a relink with no download.
PREV=""
case "$FOUND" in
  none|unmanaged) ;;
  *) [ -x "$VDIR/$FOUND/bin/node" ] && PREV="$FOUND" ;;
esac

mkdir -p "$WORK" "$BIN_DIR" "$VDIR"

# One reconcile at a time per host. A server restart mid-install does not
# kill the host-side run (no tty, closed channel), so the next startup sweep
# could otherwise start a second one racing on the same paths. A busy host
# reports failed/busy and is retried on the normal backoff.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$WORK/lock"
  flock -n 9 || emit "action=failed wanted=$PIN found=$FOUND reason=busy detail=another node reconcile is running on this host"
else
  LOCKDIR="$WORK/lock.d"
  if ! mkdir "$LOCKDIR" 2>/dev/null; then
    # No flock: a lock dir older than the run ceiling is stale.
    if [ -n "$(find "$LOCKDIR" -maxdepth 0 -mmin +${Math.ceil(NODE_INSTALL_TIMEOUT_S / 60) + 5} 2>/dev/null)" ]; then
      rm -rf "$LOCKDIR"; mkdir "$LOCKDIR" 2>/dev/null
    else
      emit "action=failed wanted=$PIN found=$FOUND reason=busy detail=another node reconcile is running on this host"
    fi
  fi
  trap 'rmdir "$LOCKDIR" 2>/dev/null' EXIT
fi

# A version is in use while any process is executing its node. Its folder is
# kept until a later prune finds it idle, so nothing running loses its files.
in_use() {
  f_r="$(canon "$1/bin/node")"
  for p in /proc/[0-9]*; do
    [ "$(readlink "$p/exe" 2>/dev/null)" = "$f_r" ] && return 0
  done
  return 1
}

# Staging left by an interrupted run (we hold the lock, so none is live).
for d in "$VDIR"/.partial-*; do
  [ -e "$d" ] || continue
  in_use "$d" || rm -rf "$d" 2>/dev/null
done

reports_pin() {
  [ "$("$1/bin/node" --version 2>/dev/null | head -n1)" = "v$PIN" ]
}

relink() {
  for t in $TOOLS; do
    l="$BIN_DIR/$t"
    # A hand-placed binary is moved aside, never deleted.
    if [ -e "$l" ] && [ ! -L "$l" ]; then
      aside="$l.pre-pin"
      if [ -e "$aside" ] || [ -L "$aside" ]; then aside="$l.pre-pin.$(date +%s).$$"; fi
      mv -n "$l" "$aside" 2>/dev/null
      [ -e "$l" ] && return 1
    fi
    ln -sfn "$TARGET/bin/$t" "$l.fleet-tmp.$$" && mv -Tf "$l.fleet-tmp.$$" "$l" || return 1
  done
}

prune() {
  PRUNED=""
  for d in "$VDIR"/*; do
    [ -d "$d" ] || continue
    v="$(basename "$d")"
    case "$v" in
      "$PIN"|"$PREV") continue ;;
    esac
    printf '%s' "$v" | grep -Eq '^[0-9]+\\.[0-9]+\\.[0-9]+$' || continue
    in_use "$d" && continue
    if rm -rf "$d" 2>/dev/null; then PRUNED="\${PRUNED:+$PRUNED,}$v"; fi
  done
  printf '%s' "$PRUNED"
}

finish() {
  # $1 = action, $2 = detail
  relink || emit "action=failed wanted=$PIN found=$FOUND reason=relink-failed detail=could not link $BIN_DIR to $PIN"
  on_pin && reports_pin "$TARGET" || emit "action=failed wanted=$PIN found=$FOUND reason=verify-failed detail=links do not run $PIN after the switch"
  ensure_npm_prefix "$TARGET"
  P="$(prune)"
  emit "action=$1 wanted=$PIN found=$FOUND pruned=\${P:-none} detail=$2$NPM_NOTE"
}

if [ -x "$TARGET/bin/node" ] && reports_pin "$TARGET"; then
  finish relinked "pinned version already on disk"
fi
# A pinned folder that can't report its version is broken — set it aside and
# start over, unless something is still running from it.
if [ -e "$TARGET" ] || [ -L "$TARGET" ]; then
  in_use "$TARGET" && emit "action=failed wanted=$PIN found=$FOUND reason=verify-failed detail=$PIN on disk does not report its version but is in use"
  mv -T "$TARGET" "$VDIR/.partial-broken-$$" 2>/dev/null && rm -rf "$VDIR/.partial-broken-$$" 2>/dev/null
  { [ -e "$TARGET" ] || [ -L "$TARGET" ]; } && emit "action=failed wanted=$PIN found=$FOUND reason=install-failed detail=could not clear the broken $TARGET"
fi

AVAIL_KB="$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2 {print $4}')"
if [ -n "$AVAIL_KB" ] && [ "$AVAIL_KB" -lt ${NODE_MIN_FREE_KB} ] 2>/dev/null; then
  emit "action=failed wanted=$PIN found=$FOUND reason=low-disk detail=\${AVAIL_KB}KiB free in $HOME, need ${NODE_MIN_FREE_KB}KiB"
fi

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --connect-timeout 20 --max-time ${NODE_DOWNLOAD_TIMEOUT_S} "$1" -o "$2" >>"$LOG" 2>&1; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { TO=""; command -v timeout >/dev/null 2>&1 && TO="timeout ${NODE_DOWNLOAD_TIMEOUT_S}"; $TO wget -q --timeout=60 --tries=2 -O "$2" "$1" >>"$LOG" 2>&1; }
else
  emit "action=failed wanted=$PIN found=$FOUND reason=no-downloader detail=neither curl nor wget on PATH"
fi
command -v tar >/dev/null 2>&1 || emit "action=failed wanted=$PIN found=$FOUND reason=no-tar detail=tar not on PATH"
if command -v sha256sum >/dev/null 2>&1; then
  sha() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  sha() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  emit "action=failed wanted=$PIN found=$FOUND reason=no-checksum-tool detail=neither sha256sum nor shasum on PATH"
fi
if command -v xz >/dev/null 2>&1; then EXT=tar.xz; TFLAG=J; else EXT=tar.gz; TFLAG=z; fi

FILE="node-v$PIN-linux-$ARCH.$EXT"
SUMS="$WORK/SHASUMS256.txt"
TB="$WORK/$FILE"
: > "$LOG"
rm -f "$SUMS" "$TB"
if ! fetch "$DIST/v$PIN/SHASUMS256.txt" "$SUMS" || [ ! -s "$SUMS" ]; then
  rm -f "$SUMS"
  emit "action=failed wanted=$PIN found=$FOUND reason=download-failed detail=checksum list: $(clean "$(tail -n 3 "$LOG" 2>/dev/null)")"
fi
WANT="$(awk -v f="$FILE" '$2 == f {print $1}' "$SUMS")"
rm -f "$SUMS"
if ! printf '%s' "$WANT" | grep -Eq '^[0-9a-f]{64}$'; then
  emit "action=failed wanted=$PIN found=$FOUND reason=no-checksum detail=release lists no checksum for $FILE"
fi
if ! fetch "$DIST/v$PIN/$FILE" "$TB" || [ ! -s "$TB" ]; then
  rm -f "$TB"
  emit "action=failed wanted=$PIN found=$FOUND reason=download-failed detail=$FILE: $(clean "$(tail -n 3 "$LOG" 2>/dev/null)")"
fi
GOT="$(sha "$TB")"
if [ "$GOT" != "$WANT" ]; then
  rm -f "$TB"
  emit "action=failed wanted=$PIN found=$FOUND reason=checksum-mismatch detail=$FILE hash $(clean "$GOT") is not the published $WANT"
fi

STAGE="$VDIR/.partial-$PIN-$$"
rm -rf "$STAGE"; mkdir -p "$STAGE"
if ! tar -x"$TFLAG"f "$TB" -C "$STAGE" --strip-components=1 >>"$LOG" 2>&1; then
  rm -rf "$STAGE" "$TB"
  emit "action=failed wanted=$PIN found=$FOUND reason=extract-failed detail=$(clean "$(tail -n 3 "$LOG" 2>/dev/null)")"
fi
rm -f "$TB"
# Shared libraries the unpacked node can't load (space-separated), from ldd,
# else from node's own loader error. Official arm64 builds link libatomic.so.1,
# which stock Ubuntu cloud images don't ship.
missing_libs() {
  local m
  # Only "<lib> => not found" lines: a present-but-too-old library is also
  # "not found" (a version line naming node itself), and no package fixes that.
  m="$(ldd "$1/bin/node" 2>/dev/null | awk '$2 == "=>" && $3 == "not" {print $1}')"
  [ -n "$m" ] || m="$("$1/bin/node" --version 2>&1 | sed -n 's/.*error while loading shared libraries: \\([^:]*\\):.*/\\1/p')"
  [ -n "$m" ] && printf '%s\\n' "$m" | sort -u | tr '\\n' ' ' | sed 's/ *$//'
}
# Install the system packages behind the libraries in $1 when this user is
# root or a passwordless sudoer (the sweep's SSH user normally is). Sets LIBNOTE
# on success, LIBWHY on failure. Worst case ~5 minutes (lock waits of 60s, an
# update capped at 120s), so it only starts while that still fits the run's
# ${NODE_INSTALL_TIMEOUT_S}s ceiling — being killed mid-dpkg would be worse than a retry.
install_libs() {
  local PM PKGS SUDO TO APT LOCK l p
  if command -v apt-get >/dev/null 2>&1; then PM=apt
  elif command -v dnf >/dev/null 2>&1; then PM=dnf
  else LIBWHY="no apt-get or dnf to install it with"; return 1; fi
  PKGS=""
  for l in $1; do
    case "$PM:$l" in
      apt:libatomic.so.1) p=libatomic1 ;;
      dnf:libatomic.so.1) p=libatomic ;;
      *) LIBWHY="no known package for $l"; return 1 ;;
    esac
    PKGS="$PKGS $p"
  done
  if [ "$(id -u)" = 0 ]; then SUDO=""
  elif sudo -n true 2>/dev/null; then SUDO="sudo -n"
  else LIBWHY="no root or passwordless sudo to install$PKGS"; return 1; fi
  if [ "$SECONDS" -gt $((${NODE_INSTALL_TIMEOUT_S} - 360)) ]; then
    LIBWHY="not enough time left this run to install$PKGS, next retry will"; return 1
  fi
  TO=""; command -v timeout >/dev/null 2>&1 && TO="timeout 240"
  echo "installing$PKGS so node can load $1" >>"$LOG"
  if [ "$PM" = apt ]; then
    APT="$SUDO env DEBIAN_FRONTEND=noninteractive apt-get"
    LOCK="-o DPkg::Lock::Timeout=60"
    $APT install -y -q $LOCK --no-install-recommends $PKGS >>"$LOG" 2>&1 ||
      { $SUDO \${TO:+timeout 120} env DEBIAN_FRONTEND=noninteractive apt-get update -q $LOCK >>"$LOG" 2>&1
        $APT install -y -q $LOCK --no-install-recommends $PKGS >>"$LOG" 2>&1; }
  else
    $SUDO $TO dnf install -y -q $PKGS >>"$LOG" 2>&1
  fi || { LIBWHY="installing$PKGS failed: $(tail -n 3 "$LOG" 2>/dev/null)"; return 1; }
  LIBNOTE=" (installed$PKGS so it could run)"
}

LIBNOTE=""
LIBWHY=""
if ! reports_pin "$STAGE"; then
  MISSING="$(missing_libs "$STAGE")"
  if [ -z "$MISSING" ] || ! install_libs "$MISSING" || ! reports_pin "$STAGE"; then
    SAYS="$("$STAGE/bin/node" --version 2>&1 | head -n 3)"
    MISSING="$(missing_libs "$STAGE")"
    rm -rf "$STAGE"
    if [ -n "$MISSING" ]; then
      emit "action=failed wanted=$PIN found=$FOUND reason=missing-library detail=node needs $(clean "$MISSING" | sed 's/ /, /g'), not installed on this host$LIBNOTE: $(clean "\${LIBWHY:-no package tried for it}")"
    fi
    emit "action=failed wanted=$PIN found=$FOUND reason=verify-failed detail=unpacked node does not report v$PIN$LIBNOTE, it printed: $(clean "\${SAYS:-nothing}")"
  fi
fi
ensure_npm_prefix "$STAGE"
mv -T "$STAGE" "$TARGET" 2>>"$LOG" || { rm -rf "$STAGE"; emit "action=failed wanted=$PIN found=$FOUND reason=install-failed detail=could not move the build into $TARGET"; }

finish installed "installed official $FILE$LIBNOTE"
`;

/** The last `NODE_RESULT` line in the output, parsed (null if none). */
export function parseNodeResult(output: string | null): PinResult | null {
  return parsePinResult(NODE_RESULT_PREFIX, output);
}

/** The one-line remote command for the SSH path (see buildRemotePinCommand). */
export function buildRemoteNodeCommand(pin: string): string {
  return buildRemotePinCommand(NODE_RECONCILE_SCRIPT, pin, "NODE_EXIT");
}
