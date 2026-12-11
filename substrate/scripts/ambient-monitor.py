#!/usr/bin/env python3
"""ambient-monitor — the single launcher that runs the ambient watchers.

Usage:
  ambient-monitor <identity_dir>                                  # stdout mode (legacy)
  ambient-monitor <identity_dir> --inject-to <tmux-session> \\
                                 --harness-pid <pid>              # inject mode

What this replaces: the separate on-wake Monitor invocations (relay receiver,
wake-up scheduler, file-watch; the context watch has since been retired). This
launcher spawns the pieces as subprocesses, delivers each wake line to the agent, and forwards
SIGTERM/SIGINT/SIGHUP to the children on shutdown so each piece — most importantly
the relay receiver's message-cursor flush — gets its graceful-shutdown behavior.

TWO DELIVERY MODES (see shape-supervisor-owns-ambient-monitor.md):

  stdout mode (no --inject-to) — the original arrangement. The launcher is itself a
  harness-started Monitor; wake lines go to stdout and the harness turns each line
  into an async wake. Retained because it still works and because the four pieces
  are unchanged, but no longer how the fleet runs.

  inject mode (--inject-to + --harness-pid) — the launcher runs OUTSIDE the harness,
  started by the agent-supervisor alongside the session it brought up. There is no
  harness-owned Monitor to raise events through, so each wake line is DELIVERED INTO
  the session by pasting it as a <task-notification> envelope. Why this exists at all:
  one app instance is barred from having the Monitor tool present in harnesses, so
  its identities cannot receive real monitor events. Real monitor events are strictly
  more reliable and would be preferred if they were available anywhere we need them —
  injection is a constraint, never a preference.

INJECTED EVENTS ARE HONESTLY SYNTHETIC. They use the <task-notification> envelope
because that shape is already recognized, but they do NOT impersonate a real harness
task: no forged task id (real ones are `b`+8 base36 for background tasks, `a`+16 hex
for subagents), and no `[ambient]` prefix (that marker exists solely so the app's
ambient-filter can hide a REAL background task from its isWorking count — with no
background task present, claiming it would state something false). The summary names
what the event actually is. Identities are primed for this at load time by the id
skill, which is what makes honesty work where disguise would otherwise be needed:
an agent told at load time that the supervisor runs its watchers externally treats
these as legitimate, where the same thing arriving cold would invite suspicion.

Design rules (see shape-mega-monitor.md in the box-maintainer role's bounty folder):
  - Dumb dispatch on WHAT the children do. The launcher never interprets what
    any child emits; it only forwards output lines and manages child processes.
    No policy about content, no config surface, no per-message logic.
  - The launcher OWNS one narrow bit of identity-type-based applicability: it
    reads the identity's frontmatter for `coordinator: true` at startup, and
    that ONE bit drives two spawn-time decisions — skip the file-watch
    piece (coordinators don't hold role or identity file in context), and
    spawn a SECOND wakeup-scheduler pointed at the role folder (so role-general
    schedules fire on the coord). Actors: recv, scheduler, file-watch, inbox.
    Coordinators: recv, identity-scoped scheduler, role-scoped scheduler, inbox —
    no file-watch. The bit lives here so the four pieces themselves stay
    100% pristine on the coord axis.
  - On child death or failed start: emit a wake line naming which piece and why,
    keep the surviving children running. NEVER auto-restart — silent recovery
    would mask bugs and rot the debugging trail.
  - On our own shutdown: forward the signal to all children BEFORE dying, and
    give them a bounded grace window to shut down cleanly (cursor flushes, etc.).
    After the grace window, escalate to SIGKILL so we don't hang forever if a
    child ignores the signal.
  - The relay receiver is CRITICAL: its death emits an unmistakably-loud wake
    line, because losing it means the identity is fully deaf to inbound messages.
    (Not a separate policy — a note about how the death-wake line is formatted.)

Vendored into the app's substrate and distributed to every host running agent
substrate. Stdlib only.
"""

import hashlib
import json
import os
import re
import sys
import signal
import subprocess
import tempfile
import threading
import time
import pathlib

GRACE_SECONDS = 10  # window we give children to shut down cleanly on our own shutdown
REAP_POLL_SECONDS = 1  # how often the reap loop checks for dead children

# ---------------------------------------------------------------- args + paths
def _usage(msg=None):
    if msg:
        print("ambient-monitor: %s" % msg, file=sys.stderr)
    print("usage: ambient-monitor <identity_dir> "
          "[--inject-to <tmux-session> --harness-pid <pid>]", file=sys.stderr)
    sys.exit(2)


_argv = sys.argv[1:]
if not _argv:
    _usage()

_positional = []
INJECT_SESSION = None
INJECT_HARNESS_PID = None
_i = 0
while _i < len(_argv):
    a = _argv[_i]
    if a == "--inject-to":
        if _i + 1 >= len(_argv):
            _usage("--inject-to requires a tmux session name")
        INJECT_SESSION = _argv[_i + 1]
        _i += 2
    elif a == "--harness-pid":
        if _i + 1 >= len(_argv):
            _usage("--harness-pid requires a pid")
        try:
            INJECT_HARNESS_PID = int(_argv[_i + 1])
        except ValueError:
            _usage("--harness-pid must be an integer, got %r" % _argv[_i + 1])
        _i += 2
    elif a.startswith("-"):
        _usage("unknown flag %r" % a)
    else:
        _positional.append(a)
        _i += 1

if len(_positional) != 1:
    _usage("expected exactly one identity_dir, got %d" % len(_positional))

# Inject mode requires BOTH flags. Accepting --inject-to alone would leave us with no
# harness to watch, so the launcher could outlive the session it serves — the exact
# orphan-watcher failure the shape names as unacceptable. Fail loud at startup instead.
if (INJECT_SESSION is None) != (INJECT_HARNESS_PID is None):
    _usage("--inject-to and --harness-pid must be given together")

INJECT_MODE = INJECT_SESSION is not None

IDENTITY_DIR = pathlib.Path(_positional[0]).expanduser().resolve()
if not IDENTITY_DIR.is_dir():
    print("ambient-monitor: identity_dir does not exist or is not a directory: %s"
          % IDENTITY_DIR, file=sys.stderr)
    sys.exit(2)

IDENTITY_NAME = IDENTITY_DIR.name
HOME = pathlib.Path.home()

# ---------------------------------------------------------- harness-pid capture
# Orphan-monitor guard, defense-in-depth. We (the launcher) walk up TWO PPid
# levels to find the harness (Claude Code) process: our direct parent is the
# bash-c wrapper the Monitor tool spawns, and its parent is Claude. The wrapper
# stays alive as a waiter even after Claude dies, so a bare $PPID check would
# never fire. We watch Claude ourselves in _harness_watch() below, AND we
# propagate the captured PID to every child via AMBIENT_MONITOR_HARNESS_PID so
# they can honor it too (each of the four watchers has env-override logic).
# Belt-and-suspenders: launcher-side check triggers _do_shutdown so children get
# cursor-flush grace; child-side check is a safety net for the case where the
# launcher itself is force-killed without a chance to shut down cleanly.
# See bounty orphan-monitor-self-suicide-check for original context.
#
# In INJECT MODE the grandparent walk is meaningless — our parent is the supervisor, not
# the harness — so the supervisor tells us the harness PID explicitly via --harness-pid
# and we use that verbatim. The self-termination property is identical either way: we
# watch the harness process and shut down cleanly when it goes, so a watcher can never
# outlive the session it serves.
HARNESS_PID = None
if INJECT_MODE:
    HARNESS_PID = INJECT_HARNESS_PID
else:
    try:
        with open("/proc/%d/status" % os.getppid()) as f:
            for line in f:
                if line.startswith("PPid:"):
                    p = int(line.split()[1])
                    if p > 1:
                        HARNESS_PID = p
                    break
    except (OSError, ValueError):
        pass

# --------------------------------------------------- relay account discovery
# Enumerate relay accounts BY CONTENT, not filename. Any *.json file at
# <idroot>/ or <idroot>/*/ that contains base + user_id + password keys is
# treated as a Matrix relay account. State dir = same folder as the cred file,
# named after the filename stem + "-state" (so relay.json → relay-state/,
# relay-work.json → relay-work-state/, work/relay.json →
# work/relay-state/).
#
# Why content-based instead of a narrower filename glob: agents self-registering
# on secondary homeservers name their cred files however feels natural at the
# time (someone/relay-work.json, etc.). A wider glob + a strict content
# filter picks up whatever they choose without prescribing a naming convention.
# The old exactly-relay.json / <subdir>/relay.json layout is a strict subset —
# every previous identity keeps working because "relay" + "-state" = the
# existing "relay-state" folder.
#
# recv.sh needs STATE_DIR to exist before it launches. Its cred resolver walks
# `$(dirname $STATE_DIR)/relay.json` by default, so we ALSO set RELAY_CREDS
# explicitly to the exact file (recv.sh L19 honors this env var) — that way the
# resolver doesn't have to guess when the filename is anything other than
# relay.json.
RELAY_REQUIRED_KEYS = ("base", "user_id", "password")


def _looks_like_relay_creds(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    return all(isinstance(data.get(k), str) and data[k] for k in RELAY_REQUIRED_KEYS)


def _discover_relay_accounts(idroot):
    """Return list of (cred_path, state_dir, label) for every relay account.
    Enumerates one level deep. Deterministic (sorted) so wake lines + metric
    labels stay stable across launches.
    """
    accounts = []
    candidates = sorted(idroot.glob("*.json")) + sorted(idroot.glob("*/*.json"))
    for c in candidates:
        if not c.is_file() or not _looks_like_relay_creds(c):
            continue
        state_dir = c.parent / (c.stem + "-state")
        # Label mirrors the supervisor's matrix_peek account naming: filename
        # stem at top level; "<subdir>/<stem>" when nested one deep.
        if c.parent == idroot:
            label = c.stem
        else:
            label = "%s/%s" % (c.parent.name, c.stem)
        accounts.append((c, state_dir, label))
    return accounts


RELAY_ACCOUNTS = _discover_relay_accounts(IDENTITY_DIR)
for _, _sd, _ in RELAY_ACCOUNTS:
    _sd.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------- coord detection
# Canonical `roles:` frontmatter parser — a verbatim copy of
# substrate/scripts/tests/fixtures/roles_frontmatter_reference.py; keep in sync
# (tests/roles-frontmatter-conformance.test.sh runs every case against it).
# The singular `role:` key is NOT read.
_ROLES_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def _parse_roles_frontmatter(text):
    lines = text.lstrip("\ufeff").replace("\r\n", "\n").split("\n")
    if not lines or lines[0].strip() != "---":
        return []
    end = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end = i
            break
    if end is None:
        return []

    def clean(s):
        s = re.sub(r"\s+#.*$", "", s).strip()
        return s.strip("\"'").strip()

    raw = []
    for i in range(1, end):
        m = re.match(r"^roles:(.*)$", lines[i])
        if not m:
            continue
        inline = re.sub(r"(^|\s)#.*$", "", m.group(1)).strip()
        if inline in ("~", "null", "Null", "NULL"):
            break  # YAML null (`roles: ~` / `roles: null`): zero roles
        if inline:
            if inline.startswith("[") and inline.endswith("]"):
                inline = inline[1:-1]
            raw = [clean(p) for p in inline.split(",")]
        else:
            for j in range(i + 1, end):
                s = lines[j].strip()
                if not s or s.startswith("#"):
                    continue
                m2 = re.match(r"^-\s*(.*)$", s)
                if not m2:
                    break
                raw.append(clean(m2.group(1)))
        break

    out = []
    for r in raw:
        if r and _ROLES_SLUG_RE.match(r) and r not in out:
            out.append(r)
    return out


def _read_frontmatter(identity_file):
    """Return (roles, is_coordinator) parsed from the identity file's YAML frontmatter.
    Frontmatter is the block between the FIRST two `---` fence lines. Missing file /
    missing frontmatter / no roles → ([], False). No roles is a normal state (a
    plain agent), not a problem; for real setup failures the launcher stays quiet
    and lets pieces surface their own diagnostics (file-watch logs to stderr into
    the ambient-monitor log).

    `roles` comes from `_parse_roles_frontmatter` (copy of the reference parser):
    every role listed under `roles:`, invalid slugs dropped, deduped in order. The
    singular `role:` key is NOT read. The roles are only logged. Encoding is `utf-8-sig`
    so a UTF-8 BOM (Windows notepad-style) doesn't silently mask the first fence
    line.
    """
    try:
        with open(identity_file, encoding="utf-8-sig") as f:
            text = f.read()
    except (OSError, UnicodeDecodeError):
        return [], False
    roles = _parse_roles_frontmatter(text)
    lines = text.splitlines()
    fences = [i for i, ln in enumerate(lines) if ln.strip() == "---"]
    if len(fences) < 2:
        return roles, False
    is_coord = False
    for line in lines[fences[0] + 1: fences[1]]:
        # Strict coordinator detection: top-level YAML key (col 0), unquoted bare
        # `true`, optionally followed by a trailing YAML comment. Matches the id
        # skill body's coordinator-mode strict-detection rule verbatim.
        if re.match(r"^coordinator:\s*true\s*(#.*)?$", line):
            is_coord = True
    return roles, is_coord


IDENTITY_FILE = IDENTITY_DIR / ("%s.md" % IDENTITY_NAME)
ROLE_NAMES, IS_COORDINATOR = _read_frontmatter(IDENTITY_FILE)

# --------------------------------------------------------------- child specs
# Build the child list based on identity type. The launcher owns exactly ONE bit
# of policy — coordinator-vs-actor — and uses it here at spawn time. From this
# point on, dispatch is dumb: each entry in CHILDREN just gets spawned and
# forwarded.
#
# `relay_cred_path` on relay-receiver specs is the marker the hot-reload rescan
# uses to diff on-disk cred files against currently-running receivers — see
# _rescan_relay_accounts() below.
def _relay_spec(cred_path, state_dir, label):
    return {
        "name": "relay-receiver:%s" % label,
        "cmd": ["bash", str(HOME / "fleet/skills/agent-relay/recv.sh")],
        "env_extra": {
            "STATE_DIR": str(state_dir),
            "SINCE_FILE": str(state_dir / "since"),
            "RELAY_CREDS": str(cred_path),
        },
        "critical": True,
        "relay_cred_path": str(cred_path),
    }


CHILDREN = []
for _cred_path, _state_dir, _label in RELAY_ACCOUNTS:
    CHILDREN.append(_relay_spec(_cred_path, _state_dir, _label))
CHILDREN.append({
    "name": "wakeup-scheduler",
    "cmd": ["python3", str(HOME / ".local/bin/wakeup-scheduler"), str(IDENTITY_DIR)],
    "env_extra": {},
    "critical": False,
})

# Phase 126: per-role wakeup-scheduler spawn removed — scheduled-agents scheduler in agent-supervisor.sh handles role-general schedules at host scope (D-16(a)). file-watch runs for BOTH coordinators and actors now.
CHILDREN.append({
    "name": "file-watch",
    "cmd": ["python3", str(HOME / ".local/bin/file-watch"), str(IDENTITY_DIR)],
    "env_extra": {},
    "critical": False,
})

# Shape agent-supervisor-inbox: fifth child = inbox-watcher. Delivers inbox-dropped
# messages (from any process on the box) into the pane through the SAME paste
# discipline the other four use, closing the "two writers, one pane, no shared lock"
# hole for the inbox pathway. Gated on INJECT_MODE: in stdout mode (legacy, no longer
# how the fleet runs) the parent has no paste path, so RAW-PASTE-FILE dispatch would
# be a no-op — simpler to not spawn the child at all there. critical=True because a
# dead inbox-watcher means every subsequent inbox drop sits unprocessed until the
# next harness recycle — same "identity is deaf to a class of inbound" severity as a
# dead relay receiver. The loud triple-warn death wake is appropriate; the
# single-warn non-critical wake buried amid other output risks the operator missing
# that inbox delivery is broken fleet-wide.
if INJECT_MODE:
    CHILDREN.append({
        "name": "inbox-watcher",
        "cmd": ["python3", str(HOME / ".local/bin/inbox-watcher"), str(IDENTITY_DIR)],
        "env_extra": {},
        "critical": True,
    })

# ---------------------------------------------------------------------- I/O
# stdout is the wake stream: every line becomes an async wake to the agent.
# stderr is the harness's output file for this Monitor: readable via the Read
# tool, but NOT a wake stream. Children's stderr routes to our stderr; our own
# diagnostics also go there. Wake lines go to stdout ONLY.
_stdout_lock = threading.Lock()
_stderr_lock = threading.Lock()


def emit_diag(msg):
    with _stderr_lock:
        sys.stderr.write("ambient-monitor: " + msg.rstrip("\n") + "\n")
        sys.stderr.flush()


# ------------------------------------------------------- injection (inject mode)
# Deliver a wake line INTO the harness by pasting a <task-notification> envelope into
# its tmux pane. Reuses the paste discipline the supervisor's resume-nudge arrived at
# after a series of real observed failures (see agent-supervisor.sh submit_resume_nudge):
#
#   * load-buffer + paste-buffer -p (bracketed paste) rather than send-keys -l. Ink
#     drops plain typed bytes when it is mid-render; bracketed paste survives that.
#   * Enter as a SEPARATE call after a short settle, because the paste can land while
#     the keystroke that commits it does not.
#   * Enter-only retries — never a re-paste. A leading C-c or a second paste would wipe
#     or double a paste that actually succeeded, which is precisely the bug that made
#     the nudge's original retry loop unable to converge.
#
# Deliberately NOT here (shape § Scope OUT — "making delivery robust"): transcript
# verification, acknowledgement, queueing of undelivered events. We reuse what is proven
# and ship; hardening is a later pass driven by real observed problems. What we do NOT
# trade away is visibility — a delivery that fails is recorded loudly on stderr, because
# an unreliable mechanism whose failures are invisible is a system that quietly stops
# working and nobody notices.
ENVELOPE_SUMMARY = "Ambient watcher event (%s) — delivered by agent-supervisor" % IDENTITY_NAME
INJECT_SETTLE_SECONDS = 0.5
INJECT_ENTER_RETRIES = 3
INJECT_ENTER_SPACING_SECONDS = 2
_inject_lock = threading.Lock()


def _tmux(*args, timeout=10):
    """Run a tmux command with a bounded timeout. Returns True on clean exit.
    Bounded because a wedged tmux server would otherwise hang the delivery thread
    indefinitely and stall every subsequent event behind it.
    """
    try:
        r = subprocess.run(("tmux",) + args, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=timeout)
        return r.returncode == 0
    except (subprocess.TimeoutExpired, OSError):
        return False


def _envelope(event_text):
    return (
        "<task-notification>\n"
        "<summary>%s</summary>\n"
        "<event>%s</event>\n"
        "</task-notification>"
    ) % (ENVELOPE_SUMMARY, event_text.rstrip("\n"))


def _harness_alive():
    """True if the harness we were told to inject into is still running.

    Restores a safety property the old stdout channel had implicitly. Under stdout
    delivery the pipe was OWNED by the harness's Monitor, so it became undeliverable
    at the exact moment the harness died — you could not write into a dead session
    because the channel died first. A tmux pane has the opposite property: it OUTLIVES
    the harness. Pasting into it after the harness is gone hands the text to whatever
    now owns the pane — a bash prompt — which then executes it. Since wake lines
    embed arbitrary text (relay message bodies verbatim), that is a shell-execution
    hazard, not just cosmetic noise.
    """
    if HARNESS_PID is None:
        return False
    try:
        os.kill(HARNESS_PID, 0)
        return True
    except OSError:
        return False


def _inject(event_text, envelope=True):
    """Paste one wake line into the harness pane. Serialized: two concurrent pastes
    would interleave in the tmux paste buffer and produce one corrupt turn instead of
    two clean ones.

    envelope=True (default) wraps event_text in the <task-notification> envelope — the
    long-standing path for watcher events (relay DMs, scheduled wake-ups,
    role/identity-file edits). envelope=False pastes event_text verbatim with
    no wrapping — the path for inbox-watcher messages, which ARE user speech and must
    not carry the "not from the user" envelope semantics (see shape-agent-supervisor-
    inbox.md). Bracketed paste, pane-at-shell guard, Enter-with-retries all apply
    uniformly regardless of envelope choice.
    """
    payload = _envelope(event_text) if envelope else event_text
    with _inject_lock:
        # Checked inside the lock and as late as possible: shutdown races mean a
        # queued event can reach here after the harness has already gone (children
        # emitting final lines, the reap loop noticing deaths it caused). A residual
        # TOCTOU window remains -- the pane-command guard below is the backstop.
        if not _harness_alive():
            emit_diag("harness (pid=%s) gone — event NOT injected, logged instead: %s"
                      % (HARNESS_PID, event_text[:200]))
            return False
        # Backstop for the residual race: refuse to paste when the pane is sitting at
        # a shell. Denylisting shells is more robust than trying to guess every name
        # the harness process might present as.
        try:
            r = subprocess.run(
                ("tmux", "display-message", "-p", "-t", INJECT_SESSION,
                 "#{pane_current_command}"),
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=10, text=True)
            pane_cmd = (r.stdout or "").strip()
        except (subprocess.TimeoutExpired, OSError):
            pane_cmd = ""
        if pane_cmd in ("bash", "sh", "zsh", "dash", "fish"):
            emit_diag("pane %s is at a shell (%s) — event NOT injected, logged "
                      "instead: %s" % (INJECT_SESSION, pane_cmd, event_text[:200]))
            return False
        tmp = None
        try:
            fd, tmp = tempfile.mkstemp(prefix="ambient-inject-")
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(payload)
            # Named buffer, not the default one. Tmux's default paste buffer is a
            # server-wide singleton, so a concurrent load-buffer from another
            # ambient-monitor process (a peer identity on the same box) clobbers ours
            # in the window between load and paste — and our paste then delivers the
            # peer's envelope into OUR session. Observed 2026-09-24 with two coordinator
            # identities racing on a shared role-file edit. `-b <uniq>` isolates us.
            buf_name = "ambient-%s-%d-%d" % (INJECT_SESSION, os.getpid(), time.time_ns())
            if not _tmux("load-buffer", "-b", buf_name, tmp):
                emit_diag("INJECTION FAILED (load-buffer) for session %s — event NOT delivered: %s"
                          % (INJECT_SESSION, event_text[:200]))
                return False
            try:
                if not _tmux("paste-buffer", "-p", "-b", buf_name, "-t", INJECT_SESSION):
                    emit_diag("INJECTION FAILED (paste-buffer) for session %s — event NOT delivered: %s"
                              % (INJECT_SESSION, event_text[:200]))
                    return False
            finally:
                _tmux("delete-buffer", "-b", buf_name)
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        time.sleep(INJECT_SETTLE_SECONDS)
        committed = _tmux("send-keys", "-t", INJECT_SESSION, "Enter")
        # Enter-only retries: if the paste landed but its Enter didn't commit, an extra
        # Enter commits it. At an already-empty compose an extra Enter is a harmless no-op.
        for _ in range(INJECT_ENTER_RETRIES):
            if committed:
                break
            time.sleep(INJECT_ENTER_SPACING_SECONDS)
            committed = _tmux("send-keys", "-t", INJECT_SESSION, "Enter")
        if not committed:
            emit_diag("INJECTION FAILED (Enter never committed after %d retries) for session %s "
                      "— event may be sitting uncommitted in compose: %s"
                      % (INJECT_ENTER_RETRIES, INJECT_SESSION, event_text[:200]))
            return False
        return True


def emit_wake(msg):
    """Deliver one wake line to the agent — stdout in legacy mode, injection in inject mode."""
    line = msg.rstrip("\n")
    if not line:
        return
    if INJECT_MODE:
        _inject(line)
        return
    with _stdout_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


# ---------- RAW-PASTE-FILE: dispatch (inbox-watcher child protocol).
# The inbox-watcher's stdout protocol is `RAW-PASTE-FILE:<absolute path>\n` — one line
# per inbox file ready to deliver. We read the file bytes here (not the child), paste
# them bare through _inject(envelope=False), and remove the file from the inbox after,
# regardless of paste outcome. See shape-agent-supervisor-inbox.md for the full
# dropper contract + parent-owns-delete rationale.
#
# Doing the read-paste-delete in the parent (instead of the child surfacing bytes over
# the line-oriented stdout channel) means raw message bytes never need encoding to
# travel through IPC — the only thing the child sends over the pipe is the filesystem
# path. The parent also OWNS the delete because it is the one that knows the paste
# outcome, and because a parent crash between surface and paste leaves the file in
# the inbox for the next startup's catch-up sweep to pick up.
RAW_PASTE_PREFIX = "RAW-PASTE-FILE:"
# Hard cap on inbox-message body size (public contract: see shape doc, dropper
# contract step 1). Chat-style messages are typically under a few KB; one MiB is
# well above any realistic message and well below the OOM territory that would
# wedge the ambient-monitor and kill the harness it depends on. Oversized files
# are refused + discarded with a loud log, same code path as other refusals.
RAW_PASTE_MAX_BYTES = 1 * 1024 * 1024


def _discard_inbox_file(source_name, path, reason):
    """Remove a refused inbox file. If unlink fails (ro mount, permission,
    weird fs state), try to rename to break the name-shape match so the file
    isn't re-processed on the next catch-up sweep. Loud log either way.

    Factored because the refusal paths in _handle_raw_paste_file all need the
    same discard-with-rename-fallback semantics, and we want a single place
    that gets this right.
    """
    try:
        os.unlink(path)
        return
    except OSError as unlink_err:
        pass
    # Unlink failed — try to break the name-shape match so the file won't be
    # re-surfaced by the inbox-watcher's inotify or catch-up sweep.
    dead_path = path + ".unlink-failed"
    try:
        os.rename(path, dead_path)
        emit_diag("RAW-PASTE-FILE from %s: discard-%s but unlink failed (%r); "
                  "renamed to %s to prevent re-processing"
                  % (source_name, reason, unlink_err, dead_path))
        return
    except OSError as rename_err:
        emit_diag("⚠️⚠️⚠️ CRITICAL: RAW-PASTE-FILE from %s: discard-%s but BOTH "
                  "unlink (%r) AND rename-to-dead-path (%r) failed on %s — the "
                  "message WILL BE REPROCESSED on the next catch-up sweep; "
                  "operator intervention required"
                  % (source_name, reason, unlink_err, rename_err, path))


def _handle_raw_paste_file(source_name, path):
    """Read the inbox file, paste bare, delete. Called from pump threads;
    serialized through _inject_lock inside _inject(envelope=False).
    """
    # Only meaningful in inject mode — the inbox-watcher child is gated on INJECT_MODE
    # at CHILDREN assembly time, so this guard only trips if some other child
    # accidentally emits the prefix. Defensive.
    if not INJECT_MODE:
        emit_diag("RAW-PASTE-FILE from %s ignored (stdout mode has no paste path): %s"
                  % (source_name, path))
        return
    # Open with O_NOFOLLOW so a symlink in the inbox (name-shape-matching but
    # pointing at /etc/passwd, ~/.ssh/id_rsa, or any other sensitive file) is
    # refused rather than read-and-pasted. Fleet trust model says only trusted
    # processes have inbox write access, but defense-in-depth is cheap here.
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as e:
        emit_diag("RAW-PASTE-FILE from %s: cannot open %s (%r) — refused + discarded "
                  "(ELOOP = refused symlink; ENOENT = file vanished before open)"
                  % (source_name, path, e))
        _discard_inbox_file(source_name, path, "open-failed")
        return
    try:
        with os.fdopen(fd, "rb") as f:
            # Read one byte past the cap so we can distinguish "exactly cap bytes"
            # from "cap+1 or more bytes" without a separate stat call.
            data = f.read(RAW_PASTE_MAX_BYTES + 1)
    except OSError as e:
        emit_diag("RAW-PASTE-FILE from %s: read failed on %s (%r) — refused + discarded"
                  % (source_name, path, e))
        _discard_inbox_file(source_name, path, "read-failed")
        return
    if len(data) > RAW_PASTE_MAX_BYTES:
        emit_diag("RAW-PASTE-FILE from %s: file %s exceeds %d-byte cap — refused "
                  "+ discarded (hard cap on message size; see shape dropper contract)"
                  % (source_name, path, RAW_PASTE_MAX_BYTES))
        _discard_inbox_file(source_name, path, "oversized")
        return
    if not data:
        emit_diag("RAW-PASTE-FILE from %s: zero-byte file %s — refused + discarded"
                  % (source_name, path))
        _discard_inbox_file(source_name, path, "zero-byte")
        return
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as e:
        emit_diag("RAW-PASTE-FILE from %s: non-UTF-8 bytes in %s (%r) — refused + discarded"
                  % (source_name, path, e))
        _discard_inbox_file(source_name, path, "non-utf8")
        return
    try:
        _inject(text, envelope=False)
    finally:
        # Delete regardless of paste outcome. Refused deliveries are already loud
        # on stderr via _inject; discarding the file is the shape's stance.
        _discard_inbox_file(source_name, path, "post-paste")


# ---------------------------------------------------------------- pumps
def _pump_stdout(name, stream):
    try:
        for line in stream:
            stripped = line.rstrip("\n")
            if stripped.startswith(RAW_PASTE_PREFIX):
                _handle_raw_paste_file(name, stripped[len(RAW_PASTE_PREFIX):].strip())
                continue
            emit_wake(line)
    except Exception as e:
        emit_diag("stdout pump for %s ended: %r" % (name, e))


def _pump_stderr(name, stream):
    try:
        for line in stream:
            with _stderr_lock:
                sys.stderr.write("[%s] %s" % (name, line if line.endswith("\n") else line + "\n"))
                sys.stderr.flush()
    except Exception as e:
        emit_diag("stderr pump for %s ended: %r" % (name, e))


# ---------------------------------------------------------------- child mgmt
running = []  # list of dicts: {spec, popen, threads, death_announced}


def start_child(spec):
    env = os.environ.copy()
    env.update(spec["env_extra"])
    # Propagate the captured harness PID so each child can install its own
    # orphan-check that watches Claude directly (not their own parent = us).
    # See § harness-pid capture near the top of the file. Absent when we
    # couldn't resolve Claude ourselves; the four watchers fall back to their
    # standalone grandparent-walk when this env var is unset.
    if HARNESS_PID is not None:
        env["AMBIENT_MONITOR_HARNESS_PID"] = str(HARNESS_PID)
    try:
        p = subprocess.Popen(
            spec["cmd"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=1,
            text=True,
            env=env,
            start_new_session=True,  # own process group -> we can signal the subtree
        )
    except FileNotFoundError as e:
        emit_wake("⚠️ [ambient-monitor: %s] %s FAILED TO START: executable not found — %s"
                  % (IDENTITY_NAME, spec["name"], e))
        return None
    except Exception as e:
        emit_wake("⚠️ [ambient-monitor: %s] %s FAILED TO START: %r"
                  % (IDENTITY_NAME, spec["name"], e))
        return None
    t_out = threading.Thread(target=_pump_stdout, args=(spec["name"], p.stdout), daemon=True)
    t_err = threading.Thread(target=_pump_stderr, args=(spec["name"], p.stderr), daemon=True)
    t_out.start()
    t_err.start()
    return {"spec": spec, "popen": p, "threads": [t_out, t_err], "death_announced": False}


# ---------------------------------------------------------------- code record
# Which helper code this bundle runs. The agent-supervisor swaps a running agent's bundle when
# the helper code on the machine no longer matches (fresh bundle, same harness), so it needs to
# know what each running bundle started on. We write "<our pid> <fingerprint>" just before
# starting the children; the supervisor computes the same fingerprint over the installed files.
# The fingerprint is sha256 over the files' bytes concatenated in this order, a missing file
# contributing nothing. ⚠ The file list and order must match HELPER_CODE_FILES in
# agent-supervisor.sh.
CODE_RECORD = IDENTITY_DIR / "ambient-monitor.code"


def _helper_code_files():
    return [
        os.path.abspath(__file__),
        str(HOME / ".local/bin/wakeup-scheduler"),
        str(HOME / ".local/bin/file-watch"),
        str(HOME / ".local/bin/inbox-watcher"),
        str(HOME / "fleet/skills/agent-relay/recv.sh"),
    ]


def _helper_code_fingerprint():
    h = hashlib.sha256()
    for path in _helper_code_files():
        try:
            with open(path, "rb") as f:
                h.update(f.read())
        except OSError:
            pass
    return h.hexdigest()


# Taken at start-up, while our own code is the code just read: a release landing during the
# startup delay then leaves the record on the old code, and the bundle gets swapped again.
_CODE_AT_START = _helper_code_fingerprint()


def _write_code_record():
    tmp = str(CODE_RECORD) + ".tmp"
    try:
        with open(tmp, "w") as f:
            f.write("%d %s\n" % (os.getpid(), _CODE_AT_START))
        os.replace(tmp, str(CODE_RECORD))
    except OSError as e:
        emit_diag("could not write %s (%r) — the supervisor will treat this bundle as "
                  "out of date and swap it once" % (CODE_RECORD, e))


# ---------------------------------------------------------------- shutdown
shutting_down = threading.Event()
_exit_code = [0]


def _shutdown_handler(sig, _frame):
    if not shutting_down.is_set():
        emit_diag("shutdown signal received (sig=%d)" % sig)
    shutting_down.set()


signal.signal(signal.SIGTERM, _shutdown_handler)
signal.signal(signal.SIGINT, _shutdown_handler)
try:
    signal.signal(signal.SIGHUP, _shutdown_handler)
except (AttributeError, ValueError):
    pass


# Longest a paste in flight can take: three tmux calls bounded at 10s each is the worst case,
# but the normal path is the 0.5s settle plus up to three Enter retries 2s apart.
SHUTDOWN_INJECT_WAIT_SECONDS = 15
# How long a stop keeps delivering what the children printed on their way out. Worst case for a
# whole stop: reap pass (~3s) + GRACE_SECONDS + this + SHUTDOWN_INJECT_WAIT_SECONDS ≈ 90s.
# ⚠ agent-supervisor.sh's stop caps (HELPER_SWAP_STOP_SECONDS, AMBIENT_MONITOR_STOP_SECONDS) must
# stay above that, or the supervisor's SIGKILL cuts the delivery short.
SHUTDOWN_DRAIN_SECONDS = 60


def _do_shutdown():
    # Nothing a child says on its way out is dropped. We may be stopped while the harness is
    # still alive — the agent-supervisor swapping this agent's helpers for new code, or its
    # retire step 0 — and the children finish what they hold before exiting (the receiver
    # prints the batch in hand, the scheduler completes a fire), so we keep delivering until
    # every child has exited and its output is drained, and only then take the inject lock,
    # letting the last paste finish with its Enter before sys.exit(). No paste is ever left
    # uncommitted in the compose box. (When the harness is gone, _inject logs instead.)
    #
    # The deaths we are about to cause are not news: mark them announced and let the reap loop
    # finish its current pass, so no "watcher EXITED" wake reaches a live agent.
    for entry in running:
        entry["death_announced"] = True
    reap_thread.join(timeout=REAP_POLL_SECONDS + 2)
    live = [e for e in running if e["popen"].poll() is None]
    emit_diag("forwarding SIGTERM to %d live child(ren)" % len(live))
    for entry in live:
        p = entry["popen"]
        try:
            os.killpg(os.getpgid(p.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError) as e:
            emit_diag("could not SIGTERM %s: %r" % (entry["spec"]["name"], e))
    # Grace window — receiver especially needs this to flush its message cursor.
    deadline = time.time() + GRACE_SECONDS
    for entry in live:
        p = entry["popen"]
        remaining = max(0.1, deadline - time.time())
        try:
            p.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            emit_diag("%s did not exit within %ds grace; escalating to SIGKILL"
                      % (entry["spec"]["name"], GRACE_SECONDS))
            try:
                os.killpg(os.getpgid(p.pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass
    # Deliver everything the children printed before exiting: each stdout pump ends at EOF,
    # which comes once a child and its process group are gone (SIGKILLed above at the latest).
    # A batch of many lines takes a few seconds a line to paste, so the window is generous;
    # anything still undelivered when it closes is named in the log rather than lost silently.
    drain_deadline = time.time() + SHUTDOWN_DRAIN_SECONDS
    for entry in running:
        for t in entry["threads"]:
            t.join(timeout=max(0.1, drain_deadline - time.time()))
    undrained = sorted({e["spec"]["name"] for e in running for t in e["threads"] if t.is_alive()})
    if undrained:
        emit_diag("output from %s was still being delivered after %ds — the rest is NOT "
                  "delivered" % (", ".join(undrained), SHUTDOWN_DRAIN_SECONDS))
    if not _inject_lock.acquire(timeout=SHUTDOWN_INJECT_WAIT_SECONDS):
        emit_diag("a paste was still in flight after %ds; shutting down anyway"
                  % SHUTDOWN_INJECT_WAIT_SECONDS)


# ---------------------------------------------------- relay hot-reload
# Every RELAY_RESCAN_TICKS reap ticks, re-run relay-account discovery and diff
# against the currently-running receivers. New cred file → spawn a receiver.
# Removed cred file → SIGTERM the retired receiver, with death_announced=True
# so the next reap tick's exit-detection does NOT fire a CRITICAL wake for what
# is an intentional retirement.
#
# Lets you drop or delete a *.json cred file on a running identity without
# restarting the ambient-monitor. Latency = RELAY_RESCAN_TICKS * REAP_POLL_SECONDS.
RELAY_RESCAN_TICKS = int(os.environ.get("AMBIENT_MONITOR_RELAY_RESCAN_TICKS", "30"))


def _rescan_relay_accounts():
    current = _discover_relay_accounts(IDENTITY_DIR)
    current_paths = {str(c): (c, sd, label) for c, sd, label in current}
    running_receivers = {
        entry["spec"]["relay_cred_path"]: entry
        for entry in running
        if entry["spec"].get("relay_cred_path") is not None
        and entry["popen"].poll() is None
    }
    for path, (c, sd, label) in current_paths.items():
        if path in running_receivers:
            continue
        sd.mkdir(parents=True, exist_ok=True)
        entry = start_child(_relay_spec(c, sd, label))
        if entry is not None:
            running.append(entry)
            emit_diag("relay-rescan: added receiver for %s" % label)
    for path, entry in running_receivers.items():
        if path in current_paths:
            continue
        label = entry["spec"]["name"].split(":", 1)[1]
        entry["death_announced"] = True
        try:
            os.killpg(os.getpgid(entry["popen"].pid), signal.SIGTERM)
            emit_diag("relay-rescan: retired receiver for %s (cred file removed)" % label)
        except (ProcessLookupError, PermissionError, OSError) as e:
            emit_diag("relay-rescan: could not SIGTERM %s: %r" % (label, e))


# ---------------------------------------------------------------- reap
def _death_wake(entry, rc):
    spec = entry["spec"]
    if spec["critical"]:
        emit_wake(
            "⚠️⚠️⚠️ [ambient-monitor: %s] CRITICAL: %s EXITED (rc=%d) — the identity "
            "is no longer receiving relay messages. The ambient-monitor is still "
            "running the other watchers; check stderr for %s's last diagnostics, "
            "then restart the ambient-monitor to recover message reception."
            % (IDENTITY_NAME, spec["name"], rc, spec["name"])
        )
    else:
        emit_wake(
            "⚠️ [ambient-monitor: %s] %s exited (rc=%d); other watchers still running. "
            "Check stderr for its last diagnostics."
            % (IDENTITY_NAME, spec["name"], rc)
        )


def _reap_loop():
    tick = 0
    while not shutting_down.is_set():
        alive_count = 0
        for entry in running:
            p = entry["popen"]
            rc = p.poll()
            if rc is None:
                alive_count += 1
                continue
            if not entry["death_announced"]:
                # Give stderr pump a beat to drain the last diagnostics before
                # the wake lands, so the wake follows the diagnostic in time.
                time.sleep(0.3)
                _death_wake(entry, rc)
                entry["death_announced"] = True
        # Prune retired relay receivers (intentional retire via _rescan) that
        # have fully exited — leave non-relay watchers in place so their deaths
        # still surface via the announce-once path above.
        running[:] = [
            e for e in running
            if e["popen"].poll() is None or e["spec"].get("relay_cred_path") is None
        ]
        if alive_count == 0:
            emit_wake(
                "⚠️⚠️⚠️ [ambient-monitor: %s] ALL WATCHERS HAVE DIED — the ambient "
                "monitor has nothing left to supervise and is exiting. The identity "
                "is fully deaf until the ambient-monitor is relaunched."
                % IDENTITY_NAME
            )
            _exit_code[0] = 1
            shutting_down.set()
            return
        tick += 1
        if tick % RELAY_RESCAN_TICKS == 0:
            try:
                _rescan_relay_accounts()
            except Exception as e:
                emit_diag("relay-rescan: unexpected error: %r" % e)
        time.sleep(REAP_POLL_SECONDS)


# ---------------------------------------------------------------- go
# Hold off before starting anything, so our first paste can't land on top of a paste
# somebody else is already making into this pane.
#
# The supervisor starts us IMMEDIATELY before it drops .resume-complete, and the app's
# frontend-send path blocks on exactly that marker (claude-session-server.ts, dormant
# send) — so it is released to paste the user's message within milliseconds of our
# launch. Two writers, one pane, no shared lock: _inject_lock serializes us against
# ourselves only. Sleeping here moves our first injection clear of that window.
#
# Delaying startup (rather than just delaying delivery) is the deliberate choice: it
# costs a few seconds of not-watching, which is indistinguishable from the dormancy we
# already tolerate for minutes at a time, and every watcher is catch-up-safe anyway —
# the receiver resumes from its persisted cursor, the scheduler fires a missed slot
# once, the file-watch diffs against its baseline. Nothing is lost, only deferred.
#
# This NARROWS the race, it does not close it: an injection can always land on a
# compose the user is mid-typing in, because pasting into a TUI has no delivery
# semantics. Closing it needs a lock both writers take, or the messaging socket.
#
# Interruptible on purpose — signal handlers are armed above, so a SIGTERM during the
# delay shuts us down cleanly instead of starting children we would immediately reap.
STARTUP_DELAY_SECONDS = float(
    os.environ.get("AMBIENT_MONITOR_STARTUP_DELAY_SECONDS", "5"))
if STARTUP_DELAY_SECONDS > 0:
    emit_diag("holding %gs before starting children (clears the supervisor/app "
              "pane-paste window)" % STARTUP_DELAY_SECONDS)
    if shutting_down.wait(timeout=STARTUP_DELAY_SECONDS):
        emit_diag("shutdown signalled during startup delay — exiting before starting "
                  "children")
        sys.exit(0)

# A bundle started by a helper swap (AMBIENT_MONITOR_SWAPPED=1) replaces one that already told the
# agent about known state; it logs that instead of telling the agent again.
_known_state = emit_diag if os.environ.get("AMBIENT_MONITOR_SWAPPED") == "1" else emit_wake
if not RELAY_ACCOUNTS:
    _known_state(
        "⚠️ [ambient-monitor: %s] NO RELAY ACCOUNTS DISCOVERED — no *.json file in "
        "%s or its immediate subdirectories has base+user_id+password keys. Identity "
        "is deaf to inbound DMs until creds are provisioned. Other watchers still "
        "starting." % (IDENTITY_NAME, IDENTITY_DIR)
    )
else:
    emit_diag("discovered %d relay account(s): %s"
              % (len(RELAY_ACCOUNTS), ", ".join(a[2] for a in RELAY_ACCOUNTS)))
emit_diag("starting %d child(ren) for identity %s (roles=%s, coordinator=%s, harness_pid=%s, "
          "delivery=%s)"
          % (len(CHILDREN), IDENTITY_NAME, ",".join(ROLE_NAMES) or "none", IS_COORDINATOR, HARNESS_PID,
             ("inject->tmux:%s" % INJECT_SESSION) if INJECT_MODE else "stdout"))

# In inject mode a missing harness PID is fatal, not a degraded mode: without it the
# harness-watch below is disabled, so we would keep running — and keep pasting into a
# pane — after the session died. That is the orphan-watcher failure the shape forbids.
# (Unreachable via CLI parsing, which requires both flags; guards a future caller.)
if INJECT_MODE and HARNESS_PID is None:
    emit_diag("FATAL: inject mode with no harness PID — refusing to start (would orphan)")
    sys.exit(2)
if INJECT_MODE:
    _write_code_record()
for spec in CHILDREN:
    entry = start_child(spec)
    if entry is not None:
        running.append(entry)

if not running:
    emit_wake(
        "⚠️⚠️⚠️ [ambient-monitor: %s] NO CHILDREN STARTED — nothing to supervise. Exiting."
        % IDENTITY_NAME
    )
    sys.exit(1)

reap_thread = threading.Thread(target=_reap_loop, daemon=True)
reap_thread.start()


def _harness_watch():
    """Poll the captured harness PID once per second; on death, trigger a clean
    shutdown (so children — the receiver especially — get their SIGTERM-with-grace
    and can flush cursors before exiting). This is the launcher-side half of the
    defense-in-depth orphan check; the four children have their own child-side
    half via AMBIENT_MONITOR_HARNESS_PID (see § harness-pid capture).
    """
    if HARNESS_PID is None:
        emit_diag("harness-watch disabled (couldn't resolve harness PID)")
        return
    while not shutting_down.is_set():
        try:
            os.kill(HARNESS_PID, 0)
        except OSError:
            # Log, never wake: this fires BECAUSE the harness died, so there is no
            # agent left to tell. Under stdout delivery the write went into a broken
            # pipe and vanished; under injection the pane outlives the harness, so a
            # wake here pastes into whatever now owns it (a bash prompt) and gets
            # executed as shell.
            emit_diag("harness process (pid=%d) exited; shutting down cleanly so "
                      "children can flush state." % HARNESS_PID)
            shutting_down.set()
            return
        time.sleep(1)


harness_watch_thread = threading.Thread(target=_harness_watch, daemon=True)
harness_watch_thread.start()

# Main thread waits on shutdown signal (either external or all-dead self-trigger).
while not shutting_down.is_set():
    time.sleep(1)

_do_shutdown()
sys.exit(_exit_code[0])
