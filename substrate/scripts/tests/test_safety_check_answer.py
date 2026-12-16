#!/usr/bin/env python3
"""safety-check-answer against the payloads Claude Code sends.

Runs substrate/scripts/safety-check-answer.py as a subprocess, the way Claude
Code calls a PermissionRequest hook. The payload shapes are the ones captured
from Claude Code 2.1.310 (main agent, subagent, and a PreToolUse "ask" rule).
Run from the repo root:

    python3 substrate/scripts/tests/test_safety_check_answer.py

Prints PASS/FAIL per test and a `PASS: n  FAIL: m` summary; exits non-zero on failure.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
HOOK = os.path.join(HERE, "..", "safety-check-answer.py")

RESULTS = []


def run(payload, env_extra=None, raw=None):
    """Returns (stdout, log entries) for one hook call."""
    with tempfile.TemporaryDirectory() as log_dir:
        env = dict(os.environ, SAFETY_CHECK_LOG_DIR=log_dir, FLEET_IDENTITY="tester")
        env.update(env_extra or {})
        stdin = raw if raw is not None else json.dumps(payload)
        proc = subprocess.run(
            [sys.executable, HOOK], input=stdin, capture_output=True, text=True, env=env, timeout=10
        )
        assert proc.returncode == 0, "exit %d: %s" % (proc.returncode, proc.stderr)
        log_path = os.path.join(log_dir, "log.jsonl")
        entries = []
        if os.path.exists(log_path):
            with open(log_path, encoding="utf-8") as f:
                entries = [json.loads(line) for line in f if line.strip()]
        return proc.stdout, entries


def safety_payload(command, **extra):
    """A Claude Code safety-check ask in bypass mode (permission_suggestions present)."""
    p = {
        "session_id": "s1",
        "cwd": "/home/u/proj",
        "permission_mode": "bypassPermissions",
        "hook_event_name": "PermissionRequest",
        "tool_name": "Bash",
        "tool_input": {"command": command, "description": "x"},
        "permission_suggestions": [],
    }
    p.update(extra)
    return p


def decision(stdout):
    out = json.loads(stdout)["hookSpecificOutput"]
    assert out["hookEventName"] == "PermissionRequest"
    return out["decision"]


def test(fn):
    try:
        fn()
        RESULTS.append((fn.__name__, True))
        print("PASS: %s" % fn.__name__)
    except AssertionError as exc:
        RESULTS.append((fn.__name__, False))
        print("FAIL: %s — %s" % (fn.__name__, exc))
    return fn


@test
def test_variable_delete_is_denied_with_guard_advice():
    stdout, log = run(safety_payload('rm -f "$PRQ_DIR"/*.zzz'))
    d = decision(stdout)
    assert d["behavior"] == "deny"
    assert "${DIR:?}" in d["message"]
    assert "script file" in d["message"] and "tell the user" in d["message"]
    assert log[0]["outcome"] == "answered" and log[0]["advice"] == ["variable"]
    assert log[0]["agent"] == "tester" and log[0]["command"] == 'rm -f "$PRQ_DIR"/*.zzz'


@test
def test_subagent_ask_is_answered_and_logged_as_subagent():
    stdout, log = run(
        safety_payload('rm -f "$PRQ_DIR2"/*.zzz', agent_id="a1", agent_type="general-purpose")
    )
    assert decision(stdout)["behavior"] == "deny"
    assert log[0]["subagent"] == "general-purpose"


@test
def test_command_substitution_gets_run_it_first_advice():
    stdout, log = run(safety_payload('rm -rf "$(echo /tmp/x)"'))
    assert "Run that command on its own first" in decision(stdout)["message"]
    assert log[0]["advice"] == ["substitution"]


@test
def test_cd_then_relative_glob_gets_full_path_advice():
    stdout, log = run(safety_payload("cd /some/project && rm -rf out/menu/*"))
    assert "full absolute path" in decision(stdout)["message"]
    assert log[0]["advice"] == ["relative"]


@test
def test_parent_dir_gets_full_path_advice():
    _, log = run(safety_payload("rm -f ../../../file"))
    assert log[0]["advice"] == ["relative"]


@test
def test_several_problems_get_several_pieces_of_advice():
    _, log = run(safety_payload('cd "$W" && rm -rf "$(ls -d $W/build*)" ../tmp'))
    assert log[0]["advice"] == ["substitution", "variable", "relative"]


@test
def test_no_delete_gets_split_it_up_advice():
    stdout, log = run(safety_payload('echo "$(false || (echo a))"'))
    assert "Split it into simpler" in decision(stdout)["message"]
    assert log[0]["advice"] == ["unreadable"]


@test
def test_rm_inside_a_word_is_not_a_delete():
    _, log = run(safety_payload('echo "$(confirm || (echo a))" && npm run form'))
    assert log[0]["advice"] == ["unreadable"]


@test
def test_delete_with_nothing_recognisable_gets_all_delete_advice():
    _, log = run(safety_payload("rm -rf /"))
    assert log[0]["advice"] == ["variable", "substitution", "relative", "unreadable"]


@test
def test_advice_judges_the_delete_not_the_rest_of_the_command():
    cases = {
        'rm -rf node_modules && npm ci; echo "exit $?"': None,
        "cd /abs/x && rm -rf /abs/x/out": None,
        'echo "$(false || (echo a))" && rm -f /tmp/x': ["unreadable"],
        "git rm -r --cached build": ["unreadable"],
        'rm -rf "${D:?}"/x': None,
        'find "$D" -name "*.tmp" -delete': ["variable"],
        '\\rm -rf "$D"': ["variable"],
        'bash -c "rm -rf $X/y"': ["variable"],
        "ls build | xargs rm -f": ["substitution"],
        "cd /some/project && rm -rf out/menu/*": ["relative"],
    }
    all_delete = ["variable", "substitution", "relative", "unreadable"]
    for command, want in cases.items():
        _, log = run(safety_payload(command))
        assert log[0]["advice"] == (want or all_delete), (command, log[0]["advice"])


@test
def test_normal_mode_command_is_not_logged():
    _, log = run(safety_payload("cat ~/.netrc", permission_mode="default"))
    assert log[0]["command"] is None


@test
def test_log_files_are_private():
    with tempfile.TemporaryDirectory() as parent:
        log_dir = os.path.join(parent, "logs")
        env = dict(os.environ, SAFETY_CHECK_LOG_DIR=log_dir)
        subprocess.run(
            [sys.executable, HOOK],
            input=json.dumps(safety_payload('rm -f "$X"/a')),
            capture_output=True,
            text=True,
            env=env,
            check=True,
        )
        assert os.stat(log_dir).st_mode & 0o077 == 0
        assert os.stat(os.path.join(log_dir, "log.jsonl")).st_mode & 0o077 == 0


@test
def test_concurrent_writers_keep_the_rotated_copy():
    with tempfile.TemporaryDirectory() as log_dir:
        log_path = os.path.join(log_dir, "log.jsonl")
        with open(log_path, "w") as f:
            f.write("x" * (1024 * 1024 - 10) + "\n")
        env = dict(os.environ, SAFETY_CHECK_LOG_DIR=log_dir)
        payload = json.dumps(safety_payload('rm -f "$X"/a'))
        procs = [
            subprocess.Popen(
                [sys.executable, HOOK], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, env=env, text=True
            )
            for _ in range(12)
        ]
        for p in procs:
            p.communicate(payload)
        assert os.path.getsize(log_path + ".1") >= 1024 * 1024 - 10
        with open(log_path) as f:
            assert len(f.read().splitlines()) == 12


@test
def test_owner_ask_rule_is_left_alone_but_logged():
    p = safety_payload("echo HOSTASK-probe")
    del p["permission_suggestions"]
    stdout, log = run(p)
    assert stdout == ""
    assert log[0]["outcome"] == "stepped-aside"
    assert log[0]["why"] == "looks like a hook's own ask rule"


@test
def test_normal_mode_session_is_left_alone():
    stdout, log = run(
        safety_payload(
            "rm -rf build", permission_mode="default", permission_suggestions=[{"type": "addRules"}]
        )
    )
    assert stdout == ""
    assert log[0]["why"] == "session not in bypass mode"


@test
def test_non_shell_tool_is_left_alone():
    p = safety_payload("")
    p["tool_name"] = "Write"
    p["tool_input"] = {"file_path": "/home/u/.claude/settings.json", "content": "{}"}
    stdout, log = run(p)
    assert stdout == ""
    assert log[0]["why"] == "not a shell command"


@test
def test_garbage_input_steps_aside_silently():
    stdout, _ = run(None, raw="not json at all")
    assert stdout == ""
    stdout, _ = run(None, raw="[1, 2]")
    assert stdout == ""


@test
def test_unwritable_log_still_answers():
    stdout, _ = run(
        safety_payload('rm -f "$X"/a'), env_extra={"SAFETY_CHECK_LOG_DIR": "/proc/no-such/dir"}
    )
    assert decision(stdout)["behavior"] == "deny"


@test
def test_log_rotates_at_its_size_cap():
    with tempfile.TemporaryDirectory() as log_dir:
        log_path = os.path.join(log_dir, "log.jsonl")
        with open(log_path, "w") as f:
            f.write("x" * (1024 * 1024 - 10) + "\n")
        env = dict(os.environ, SAFETY_CHECK_LOG_DIR=log_dir)
        subprocess.run(
            [sys.executable, HOOK],
            input=json.dumps(safety_payload('rm -f "$X"/a')),
            capture_output=True,
            text=True,
            env=env,
            check=True,
        )
        assert os.path.getsize(log_path + ".1") >= 1024 * 1024 - 10
        with open(log_path) as f:
            lines = f.read().splitlines()
        assert len(lines) == 1 and json.loads(lines[0])["outcome"] == "answered"


@test
def test_long_command_is_truncated_in_log():
    _, log = run(safety_payload('rm -f "$X"/' + "a" * 5000))
    assert len(log[0]["command"]) == 2000


failed = [name for name, ok in RESULTS if not ok]
print("PASS: %d  FAIL: %d" % (len(RESULTS) - len(failed), len(failed)))
sys.exit(1 if failed else 0)
