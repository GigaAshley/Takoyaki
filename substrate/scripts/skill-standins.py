#!/usr/bin/env python3
"""skill-standins — keep every skill's harness stand-in in step with its real copy.

A skill's real folder (SKILL.md plus every companion file) lives at
~/fleet/skills/<name>/. The harness's skills folder holds only a stand-in at
~/.claude/skills/<name>/SKILL.md: the real frontmatter copied verbatim, a
`fleet-skill: stand-in` marker, and a short body telling the agent to read the
real file in full, and again after a compaction. The harness only remembers
the stand-in, so after a compaction it can never put back a cut-off or stale
copy of a skill.

    skill-standins sweep          one pass (the supervisor runs this every pass)
    skill-standins sync <name>    bring one skill's stand-in in step now

A pass:
  - every real skill in ~/fleet/skills gets a correct stand-in (written only
    when the bytes differ);
  - a stand-in whose real skill is gone is removed (its folder too, if empty);
  - a real skill found in ~/.claude/skills (anything that isn't a stand-in) is
    moved into ~/fleet/skills and a stand-in left in its place. If the fleet
    folder already has a skill of that name, the fleet copy wins: the stray
    folder is moved aside to ~/fleet/skills-set-aside/<name>-<UTC stamp>/,
    nothing is deleted, and the correct stand-in is put back.

Prints one line per change (the supervisor logs them); silent when nothing
changed. Never deletes a real skill. Always exits 0 on a per-skill problem
(it is reported and the pass carries on).

The renderer must stay byte-identical with src/backend/utils/skill-standin.ts;
both are pinned to tests/fixtures/skill-standin/.

Canonical copy in the app's source repo at substrate/scripts/skill-standins.py;
distributed to every managed host by the fleet substrate distributor. Installed
at ~/.local/bin/skill-standins. Do NOT hand-edit the installed copy.
"""

import os
import re
import shutil
import sys
import time

HOME = os.path.expanduser("~")
FLEET_SKILLS = os.path.join(HOME, "fleet", "skills")
SET_ASIDE = os.path.join(HOME, "fleet", "skills-set-aside")
HARNESS_SKILLS = os.path.join(HOME, ".claude", "skills")
MARKER = "fleet-skill: stand-in"
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def standin_body(name):
    return (
        f"This skill's full instructions are in another file: ~/fleet/skills/{name}/SKILL.md\n"
        "\n"
        "Before doing anything for this skill, read that file all the way to the end. "
        "If the file reader stops partway, keep reading from where it stopped until you reach the end. "
        "Then follow it. Any files it mentions are in the same folder.\n"
        "\n"
        "If you're seeing this after the conversation was compacted, the full text you read before is gone. "
        "Read the file again, all the way through, before using this skill.\n"
    )


def frontmatter_lines(text):
    lines = text.replace("\r\n", "\n").split("\n")
    if not lines or lines[0] != "---":
        return None
    try:
        end = lines.index("---", 1)
    except ValueError:
        return None
    return lines[1:end]


def is_standin(text):
    fm = frontmatter_lines(text)
    return fm is not None and any(l.strip() == MARKER for l in fm)


def render_standin(name, real_text):
    fm = [l for l in (frontmatter_lines(real_text) or []) if not re.match(r"^fleet-skill\s*:", l)]
    if not any(re.match(r"^name\s*:", l) for l in fm):
        fm.insert(0, f"name: {name}")
    return "\n".join(["---", *fm, MARKER, "---", standin_body(name)])


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None


def write_atomic(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def say(msg):
    print(f"skill-standins: {msg}", flush=True)


def ensure_standin(name):
    """Write the stand-in for fleet skill `name` if it differs. True if written."""
    real = read(os.path.join(FLEET_SKILLS, name, "SKILL.md"))
    if real is None:
        return False
    want = render_standin(name, real)
    path = os.path.join(HARNESS_SKILLS, name, "SKILL.md")
    have = read(path)
    if have == want:
        return False
    if have is not None and not is_standin(have):
        return False  # a real skill sits there; the stray pass handles it
    write_atomic(path, want)
    return True


def stamp():
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())


def take_in_stray(name):
    """A real skill folder in the harness folder: move it into the fleet folder
    (or aside, when the fleet already has that name) and leave a stand-in."""
    src = os.path.join(HARNESS_SKILLS, name)
    dest = os.path.join(FLEET_SKILLS, name)
    if os.path.exists(dest):
        aside = os.path.join(SET_ASIDE, f"{name}-{stamp()}")
        os.makedirs(SET_ASIDE, exist_ok=True)
        shutil.move(src, aside)
        say(f"'{name}': a real skill in ~/.claude/skills clashed with ~/fleet/skills/{name} — kept the fleet copy, moved the stray to {aside}")
    else:
        os.makedirs(FLEET_SKILLS, exist_ok=True)
        shutil.move(src, dest)
        say(f"'{name}': moved from ~/.claude/skills into ~/fleet/skills")
    ensure_standin(name)


def drop_orphan(name):
    path = os.path.join(HARNESS_SKILLS, name, "SKILL.md")
    os.remove(path)
    try:
        os.rmdir(os.path.dirname(path))
    except OSError:
        pass  # other files left there (old companions) — not ours to delete
    say(f"'{name}': removed the stand-in — its real skill is gone from ~/fleet/skills")


def listdir(path):
    try:
        return sorted(os.listdir(path))
    except OSError:
        return []


def sweep():
    for name in listdir(HARNESS_SKILLS):
        if not NAME_RE.match(name):
            continue
        d = os.path.join(HARNESS_SKILLS, name)
        if os.path.islink(d) or not os.path.isdir(d):
            continue
        text = read(os.path.join(d, "SKILL.md"))
        if text is None:
            continue
        try:
            if not is_standin(text):
                take_in_stray(name)
            elif not os.path.isfile(os.path.join(FLEET_SKILLS, name, "SKILL.md")):
                drop_orphan(name)
        except OSError as e:
            say(f"'{name}': couldn't tidy — {e}")
    for name in listdir(FLEET_SKILLS):
        if not NAME_RE.match(name) or not os.path.isfile(os.path.join(FLEET_SKILLS, name, "SKILL.md")):
            continue
        try:
            if ensure_standin(name):
                say(f"'{name}': stand-in brought in step")
        except OSError as e:
            say(f"'{name}': couldn't write the stand-in — {e}")


def main(argv):
    if len(argv) >= 2 and argv[1] == "sweep":
        sweep()
        return 0
    if len(argv) == 3 and argv[1] == "sync" and NAME_RE.match(argv[2]):
        try:
            ensure_standin(argv[2])
        except OSError as e:
            say(f"'{argv[2]}': couldn't write the stand-in — {e}")
        return 0
    if len(argv) == 3 and argv[1] == "render":  # test hook: render stdin as skill argv[2]
        sys.stdout.write(render_standin(argv[2], sys.stdin.read()))
        return 0
    print("usage: skill-standins sweep | sync <name>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
