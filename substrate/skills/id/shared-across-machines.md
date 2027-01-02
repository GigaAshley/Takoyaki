# Roles and skills shared across machines

An admin has access to this machine. An admin can share a whole role folder
(`~/fleet/roles/<role>/`) or skill folder (`~/fleet/skills/<skill>/`) across
the instance's machines: one copy, which the app keeps the same on every
machine it goes to. The admin picks which machines get it and which of them
**send edits back**. This guide adds to the id skill; everything there still
holds.

## Before you edit a role or skill

Read `~/fleet/host/instance-wide.json`, which the app rewrites on every sync.
Each entry under `items` is a folder shared to this machine: `kind` (`role`
or `skill`), `name`, `folder` (relative to `~`), `sendsBack` (whether this
machine sends edits back) and `sendBackHosts` (the machines that do). Missing,
empty, or no entry for the folder = it isn't shared, and the id skill alone
applies.

- **`sendsBack: true`** — an edit, new file or deletion here reaches every
  machine the folder goes to, usually within a minute. Editing a role file or
  skill already needs the user's yes on the exact text; for a shared one, your
  proposal also says it reaches every machine the role or skill is on.
- **`sendsBack: false`** — the sync puts the admin's copy back within a few
  minutes: edits are undone, deleted files come back, new files are deleted.
  Don't make the change. Tell the user the role or skill can't be changed from
  this machine, and that an admin changes it in the app. Offer no other way.
- **Limits:** a shared folder must stay under 2000 files and 25 MB. While it's
  over either, it doesn't sync. Not counted: `.git`, `node_modules`,
  `__pycache__` and `.cache` folders.
- **Conflict copies.** When this machine and another change the same file,
  one version is kept and this machine's is set aside beside it as
  `<file>.conflict-<machine>-<time>`; the app shows the item in conflict until
  the copy is deleted. When you find one, tell the user and offer to merge the
  set-aside changes back and delete the copy. Do neither without their yes.

## What can't be done from here

- A shared role can't be archived on this machine: `role-archive` refuses it
  with `instance_wide`. An admin takes this machine off the role's list in
  the app instead.
- A shared skill can't be renamed.
- Sharing, unsharing and choosing machines are done by an admin, in the app.
  When a user asks you to, point them there.
- When a folder stops being shared to this machine, its copy here is removed.
  Agents holding a removed role keep running without it.

## In the app

- **Skills window** (lightning bolt) — shared skills sit at the top, under
  **Shared**.
- **Roles window** (drama masks) — shared roles sit in a **Shared** group.
- Both are view-only for anyone but an admin, unless their machine sends edits
  back.
- An admin shares one of this machine's skills or roles with **Make
  instance-wide…** in its menu, and changes a shared one's machines with
  **Hosts…** ("Gets it" / "Writes back"). **Delete skill…** on a shared skill
  and **Delete from every host…** on a shared role remove it from every
  machine.
