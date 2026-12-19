#!/usr/bin/env python3
"""Shared-folder check — tells an agent, in its next step, when what it just
did breaks a shared (instance-wide) role's or skill's rules on this machine.

Dropped onto each identity-hosting box by the fleet-substrate distributor and
wired via ~/.claude/settings.json on PreToolUse, PostToolUse and
PostToolUseFailure with NO matcher, so it runs around every tool call of every
kind — file tools, Bash, MCP tools, and the tool calls of subagents.

The app's sync writes ~/fleet/host/instance-wide.json on every pass: what is
shared to this machine, where each item's folder is, whether this machine
sends its changes back (and which machines do), the limits, and — where this
machine doesn't send back — the master copy's manifest. No file, or an empty
one, means nothing is shared here: the check stops at once.

PreToolUse notes each shared folder's state (path → size, mtime) under the
tool call's id. PostToolUse compares, and reports two things as
additionalContext:

  * Over a limit — on a machine that sends changes back, a shared folder grew
    during this step (more bytes or more files) and is now over a limit. Said
    once; again only if it grows further, or after it was back under and goes
    over again. A folder that grew BETWEEN this agent's steps (a background
    command, another agent here) is told to the agents holding that role (any
    agent, for a skill) as "changed since your last step".
  * Changed where changes are undone — on a machine that doesn't send changes
    back, this step changed files so they no longer match the master copy.
    Told only to the agent whose step did it, once per file.

It only ever tells; it never undoes or blocks anything. What counts toward a
limit is exactly what the sync counts (same skipped folders and file names;
regular files only, no symlinks). The app's tests compare the two.

Usage as a hook: reads the hook JSON on stdin. `--count <dir>` prints the
folder's counted files as JSON (path → size), for the parity test.
"""
import fcntl
import hashlib
import json
import os
import re
import sys
import time

HOME = os.path.expanduser("~")
LIST_PATH = os.environ.get("SHARED_FOLDER_CHECK_LIST", os.path.join(HOME, "fleet/host/instance-wide.json"))
FLEET = os.path.join(HOME, "fleet")

# --- what the sync counts (mirror of instance-wide/model.ts + host-ops.ts) ---
PRUNED_NAMES = {".git", "node_modules", "__pycache__", ".cache"}
CONFLICT_MARKER = ".conflict-"
SWAP_RE = re.compile(r"^\..*\.sw[a-p]$")


def is_ignored_base(base):
    if base.endswith("~"):
        return True
    if SWAP_RE.match(base):
        return True
    if base.endswith(".bak") or ".bak." in base:
        return True
    if base.endswith(".orig") or base.endswith(".pyc"):
        return True
    if base == ".DS_Store":
        return True
    if base.endswith(".iw-tmp") or base.startswith(".iw-"):
        return True
    if CONFLICT_MARKER in base:
        return True
    return False


def walk(folder):
    """path → [size, mtime_ns] for every file the sync would count."""
    out = {}
    if not os.path.isdir(folder) or os.path.islink(folder):
        return out
    stack = [""]
    while stack:
        rel_dir = stack.pop()
        try:
            entries = list(os.scandir(os.path.join(folder, rel_dir) if rel_dir else folder))
        except OSError:
            continue
        for e in entries:
            if e.name in PRUNED_NAMES or "\n" in e.name or "\\" in e.name:
                continue  # the sync can't carry names with a newline or backslash either
            rel = rel_dir + "/" + e.name if rel_dir else e.name
            try:
                if e.is_symlink():
                    continue
                if e.is_dir(follow_symlinks=False):
                    stack.append(rel)
                elif e.is_file(follow_symlinks=False):
                    if is_ignored_base(e.name):
                        continue
                    st = e.stat(follow_symlinks=False)
                    out[rel] = [st.st_size, st.st_mtime_ns]
            except OSError:
                continue
    return out


def totals(snap):
    return len(snap), sum(v[0] for v in snap.values())


def sha256_of(path):
    h = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
    except OSError:
        return None
    return h.hexdigest()


# --- roles parser: reference copy -------------------------------------------
# Verbatim copy of tests/fixtures/roles_frontmatter_reference.py
# parse_roles_frontmatter — contract in that file's docstring, cases in
# tests/fixtures/roles-frontmatter-cases.json, slug regex below. Checked by
# tests/roles-frontmatter-conformance.test.sh. Change the reference first, then
# re-copy; never edit this copy alone.
ROLES_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def parse_roles_frontmatter(text):
    lines = text.lstrip("﻿").replace("\r\n", "\n").split("\n")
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
        if r and ROLES_SLUG_RE.match(r) and r not in out:
            out.append(r)
    return out
# --- end of reference copy --------------------------------------------------


# --- state ---------------------------------------------------------------------

def load_list():
    try:
        with open(LIST_PATH, encoding="utf-8") as f:
            raw = f.read()
    except OSError:
        return None
    if not raw.strip():
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    items = data.get("items") if isinstance(data, dict) else None
    limits = data.get("limits") if isinstance(data, dict) else None
    if not isinstance(items, list) or not items or not isinstance(limits, dict):
        return None
    good = []
    for it in items:
        if not isinstance(it, dict):
            continue
        folder = it.get("folder")
        if it.get("kind") not in ("role", "skill") or not isinstance(it.get("name"), str):
            continue
        if not isinstance(folder, str) or folder.startswith("/") or ".." in folder.split("/"):
            continue
        good.append(it)
    if not good:
        return None
    return {"limits": limits, "items": good}


def item_key(it):
    return "%s/%s" % (it["kind"], it["name"])


def snapshot(lst):
    return {item_key(it): walk(os.path.join(HOME, it["folder"])) for it in lst["items"]}


def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))
    os.replace(tmp, path)


def safe_id(s):
    return re.sub(r"[^A-Za-z0-9_-]", "_", s or "")[:128] or "none"


# --- wording -------------------------------------------------------------------

def human_bytes(n):
    if n >= 1024 * 1024:
        return "%.1f MB" % (n / 1048576.0)
    if n >= 1024:
        return "%.0f KB" % (n / 1024.0)
    return "%d bytes" % n


def what_grew(before, after):
    """Top-level entries that grew, biggest first: '<entry> (+N MB, +M files)'."""
    groups = {}
    for p, v in after.items():
        old = before.get(p)
        if old is not None and old[0] >= v[0]:
            continue
        top = p.split("/", 1)[0] + ("/" if "/" in p else "")
        g = groups.setdefault(top, [0, 0])
        g[0] += v[0] - (old[0] if old else 0)
        if old is None:
            g[1] += 1
    ranked = sorted(groups.items(), key=lambda kv: (-kv[1][0], -kv[1][1], kv[0]))
    parts = []
    for name, (b, n) in ranked[:5]:
        bits = ["+" + human_bytes(b)]
        if n:
            bits.append("+%d file%s" % (n, "" if n == 1 else "s"))
        parts.append("%s (%s)" % (name, ", ".join(bits)))
    if len(ranked) > 5:
        parts.append("and %d more" % (len(ranked) - 5))
    return ", ".join(parts)


def label(it):
    return "shared %s '%s' (~/%s)" % (it["kind"], it["name"], it["folder"])


HEADS = {
    "self": "Your last step pushed the ",
    "overlap": "Your last step (or another action of yours running alongside it) pushed the ",
    "between": "Since your last step, the ",
}


def over_text(it, lim, files, nbytes, grew, mode):
    between = mode == "between"
    head = HEADS[mode] + label(it)
    return (
        "%s over its limit: it's now %s in %d files; the limit is %s and %d files. "
        "While it's over, it won't sync between this machine and the others it's shared to. "
        "What grew: %s. Remove it or move it out of the folder to bring it back under. "
        "Not counted: .git, node_modules, __pycache__ and .cache folders.%s"
        % (
            head,
            human_bytes(nbytes),
            files,
            human_bytes(lim["bytes"]),
            lim["files"],
            grew or "nothing new (it was already over)",
            " This didn't happen during one of your own steps — maybe a background command you started, or another agent on this machine." if between else "",
        )
    )


def readonly_text(it, changes, overlap):
    hosts = [h for h in it.get("sendBackHosts") or [] if isinstance(h, str)]
    shown = changes[:8]
    more = len(changes) - len(shown)
    listing = ", ".join("%s (%s)" % (p, how) for p, how in shown) + (", and %d more" % more if more > 0 else "")
    if hosts:
        where = "Make the change on %s instead (%s send changes back), or ask an admin to let this machine send changes back." % (
            " or ".join(hosts) if len(hosts) <= 2 else ", ".join(hosts[:-1]) + " or " + hosts[-1],
            "it does" if len(hosts) == 1 else "they do",
        )
    else:
        where = "No machine sends changes back for it; ask an admin to change it in the app, or to let this machine send changes back."
    return (
        "%s changed the %s, but this machine doesn't send changes back for it, so the sync will undo "
        "the change within a few minutes: %s. %s"
        % ("Your last step (or another action of yours running alongside it)" if overlap else "Your last step", label(it), listing, where)
    )


# --- the check -----------------------------------------------------------------

def changed_paths(before, after):
    out = []
    for p in sorted(set(before) | set(after)):
        if before.get(p) != after.get(p):
            out.append(p)
    return out


def readonly_deviations(it, folder, paths, after):
    """Of these paths, the ones that now differ from the master copy."""
    manifest = it.get("manifest")
    if not isinstance(manifest, dict):
        return []
    out = []
    for p in paths:
        want = manifest.get(p)
        if p not in after:
            if want is not None:
                out.append((p, "removed"))
            continue
        if want is None:
            out.append((p, "added"))
            continue
        if sha256_of(os.path.join(folder, p)) != want:
            out.append((p, "edited"))
    return out


def holds(it, roles):
    return it["kind"] == "skill" or it["name"] in roles


def post(lst, state_dir, tool_use_id, roles):
    pre_path = os.path.join(state_dir, "pre", safe_id(tool_use_id) + ".json")
    pre = read_json(pre_path, None)
    try:
        os.remove(pre_path)
    except OSError:
        pass
    lim = lst["limits"]
    try:
        lim = {"files": int(lim["files"]), "bytes": int(lim["bytes"])}
    except (KeyError, TypeError, ValueError):
        return []

    notices = []
    with open(os.path.join(state_dir, "lock"), "w") as lockf:
        fcntl.flock(lockf, fcntl.LOCK_EX)
        now = snapshot(lst)
        overlap = others_in_flight(state_dir)
        last = read_json(os.path.join(state_dir, "last.json"), {})
        told = read_json(os.path.join(state_dir, "told.json"), {})
        told_over = told.get("over", {})
        told_ro = told.get("readonly", {})
        for it in lst["items"]:
            key = item_key(it)
            after = now.get(key, {})
            before = pre.get(key) if isinstance(pre, dict) and key in pre else None
            prev = last.get(key) if isinstance(last, dict) else None
            folder = os.path.join(HOME, it["folder"])
            files, nbytes = totals(after)

            if it.get("sendsBack"):
                told_ro.pop(key, None)
                over = files > lim["files"] or nbytes > lim["bytes"]
                if not over:
                    told_over.pop(key, None)
                    continue
                t = told_over.get(key)
                worse = t is None or nbytes > t.get("bytes", 0) or files > t.get("files", 0)
                if not worse:
                    # Trimmed but still over: the next growth counts as worse again.
                    told_over[key] = {"files": files, "bytes": nbytes}
                    continue
                grew_now = before is not None and (totals(after)[1] > totals(before)[1] or len(after) > len(before))
                if grew_now:
                    notices.append(over_text(it, lim, files, nbytes, what_grew(before, after), "overlap" if overlap else "self"))
                    told_over[key] = {"files": files, "bytes": nbytes}
                    continue
                base = before if before is not None else after
                grew_between = prev is not None and (totals(base)[1] > totals(prev)[1] or len(base) > len(prev))
                if grew_between and holds(it, roles):
                    notices.append(over_text(it, lim, files, nbytes, what_grew(prev, base), "between"))
                    told_over[key] = {"files": files, "bytes": nbytes}
                continue

            told_over.pop(key, None)
            already = told_ro.get(key, {})
            # Forget told files that match the master again (put back, or fixed).
            # Only files that changed since the last check need looking at.
            if already:
                recheck = sorted(p for p in already if prev is None or after.get(p) != prev.get(p))
                still = dict(readonly_deviations(it, folder, recheck, after))
                already = {p: how for p, how in already.items() if p not in recheck or p in still}
                already.update(still)
            if before is not None:
                fresh = [
                    (p, how)
                    for p, how in readonly_deviations(it, folder, changed_paths(before, after), after)
                    if already.get(p) != how
                ]
                if fresh:
                    notices.append(readonly_text(it, fresh, overlap))
                    for p, how in fresh:
                        already[p] = how
            if already:
                told_ro[key] = already
            else:
                told_ro.pop(key, None)

        keys = {item_key(it) for it in lst["items"]}
        told = {
            "over": {k: v for k, v in told_over.items() if k in keys},
            "readonly": {k: v for k, v in told_ro.items() if k in keys},
        }
        write_json(os.path.join(state_dir, "told.json"), told)
        write_json(os.path.join(state_dir, "last.json"), now)
    return notices


PRE_STALE_SEC = 6 * 3600
# A before-snapshot this old is taken as left behind (an action that was
# interrupted or refused never runs its after-check), not one still running.
# A helper's own actions are short and leave fresh ones while it works.
IN_FLIGHT_SEC = 15 * 60


def others_in_flight(state_dir):
    """Another of this agent's actions (a parallel call, a helper) is still running."""
    d = os.path.join(state_dir, "pre")
    cutoff = time.time() - IN_FLIGHT_SEC
    try:
        for n in os.listdir(d):
            try:
                if n.endswith(".json") and os.stat(os.path.join(d, n)).st_mtime >= cutoff:
                    return True
            except OSError:
                pass
    except OSError:
        pass
    return False


def sweep_stale_pre(state_dir):
    d = os.path.join(state_dir, "pre")
    cutoff = time.time() - PRE_STALE_SEC
    try:
        for n in os.listdir(d):
            p = os.path.join(d, n)
            try:
                if os.stat(p).st_mtime < cutoff:
                    os.remove(p)
            except OSError:
                pass
    except OSError:
        pass


def identity_roles(identity):
    try:
        with open(os.path.join(FLEET, "identities", identity, identity + ".md"), encoding="utf-8-sig") as f:
            return set(parse_roles_frontmatter(f.read()))
    except OSError:
        return set()


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--count":
        print(json.dumps({p: v[0] for p, v in walk(sys.argv[2]).items()}, sort_keys=True))
        return 0

    lst = load_list()
    if lst is None:
        return 0
    identity = os.environ.get("FLEET_IDENTITY", "")
    if not re.match(r"^[a-z0-9][a-z0-9._-]{0,127}$", identity):
        return 0
    try:
        hook = json.load(sys.stdin)
    except ValueError:
        return 0
    event = hook.get("hook_event_name", "")
    tool_use_id = hook.get("tool_use_id") or ""
    state_dir = os.path.join(FLEET, "identities", identity, "shared-folder-check")
    try:
        os.makedirs(os.path.join(state_dir, "pre"), exist_ok=True)
    except OSError:
        return 0

    if event == "PreToolUse":
        write_json(os.path.join(state_dir, "pre", safe_id(tool_use_id) + ".json"), snapshot(lst))
        return 0
    if event not in ("PostToolUse", "PostToolUseFailure"):
        return 0

    notices = post(lst, state_dir, tool_use_id, identity_roles(identity))
    sweep_stale_pre(state_dir)
    if notices:
        text = (
            "Shared-folder check (from this machine, not the user) — act on this before moving on:\n- "
            + "\n- ".join(notices)
        )
        print(json.dumps({"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # a broken check must never get in an agent's way
        sys.exit(0)
