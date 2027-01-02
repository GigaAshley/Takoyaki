# Campaign: Per-person pins for conversations more than one person can see

**Opened:** 2027-01-02
**Status:** in_progress
**Workspace:** .planning/campaigns/per-person-pins/

## Concept

Pins become per person. On a conversation several people can see, your pin is yours and theirs is theirs — pinning or unpinning only ever changes your own sidebar. Projects stay shared and override pins exactly as today: a conversation in a project shows in that project for everyone, and nobody sees it as pinned while it's there. Pinning a conversation that's in a project still takes it out of the project, as today, and it then shows as pinned only for whoever pinned it. Pins that already exist stay pinned for everyone who can see the conversation; an agent pinning itself pins it for everyone; pins held while a conversation is in a project are kept but don't show, and come back for their owners if it leaves the project.

## Success criteria

- Two people sharing a conversation can each pin and unpin it without affecting the other.
- Project placement still wins for everyone.
- Today's pins carry over untouched — nobody's sidebar changes on upgrade.
- Every open tab picks up a pin change without a reload.
- Relay rooms keep working as they do (already per person).

## Shapes

- **[declared] shape-per-person-pins** — per-person pin storage on the machine, per-person pin/unpin, per-person sidebar — in_progress

## Other work

- Rename the automatic-archive request's "dormant" flag and log wording to say archiving — dormancy is a different mechanism — open

## Lingerers (explicitly approved)

## Open questions
