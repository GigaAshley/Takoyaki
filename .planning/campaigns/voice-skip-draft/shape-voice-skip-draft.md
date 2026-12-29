# Shape: Skip in voice mode throws away what I've said so far, instead of being greyed out while I talk

**Opened:** 2026-12-22

## What this is

In hands-free voice mode, the Skip button on the voice pill becomes "drop whatever is current." While a reply is being read aloud it skips the reply, exactly as today. While the user has words that haven't been sent yet, it throws those words away and voice mode carries on listening with a clean slate. It is no longer greyed out while the user is talking.

## Shape

- **Unsent words.** From the first word of a turn until that turn ends, everything the user has said is an unsent draft: the bit being spoken right now, pieces already closed by a short pause, and pieces still being turned into text. Skip throws all of it away at once. Words still being turned into text that come back after the discard are ignored. Nothing of the draft ever reaches the agent, and none of it goes into the compose box.
- **After a discard.** Voice mode stays on and goes back to listening, ready for the user to start over at once. The dictation cancel sound plays (the same one the ✕ makes when dictation is cancelled), so the user knows the words were thrown away. There is no undo.
- **A turn that has ended is gone.** Once the turn has ended and the pill shows it sending, Skip doesn't pull it back. If the user starts talking again while it sends, those new words are a fresh draft and Skip drops only them; the earlier turn still goes.
- **While paused.** If voice mode is paused with words said so far, Skip throws them away and voice mode stays paused. If a reply is frozen by the pause instead, Skip drops the reply, as today. The two can't both be waiting, because voice mode never listens and reads aloud at the same time.
- **The button.** It stays where it is in every state. It is live when there is a reply to skip or a draft to discard, and greyed out otherwise (just listening, nothing said yet, or only a turn that is already sending). Its spoken label follows what it will do: "Skip what's being read" or "Discard what you've said."

## Philosophy

Skip means "I don't want this current thing," whichever side it's on. It never reaches back into something already sent, and it never ends voice mode; ending is still the ✕. It doesn't take over anything else either. The compose box, typing and the other buttons stay as they are.

## Prior context

Today Skip only works on a reply being read or a reply frozen by a pause. Voice mode can already throw a draft away, but only by ending: saying "stop voice mode" turns it off and drops the words. There is no way to start a sentence over without ending voice mode or sending something unwanted. The cancel sound already exists for dictation.

## What would make it wrong

- Any word from a discarded draft reaching the agent, joining the next turn, or showing up in the compose box.
- Skip pulling back a turn that had already ended.
- A discard ending voice mode, or leaving it stuck in a state where it no longer listens.
- Skip on a reply behaving any differently from today.
- The button moving, or being live when pressing it would do nothing.
- A discard making no sound, so the user can't tell it happened.

## Scope edges

- In: Skip on an unsent draft, both while listening and while paused; the cancel sound; the button being live and its label; ignoring transcriptions that come back late.
- Out: recalling a turn that has ended; undo; changing what Skip does to replies or what the ✕ does; dictation.
- Tempting-but-no: a spoken "scratch that" phrase that does the same thing. It could come later, but it's not part of this.
- What's-new note: likely earns one. the exact text is approved first.

## Handoff notes

Voice mode's whole loop and the existing Skip live in the voice mode hook in the chat view's feature folder; the pill is drawn by the mic pill; the sounds are in the voice mode cues. A peer just landed "switch voice mode to another pane" in the same files, so pull before working. Implemented by rogue-box-maintainer-6.
