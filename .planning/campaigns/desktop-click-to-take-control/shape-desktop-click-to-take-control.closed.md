# Shape: if you click an agent desktop you don't have control of, a pop-up asks if you want to take control

**Opened:** 2026-12-30

## What this is

Someone watching an agent's desktop who clicks or taps on it gets a small question: take control of this desktop, or not now. Yes takes control just as the existing Take control button does. Not now leaves everything as it was. Alongside it, the desktop views' wording about the agent being "paused" is made specific, so nobody reads it as the whole agent stopping.

## Shape

- **When it appears.** Only while the desktop is live and being watched, not controlled. Only a real click (mouse) or a tap (touch: a short press with little movement) brings it up. Moving the mouse, scrolling, pinch-zooming or dragging does not.
- **The triggering click is used up.** It opens the question and never reaches the desktop. After taking control, the person clicks again themselves.
- **The question.** "Take control of this desktop?" with the body "You'll be using its mouse and keyboard. The agent can't use the desktop until you hand it back, but it keeps working on everything else." Two choices: Take control and Not now.
- **Take control** does exactly what the toolbar's Take control button does, including taking over from whoever else might have control.
- **Not now** closes the question. There is no cooldown: every later click while still watching asks again.
- **Where.** Both places a desktop is shown: the Desktop tab in the agent's window and the desktop pane beside the conversation (and its full-screen form on a phone).
- **Rewording.** Wherever the desktop views say the agent is "paused" (the in-control label, the "someone has control" note, the pane's title and the related hover hints), it says "agent control paused" or words that make clear only the agent's use of the desktop is paused.

## Philosophy

The point is meeting the person where they already are: they tried to click, so ask them right there. It asks rather than taking control on its own, because taking control is a real change for the agent. It stays deliberately plain: one question, always the same, no memory of earlier answers, no special cases.

## Prior context

Watching is view-only today: clicks and taps on the desktop do nothing, and on a touch screen the page keeps its own gestures. Taking control only happens through the toolbar button. That button already takes control from whoever has it, and the app only knows that someone has control, not who.

## What would make it wrong

- A stray mouse movement, scroll, pinch or drag brings up the question.
- The click that opened the question reaches the desktop, before or after taking control.
- Taking control from the question behaves differently from the toolbar button.
- Any wording suggests the whole agent stops.
- The question shows while the person already has control, or when the desktop isn't live.

## Scope edges

- **In:** the question on both desktop surfaces; the rewording of "agent paused" across the desktop views.
- **Out:** telling apart "you in another window" from "someone else" having control; any change to who may take control from whom.
- **No:** a cooldown or remembering "Not now"; taking control without asking.
- **Separately approved:** a What's-new note (exact text needs the owner's yes before it's committed).

## Handoff notes

Implemented by ferret-box-maintainer-4 in its own Takoyaki tree. The connection layer shared by both desktop surfaces is the natural home, so both get it from one change. The approved prompt wording above is exact.

---

## Close-Out

**Closed:** 2026-12-30
**Overall verdict:** closed-hit

### Shape features (conformance)

- **When it appears** — present · Only while live and watched; a mouse click or a short, still tap asks; a long touch, movement past a small allowance, a second finger or the browser taking the touch over cancel it.
- **The triggering click is used up** — present · A layer over the view-only desktop catches it; it's never replayed after taking control.
- **The question** — present · Title, body and both buttons match the agreed wording exactly.
- **Take control** — present · Same take as the toolbar button; skipped only if the person is no longer watching a live desktop when they answer.
- **Not now** — present · Closes the question; nothing remembered, next click asks again.
- **Where** — present · Built into the shared desktop display, so the Desktop tab, the pane and the phone full-screen view all have it.
- **Rewording** — present · In-control label, "someone has control" note, pane title and Take control hover hints now say "agent control paused" / "the agent can't use the desktop until you hand back".
- **Philosophy** — present · One fixed question, no memory, never takes control without asking.
- **Scope edges** — present · No "you vs someone else" distinction, no change to who may take from whom, no cooldown.
- **What would make it wrong: stray movement, scroll, pinch or drag asks** — present · Guarded against.
- **What would make it wrong: the triggering click reaches the desktop** — present · Guarded against.
- **What would make it wrong: taking control from the question differs from the button** — present · Same action.
- **What would make it wrong: wording suggests the whole agent stops** — present · Reworded throughout.
- **What would make it wrong: question shows while in control or not live** — present · Layer exists only while live and watching.

### Additions (in the result, not in the shape)

- Only a left click asked; right and middle clicks did nothing — the owner wanted right click included; fixed (right click now asks and the browser's own menu is held back). Middle click still doesn't ask.

### Follow-ups

- What's-new note — deferred until the owner approves the exact text.

### Notes

The question being shown and answered is logged (internal only).
