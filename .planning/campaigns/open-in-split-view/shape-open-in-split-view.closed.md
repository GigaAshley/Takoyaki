# Shape: an "open in split view" option on sidebar stuff, as an alternative/hint for people who don't or can't drag

**Opened:** 2026-12-30

## What this is

Everything a person can drag into split view gets a menu item that puts it there instead, with the same result as a drag. It makes split view usable without dragging, and the menu item itself tells people split view exists. It is only offered in the desktop layout. The wording is the same everywhere: "Open in split view".

## Shape

- **Where the item appears:**
  - conversation rows and relay-room rows in the sidebar, including greyed-out rows whose machine can't be reached
  - app icons in the sidebar's Apps grid, and app rows under a project
  - app chips in a chat
  - file chips in a chat, which get a new right-click / press-and-hold menu holding only this item
  - results in the full Search window, archived results included, which get a new right-click / press-and-hold menu holding only this item
  - the pencil (new conversation), which gets a new right-click / press-and-hold menu holding one item labelled "New conversation in split view"
- **Where it sits in an existing menu:** directly below "Open in new tab".
- **The rename:** the Desktop tab's "Open beside conversation" button becomes "Open in split view", matching the Files tab's item.
- **Where the item lands:** the same rule the Files-tab and Desktop-tab versions already use.
  - If a split is open, the item goes to the right of the pane you last clicked in, or the largest pane if you haven't clicked one.
  - If nothing is split yet, the conversation you're looking at splits in two, with the item on the right.
  - If what's on screen can't be split, the item fills the area.
  - The new pane becomes the one you're in.
- **Already on screen:** if the item is already in a pane, the menu item takes you to that pane rather than opening a second copy. This covers conversations, rooms, apps, files and search results. The pencil always opens a fresh new conversation.
- **Archived results:** an archived result opens in its usual read-only view, with Un-archive, inside the split.

## Philosophy

- The menu item is the drag, made reachable another way. It adds no new placement behaviour of its own; it reuses the rule split view already has.
- The new menus stay as small as possible: only the split-view item, nothing added because a menu now exists.
- One name everywhere, so people learn it once.

## Prior context

- Today split view is reached by dragging, plus two menu-style exceptions: "Open in split view" on files in a Files tab, and "Open beside conversation" on the Desktop tab. Both use the placement rule above.
- Dragging something that's already open behaves inconsistently today. A dropped conversation moves its pane; a dropped app, file or desktop opens a second copy. This work does not change dragging.
- Clicking a Search result already joins an open split, but opens alone when there is no split, and lands beside the largest pane rather than the one you're in.
- On phones there is no split view, and "Open in new tab" is already hidden there.

## What would make it wrong

- The menu item puts something somewhere a drag to the right edge of your current pane wouldn't.
- Choosing it for something already on screen leaves two copies of it.
- It shows up on a phone.
- A new menu (pencil, file chip, search result) grows extra items, or gets in the way of the ordinary click.
- The wording differs between places, apart from the pencil's agreed label.

## Scope edges

- **In:** the surfaces listed above; the Desktop tab rename; a what's-new note, once its wording is approved.
- **Out:** changing how dragging behaves; a choice of side (left, above, below); a download item on file chips; a menu on the green desktop button beside the task pill.

## Handoff notes

- Implemented inline in the Takoyaki repo.
- Every menu is built on the one shared sidebar menu component; the placement rule already exists in the app shell and is used by the Files-tab and Desktop-tab items.
- Tests that list exact menu items will need updating.

---

## Close-Out

**Closed:** 2026-12-30
**Overall verdict:** closed-with-misses (the one miss, the what's-new note, was deliberately held back until its wording was approved)

### Shape features (conformance)

- **Where the item appears: conversation and relay-room rows, greyed-out rows included** — present · offered on every row kind in the desktop layout
- **Where the item appears: app icons and project app rows** — present · through the shared app menu, desktop layout only
- **Where the item appears: app chips** — present · desktop layout only
- **Where the item appears: file chips (new one-item menu)** — present · only where the chip can be dragged, never on a phone
- **Where the item appears: Search results, archived included (new one-item menu)** — present · not offered in the phone layout
- **Where the item appears: pencil "New conversation in split view"** — present · one-item menu, empty on a phone
- **Where it sits: directly below "Open in new tab"** — present
- **The rename** — present · the Desktop tab's button now reads "Open in split view"
- **Where the item lands** — present · reuses the placement the Files and Desktop tabs already use
- **Already on screen** — present · an open copy is reused and focused; the pencil is always fresh
- **Archived results** — present · open in the read-only archived view inside the split
- **Philosophy** — present
- **Prior context: dragging and Search clicks unchanged** — present
- **Scope edges IN: what's-new note** — missing · no note added; wording never approved
- **Scope edges OUT** — present · none of the out items appear
- **What would make it wrong: lands somewhere a right-edge drop wouldn't** — present
- **What would make it wrong: two copies** — present
- **What would make it wrong: shows up on a phone** — present
- **What would make it wrong: new menus grow items or block the click** — present
- **What would make it wrong: wording differs** — present

### Additions (in the result, not in the shape)

None.

### Follow-ups

- What's-new note announcing "Open in split view": wording proposed but not approved, so no note — deferred
- Agent-instructions wording for the Desktop tab button (still says "Open beside conversation") and the split-view menu items: not proposed for approval before the push — deferred

### Notes

Picking the item in Search closes the window, as an ordinary click does. The new menus also open from the keyboard menu key, following the existing menus.
