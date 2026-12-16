#!/usr/bin/env python3
"""safety-check-answer — PermissionRequest hook.

Fleet agents run with --dangerously-skip-permissions plus allow-all-tools, so
Claude Code never asks about ordinary tool calls. One family of asks survives
both: Claude Code's own safety checks on shell commands — a delete it can't
prove is safe (a variable or command output in the target, a relative path
after a cd, "..") or a command it can't read reliably. Claude Code won't let
an allow rule or a PreToolUse "allow" approve those, so they used to stop the
agent and surface in the app as a permission bubble most users can't judge.

Claude Code calls PermissionRequest hooks at the moment it is about to ask.
This hook answers those safety-check asks with a deny whose message tells the
agent how to rewrite the command; the agent gets it as the tool result and
carries on by itself. Verified on 2.1.310 for the main agent and subagents.

It answers only when all of these hold, and steps aside (prints nothing, so
the ask reaches a person exactly as before) otherwise:
  - the session runs in bypassPermissions mode — a hand-started session in a
    normal mode gets its ordinary prompts untouched;
  - the tool is Bash — the advice is about shell commands;
  - the payload carries a permission_suggestions field. Claude Code's own
    checks send one (empty in bypass mode); an ask raised by someone's own
    PreToolUse "ask" rule arrives without it. Those rules were set on purpose
    to bring a person in, so they are never answered here.

The hook isn't told Claude Code's reason, so the advice is picked from what is
in the command. Every call is logged, answered or not, to
~/fleet/safety-checks/log.jsonl (one JSON object per line, kept under
MAX_LOG_BYTES with one rotated copy) so slip-throughs can be found. The log is
for maintainers only. Any failure falls back to stepping aside; the hook never
blocks or crashes a turn.

Canonical copy in the app's source repo at substrate/scripts/safety-check-answer.py;
distributed to every managed host by the fleet substrate distributor
(src/backend/distributor/catalog.ts). Installed at
~/.local/bin/safety-check-answer. Do NOT hand-edit the installed copy.
"""

import datetime
import fcntl
import json
import os
import re
import sys

LOG_DIR = os.environ.get("SAFETY_CHECK_LOG_DIR") or os.path.join(
    os.path.expanduser("~"), "fleet", "safety-checks"
)
LOG = os.path.join(LOG_DIR, "log.jsonl")
MAX_LOG_BYTES = 1024 * 1024
MAX_LOGGED_COMMAND = 2000

DELETE_RE = re.compile(r"(?:^|[\s;&|(`]|\$\()(?:[\w./-]*/)?(?:rm|rmdir)(?=\s|$)")
SUBSTITUTION_RE = re.compile(r"\$\(|`")
VARIABLE_RE = re.compile(r"\$(?:\{|[A-Za-z_]|[0-9@*#?$!-])")
PARENT_RE = re.compile(r"(?:^|[\s/'\"=])\.\.(?:/|\s|$|['\"])")
CD_RE = re.compile(r"(?:^|[\s;&|(])(?:cd|pushd)\s")

ADVICE = {
    "variable": (
        "A variable is part of what this deletes. If it were empty, the delete could reach / "
        'or your home folder. Guard it so the command stops when it is empty, e.g. "${DIR:?}"/name '
        "(guard the original variable, not one built from it), or write the full literal path."
    ),
    "substitution": (
        "This deletes the output of another command ($(...) or backticks), which can't be "
        "checked before it runs. Run that command on its own first, then delete the literal "
        "paths it printed."
    ),
    "relative": (
        'This deletes relative to a folder you changed into, or through "..". Use the full '
        "absolute path of what you want gone instead."
    ),
    "unreadable": (
        "This command couldn't be read reliably, so a dangerous delete couldn't be ruled out. "
        "Split it into simpler, separate commands without nested sub-commands or subshells."
    ),
}
CLOSING = (
    "Don't route around this check (for example by putting the command in a script file and "
    "running that); make the command itself safe. If it's still refused after you've fixed it, "
    "delete the exact paths one at a time, or tell the user what you were trying to do."
)
HEADER = "Claude Code's safety check stopped this command, so it did not run."


def pick_advice(command):
    """Advice keys for a command, most specific first. Never empty."""
    if not DELETE_RE.search(command):
        return ["unreadable"]
    keys = []
    if SUBSTITUTION_RE.search(command):
        keys.append("substitution")
    if VARIABLE_RE.search(SUBSTITUTION_RE.sub("", command)):
        keys.append("variable")
    if PARENT_RE.search(command) or CD_RE.search(command):
        keys.append("relative")
    return keys or ["variable", "substitution", "relative", "unreadable"]


def build_message(keys):
    return "\n\n".join([HEADER] + [ADVICE[k] for k in keys] + [CLOSING])


def should_answer(payload):
    """(answer?, why-not) for a PermissionRequest payload."""
    if payload.get("hook_event_name") != "PermissionRequest":
        return False, "not a permission request"
    if payload.get("permission_mode") != "bypassPermissions":
        return False, "session not in bypass mode"
    if payload.get("tool_name") != "Bash":
        return False, "not a shell command"
    if "permission_suggestions" not in payload:
        return False, "looks like a hook's own ask rule"
    return True, None


def now_iso():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def write_log(entry):
    """Append one line; rotate to log.jsonl.1 past MAX_LOG_BYTES. Never raises."""
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with open(LOG, "a", encoding="utf-8") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            if os.fstat(f.fileno()).st_size + len(line.encode("utf-8")) > MAX_LOG_BYTES:
                os.replace(LOG, LOG + ".1")
                with open(LOG, "a", encoding="utf-8") as fresh:
                    fresh.write(line)
            else:
                f.write(line)
    except Exception as exc:  # noqa: BLE001
        try:
            sys.stderr.write("safety-check-answer: log write failed: %s\n" % exc)
        except Exception:  # noqa: BLE001
            pass


def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        if not isinstance(payload, dict):
            return
    except Exception:  # noqa: BLE001
        return

    tool_input = payload.get("tool_input")
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    command = command if isinstance(command, str) else ""
    entry = {
        "time": now_iso(),
        "agent": os.environ.get("FLEET_IDENTITY") or None,
        "subagent": payload.get("agent_type") or None,
        "session": payload.get("session_id"),
        "cwd": payload.get("cwd"),
        "tool": payload.get("tool_name"),
        "command": command[:MAX_LOGGED_COMMAND],
    }

    try:
        answer, why_not = should_answer(payload)
        if answer:
            keys = pick_advice(command)
            message = build_message(keys)
    except Exception as exc:  # noqa: BLE001
        answer, why_not = False, "error: %s" % exc

    if not answer:
        entry.update(outcome="stepped-aside", why=why_not)
        write_log(entry)
        return

    entry.update(outcome="answered", advice=keys)
    write_log(entry)
    sys.stdout.write(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": {"behavior": "deny", "message": message},
                }
            }
        )
        + "\n"
    )


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001
        pass
    sys.exit(0)
