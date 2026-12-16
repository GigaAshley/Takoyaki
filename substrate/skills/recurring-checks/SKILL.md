---
name: recurring-checks
description: |
  How to do a recurring check well: something that runs on a schedule to keep an eye on
  something and tells the user what needs their attention. Use when setting up a check
  (a scheduled conversation, or a scheduled wake-up on a long-lived agent), when a check's
  instructions point here at the start of a run, or when the user replies to what a check
  raised.
distributed: true
---

# Recurring checks

A recurring check is anything that runs on a clock to keep an eye on something: spend,
machine health, open tickets, a compliance list. Each run looks, and tells the user only
what needs their attention.

A check is useful only if the user can trust it. If it stays quiet, nothing needs them; if
it speaks up, something does. Two things break that. A check that says too much (the same
known problem every day) gets ignored, and then the real news is missed. A check that says
too little (a problem raised once, then never mentioned again) loses things. Most of what
follows is about avoiding both.

## Setting one up

Work these out with the user before creating anything. Creating a scheduled conversation
or scheduled wake-up is the user's call (id skill), so propose it and get their yes.

1. **What's being watched, and what's worth raising.** Write it down as specific
   conditions: "spend over $300 this month", "any machine more than 30 days behind on
   patches", not "keep an eye on costs". If you can't say what a finding is, the check
   will find either nothing or everything.
2. **How it should run.**
   - A **scheduled conversation** when the check stands on its own. Each run is a fresh
     conversation.
   - A **scheduled wake-up** on a long-lived agent when that agent already owns the
     subject and its context helps.
   - A **sensor** (`sensor-development` skill) when the check is really "tell me when X
     happens". Looking every day for something that rarely happens is a sensor's job,
     not a clock's.
3. **How often.** Match the cadence to how fast the thing changes and how soon the user
   would act. Checking hourly on something they deal with weekly only adds noise.
4. **Turn on "Archive if nothing to report"** for a scheduled conversation, so quiet runs
   clear themselves and only runs with something to say stay in the sidebar.
5. **Write the instructions so each run can work alone.** Say what to look at, how to
   get at it, and the conditions from step 1. End them with this line:

   > Follow the `recurring-checks` skill for how to run this check.

   Point at this skill; don't copy it in. Each run then follows the current version.

To bring an existing check into line, add that line to its instructions. Its first run
afterwards starts the memory below. Everything it finds on that run counts as new, once.

## The memory

Each check keeps a record of what it has found, outside any one conversation, so every
run knows what earlier runs already raised.

**Where it lives.** A file called `findings.md` in the folder of whatever runs the
check:
- a scheduled conversation: `~/fleet/scheduled-agents/<slug>/findings.md` (your first
  message names this folder);
- a scheduled wake-up: `~/fleet/identities/<name>/wakeups/<slug>/findings.md`.

Deleting the scheduled conversation or wake-up deletes its memory too. That's intended:
the memory belongs to the check.

**What it holds.** One entry per finding:

```markdown
## Spend over the monthly limit
- State: open                    (open | ignored | resolved)
- First raised: 2026-12-11
- Last told: 2026-12-11          (last time a run put it in front of the user)
- Now: $342 of $300
- Raise again if: spend passes $400
- Notes: 2026-12-12 user: "known, finance is on it, only tell me past $400"
```

Give each finding a name that will still match next time ("Spend over the monthly
limit", not "Spend is $342"). That way a later run recognises it as the same finding.

## Each run

1. **Read the memory** (if there isn't one yet, everything you find is new).
2. **Do the check** the instructions describe.
3. **Sort what you found** against the memory:
   - **New**: not in the memory. Report it and add it as open.
   - **Worse, or its "raise again if" condition is met**: report it. Update "Now", and
     either agree a new "raise again if" with the user or leave it empty.
   - **Known and unchanged** (open or ignored): don't report it. Update "Now" if the
     detail moved within the same finding.
   - **Cleared**: something open or ignored that's no longer true. Mark it resolved with
     the date. Mention it in one line only if the user would want to know. If it comes
     back later, it's new again.
4. **Weekly reminder.** Any finding still **open** whose "Last told" is more than 7 days
   ago goes into a short "Still open" list in this run's report, and its "Last told"
   moves to today. Ignored findings are never reminded. This is what keeps a finding
   from vanishing when nobody answered: an open finding is one the user hasn't decided
   about, and it keeps coming back weekly until they do.
5. **Write the memory** before you report, so it's saved even if the run is cut short.
   Set "Last told" to today on everything you're about to report.
6. **Report, or end quietly.**
   - Something new, worse, or a weekly reminder: report it and stay open.
   - Nothing: say so in a line, and if "Archive if nothing to report" is on, archive.
     Known, unchanged findings are not something to report.

**When the check can't see.** If a run can't reach what it's meant to watch (a machine
is down, a login expired, an API errors), that's a finding about the check itself, and
it follows the same rules. Never report "all clear" for something you couldn't look at.

## The report

- New and worsened findings first, one or two lines each: what, how bad, since when, and
  what the user might do.
- Then "Still open" if a reminder is due. One line per finding, nothing more.
- Don't list unchanged known findings, and don't recap what was checked and was fine,
  unless the instructions ask for that.
- End by saying how the user can steer it: "Reply *ignore*, *fixed*, or a new threshold
  and I'll remember it."

## When the user replies

Whatever the user says about a finding goes into the memory straight away, in their
words, with the date:

| They say | You record |
|---|---|
| "ignore that" / "known, not a problem" | State: ignored |
| "that's fixed" | State: resolved (the next run confirms it's cleared) |
| "only tell me if it passes $400" | Raise again if: spend passes $400 |
| "keep reminding me" | leave it open |
| a question, or nothing about the finding | leave it open |

"Nobody answered" is not "ignored". Only an explicit answer from the user changes a
finding to ignored.
