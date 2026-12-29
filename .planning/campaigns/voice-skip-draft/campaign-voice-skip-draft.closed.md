# Campaign: Skip in voice mode throws away what I've said so far, instead of being greyed out while I talk

**Opened:** 2026-12-22
**Status:** closed (2026-12-29)
**Workspace:** .planning/campaigns/voice-skip-draft/

## Concept

In hands-free voice mode, the Skip button on the voice pill today only works while a reply is being read aloud (or one is frozen by a pause); while the user is talking it is greyed out. This changes Skip to mean "drop whatever is current": while the user has an unsent draft — they are talking, or have paused between pieces before the turn ends — Skip throws those words away and voice mode goes back to listening with a clean slate. Words whose turn has already ended and is on its way to the agent are never recalled. Skipping a reply being read works exactly as it does now.

## Success criteria

- While the user has unsent words in voice mode, Skip is live and one press throws them away; nothing of them ever reaches the agent.
- After a discard, voice mode is still on and listening, and the user can carry straight on talking.
- A turn that has already ended (the pill shows it sending) is never pulled back by Skip.
- Skipping a reply being read aloud is unchanged.
- The user hears that the discard happened.

## Shapes

- **[declared] shape-voice-skip-draft** — Skip drops the unsent draft in voice mode — closed

## Other work

## Lingerers (explicitly approved)

## Open questions
