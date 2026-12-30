# Campaign: Never lose what you said when transcription fails

**Opened:** 2026-12-30
**Status:** in_progress
**Workspace:** .planning/campaigns/keep-failed-recordings/

## Concept

When the user dictates into the compose box, or talks in voice mode, and the
recording can't be turned into text — the connection drops, a deploy is
restarting the server, the speech service is down — the audio is thrown away
today and everything they said is gone (voice mode keeps the words around the
failed piece, but marks a gap and loses that piece's audio). Instead, a
recording that couldn't be transcribed is kept on the user's device, in the
conversation it was said in, through reloads and deploys, until it has been
turned into text or the user throws it away. From under the composer the user
can try it again; the recovered words go into the compose box (filling voice
mode's gap where the gap marker is still there, at the end of the box
otherwise) and are never sent without the user pressing Send. A blip fixes
itself: dictation quietly tries once more before showing anything; voice mode
keeps its existing resending.

## Success criteria

- No failure — network, deploy, or speech service — loses words a user said,
  in dictation or voice mode.
- Getting them back costs at most a tap.
- Nothing recovered is ever sent without the user pressing Send.
- A kept recording shows only in the conversation it was said in, and lasts
  until it is transcribed or discarded, or 14 days pass.

## Shapes

- **[declared] shape-keep-failed-recordings** — keep, show, retry and discard
  failed dictation and voice-mode recordings — in_progress

## Other work

## Lingerers (explicitly approved)

## Open questions
