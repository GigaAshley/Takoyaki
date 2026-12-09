#!/usr/bin/env python3
"""pv-context-pct-sweep.py — server-side batch emitter for the app's PrettyView
context-pct poller (Phase 95 Part C).

Replaces up to 4 `tail -c` SSH exec calls per identity per 3-second tick with
ONE exec per WebSocket-connection per tick that emits ALL per-identity context_pct
state as a JSONL blob on stdout.  See:
    .planning/phases/95-pv-context-pct-batch-sweep-drop-capture-pane-phase-92-sibling/
        95-CONTEXT.md   — locked design decisions
        95-RESEARCH.md  — TAIL_EXPANSION_STEPS + reverseScanForAssistantUsageSum port
        95-04-PLAN.md   — THIS script's spec

Wire contract (canonical): src/backend/claude-session/pv-sweep-schema.ts.
    - schema_version == 1 lives on every emitted line.
    - line_kind is always "identity" (single-tier; no PID axis — PV is identity-keyed).
    - Field names + types must be BYTE-IDENTICAL to the TypeScript interface PvSweepLine.

Invocation (production, per-WS per 3s from the contextPctTimer callback):
    ~/.local/bin/pv-context-pct-sweep --identities tiffany,alpha,beta

Arguments:
    --identities <comma-separated>   identities to sweep (may be a single identity).
                                     If missing or empty → exit 0 with empty stdout.

Distribution: git-committed with execute bit set (mode 100755).  The substrate
distributor bundles substrate/scripts/*.py into the container at
/app/fleet-substrate/scripts/ and the startup sweep pushes it to
~/.local/bin/pv-context-pct-sweep on every runsFleetSubstrate:true host once
the Phase 95 Part C-3 catalog row lands.  `computeInstallMode` mirrors
`fs.statSync().mode & 0o777` — a mode-drift bug that strips the execute bit
on this file would ship a non-executable script to every peer and permanently
pin the fleet on the legacy fallback path.

Stdout contract — VERY LOAD-BEARING:
    * stdout is JSONL emission ONLY.  One JSON object per line, compact
      (no whitespace via json.dumps(..., separators=(",",":"))).
    * ANY unhandled exception at the top level logs to stderr and returns
      exit 0 with empty stdout (or any already-emitted lines).  The backend
      caller treats `channel.exec` returning null OR schema-version-mismatch
      as "fall back to legacy per-tail this tick".  A stderr diag + exit 0 +
      empty stdout is a clean, non-noisy fallback signal.  Never emit
      tracebacks or error strings on stdout.

Port ledger (behavioral parity required — Plan 05 has a regression test):
    * TAIL_EXPANSION_STEPS = [10_000, 50_000, 200_000, 512_000]
                         — context-pct-from-jsonl.ts L83
    * reverseScanForAssistantUsageSum predicate
                         — context-pct-from-jsonl.ts L99-L132
    * context_pct formula (token_sum / MODEL_CONTEXT_WINDOW, MODEL_CONTEXT_WINDOW=1_000_000)
                         — context-pct-from-jsonl.ts readContextPctFromJsonl
    * Phase 32 JSONL discovery predicate
                         — discover-identity-session-file.ts L134-L158
      Load-bearing: partial-match rejection (tiff must NOT match tiffany —
      delimiter check is correctness-critical).

Constraints:
    * Python 3.6+ stdlib ONLY (no pip installs).
    * Exit 0 ALWAYS.  Never nonzero.  `channel.exec` returning null must
      indicate SSH transport failure, not our own failure.
    * G6 safe-char guard on identity names (^[a-zA-Z0-9_-]+$, belt-and-suspenders;
      caller re-applies in Plan 05).
    * Concurrency: ThreadPoolExecutor(max_workers=8) for discovery + context_pct
      computation when >1 identity requested — cold-cache 512KB reads on a fleet
      box with 10+ identities could otherwise take 8s+ per tick, blowing the 3s loop.
"""

import argparse
import calendar
import json
import os
import re
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, as_completed

# ---------------------------------------------------------------------------
# Schema version — MUST match PV_SWEEP_SCHEMA_VERSION in pv-sweep-schema.ts.
# ---------------------------------------------------------------------------

SCHEMA_VERSION = 1

# ---------------------------------------------------------------------------
# G6 safe-char regex — mirrors Plan 05 caller's /^[a-zA-Z0-9_-]+$/ guard.
# ---------------------------------------------------------------------------

SAFE_NAME_RE = re.compile(r"^[a-zA-Z0-9_-]+$")

# ---------------------------------------------------------------------------
# TAIL_EXPANSION_STEPS — port of context-pct-from-jsonl.ts L83.
# Start small (cheap common case), expand when no assistant usage turn found.
# ---------------------------------------------------------------------------

TAIL_EXPANSION_STEPS = [10_000, 50_000, 200_000, 512_000]

# ---------------------------------------------------------------------------
# context_pct window — port of context-pct-from-jsonl.ts MODEL_CONTEXT_WINDOW.
# The raw window — no autocompact buffer is subtracted.
# ---------------------------------------------------------------------------

# 2026-08-08 fleet lock: every model in the harness is 1M-token window.
MODEL_CONTEXT_WINDOW = 1_000_000

# ---------------------------------------------------------------------------
# Phase 32 discovery — DELIMITER_SET and DISCOVERY_HEAD_BYTES.
# Mirrors discover-identity-session-file.ts L109 + L129.
# ---------------------------------------------------------------------------

# Four delimiter chars that MAY appear immediately after the identity name inside
# <command-args>. Load-bearing: partial-name matches like "tiff" against "tiffany"
# are REJECTED because the char at nameEnd is "a" (not in this set and not end-of-line).
DISCOVERY_DELIMITER_SET = frozenset(("<", " ", "\r"))

# Bound the head-read at the same cap as HISTORY_HEAD_BYTES in agent-history-file.ts.
# Hook attachments written ahead of the /id load push it several KB in.
DISCOVERY_HEAD_BYTES = 65536

# ---------------------------------------------------------------------------
# Small logging helper — stderr only.  Every op is grep-able.
# ---------------------------------------------------------------------------


def _log(op, **fields):
    """Emit one stderr line in a grep-able loose-JSON shape.

    Uses stderr because stdout is JSONL wire and must remain silent when there
    is nothing to emit.  Never raise — if json.dumps chokes, fall back to repr.
    """
    try:
        parts = [f"op={op}"]
        for k, v in fields.items():
            parts.append(f"{k}={json.dumps(v)}")
        sys.stderr.write("[pv-context-pct-sweep] " + " ".join(parts) + "\n")
    except Exception:
        sys.stderr.write(f"[pv-context-pct-sweep] op={op} fields={fields!r}\n")


# ---------------------------------------------------------------------------
# Section — Phase 32 discovery (port of _matches_identity_first_turn in
# fleet-status-sweep.py which mirrors discover-identity-session-file.ts L134-L158).
# ---------------------------------------------------------------------------


def _matches_identity_first_turn(line, identity_name):
    """Byte-pattern predicate: is `line` a real /id <identity_name> first turn?

    Verbatim port of discover-identity-session-file.ts __matchesIdentityFirstTurnForTests.
    Load-bearing checks (in order):
      1. Line contains '"type":"user"' AND does NOT contain '"tool_result"'.
      2. Line contains '<command-name>/id</command-name>' (literal).
      3. Line contains '<command-args><identity_name>' where the char immediately
         after identity_name is in DISCOVERY_DELIMITER_SET or is end-of-line.

    Partial-match rejection is the correctness-critical property: given
    identity_name="tiff", a line with '<command-args>tiffany<...' MUST return False
    (char at nameEnd is "a", not in the delimiter set and not end-of-line).
    """
    if '"type":"user"' not in line:
        return False
    if '"tool_result"' in line:
        return False
    if "<command-name>/id</command-name>" not in line:
        return False
    args_tag = "<command-args>"
    args_idx = line.find(args_tag)
    if args_idx == -1:
        return False
    name_start = args_idx + len(args_tag)
    name_end = name_start + len(identity_name)
    if line[name_start:name_end] != identity_name:
        return False
    # end-of-line case: nothing exists at position name_end
    if name_end >= len(line):
        return True
    return line[name_end] in DISCOVERY_DELIMITER_SET


def agent_history_folder(identity_name, home):
    """The agent's own history folder. Claude Code names each project folder
    after its launch directory's real path (every non-alphanumeric char -> '-'), and every
    identity is launched in ~/fleet/identities/<name>/workspace/ — so the
    folder is known from the name alone, and survives archiving (which moves
    the identity, not its transcripts). Mirrors agent-history-file.ts."""
    # Claude names the folder after the launch dir's REAL path on the HOST.
    # Inside the Skynet container (local-host poll) HOME is the bind mount
    # (HOME_HOST_DIR), so name from the host home (SKYNET_HOME_MOUNT_SRC);
    # otherwise resolve a symlinked home (e.g. Bazzite's /home -> /var/home).
    mount_src = os.environ.get("SKYNET_HOME_MOUNT_SRC")
    mount_dst = os.environ.get("HOME_HOST_DIR")
    if mount_src and mount_dst and os.path.normpath(home) == os.path.normpath(mount_dst):
        real_home = mount_src
    else:
        real_home = os.path.realpath(home)
    launch_dir = "%s/fleet/identities/%s/workspace" % (real_home.rstrip("/"), identity_name)
    return os.path.join(home, ".claude", "projects", re.sub(r"[^a-zA-Z0-9]", "-", launch_dir))


def discover_identity_jsonl_path(identity_name, home):
    """The agent's history file: the NEWEST .jsonl in its own history folder
    whose first "role":"user" line (within DISCOVERY_HEAD_BYTES) is its
    `/id <identity_name>` load. Files started some other way (a bare claude
    run in the workspace) are skipped. No machine-wide scan, no fallback.
    Returns an absolute path or None. Fail-safe: OSError on a file skips it."""
    folder = agent_history_folder(identity_name, home)
    candidates = []
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    for fname in names:
        if not fname.endswith(".jsonl"):
            continue
        fpath = os.path.join(folder, fname)
        try:
            # Regular files only, never symlinks — same as the shell lookup's
            # `find -type f`, so every implementation sees the same candidates.
            if os.path.islink(fpath) or not os.path.isfile(fpath):
                continue
            candidates.append((os.stat(fpath).st_mtime, fpath))
        except OSError:
            continue
    candidates.sort(key=lambda t: (-t[0], t[1]))
    for _mtime, fpath in candidates:
        try:
            with open(fpath, "rb") as fh:
                text = fh.read(DISCOVERY_HEAD_BYTES).decode("utf-8", errors="replace")
        except OSError:
            continue
        for candidate_line in text.split("\n"):
            if '"role":"user"' in candidate_line:
                if _matches_identity_first_turn(candidate_line, identity_name):
                    return fpath
                break
    return None


# ---------------------------------------------------------------------------
# Section — context_pct computation.
# Port of readContextPctFromJsonl + reverseScanForAssistantUsageSum
# in context-pct-from-jsonl.ts.
# ---------------------------------------------------------------------------


def _reverse_scan_for_assistant_usage_sum(tail_output):
    """Reverse-scan a tail buffer for the last assistant turn with usage.

    Returns the summed input+cache_creation+cache_read token count, or None
    if no such turn is present in the buffer.

    Verbatim port of reverseScanForAssistantUsageSum in context-pct-from-jsonl.ts
    L99-L132.  Field path: obj.type == "assistant" AND obj.message.usage.input_tokens
    (+ cache_creation_input_tokens + cache_read_input_tokens).
    """
    lines = tail_output.split("\n")
    for i in range(len(lines) - 1, -1, -1):
        line = lines[i]
        if not line or line.strip() == "":
            continue
        try:
            parsed = json.loads(line)
        except Exception:
            # Malformed line — skip and continue scanning.
            continue
        if not isinstance(parsed, dict):
            continue
        if parsed.get("type") != "assistant":
            continue
        message = parsed.get("message")
        if not isinstance(message, dict):
            continue
        usage = message.get("usage")
        if not isinstance(usage, dict):
            continue
        input_tokens = usage.get("input_tokens", 0) or 0
        cache_creation = usage.get("cache_creation_input_tokens", 0) or 0
        cache_read = usage.get("cache_read_input_tokens", 0) or 0
        token_sum = (
            (int(input_tokens) if isinstance(input_tokens, (int, float)) else 0)
            + (int(cache_creation) if isinstance(cache_creation, (int, float)) else 0)
            + (int(cache_read) if isinstance(cache_read, (int, float)) else 0)
        )
        return token_sum
    return None


# ---------------------------------------------------------------------------
# Section — prompt cache (the conversation's cache timer).
# Mirror of scanPromptCache in src/backend/claude-session/prompt-cache-from-jsonl.ts.
# ---------------------------------------------------------------------------

# How far before an answer's first line the request that produced it may have
# been sent. A longer gap means the line before isn't that request's trigger.
PROMPT_CACHE_MAX_REQUEST_LEAD_S = 15 * 60


def _parse_ts_ms(value):
    """ISO-8601 UTC ('2026-12-09T08:58:08.202Z') -> epoch ms, or None."""
    if not isinstance(value, str) or not value.endswith("Z"):
        return None
    body = value[:-1]
    frac_ms = 0
    if "." in body:
        body, frac = body.split(".", 1)
        if not re.match(r"^[0-9]+$", frac):
            return None
        frac_ms = int((frac + "000")[:3])
    try:
        st = time.strptime(body, "%Y-%m-%dT%H:%M:%S")
    except ValueError:
        return None
    return calendar.timegm(st) * 1000 + frac_ms


def _cache_ttl_s(usage):
    """The cache lifetime a call wrote: 3600, 300, or None when it wrote none."""
    cc = usage.get("cache_creation")
    if not isinstance(cc, dict):
        return None
    one_h = cc.get("ephemeral_1h_input_tokens") or 0
    five_m = cc.get("ephemeral_5m_input_tokens") or 0
    if isinstance(one_h, (int, float)) and one_h > 0:
        return 3600
    if isinstance(five_m, (int, float)) and five_m > 0:
        return 300
    return None


def _scan_prompt_cache(tail_output):
    """When the conversation's last model call was sent, and which cache
    lifetime it runs on.

    Returns {"last_call_at": <epoch ms>, "ttl_s": 300 | 3600} or None when the
    tail holds no model call, or no call in it wrote to the cache (lifetime
    unknown). The call time is when its request went out: the timestamp of
    the line just before the answer's first line (the user message or tool
    result that triggered it), falling back to the answer's own timestamp.
    Side-chain and synthetic (no real call) answers are skipped. NEVER throws.
    """
    entries = []
    for line in tail_output.split("\n"):
        if not line.strip():
            continue
        try:
            parsed = json.loads(line)
        except Exception:
            continue
        if isinstance(parsed, dict):
            entries.append(parsed)

    def real_call(obj):
        if obj.get("type") != "assistant" or obj.get("isSidechain") is True:
            return None
        message = obj.get("message")
        if not isinstance(message, dict) or message.get("model") == "<synthetic>":
            return None
        usage = message.get("usage")
        return (message, usage) if isinstance(usage, dict) else None

    def sends_request(obj):
        # A user line that sends a request: a real message or a tool result.
        if obj.get("type") != "user" or obj.get("isSidechain") is True or obj.get("isMeta") is True:
            return False
        message = obj.get("message")
        if not isinstance(message, dict):
            return False
        content = message.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            text = "".join(str(c.get("text") or "") if isinstance(c, dict) else "" for c in content)
        else:
            text = ""
        return not text.startswith("[Request interrupted")

    last_idx = None
    for i in range(len(entries) - 1, -1, -1):
        if real_call(entries[i]) is not None:
            last_idx = i
            break
    if last_idx is None:
        return None

    ttl = None
    for i in range(last_idx, -1, -1):
        call = real_call(entries[i])
        if call is not None:
            ttl = _cache_ttl_s(call[1])
            if ttl is not None:
                break
    if ttl is None:
        return None

    # A request sent after the last answer (its trigger is already logged).
    for i in range(len(entries) - 1, last_idx, -1):
        if not sends_request(entries[i]):
            continue
        ts = _parse_ts_ms(entries[i].get("timestamp"))
        if ts is not None:
            return {"last_call_at": ts, "ttl_s": ttl}

    # The answer's first line: the earliest with its message id (tool results
    # can sit between the lines of one answer).
    last_msg_id = real_call(entries[last_idx])[0].get("id")
    first_idx = last_idx
    if last_msg_id:
        for i in range(0, last_idx):
            m = entries[i].get("message") if entries[i].get("type") == "assistant" else None
            if isinstance(m, dict) and m.get("id") == last_msg_id:
                first_idx = i
                break
    answer_at = _parse_ts_ms(entries[first_idx].get("timestamp"))
    if answer_at is None:
        answer_at = _parse_ts_ms(entries[last_idx].get("timestamp"))
    if answer_at is None:
        return None
    sent_at = answer_at
    for i in range(first_idx - 1, -1, -1):
        ts = _parse_ts_ms(entries[i].get("timestamp"))
        if ts is None:
            continue
        if answer_at - PROMPT_CACHE_MAX_REQUEST_LEAD_S * 1000 <= ts <= answer_at:
            sent_at = ts
        break
    return {"last_call_at": sent_at, "ttl_s": ttl}


def _scan_prompt_cache_safe(tail_output):
    """_scan_prompt_cache, but a failure in it never costs the memory pie."""
    try:
        return _scan_prompt_cache(tail_output)
    except Exception:
        _log("scan_prompt_cache_error", err=traceback.format_exc(limit=1).strip())
        return None


def _compute_readings(jsonl_path):
    """Port of readJsonlReadings in context-pct-from-jsonl.ts.

    Returns (context_pct, prompt_cache) — prompt_cache read from the same
    tail as context_pct (see _scan_prompt_cache), None when unknown.

    Iterates TAIL_EXPANSION_STEPS until an assistant usage turn is found,
    divides by the full context window, returns 0-100 int or None.

    Returns None on any file read error, empty tail, or exhausted expansion steps.
    The caller emits context_pct: null in that case (loading placeholder on frontend).

    NEVER throws.
    """
    try:
        for step_bytes in TAIL_EXPANSION_STEPS:
            try:
                with open(jsonl_path, "rb") as fh:
                    fh.seek(0, os.SEEK_END)
                    size = fh.tell()
                    start = max(0, size - step_bytes)
                    fh.seek(start, os.SEEK_SET)
                    data = fh.read()
            except OSError:
                # File read failure — bail out entirely (retrying wider won't help).
                return None, None

            try:
                tail_output = data.decode("utf-8", errors="replace")
            except Exception:
                return None, None

            if tail_output.strip() == "":
                # Empty or whitespace-only tail — bail (file is genuinely empty).
                return None, None

            token_sum = _reverse_scan_for_assistant_usage_sum(tail_output)
            if token_sum is not None:
                # Found a usage turn — same formula as context-pct-from-jsonl.ts.
                displayed = round(token_sum / MODEL_CONTEXT_WINDOW * 100)
                # Defensive range clamp against float edge cases.
                return max(0, min(100, displayed)), _scan_prompt_cache_safe(tail_output)
            # No usage turn in this window — try the next larger step.

        # Exhausted all expansion steps without finding an assistant usage turn.
        _log("no_asst_usage", jsonl_path=jsonl_path)
        return None, None
    except Exception:
        _log("compute_context_pct_error", jsonl_path=jsonl_path,
             err=traceback.format_exc(limit=1).strip())
        return None, None


# ---------------------------------------------------------------------------
# Per-identity sweep — discovery + computation, packaged for thread pool.
# ---------------------------------------------------------------------------


def _sweep_one_identity(identity_name, home):
    """Run Phase 32 discovery + context_pct computation for one identity.

    Returns a dict matching PvSweepLine in pv-sweep-schema.ts:
        {
            "line_kind": "identity",
            "schema_version": 1,
            "identity": "<name>",
            "context_pct": <int 0-100 or null>,
            "jsonl_path": "<path or null>",
            "prompt_cache": {"last_call_at": <epoch ms>, "ttl_s": 300|3600} or null,
        }

    Never throws — any exception produces a line with context_pct: null.
    """
    try:
        jsonl_path = discover_identity_jsonl_path(identity_name, home)
        context_pct = None
        prompt_cache = None
        if jsonl_path is not None:
            context_pct, prompt_cache = _compute_readings(jsonl_path)
        return {
            "line_kind": "identity",
            "schema_version": SCHEMA_VERSION,
            "identity": identity_name,
            "context_pct": context_pct,
            "jsonl_path": jsonl_path,
            "prompt_cache": prompt_cache,
        }
    except Exception:
        _log("sweep_one_identity_error", identity=identity_name,
             err=traceback.format_exc(limit=1).strip())
        return {
            "line_kind": "identity",
            "schema_version": SCHEMA_VERSION,
            "identity": identity_name,
            "context_pct": None,
            "jsonl_path": None,
        }


# ---------------------------------------------------------------------------
# Emission helper.
# ---------------------------------------------------------------------------


def _emit(record):
    """Write one compact JSON line to stdout, terminated with \\n."""
    sys.stdout.write(json.dumps(record, separators=(",", ":")))
    sys.stdout.write("\n")


# ---------------------------------------------------------------------------
# main() — parse argv, validate identities, dispatch sweep, emit results.
# ---------------------------------------------------------------------------


def main():
    parser = argparse.ArgumentParser(
        description="pv-context-pct-sweep: batch context_pct emitter for the app's PrettyView.",
        add_help=True,
    )
    parser.add_argument(
        "--identities",
        metavar="NAME[,NAME...]",
        default="",
        help="Comma-separated list of identity names to sweep.",
    )
    args = parser.parse_args()

    if not args.identities or not args.identities.strip():
        # Empty subscriber list — sweep is a no-op; exit cleanly with empty stdout.
        return 0

    # Parse + G6 safe-char guard on each identity name.
    raw_names = [n.strip() for n in args.identities.split(",") if n.strip()]
    valid_names = []
    for name in raw_names:
        if SAFE_NAME_RE.match(name):
            valid_names.append(name)
        else:
            _log("identity_name_skipped", name=name[:80])

    if not valid_names:
        return 0

    home = os.environ.get("HOME")
    if not home:
        _log("no_home_env")
        return 0

    # Sweep identities — parallelize when more than one requested.
    # Order of emitted lines preserves argv order (valid_names order).
    results_by_name = {}
    if len(valid_names) == 1:
        # No thread pool overhead for the common single-identity case.
        name = valid_names[0]
        results_by_name[name] = _sweep_one_identity(name, home)
    else:
        max_workers = min(8, len(valid_names))
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            future_to_name = {
                pool.submit(_sweep_one_identity, name, home): name
                for name in valid_names
            }
            for future in as_completed(future_to_name):
                name = future_to_name[future]
                try:
                    results_by_name[name] = future.result()
                except Exception:
                    _log("future_result_error", identity=name,
                         err=traceback.format_exc(limit=1).strip())
                    results_by_name[name] = {
                        "line_kind": "identity",
                        "schema_version": SCHEMA_VERSION,
                        "identity": name,
                        "context_pct": None,
                        "jsonl_path": None,
                    }

    # Emit in argv order so the caller can correlate by position if desired.
    for name in valid_names:
        if name in results_by_name:
            _emit(results_by_name[name])

    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    try:
        rc = main()
    except Exception:
        # LOAD-BEARING: any unhandled exception → stderr diag + exit 0.
        # The backend caller's parser silently discards non-schema-v1 lines;
        # a traceback on stdout would be parsed as unknown JSON and discarded
        # (which is harmless) but is still wrong protocol. Use stderr always.
        sys.stderr.write("[pv-context-pct-sweep] op=unhandled_top_level_error\n")
        traceback.print_exc(file=sys.stderr)
        rc = 0
    sys.exit(rc if isinstance(rc, int) else 0)
