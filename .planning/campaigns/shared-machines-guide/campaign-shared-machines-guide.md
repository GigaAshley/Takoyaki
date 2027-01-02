# Campaign: Sharing guidance only for agents on machines several people share

**Opened:** 2027-01-02
**Status:** in_progress
**Workspace:** .planning/campaigns/shared-machines-guide/

## Concept

Machines with more than one person get a sharing guide that agents load with the id skill, alongside it. Machines with one person never see it. From now on, anything about several people on one machine goes in that guide, never in the id skill, and the rule in the box-maintainer role's id-skill editing guide changes to say so. The sharing details already in the manager and app-development skills stay where they are; the new rule covers the id skill only.

## Success criteria

- An agent on a machine with two or more people gets the guide when it loads, and again after every compaction.
- An agent on a one-person machine gets nothing: no mention or pointer anywhere.
- When a second person is added to a machine, its agents start getting the guide on their next load; when the machine drops back to one person, they stop.
- The guide is sent to every host like the rest of the id skill, and there is only one copy of it.
- The editing rule sends all future sharing guidance to the guide.
- The guide's first content covers: who an agent is shared with (set on the agent and on each of its roles), projects and conversations limited to certain people, each person's own About-you file, who can see an app (including "Shared with" on a moved app), and that none of this is a security boundary.

## Shapes

- **[declared] shape-shared-machines-guide** — loading check (built to carry more than one guide, each with its own condition), the multi-person guide, distribution, editing-rule change — closed
- **[discovered] shape-cross-host-sharing-guide** — a second guide, same treatment, for sharing roles and skills across an instance's machines: every agent on a machine an admin has access to sees it, nobody else (settled 2027-01-02). Starting content: the two view-only lines removed from the id skill in commit ec64114 (a shared role is view-only; shared skills sit at the top of the Skills window, view-only) — closed
- **[discovered] shape-agent-sharing-command** — agents can do every sharing change a person can do in the app (anything a user can do in the app, agents can do): a machine command that shares or unshares an agent, role, project, sidebar app or scheduled conversation by the app's own rules (a project share reaching its sub-projects and the agents inside, roles that hide an agent, never an empty list, roles kept on every machine left alone), plus anything similar the shape's discussion turns up; the sharing guide gains its "changing who sees what" part and the Shared with / Share… agent-side counterparts here. Candidate: an agent's role-create on a shared machine tags the role with the machine owner, not the person who asked (the app's New role tags its creator). Candidate dropped 2027-01-02: agents sharing and unsharing roles and skills across machines. An agent can't tell who typed a message, and no way of checking that the asker is an admin was good enough; the user: "if I need to be the one who clicks, then so be it." The cross-host guide keeps explaining the concept and keeps "an admin does this in the app" — closed

## Other work

- The id skill (§ Projects and pinning) and the machine command's help both say moving into a project unpins; pins now stay (hidden while in a project). Needs an id skill edit with the user's yes; the machine command's help fixed in be19a09. the user declined the id skill edit (2027-01-02) — dropped
- The app has two "is this machine shared" checks that can disagree: the people list matches host addresses ignoring case, the check that tags new projects, agents and roles with who they're shared with matches exactly. Two people adding the same box with different capitalisation get the guide and the Shared with controls, but new projects start unshared. Existed before this campaign; the guide follows the people list, like the Shared with controls. Fixed in shape-agent-sharing-command — done
- The fleet-status sweep's comment says the app-development skill tells agents to add `users` to a new app; it no longer does. Fixed in be19a09 — done

- The admin marker's lookup repeats the people-list query once per host per tick (code review, low); cheap, left as is — noted-only
- Nothing on the machines reads the shared list's send-back machines any more (the warning and the cross-machine guide stopped naming them); the app still writes them — noted-only
- An agent's sharing change can reach further than its preview showed if someone changes the same lists between the preview and the apply (code review, low); the apply's answer still says so, after the fact. A preview fingerprint the apply checks would close it — noted-only
- "Share role" on a scheduled conversation can edit a role the person can't see, since a scheduled conversation is seen by its own list alone; the role is no longer named to them, only counted. Predates this campaign, in the app's control too (code review, low) — noted-only

## Lingerers (explicitly approved)

## Open questions

- What exactly makes a machine get the cross-host sharing guide — answered: an admin has access to the machine (shape-cross-host-sharing-guide).
