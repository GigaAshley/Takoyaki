# Shape: Don't lose everything you just said when transcription fails

**Opened:** 2026-12-30

## What this is

When a dictation in the compose box, or a piece of what the user said in voice
mode, can't be turned into text, the recording is no longer thrown away. It is
kept on the user's device, in the conversation it was said in, and shown under
the composer with Try again and Discard. Getting it back puts the words in the
compose box, never sends them. A one-off blip fixes itself without the user
noticing, and voice mode, where the user may not be looking at the screen, says
out loud that it stopped and that nothing was lost.

## Shape

**A kept recording.** The audio of one dictation, or of one voice-mode piece,
held on this device and tied to the conversation it was said in. It is saved
the moment the user stops talking (not only after a failure), so a reload while
it is still being transcribed doesn't lose it either; it is removed as soon as
its words land in the compose box, when the user discards it, or after 14 days.
If saving it on the device doesn't work, it is simply held for as long as the
page stays open — no warning, no special handling.

**Under the composer, in place of today's bare error.** Each kept recording is
one line: when it was said, how long it is, and why it couldn't be transcribed,
with **Try again** and **Discard**. Several kept recordings stack in the order
they were said; acting on one never touches the others. Lines show only in the
conversation the recording belongs to.

**Try again** sends the same audio to be transcribed again. On success the
words go into the compose box, unsent, and the line goes away. On failure the
line stays, with the new reason.

**Discard** asks first ("Discard this recording? What you said will be gone.")
and then throws it away.

**On its own, once.** When the app reconnects to the server or the page
reloads, each kept recording in the open conversation is tried again once by
itself. Success is the same as a tapped Try again; failure leaves the line, and
from then on it waits for the user.

**Where recovered words go.** Into the compose box, added at the end with a
space, never into the middle of what the user is typing. A recovered voice-mode
piece replaces its own "[part of this couldn't be transcribed]" marker if that
marker is still in the box; otherwise it goes at the end.

**Dictation's quiet retry.** When a dictation fails to reach the server, it is
sent once more right away before anything is shown. If that works, it finishes
as if nothing happened — a dictation ended with Send is sent, one ended with
append is appended. Only if the second attempt also fails does the recording
become a kept recording.

**Voice mode.** Keeps its existing resending of a piece that didn't reach the
server. When it finally gives up, it still turns off and still puts the words it
did get into the compose box with the gap marked, as today — but the failed
piece's audio becomes a kept recording instead of being lost. It then plays the
error sound followed by a short spoken sentence in the device's own built-in
voice (not the conversation's voice, which needs the server): that voice mode
stopped, that what was said couldn't be turned into text (or that part of it
couldn't and the rest is in the compose box), that it's saved, and that nothing
was sent. If no built-in voice is available, the error sound alone plays.

## Philosophy

Reasonable protection against the ordinary failure — the connection drops once,
a deploy restarts the server, the speech service hiccups — not an exhaustive
guarantee. Anything said can be said again; the point is that the app stops
throwing words away unnecessarily. Corner cases (private browsing, a full
device, storage refused) get no special handling.

Nothing recovered is ever sent without the user pressing Send. The one
exception is dictation's immediate quiet retry, which is still the Send the
user just pressed.

Voice mode's existing behavior on failure — turning off, keeping the words it
got, marking the gap — stays; this adds the audio and the spoken notice, it
doesn't redesign voice mode.

## Prior context

Dictation today: the recording is held only in the page's memory; when the
upload fails ("STT error: Failed to fetch" and the like) it is dropped at once
and only an error line and sound remain. This happens most during deploys, but
also on a plain dropped connection: in the case that prompted this, the server
had received the whole recording and the user's browser dropped the connection
a quarter-second later; dictations just before and after worked. That
recording was recovered by hand from the server's own 14-day copies — no user
can do that themselves.

Voice mode today: resends a piece that never reached the server for as long as
the server itself would keep trying; then turns off, plays the error sound and
the off chime, puts the transcribed words in the compose box with a gap marker,
and drops the failed piece's audio. Nothing is spoken.

The compose box's draft already survives reloads, so a gap marker is still
there after one.

## What would make it wrong

- Words the user said are lost after a single failed attempt, in either
  dictation or voice mode.
- Anything recovered is sent without the user pressing Send.
- A kept recording shows up in a conversation it wasn't said in.
- Recovered words land in the middle of what the user is typing, or overwrite
  it.
- In voice mode, a failure the user can't see is indistinguishable by ear from
  voice mode simply turning off.
- Kept recordings pile up forever, or one discarded comes back.
- The work grows special-case machinery for rare storage failures.

## Scope edges

- **In:** dictation and voice mode, kept recordings per conversation on the
  device, the line under the composer, Try again, Discard with confirmation, the
  one automatic retry on reconnect or reload, dictation's quiet retry, voice
  mode's spoken notice in the built-in voice.
- **Out:** a play button; kept recordings following the user to another device;
  using the server's own copies for recovery; special handling when the device
  won't store; voice mode staying on after a failure.
- **Deferred:** none.

## Handoff notes

Implemented by callisto-box-maintainer-4 in the Takoyaki repo. Dictation's
recording lives in the compose box's tap-to-record logic, voice mode's in its
own hands-free logic; the kept-recording store and the line under the composer
are shared by both. Follow the repo's structured-logging shape for every new
boundary (saved, retried, recovered, discarded, expired, spoken notice). The
spoken notice must play after voice mode has let go of the mic (iOS shares one
audio session between recording and playback). No what's-new note without the
user's yes on the exact text.
