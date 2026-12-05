---
name: cleanup
description: >-
  Review a role file (plus its reference files) or an identity file and propose cleanups —
  cuts, moves, merges, stale-fact fixes — as a diff for the user to approve. Use on
  `/cleanup <role-or-identity>` (bare `/cleanup` = your own roles and identity file), or offer
  it when a role or identity file you're working from looks bloated, stale or contradictory.
distributed: true
for-people: true
---

# Cleanup

Proposes; never writes without a yes — including identity files, which this skill treats the
same way. Show the exact diff and wait.

## 1. Resolve the target

- `/cleanup <name>`: if `~/fleet/roles/<name>/<name>.md` exists, it's a role; else if
  `~/fleet/identities/<name>/<name>.md` exists, it's an identity. Both → ask which.
- Bare `/cleanup`: your own identity file plus each role in your `roles:`.
- A role target includes every reference file in its folder (`*.md` beside the role file,
  not `skills/`, not `*.bak*`).
- Another live identity's file: only when the user named it (id skill § Reaching into other
  agents' work).

Read the whole target. Also have in mind the id skill and `~/.claude/CLAUDE.md` — they're
already loaded every session, so anything restating them is a cut.

## 2. The principles

The file loads every session; every line spends attention and dilutes the rest. Judge by
signal, not by length — no line-count target.

1. **Only what the agent can't infer.** Cut generic advice ("be careful", "be thorough",
   "follow best practices") and things any competent agent does unprompted.
2. **No duplication.** Cut what the id skill, `~/.claude/CLAUDE.md`, a project file or
   another role already says. Merge rules within the file that say the same thing.
3. **Stale is worse than missing.** Verify concrete claims — paths, commands, hosts, ports,
   service names, skill names — against the box (`ls`, `command -v`, `systemctl --user
   status`, `ss -ltn`, ssh where cheap). A claim that's wrong gets fixed or cut; one you can't
   check gets flagged, not cut.
4. **Atomic facts.** One directive per line. Cut incident stories, dates, attributions. A
   short reason may stay when it changes how the rule is applied ("never X — it breaks Y");
   a reason that's only history goes.
5. **Map, not manual.** The role file holds what applies to all the role's work. Detail for
   one subsystem or task moves to a reference file, and the role file's 10k-view section
   names it with *when* to read it. A reference file nobody names is invisible — flag it.
6. **Rules earn their place.** A rule with no plausible failure it prevents, or that's
   superseded by a later rule, is a candidate cut. Contradictions get surfaced for the user
   to resolve, never resolved silently.
7. **Right home.** Learnings about another role's domain belong to that role; content
   specific to one piece of work belongs in that identity's body; fleet-wide preferences
   belong in `~/.claude/CLAUDE.md`. Propose the move.

### Role file shape

Check against the id skill's template: `## Role`, `## The <domain> at 10,000 feet` (naming
its reference files), `## Scope`, `## Standing directives`, `## Learned preferences`,
optional `## Reflex triggers`, no `## Notes`. Missing `description:` frontmatter → propose one.

### Reference files

Same staleness and duplication checks. Sections no longer true of the system go. Content
that's really a directive moves up to the role file.

### Identity files

Staleness, not size, is the usual problem:
- **Next action** done, superseded or stale → mark or remove.
- **Authorizations** without a date → flag; old ones → note they may no longer stand.
- **Notes that are role knowledge** → propose moving to the role (a role-file edit).
- **`task:`** no longer matches the work → propose a new one, unless the user set it.
- Finished-work narrative that nothing will need again → compress to an outcome line.

## 3. Propose

Present, grouped by kind, each change with a one-line reason:

- **Cut** — redundant, generic, stale, history
- **Move** — to a reference file, another role, the identity body, or `~/.claude/CLAUDE.md`
- **Merge** — duplicates within the file
- **Fix** — stale fact corrected (say what you checked)
- **Ask** — contradictions and unverifiable claims, for the user to decide

Then the full diff (` ```diff `, or a file URL if large). Ask with an `ask` tray which groups
to apply — all, some, or none. Small, uncontroversial sets can be one yes/no.

## 4. Apply

On a yes: copy each file to a `.bak.<UTC timestamp>` beside it first, apply only the approved
changes, then re-read each file and check it matches what was approved. Once it does, delete
its copy; if it doesn't, restore from the copy, delete the copy, and tell the user. Then
mention any scheduled conversations whose prompts lean on what changed (id skill
§ Scheduled conversations). Moves into another role's file are edits to that role too — the
same yes covers them only if the proposal showed them.
