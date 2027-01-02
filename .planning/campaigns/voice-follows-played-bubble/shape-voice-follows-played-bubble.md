# Shape: If I'm in voice mode with one conversation and I click to play a bubble in another one, voice mode moves over there

**Opened:** 2027-01-02

## What this is

While voice mode is on in one conversation, tapping a message's speak button in another conversation open in the same window does two things in that one tap. The message plays. Voice mode switches over to that conversation, exactly as if you had also pressed its voice mode button. You hear the message, and what you say next goes to the conversation you were listening to.

## Shape

- **When it happens.** Only when all three are true: voice mode is on somewhere in the window, the tap starts a message playing (not pausing or stopping one), and the tapped message's conversation has voice mode and isn't already the one holding it.
- **The switch.** The same switch as pressing the other conversation's voice mode button. The old conversation's voice mode stops silently. Anything said there and not sent is thrown away, even if you were partway through talking. Anything it was reading aloud stops and its mic is let go. Then voice mode starts in the tapped conversation, within the same tap, and plays its "on" sound.
- **The message plays on.** The tapped message keeps playing through the switch. The new conversation's voice mode treats it the way it treats any message you play yourself: it waits while it plays, counts it as heard, and gives the "your turn" chime when it finishes.
- **Any message counts.** The latest reply or an older one further up, the agent's messages or relay messages shown in that conversation. Whatever you play is where voice mode goes.
- **Where it doesn't happen.** With voice mode off, a speak tap only plays, as today, and never turns voice mode on. Speak buttons where there is no voice mode (a relay room, a file being read aloud) don't pull voice mode away. While the dictation mic is recording or transcribing anywhere, the message only plays, the same as the voice mode button staying disabled then.

## Philosophy

Playing a message in another conversation is read as "I'm answering this one next". The switch adds no rules of its own. It is the existing voice mode switch, set off by a different tap. One conversation listens at a time, and it's the one you were just listening to.

## Prior context

Voice mode can already be switched to another conversation by pressing that conversation's voice mode button. That stops it in the old conversation, throwing away unsent words, and starts it in the new one. Ashley does that by hand today: tap play on a message in the other conversation, then tap its voice mode button. Without that second tap, things go wrong in a way that's easy to miss. The old conversation's voice mode waits while the other message plays, then plays its "your turn" chime, so it sounds as if the played conversation is listening when your next words would go to the old one. On a phone only one conversation shows at a time, and leaving one ends its voice mode, so this is felt in desktop split view.

## What would make it wrong

- After playing a message in another conversation, your next words are sent to the old conversation.
- The tapped message gets cut off, or is read aloud a second time by the new voice mode.
- Voice mode turns on by itself when it was off.
- For any moment both conversations are listening, or the new one never gets the mic (iPhone: start has to happen inside the tap).
- Pausing or stopping a message that's already playing moves voice mode.

## Scope edges

- **In:** the move on a play tap in another conversation in the same window, for the agent's messages and relay messages shown in that conversation.
- **Out:** conversations in separate browser tabs; relay rooms and file reading, which have no voice mode; a what's-new note unless Ashley approves the text.
- **Tempting, no:** keeping or sending the old conversation's unsent words; asking before moving; only moving for the latest reply.

## Handoff notes

Work is done by fable-box-maintainer-5 in its own Takoyaki copy. The switch itself already exists, from the voice mode button. The new part is letting a conversation's speak buttons know whether their conversation has voice mode and how to start it there. Both the old mic's release and the new start have to happen in the tap, before the message starts loading.
