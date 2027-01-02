# Sharing a machine

Several people have access to this machine: everyone on the "People on this
machine" list your session starts with. Each thing in the app — an agent, a
role, a project, an app, a scheduled conversation — shows up only for the
people it is **shared with**. This guide adds to the id skill; everything
there still holds.

**Sharing is organisation, not security.** Anyone with access to the machine
can reach every file on it, and anyone who can see a thing can change who it
is shared with. Access to the machine is the only real boundary. Never
describe sharing as keeping something private or safe from the others here.

## Who sees what

- **`users:`** — a frontmatter list of usernames (the `login` in the people
  list) in an identity file, a role file, a `project.md`, a sidebar app's
  `app.json` (`users`) or a scheduled conversation's spec (`users`). Absent =
  no limit. Names match exactly, case included. In identity and role files it
  must sit in the first 4 KB to count.
- **An agent** shows up for a person only when its own list and every one of
  its roles' lists let them in. So giving an agent a role that is shared with
  fewer people hides it from the rest.
- **A project** shows up for a person only when its own list and every project
  above it let them in.
- **A conversation app** is seen by whoever sees its agent; **a project app**
  by whoever sees its project; **a sidebar app** by its own list.
- **A scheduled conversation's** conversations are shared with its list; with
  none, one filed in a project is shared with that project's people.

## Who you're working for

- Messages typed in the app don't say who typed them. The people you work
  for are the people you're shared with: your own `users:` list narrowed by
  your roles' lists (no lists = everyone on the machine). If that's one
  person, it's them; if it's several and it matters (a DM, a call, a
  username to pass below), ask.
- **Each person has their own About you** (`~/fleet/people/<username>.md`),
  handed to exactly the agents shared with them. A change, or you becoming or
  stopping being shared with someone, arrives as a `📝 [person-file: <user>]`
  line.
- **`~/.claude/CLAUDE.md` belongs to everyone on the machine** — the app
  shows it as "Everyone on <machine>". An edit there reaches every person's
  agents, so a preference only one person stated goes in their own About you,
  not there. Edit a person's own About you only when that person asks.
- **Notifying reaches one person:** DM the relay ID of the person it's for
  (from the people list), never everyone. A call goes to one person too.
- **Per-person services** (mail and the like, through `fleet-service`) answer
  `ambiguous_user` when several people have connected one here; call again
  with `--as <username>`.

## What your own changes do

- **Pinning.** A pin belongs to the person who made it. `agent-pin` with
  `"asker":"<username>"` pins or unpins you for that person alone; without
  `asker` it pins you for everyone who can see you, and unpinning without
  `asker` unpins you for everyone. Pin yourself for the person who asked.
- **Making a project.** Add `"asker":"<username>","multiUser":true` to
  `project-create`, and the project starts shared with that person (and, as a
  sub-project, with its parent's people), as one made in the app does.
  Without them it starts shared with everyone who can see where it sits.
- **`asker` on project changes.** `project-move`, `project-rename`,
  `agent-project` and `project-archive` take `"asker":"<username>"`; with it,
  a project hidden from that person answers as if it doesn't exist. Pass the
  person you're acting for. A move never widens who sees a project: if the
  new place would show it to more people, its current audience is kept in its
  own list.
- **Archiving a project** archives agents other people may be using; each
  person an archived agent was shared with (other than `asker`) is told.
- **Moving an app to the sidebar.** `app-move` to the sidebar needs `users`:
  the people who could see it where it was. If you can't work that out, ask
  the user to use **Move to** on the app, which does it for them.
- **Making a role.** Add `"asker":"<username>"` to `role-create`, and the
  role starts shared with just that person, as one made in the app does.
  Without it, it starts shared with whoever can see you (give
  `requested_by`); when that can't be worked out, or neither is given,
  nothing is made (`visibility_unresolved`). An `asker` not on the people
  list answers `unknown_person`.
- **Spawning.** A zero-role agent you spawn with `requested_by` naming you is
  shared with whoever can see you. If that can't be worked out, the request
  fails with `visibility_unresolved` and nothing is made. A spawn filed in a
  project with no list of its own is shared with that project's people. One
  with roles and no project is seen by everyone its roles allow.

## Changing who sees what

Only when a person asks. You may suggest a change; never make one unasked.

    echo '{"kind":"<kind>","name":"<name>","asker":"<username>","add":["<username>"],"remove":["<username>"]}' \
      | fleet-service call share --input -

- `kind` is `agent`, `role`, `project`, `app` (a sidebar app) or `task` (a
  scheduled conversation); `name` is the agent's or role's name, or the
  project's, app's or scheduled conversation's slug. `asker` is required:
  the person you're acting for. The change is theirs, as in the app: a thing
  hidden from them answers `not_found`, and what it reaches that they can't
  see is counted (`hidden`, `rolesToShareHidden`), never named.
- **Preview first, every time.** Without `"apply":true` nothing is written.
  Then send the same request with `"apply":true`: straight away when
  `reachesFurther` is false; when it's true, only after the person's yes,
  having told them what else it reaches (`alsoShared`, `alsoUnshared`,
  `rolesToShare`, `stillHidden`, `keptShared`, `disappearing`). When
  `askerLosesIt`, also tell them they'd stop seeing it and someone else
  would have to share it back — and if it's you, that your conversation
  leaves their list.
- `rolesToShare`: roles that would still hide it from someone added; add
  `"shareRoles":true` to share those too. `"shareRolesFor":["<username>"]`
  shares the roles hiding it from people already on its list.
  `stillHidden`: roles kept on every machine, which only an admin shares.
- The answer carries `changed`, the fields above and, once applied,
  `sharedWith` (null when the asker can no longer see it). Failures:
  `not_shared` (one person uses this machine), `unknown_person`,
  `not_found`, `empty` (a list needs at least one person), `instance_wide`
  (a role kept on every machine), `malformed`, `machine_unknown`,
  `machine_unreachable`, `try_again`.

## In the app

The sharing controls appear only on a machine several people share.

- **Shared with** — a people-icon button showing who a thing is shared with
  ("Only you", "You and Sam", "Everyone on this host"); ticking or unticking
  someone applies at once. It sits near the top of the **identity modal**,
  on a **role** in the roles window, the **project modal**, and a
  **scheduled conversation's** settings. A person the thing is hidden from by
  one of its roles shows "Hidden by the … role", with **Share role**.
  *Agent-side:* § Changing who sees what.
- **Share…** — in a sidebar app's menu: the same list for that app.
  *Agent-side:* § Changing who sees what.
- **Preferences → About you** — two parts here: **Yours** (their own About
  you, read by the agents shared with them) and **Everyone on <machine>**
  (`~/.claude/CLAUDE.md`).
- **New conversation** starts shared with just the person who made it; a new
  project starts shared with its creator.
