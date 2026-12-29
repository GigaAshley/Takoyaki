# Campaign: Let the voice mode button in any compose box switch voice mode over to that conversation

**Opened:** 2026-12-29
**Status:** in_progress
**Workspace:** .planning/campaigns/voice-mode-switch/

## Concept

Today, while voice mode is on in one conversation, the voice mode button in every other open conversation is greyed out. Instead, it should stay pressable: pressing it turns voice mode off where it was on and turns it on in the conversation you pressed it in, in one tap. Anything you had said in the old conversation that hadn't been sent yet is thrown away, and anything being read aloud there stops. There is still only ever one voice mode listening at a time.

## Success criteria

- In a window with several conversations open, one tap on another conversation's voice mode button moves voice mode there, with no step in between.
- Only one conversation is ever listening; words never go to the wrong conversation, and the old conversation's unsent words are discarded.
- It works on iPhone as well as desktop (the new conversation starts listening from that one tap).
- It's obvious which conversation is listening after the switch.
- A plain dictation recording still blocks voice mode from starting anywhere.
- A what's-new note, approved by the owner, tells users about it.

## Shapes

- **[declared] shape-voice-mode-switch** — the switch behaviour and its feedback (what's-new note dropped by the owner) — closed

## Other work

## Lingerers (explicitly approved)

## Open questions
