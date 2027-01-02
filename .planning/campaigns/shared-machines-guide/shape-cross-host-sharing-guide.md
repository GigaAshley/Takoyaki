# Shape: A guide on roles and skills shared across an instance's machines, only for machines an admin has access to

**Opened:** 2027-01-02

## What this is

A second sharing guide. It loads with the id skill the same way the first one does, and comes back after every compaction. It goes to every agent on a machine that an admin has access to, and to nobody else. It covers the roles and skills an admin shares across the instance's machines: what sharing them means, what happens to an agent's edits on a machine that sends edits back and on one that doesn't, the size limits, conflict copies, and what can't be done from here. On an instance where nobody with access to a machine is an admin (for example, one with a hundred people who each have their own machine and none of them an admin), no agent ever sees it.

## Shape

- **The condition.** The app already knows who has access to each machine and which people are admins. It keeps a small marker on every machine that says an admin has access. The marker is there while at least one person with access is an admin, and removed when none is. It's kept current the same way as the people list. The guide loads wherever the marker is, whether or not anything is shared to the machine yet.
- **The guide.** A fixed-text companion beside the id skill, delivered to every machine like the first guide. It's a second entry in the same loading check, with its own hook registration. It has no live part: to see what's shared here and whether this machine sends edits back, the agent reads the list the sync already keeps on the machine.
- **Content** (approved text comes later):
  - What's shared: whole skill folders and whole role folders, one copy kept in step on every machine it goes to. Which machines get it, and which send edits back, is set by an admin in the app.
  - Look before editing. Read the machine's shared list to find out whether a folder is shared and whether this machine sends edits back.
  - Machines that send edits back. An edit, new file or deletion reaches every other machine within about a minute. A role-file or skill edit already needs the user's yes on the exact text, and on a shared folder the proposal must also say how far it reaches (every machine the role or skill is on).
  - Machines that don't send edits back. Edits are undone within a few minutes, and new files are deleted. The agent doesn't make the edit. It tells the person that the role or skill can't be changed from this machine and that an admin changes it in the app. It offers no other route.
  - Size limits: 2000 files or 25 MB. While a folder is over either limit, it doesn't sync.
  - Conflict copies. When two machines change the same file, one version wins and the other is set aside beside the file, with "conflict" and the machine's name in the copy's name. The item shows as in conflict until the copy is deleted. The agent tells the person and offers to merge the lost changes back and delete the copy. It does neither without the person's yes.
  - What can't be done here. A shared role can't be archived on this machine (an admin takes the machine off its list instead), and a shared skill can't be renamed. Unsharing, or taking a machine off an item's list, removes that machine's copy. Agents holding a removed role keep running without it.
  - Sharing and unsharing across machines is done by an admin, in the app. For now an agent points the person there.
  - In the app: the Shared section at the top of the Skills window and the Shared group in the roles window. Both are view-only for anyone who isn't an admin, unless their machine sends edits back. Admins also get Hosts… ("Gets it" / "Writes back") and Delete from every host.
- **The existing after-the-fact warning.** On a machine that doesn't send edits back, the warning an agent gets after editing a shared folder no longer says to make the change on a machine that does. It says the change will be undone and that an admin makes it in the app.
- **The editing rule.** The box-maintainer role's id-skill editing guide gains a line saying that sharing roles and skills across machines goes in this guide, never in the id skill. The exact text needs Ashley's yes.

## Philosophy

Agents on an admin's machines learn how sharing across machines works. Agents elsewhere never hear of it, not even as a pointer. A machine that doesn't send edits back is there so that its agents don't make those edits. The guide respects that and never offers a way around it. The guide is about living with shared things. It doesn't manage them: sharing and unsharing stay with an admin in the app until the third piece decides otherwise.

## Prior context

- The first guide (for machines several people share) built the loading check as a table of guides, each with its own condition and its own hook registration. This shape adds a second entry.
- The id skill edits in commit ec64114 removed two lines: a shared role is view-only, and shared skills sit at the top of the Skills window, view-only. They are this guide's starting content.
- After every sync, each machine already has a list of what's shared to it and whether it sends edits back. The after-the-fact check already warns an agent when its step went over a limit or made a change that will be undone.
- Admins are a flag on each person's account in the app. Machines can't see that flag today.

## What would make it wrong

- Any agent on a machine with no admin sees the guide, or any mention of it.
- An agent on an admin's machine doesn't get it, or loses it after a compaction.
- The guide, or the warning, offers a way to get an edit in from a machine that doesn't send edits back.
- An agent merges or deletes a conflict copy without being asked.
- A marker that's stale or missing in a transient failure makes the guide flicker on and off (a failure leaves the marker as it is, the same as the people list).

## Scope edges

- **In:** the admin marker, the guide and its loading entry, distribution, the warning's new wording, and the editing-rule line.
- **Out:** a live part of the guide listing what's shared here (left out for now). Agents sharing or unsharing across machines is filed as a candidate in the agent-sharing-command piece: for an admin only, at their request. Once that lands, the guide's "an admin does this in the app" wording gets updated.
- **Not touched:** the first guide and the id skill.

## Handoff notes

- Same identity and repo as shape 1. The guide text and the editing-rule line need Ashley's yes on the exact text before they're written, and the same goes for the warning's new wording, since it's agent-facing.
- Fact list with code evidence: the research in this session (sync, limits, conflict copies, refusals, app wording).
- Ships with the rest of the campaign at campaign close. Not pushed or deployed per shape.
