#!/usr/bin/env python3
"""search-index — conversation search's index on one host.

Takoyaki's conversation search asks this index instead of reading every
transcript at search time. The index holds the words of each bubble the
conversation shows, for the conversations search covers (each agent's own
history file, live and archived), plus where each bubble came from.

Split of work: this script does the mechanical part — remembers how far it has
read in each transcript, reads only what was appended, and drops lines that can
never be a bubble. Takoyaki decides which of the rest really are bubbles and
what words they show (search-line-judge.ts, the conversation's own pipeline)
and hands the words back. The bubble rules are never copied here.

Distribution: not installed anywhere. Takoyaki sends this source on every run
(search-index-host.ts) the same way it sends skynet-hostd.py, so it always
matches the running server.

Request: one JSON object on stdin, after the loader has read the source.
    {"op": "scan",  "version": S, "budget": N}
        -> JSON lines: {"t":"cand","path","line","raw"} ... then
           {"t":"done","files":[...],"more":bool,"dropped":N}
    {"op": "apply", "version": S, "files": [...], "entries": [...]}
        -> {"applied": N, "skipped": N} or {"stale": true}
    {"op": "query", "version": S, "q": S, "perFile": N}
        -> JSON lines: {"t":"hit", ...} ... then {"t":"done"}, or {"stale": true}

Concurrency: any number of runs may overlap (several Takoyaki users, a search
landing during the timer's catch-up). Scan only reads, apart from dropping
transcripts search no longer covers. Apply checks, inside one write
transaction, that each file is still exactly where its scan started; a file
someone else already advanced is skipped, so nothing is indexed twice.

Version: each version Takoyaki sends (a fingerprint of its bubble rules) plus
this script's schema gets its own index file, built from scratch on first use.
Two Takoyaki builds on one host (a deploy overlap, a test instance) each keep
their own and never wipe each other's; a file no build has used for a week is
deleted.
"""

import hashlib
import json
import os
import re
import sqlite3
import sys
import time

SCHEMA = "1"
INDEX_DIR = os.path.join("~", ".local", "share", "takoyaki")
# An index file no build has opened for this long is somebody's old version.
STALE_INDEX_SECONDS = 7 * 24 * 3600
# Bytes one scan reads before handing back, whatever it found: a transcript of
# mostly tool output must not hold a run for minutes.
MAX_READ_BYTES = 1024 * 1024 * 1024
# Whitespace exactly as the server's re-check sees it (JavaScript's \s).
JS_SPACE = re.compile("[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+")
# Words sent back per match: enough either side of it for the snippet and passage.
TEXT_WINDOW = 1000
RELAY_ID = re.compile(rb"\(event\s+([^\s)]+)")
IDENTITY_KEY_RE = re.compile(r"^[a-z0-9_-]{1,64}$")
# Same head cap and delimiters as the history-file lookup (agent-history-file.ts,
# fleet-status-sweep.py) so every implementation picks the same file.
HISTORY_HEAD_BYTES = 65536
DELIMITERS = frozenset(("<", " ", "\r"))


# ---------------------------------------------------------------------------
# Which transcript is each agent's — mirrors fleet-status-sweep.py (parity-tested).
# ---------------------------------------------------------------------------


def matches_identity_first_turn(line, name):
    if '"type":"user"' not in line or '"tool_result"' in line:
        return False
    if "<command-name>/id</command-name>" not in line:
        return False
    i = line.find("<command-args>")
    if i == -1:
        return False
    start = i + len("<command-args>")
    end = start + len(name)
    if line[start:end] != name:
        return False
    return end >= len(line) or line[end] in DELIMITERS


def history_folder(name, home):
    mount_src = os.environ.get("SKYNET_HOME_MOUNT_SRC")
    mount_dst = os.environ.get("HOME_HOST_DIR")
    if mount_src and mount_dst and os.path.normpath(home) == os.path.normpath(mount_dst):
        real_home = mount_src
    else:
        real_home = os.path.realpath(home)
    launch = "%s/fleet/identities/%s/workspace" % (real_home.rstrip("/"), name)
    return os.path.join(home, ".claude", "projects", re.sub(r"[^a-zA-Z0-9]", "-", launch))


def first_turn_verdict(path, name):
    """True/False once the file's first user line decides; None while it has none yet."""
    try:
        with open(path, "rb") as fh:
            head = fh.read(HISTORY_HEAD_BYTES)
    except OSError:
        return None
    text = head.decode("utf-8", errors="replace")
    for line in text.split("\n"):
        if '"role":"user"' in line:
            return matches_identity_first_turn(line, name)
    # No user line inside the cap: a full head never will have one there.
    return False if len(head) >= HISTORY_HEAD_BYTES else None


def agent_names(home):
    """{name: archived} — live wins when a name is in both. A folder that
    can't be read (other than missing) raises: never read as "no agents"."""
    out = {}
    for sub, archived in (("identities-archive", True), ("identities", False)):
        root = os.path.join(home, "fleet", sub)
        try:
            entries = os.listdir(root)
        except FileNotFoundError:
            continue
        for n in entries:
            if IDENTITY_KEY_RE.match(n) and os.path.isdir(os.path.join(root, n)):
                out[n] = archived
    return out


def fold(text):
    """What the index matches against: case-folded, runs of whitespace as one space."""
    return JS_SPACE.sub(" ", text).strip().casefold()


# ---------------------------------------------------------------------------
# The coarse cut — a line that can never be a bubble. Never the bubble rules:
# it may let through lines the server then rejects, never drop one the
# conversation shows (search-line-judge.test.ts checks every audited shape).
# ---------------------------------------------------------------------------


def maybe_bubble(line):
    if b'"isMeta":true' in line or b'"type":"tool_result"' in line:
        return False
    if (b'"type":"thinking"' in line or b'"type":"tool_use"' in line) and not (
        b'"type":"text"' in line or b"mcp__relay__send" in line or b"m.room.message" in line
    ):
        return False
    if b'"type":"attachment"' in line and b'"type":"queued_command"' not in line:
        return False
    if b'"type":"queue-operation"' in line and b'"operation":"enqueue"' not in line:
        return False
    return (
        b'"type":"user"' in line
        or b'"type":"assistant"' in line
        or b'"type":"queue-operation"' in line
        or b'"type":"queued_command"' in line
    )


# ---------------------------------------------------------------------------
# The index file
# ---------------------------------------------------------------------------


def open_index(version):
    """The index for this version, its tables ready."""
    # Conversation words are as private as the transcripts they came from: the
    # index and the database's side files are readable by their owner only.
    os.umask(0o077)
    want = "%s:%s" % (SCHEMA, version)
    folder = os.path.expanduser(INDEX_DIR)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    try:
        os.chmod(folder, 0o700)
    except OSError:
        pass
    tag = hashlib.sha256(want.encode("utf-8")).hexdigest()[:16]
    path = os.path.join(folder, "search-index-%s.sqlite" % tag)
    for p in (path, path + "-wal", path + "-shm"):
        try:
            os.chmod(p, 0o600)
        except OSError:
            pass
    db = sqlite3.connect(path, timeout=30, isolation_level=None)
    # Switching a new file to WAL needs it to itself and doesn't wait like a
    # write does; another run opening the same new file at the same moment can
    # hold it briefly. Once a file is WAL it stays WAL.
    for attempt in range(100):
        try:
            if db.execute("PRAGMA journal_mode=WAL").fetchone()[0].lower() == "wal":
                break
        except sqlite3.OperationalError:
            if attempt == 99:
                raise
        time.sleep(0.1)
    db.execute("PRAGMA synchronous=NORMAL")
    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)")
        db.execute("INSERT OR IGNORE INTO meta VALUES ('version', ?)", (want,))
        db.execute(
            "CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, agent TEXT, archived INT,"
            " done_bytes INT, done_lines INT, mtime REAL, judge_state TEXT, file_id TEXT)"
        )
        db.execute("CREATE TABLE IF NOT EXISTS owners (path TEXT PRIMARY KEY, verdict INT)")
        db.execute(
            "CREATE TABLE IF NOT EXISTS relay_seen (path TEXT, id TEXT, PRIMARY KEY (path, id))"
            " WITHOUT ROWID"
        )
        db.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS bubbles USING fts5(match_text, path UNINDEXED,"
            " line UNINDEXED, speaker UNINDEXED, text UNINDEXED, relay_from UNINDEXED,"
            " relay_to UNINDEXED, relay_room UNINDEXED, has_uuid UNINDEXED,"
            " tokenize='trigram')"
        )
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    os.utime(path)  # in use: not stale
    return db, path


def drop_stale_indexes(current):
    folder = os.path.expanduser(INDEX_DIR)
    now = time.time()
    try:
        names = os.listdir(folder)
    except OSError:
        return
    for n in names:
        p = os.path.join(folder, n)
        if not (n.startswith("search-index") and n.endswith(".sqlite")) or p == current:
            continue
        try:
            if now - os.stat(p).st_mtime < STALE_INDEX_SECONDS:
                continue
            for q in (p, p + "-wal", p + "-shm"):
                if os.path.exists(q):
                    os.remove(q)
        except OSError:
            continue


def forget_file(db, path):
    """Everything the index holds for one transcript."""
    db.execute("DELETE FROM bubbles WHERE path=?", (path,))
    db.execute("DELETE FROM relay_seen WHERE path=?", (path,))


def file_id(st):
    return "%d:%d" % (st.st_dev, st.st_ino)


def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")


# ---------------------------------------------------------------------------
# scan
# ---------------------------------------------------------------------------


def history_candidates(name, home):
    """The agent's transcripts, newest first: regular .jsonl files in its
    folder. [] when it has no folder; None when the folder can't be read."""
    folder = history_folder(name, home)
    try:
        entries = os.listdir(folder)
    except FileNotFoundError:
        return []
    except OSError:
        return None
    cands = []
    for f in entries:
        if not f.endswith(".jsonl"):
            continue
        p = os.path.join(folder, f)
        try:
            if os.path.islink(p) or not os.path.isfile(p):
                continue
            cands.append((os.stat(p).st_mtime, p))
        except OSError:
            continue
    cands.sort(key=lambda t: (-t[0], t[1]))
    return [p for _m, p in cands]


def discover_identity_jsonl_path(name, home):
    """The agent's history file — same answer as fleet-status-sweep.py (parity-tested)."""
    for p in history_candidates(name, home) or []:
        if first_turn_verdict(p, name):
            return p
    return None


def current_files(db, home):
    """{path: (agent, archived)} for every agent's history file; every
    transcript path seen (to prune the owner cache); owner verdicts learned;
    and the agents whose folder couldn't be read this time (left as they are).
    A file's verdict is cached once its first user line has decided it."""
    owners = dict(db.execute("SELECT path, verdict FROM owners"))
    learned = []
    seen = set()
    unsure = set()
    out = {}
    for name, archived in agent_names(home).items():
        cands = history_candidates(name, home)
        if cands is None:
            unsure.add(name)
            continue
        seen.update(cands)
        for p in cands:
            verdict = owners.get(p)
            if verdict is None:
                v = first_turn_verdict(p, name)
                if v is None:
                    continue
                verdict = 1 if v else 0
                learned.append((p, verdict))
            if verdict:
                out[p] = (name, archived)
                break
    return out, seen, learned, unsure


def scan(req):
    home = os.path.expanduser("~")
    db, path_ = open_index(req["version"])
    drop_stale_indexes(path_)
    budget = int(req.get("budget") or 16 * 1024 * 1024)
    current, seen, learned, unsure = current_files(db, home)

    # Bookkeeping, all inside one write transaction so it sees every other
    # run's committed work: owner verdicts, dropping transcripts search no
    # longer covers, starting over on ones that shrank or were replaced.
    dropped = 0
    db.execute("BEGIN IMMEDIATE")
    try:
        rows = {r[0]: r for r in db.execute(
            "SELECT path, agent, archived, done_bytes, file_id FROM files")}
        db.executemany("INSERT OR REPLACE INTO owners VALUES (?, ?)", learned)
        for p in set(dict(db.execute("SELECT path, verdict FROM owners"))) - seen:
            if not any(p.startswith(history_folder(n, home) + os.sep) for n in unsure):
                db.execute("DELETE FROM owners WHERE path=?", (p,))
        for p in set(rows) - set(current):
            if rows[p][1] in unsure:
                continue
            forget_file(db, p)
            db.execute("DELETE FROM files WHERE path=?", (p,))
            dropped += 1
        for p, (agent, archived) in current.items():
            try:
                st = os.stat(p)
            except OSError:
                continue
            r = rows.get(p)
            if r is None or st.st_size < r[3] or (r[4] is not None and r[4] != file_id(st)):
                forget_file(db, p)
                db.execute(
                    "INSERT OR REPLACE INTO files VALUES (?, ?, ?, 0, 0, 0, NULL, ?)",
                    (p, agent, 1 if archived else 0, file_id(st)),
                )
            elif (r[1], r[2]) != (agent, 1 if archived else 0):
                db.execute("UPDATE files SET agent=?, archived=? WHERE path=?",
                           (agent, 1 if archived else 0, p))
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise

    files = []
    used = 0
    read = 0
    more = False
    # Newest-touched first, so a budget-limited pass covers the live talk first.
    pending = []
    for path, done_bytes, done_lines, judge_state in db.execute(
            "SELECT path, done_bytes, done_lines, judge_state FROM files"):
        try:
            st = os.stat(path)
        except OSError:
            continue
        if st.st_size > done_bytes:
            pending.append((st, path, done_bytes, done_lines, judge_state))
    pending.sort(key=lambda t: -t[0].st_mtime)
    for st, path, done_bytes, done_lines, judge_state in pending:
        if used >= budget or read >= MAX_READ_BYTES:
            more = True
            break
        end_bytes, end_lines = done_bytes, done_lines
        relay_ids = set()
        try:
            with open(path, "rb") as fh:
                fh.seek(done_bytes)
                while True:
                    line = fh.readline()
                    if not line or not line.endswith(b"\n"):
                        break  # nothing more, or a line still being written
                    end_bytes += len(line)
                    end_lines += 1
                    read += len(line)
                    if maybe_bubble(line):
                        raw = line[:-1].decode("utf-8", errors="replace")
                        emit({"t": "cand", "path": path, "line": end_lines, "raw": raw})
                        used += len(line)
                        relay_ids.update(m.decode("utf-8", "replace") for m in RELAY_ID.findall(line))
                    if used >= budget or read >= MAX_READ_BYTES:
                        more = True
                        break
        except OSError:
            continue
        if end_bytes > done_bytes:
            # The judge's memory: queued sends still pending, plus whichever
            # relay events already shown could repeat in these lines.
            seen_ids = []
            ids = sorted(relay_ids)
            for i in range(0, len(ids), 500):
                chunk = ids[i:i + 500]
                seen_ids += [r[0] for r in db.execute(
                    "SELECT id FROM relay_seen WHERE path=? AND id IN (%s)" % ",".join("?" * len(chunk)),
                    [path] + chunk)]
            try:
                queued = json.loads(judge_state) if judge_state else []
            except ValueError:
                queued = []
            files.append({
                "path": path,
                "startBytes": done_bytes,
                "endBytes": end_bytes,
                "endLines": end_lines,
                "mtime": st.st_mtime,
                "judgeState": json.dumps({"queued": queued, "relayEvents": seen_ids}),
            })
        if more:
            break
    emit({"t": "done", "files": files, "more": more, "dropped": dropped})


# ---------------------------------------------------------------------------
# apply
# ---------------------------------------------------------------------------


def apply(req):
    db, _path = open_index(req["version"])
    by_path = {}
    for e in req.get("entries") or []:
        by_path.setdefault(e["path"], []).append(e)
    applied = skipped = 0
    db.execute("BEGIN IMMEDIATE")
    try:
        for f in req.get("files") or []:
            row = db.execute("SELECT done_bytes FROM files WHERE path=?", (f["path"],)).fetchone()
            if row is None or row[0] != f["startBytes"]:
                skipped += 1
                continue
            for e in by_path.get(f["path"], []):
                db.execute(
                    "INSERT INTO bubbles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (fold(e["text"]), e["path"], e["line"], e["speaker"], e["text"],
                     e.get("relayFrom"), e.get("relayTo"), e.get("relayRoom"),
                     1 if e.get("hasUuid") else 0),
                )
            try:
                state = json.loads(f.get("judgeState") or "{}")
            except ValueError:
                state = {}
            db.executemany(
                "INSERT OR IGNORE INTO relay_seen VALUES (?, ?)",
                [(f["path"], i) for i in state.get("relayEvents") or []],
            )
            db.execute(
                "UPDATE files SET done_bytes=?, done_lines=?, mtime=?, judge_state=? WHERE path=?",
                (f["endBytes"], f["endLines"], f["mtime"], json.dumps(state.get("queued") or []),
                 f["path"]),
            )
            applied += 1
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    emit({"applied": applied, "skipped": skipped})


# ---------------------------------------------------------------------------
# query
# ---------------------------------------------------------------------------


def window(text, q):
    """The bubble's words around the first match, enough for the snippet and
    passage; the whole text when the match can't be placed."""
    if len(text) <= 2 * TEXT_WINDOW + len(q):
        return text
    low = text.lower()
    i = low.find(q.lower()) if len(low) == len(text) else -1
    if i < 0:
        return text
    return text[max(0, i - TEXT_WINDOW):i + len(q) + TEXT_WINDOW]


def query(req):
    db, _path = open_index(req["version"])
    raw_q = str(req.get("q") or "")
    q = fold(raw_q)
    per_file = int(req.get("perFile") or 30)
    if not q:
        emit({"t": "done"})
        return
    if len(q) >= 3:
        where, arg = "bubbles MATCH ?", '"%s"' % q.replace('"', '""')
    else:
        # Too short for three-letter matching: a pass over the stored words.
        esc = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        where, arg = "match_text LIKE ? ESCAPE '\\'", "%" + esc + "%"
    # Rank matches by position only, then fetch the words for the ones kept.
    sql = (
        "SELECT b.path, b.line, b.speaker, b.text, b.relay_from, b.relay_to, b.relay_room,"
        " b.has_uuid, f.agent, f.archived, f.mtime FROM ("
        "  SELECT rowid AS rid, path, row_number() OVER (PARTITION BY path ORDER BY line) AS rn"
        "  FROM bubbles WHERE " + where + ") m"
        " JOIN bubbles b ON b.rowid = m.rid JOIN files f ON f.path = m.path"
        " WHERE m.rn <= ? ORDER BY m.path, b.line"
    )
    near = " ".join(JS_SPACE.split(raw_q)).strip()
    for r in db.execute(sql, (arg, per_file)):
        emit({"t": "hit", "path": r[0], "line": r[1], "speaker": r[2], "text": window(r[3], near),
              "relayFrom": r[4], "relayTo": r[5], "relayRoom": r[6], "hasUuid": bool(r[7]),
              "agent": r[8], "archived": bool(r[9]), "mtime": r[10]})
    emit({"t": "done"})


OPS = {"scan": scan, "apply": apply, "query": query}


def main(req):
    op = OPS.get(req.get("op"))
    if op is None:
        sys.stderr.write("search-index: unknown op %r\n" % req.get("op"))
        sys.exit(2)
    op(req)
    sys.stdout.flush()


if __name__ == "__main__":
    # Loaded from stdin by search-index-host.ts: the request follows the source.
    main(json.loads(sys.stdin.buffer.read().decode("utf-8")))
