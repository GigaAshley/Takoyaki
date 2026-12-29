# Shape: Pressing voice mode in another conversation switches voice mode over to it

**Opened:** 2026-12-29

## What this is

While voice mode is on in one conversation, the voice mode button in every other conversation open in the same window stays pressable instead of being greyed out. Pressing it moves voice mode to that conversation in one tap: it stops where it was on and starts where you pressed.

## Shape

- **The button elsewhere.** While voice mode is on somewhere else, other conversations' voice mode buttons look and work like normal start buttons. Hovering says "Switch voice mode here".
- **The switch, in order.** First the old conversation's voice mode stops completely: anything you'd said there and not sent is thrown away, anything being read aloud there stops, and it lets go of the mic. Then voice mode starts in the pressed conversation, within the same tap, exactly as if you'd pressed its button with nothing else running.
- **Sound.** Only the "on" sound plays, in the new conversation. No "off" sound from the old one.
- **What you see.** The old conversation's voice mode pill closes and its button comes back. The new one's pill opens. Afterwards the old conversation looks as if voice mode had never been on: no error, nothing put in its compose box.
- **Replies still coming in the old conversation.** If you'd already sent something there and the agent is still working, its reply shows up as text and isn't read aloud.
- **Dictation still blocks.** While the plain dictation mic is recording or transcribing anywhere, every voice mode button stays disabled, as today.
- **Every state counts.** The switch works the same whatever the old conversation's voice mode is doing: listening, sending, waiting, reading a reply aloud, or paused.

## Philosophy

A switch is just "stop there, start here" done in one tap. It follows the same rules as stopping by hand (unsent words are thrown away) and starting by hand. It doesn't add any rules of its own beyond playing only the one sound. Only one conversation ever listens to the mic.

## Prior context

Today, while voice mode is on anywhere in the window, every other voice mode button and every mic is greyed out with "Voice mode is on". That lock exists so two things never listen at once. Two listeners would send the same words twice, and on iPhone a second mic grab can cut off the first. Stopping voice mode by hand already throws away unsent words. On a phone you only see one conversation at a time, and leaving one already ends its voice mode, so this is felt mostly in desktop split view.

## What would make it wrong

- Words said before the switch end up sent to either conversation.
- For any moment, both conversations are listening, or the new one never gets the mic (especially on iPhone, where starting has to happen inside the tap).
- The old conversation keeps talking after the switch, or shows an error or leftover text as if something failed.
- After a switch you can't tell which conversation is listening.
- The dictation mic stops blocking voice mode.

## Scope edges

- **In:** the switch between conversations in one window, its sound and look, and a what's-new note (text approved by the owner before it's committed).
- **Out:** conversations open in separate browser tabs, relay rooms (they have no voice mode), and the other mics (dictation, question answers, document review), which stay locked while voice mode is on.
- **Tempting, no:** keeping or carrying over the unsent words; reading the old conversation's reply aloud later.

## Handoff notes

Work is done by meadow-box-maintainer-5 in its own Takoyaki copy. The voice-mode lock currently only knows "on somewhere"; it will need to know which conversation holds voice mode so that one can be told to stop. Mobile Safari needs the old mic released and the new start made inside the same tap; verify on a real iPhone if possible.

---

## Close-Out

**Closed:** 2026-12-29
**Overall verdict:** closed-hit

### Shape features (conformance)

- **What this is** — present · Other conversations' voice mode buttons are no longer greyed out; pressing one stops the old voice mode and starts the new one in the same tap.
- **Shape: The button elsewhere** — present · Buttons stay enabled; hover says "Switch voice mode here", and the normal wording returns once voice mode is off everywhere.
- **Shape: The switch, in order** — present · Old conversation shuts down fully (unsent words dropped, reading stopped, mic released) before the new mic is asked for, within the same tap.
- **Shape: Sound** — present · Old conversation shuts down silently; only the new one's "on" sound plays.
- **Shape: What you see** — present · Old pill closes and button returns; no error, nothing put in the compose box.
- **Shape: Replies still coming in the old conversation** — present · Same shutdown as stopping by hand, so a later reply shows as text and isn't read aloud.
- **Shape: Dictation still blocks** — present · Voice mode buttons stay disabled with "A mic is recording" while dictation is recording or transcribing anywhere.
- **Shape: Every state counts** — present · Shutdown doesn't depend on the old state, and also stops a reply paused mid-read.
- **Philosophy** — present · A switch is a silent stop by hand followed by a start by hand; no other rules.
- **Prior context** — present · The app-wide lock now knows how to shut down whichever conversation holds voice mode; other mics stay locked.
- **What would make it wrong: words said before the switch get sent** — present · Unsent words cleared on shutdown; tests check neither conversation sends.
- **What would make it wrong: both listening, or the new one never gets the mic (iPhone)** — present · Old mic released before the new one is requested, in the same tap; real-iPhone behaviour is a testing question.
- **What would make it wrong: old conversation keeps talking, or shows an error or leftover text** — present · Reading stops (including paused), no error, compose box empty.
- **What would make it wrong: can't tell which conversation is listening** — present · Old shows off with its button back; new shows its pill.
- **What would make it wrong: dictation stops blocking voice mode** — present · Dictation block unchanged.
- **Scope edges** — drifted · Everything in/out/tempting-no respected; the what's-new note was dropped — the owner chose "No note" on 2026-12-29.

### Additions (in the result, not in the shape)

None.

### Follow-ups

- What's-new note — accepted-as-drift (the owner: no note)

### Notes

Only divergence was the omitted what's-new note, endorsed by the owner as a change of mind.
