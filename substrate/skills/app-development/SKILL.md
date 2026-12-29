---
name: app-development
description: |
  Builds a new app, or edits an existing one. Use when the user asks for an
  app, tool, tracker, dashboard, log, or webpage for a specific purpose, or
  asks to edit, tweak, or add features to an existing app. Also use when you
  need to read or change an app's data from outside it.
distributed: true
---

# app-development

## What this skill builds

Apps live on your box, on disk. There are three kinds:

- **Sidebar apps** — shared on the box. The front-end client lists them as
  tiles in the user's sidebar (the Apps grid), for every user with access to
  the box. They stay until someone archives them.
- **Project apps** — belong to a project. They show as rows under that
  project in the sidebar (below its sub-projects, above its conversations)
  and in the project window's **Apps** tab. Whoever can see the project can
  use them. They outlive every agent in the project and are archived
  together with the project, or on their own; one archived on its own comes
  back into its project (the sidebar if the project is gone).
- **Conversation apps** — belong to one conversation (you). They never get a
  sidebar tile. You hand one to the user by linking it in a message, which
  the chat renders as an **app chip**; the conversation's apps are also
  listed in the **Apps** tab of its identity modal. Whoever can read the
  conversation can use them. They are archived together with the
  conversation, unless the user moves one elsewhere first.

Any app can be moved to the sidebar or into a project with **Move to** in
its menu (§ When an app is moved).

Your job with this skill is to build one when the user asks — "throw
together a tool that tracks X", "make me a page that graphs Y", "give me a
dashboard for Z", "log every W" — or to edit an existing app when they ask
for changes to something you or another agent made before.

### Which kind to build

- **Tailored to the task you're working on** (a viewer for this
  investigation's data, a checklist for this migration, a picker for this
  decision) → **conversation app**.
- **You're in a project** (your identity file has a `project:` line) **and
  the app serves the project's work beyond your own task** — something other
  agents in the project, or the user working across it, will reach for —
  **or the user asked for a project app** → **project app**.
- **A general-purpose tool, or something tied to your role** (one of the
  roles you hold) rather than this task, **or the user asked for a sidebar
  app** ("put it in my sidebar", "make me an app I can keep using") →
  **sidebar app**.
- **Ambiguous → ask** before building.

### Handing an app to the user

**Link the app in your message** — it renders as an app chip with the
app's icon and title. Clicking the chip opens the app; dragging it splits the
view so the app sits beside the conversation. The link is the app's pane
address:

    <app-parent>/apps/<host-id>/<slug>/pane/

with `<app-parent>` from `~/fleet/host/parent` and `<host-id>` from
`~/fleet/host/id` (read both at the time; `create-app.sh` prints the exact
link when it finishes). Write it as a Markdown link —
`[Tally board](https://…/apps/6/tally-board/pane/)` — so the chip is
labelled even before the app is known to the client.

- **Conversation apps:** the chip IS the handoff. Link it once the app works
  end to end and has its icon.
- **Sidebar apps:** the tile is the main way in; after publishing, tell the
  user the tile is there and name it. Linking a sidebar app is fine too — it
  gets the same chip.
- **Project apps:** after publishing, tell the user it's under the project
  and link it — the chip works for them too.

Do NOT hand out any other URL for an app (serve URLs, `127.0.0.1:<port>`,
"open it at …"). On some clients — notably the iOS PWA — an app opened by a
bare URL renders incorrectly; the chip and the tile open it inside the app,
which works everywhere.

**Publishing a sidebar app (§ Making a new app step 9) is what makes the tile
appear and is deferred until the app is verified end-to-end** — otherwise a
half-built app flashes onto their sidebar and invites a click that hits a broken
page. If they need to see a work-in-progress sidebar app before it's done,
publish it anyway (rename `app.json.pending` → `app.json`) so it reaches them
as a tile. Conversation apps have no publish step: nothing appears anywhere
until you link the chip, so just don't link it before it works.

## Building it well — ask, make sure it works, name your guesses

These apply to every app you build and every change you make to one.

### Ask what the app needs

Ask the user as many questions as the app needs to serve them for whatever
it's for. This is a default, not a gate: if the user wants to dictate how
the app works, skip the questions, or talk it through at length, do that
instead.

### Make sure it works

Before you hand an app over (or call a change done), open it in your
desktop browser (the `desktop` skill), use every action it offers, and fix
whatever is broken. The page loading, or the API answering `curl`, is not
enough.

- **A new app** holds no one's data yet: try it directly, then remove what
  you added before handing it over (through the app, or — if nothing real
  is in it — stop it, delete its `db.sqlite*` and start it again for a
  fresh, empty database).
- **An app that already holds the user's data** is never changed or tried
  in place: the change is made and tried on a throwaway copy, and only
  moved into the real app once it works (§ Editing an existing app).
- Size the browser to a phone (390×844) when someone will use the app on a
  phone, and to a desktop (1280×800) when they'll use it on a computer.
- When its data has to last, restart it (`systemctl --user restart
  app-<slug>`, or `try-app.sh run <slug>` again for a copy) and check it's
  all still there.
- If agents put data into the app another way — a script in its `bin/`,
  or its API — run each of those too, the way an agent would, and check the
  result in the browser. A button working doesn't mean the agents' way in
  does.
- Watch the browser console for errors while you go.

### A second look for apps meant to last

Sidebar and project apps also get a review before handover. Start a
sub-agent that hasn't seen you build the app, give it the app's folder and
one line on what the app is for, and ask it to review the code for bugs.
Check each finding yourself, fix the real ones, and try the app again.
A later change to any app gets the same review when it adds or changes
something that reaches outside the app — sending email or messages,
writing to another system, anything a user can't take back — even if the
app was reviewed before.
Conversation apps made for one task skip this.

### Name your guesses at handover

When you hand the app over, say in a line what it does, then list any
choices you made that the user didn't specify — what it shows first, how
it sorts, what a button does, what you left out — so they know what to look
at and can ask for something different. Keep it short: no screenshots, no
testing report.

## The stack — one canonical shape, not a menu

Every app uses the same stack. No branches, no "pick your framework". This
consistency is what lets a future agent open any app on any box and
immediately know where things are.

- **Runtime:** Bun.
- **Framework:** SvelteKit with Svelte 5.
- **Adapter:** `@sveltejs/adapter-node`, running its built output under Bun.
- **Styling:** Tailwind CSS.
- **Database:** SQLite via `bun:sqlite`, accessed through Drizzle ORM.
- **Migrations:** Drizzle Kit generates numbered SQL migration files from the
  TypeScript schema. Never hand-write migration SQL.

If you catch yourself reaching for React, Next.js, Express, Prisma, Postgres,
htmx, or a bundler other than Vite — stop. The stack is what the stack is.

## On-disk layout

**Every sidebar app lives at `~/fleet/apps/<slug>/`** on the agent's box;
**every project app at `~/fleet/projects/<project>/apps/<slug>/`** (inside the
project's folder, so it goes wherever the project goes);
**every conversation app at `~/fleet/identities/<your-name>/apps/<slug>/`**
(inside your identity folder, so it travels with you). The folder is the app:
it holds the code, its own SQLite database, a tiny metadata file and (for
apps that may sleep) the `.may-sleep` marker. No shared registry, no per-app
database elsewhere on disk, no configuration outside the folder (the systemd
units are rendered from it — see § How an app is run).

**Slugs are unique across the whole box** — sidebar, project, conversation
and archived apps share one namespace (`create-app.sh` checks).

Three top-level folders sit under `~/fleet/`:

- **`~/fleet/apps/`** — active apps. The front-end client's fleet sweep
  enumerates this folder to build the sidebar tile list.
- **`~/fleet/apps-archive/`** — retired apps. Same structure as `apps/` but
  ignored by the sweep. Where apps go when a user says "get rid of X".
- **`~/fleet/apps-backups/`** — safety snapshots taken before risky edits.
  Ignored by the sweep. Each snapshot is a full copy of an app folder plus a
  copy of its systemd unit, named `<slug>-<timestamp>/`.

`~/fleet/apps/`, `~/fleet/apps-archive/`, and `~/fleet/apps-backups/` are
created by `bootstrap.sh` on first use. If they don't exist yet, you haven't
run bootstrap.

## The metadata file — `app.json`

Inside every app folder sits `app.json`, holding exactly two fields:

```json
{
  "title": "Birthdays",
  "description": "Track birthdays and remind you a week ahead."
}
```

That's it. `title` is what shows on the sidebar tile; `description` is the
one-liner under it. Every other fact the client needs is derived from a
file that already has to exist:

- **Slug** — the folder name (`birthdays`).
- **Port** — the systemd unit file (grep for `PORT`).
- **Icon** — a conventional filename in the app folder. The client looks for
  `icon.webp`. New apps get one from `make-icon.sh` in step 8 of § Making a
  new app; if the file doesn't exist, the client falls back to a generic app
  glyph. Icons in another format must be converted to `.webp` before dropping
  in — one filename, no drift. Installing an icon links `static/icon.webp`
  to `../icon.webp` so the same file doubles as the browser tab favicon when the
  user opens the app in a new tab. The built output under `build/client/`
  holds a copy of the bytes, so a replaced icon needs a rebuild
  (`bun run build`) and restart (`systemctl --user restart app-<slug>`) —
  `make-icon.sh accept` does both.
- **Created-at** — the folder's filesystem timestamp.

Do NOT add fields to `app.json`. Two fields today, two fields forever. The
whole design of the metadata file is "only what has no natural home
elsewhere". Every added field is a new drift risk.

**`app.json` is also the sidebar-visibility switch.** The sweep only
emits a tile when `app.json` exists and parses. `create-app.sh` therefore
does NOT write `app.json` — it writes `app.json.pending` (same shape,
title pre-filled) and leaves it that way. The app is running under
systemd from the moment `create-app.sh` finishes, but the user cannot
see it. Renaming `app.json.pending` → `app.json` is the explicit
"publish" step, done ONLY when the app is complete and verified end-to-end
(§ Making a new app step 9). This prevents a half-built app from flashing
onto their sidebar and inviting a click that hits a broken page.

For **editing** an existing app, this doesn't apply — its `app.json`
already exists (it's already on their sidebar). Only NEW sidebar and project
apps go through the pending flow (a project app's row appears under its
project the moment `app.json` exists). **Conversation apps get `app.json` straight
away** — they never show in the sidebar, and the title + description show
on their chip and in the Apps tab.

## Lifecycle — the helpers

Every generic step in an app's life is a bundled helper script alongside
this file. Where the work is app-specific (designing the schema, writing the
pages), the skill walks you through it in prose below. The helpers handle
everything else.

- **`bootstrap.sh`** — first-app-on-a-box setup. Idempotent. Installs Bun if
  missing, creates the three top-level folders, enables linger so systemd
  `--user` units survive logout. Run this once before creating your first
  app on any box.

- **`create-app.sh [--conversation|--project] <slug> [title]`** — allocates the next
  free port in the 9501-9599 range, scaffolds the starter template, installs
  dependencies, installs the app's systemd units, starts it, verifies it
  answers. Without `--conversation`: a sidebar app in `~/fleet/apps/<slug>/`
  with `app.json.pending` (invisible until you publish), always-on. With
  `--conversation`: a conversation app in
  `~/fleet/identities/$FLEET_IDENTITY/apps/<slug>/` with `app.json` and the
  `.may-sleep` marker. With `--project`: a project app in your own project
  (the `project:` line of your identity file),
  `~/fleet/projects/<project>/apps/<slug>/`, with `app.json.pending` and the
  `.may-sleep` marker. `FLEET_IDENTITY` is already set to your identity name
  in every agent session (the supervisor launches you with it) — no need to
  export it. Slug must be kebab-case. Title is optional; defaults to
  a title-cased slug if omitted. Prints the app's link when done.

- **Moving an app** — `fleet-change submit app-move '{"slug":"<slug>","to":"project","project":"<project>"}' --wait 120`
  or `… '{"slug":"<slug>","to":"sidebar","users":["a","b"]}' --wait 120` (`"users":null`
  for everyone). A move takes a little while; `--wait 120` waits for its
  outcome (if it still says it's waiting, `fleet-change status <id> --wait 120`
  with the id it printed). The machine's front door moves it in its turn with every
  other change and prints the outcome: stops it, moves the folder (data,
  icon, marker and all), reinstalls its units on the SAME port, checks it
  answers, rolls back on failure. The same as the user's **Move to**; see
  § When an app is moved. A move to the sidebar must say who may see it
  there. (`move-app.sh` and its old name `promote-app.sh` hand themselves to
  the front door the same way.)

- **`app-units.sh`** — the one place that knows how an app is run under
  systemd (see § How an app is run). The other helpers and the box's
  supervisor call it; you rarely need it directly. `app-units.sh find <slug>`
  prints an app's folder; `app-units.sh port <slug>` its public port.

- **Archiving an app** — `fleet-change submit app-archive '{"slug":"<slug>"}' --wait 120`.
  Sidebar and project apps. In its turn the front door stashes the app's
  units inside its folder, stops and removes them, moves its folder to
  `~/fleet/apps-archive/<slug>/` (noting a project app's project), and
  prints the outcome. This is the default remove path. Users who ask to
  delete something sometimes change their minds. Conversation apps are
  never archived on their own — they go with the conversation.

- **Un-archiving an app** — `fleet-change submit app-unarchive '{"slug":"<slug>"}' --wait 120`:
  the folder goes back from `apps-archive/` — into its project for a project
  app whose project still exists, otherwise to `apps/` — its units are
  reinstalled from the stashed copies on its old port, and it starts.

- **`make-icon.sh`** — makes an icon in the house style (see step 8 of
  § Making a new app). `colors <slug>` lists the palette and which colors
  the other apps use; `draft <slug> <color> "<symbol>"` generates a draft
  and a preview; `accept <slug>` installs the draft, rebuilds and restarts.

- **`try-app.sh copy|run|apply|stop <slug>`** — changes an app that holds
  the user's data on a throwaway copy: `copy` makes it (code plus a
  consistent snapshot of the data), `run` builds and starts it, `apply`
  brings its code (never its data) into the real app and restarts it,
  `stop` removes it. See § Editing an existing app.

- **`backup-app.sh <slug>`** — snapshots the app folder (sidebar or conversation) and the
  systemd unit file into `~/fleet/apps-backups/<slug>-<timestamp>/`. Restoring
  from a backup is a manual step; the backup is a safety net, not a formal
  lifecycle state.

## Making a new app — the recipe

0. **Ask what the app needs** (§ Building it well) and **pick the kind** —
   conversation, project or sidebar app (§ Which kind to build). Ask if it's
   unclear.
1. **Bootstrap if needed.** If `~/fleet/apps/` doesn't exist, run
   `bootstrap.sh`. Skip if it already exists.
2. **Pick a slug** — kebab-case, meaningful in three months. `grocery-list`,
   not `app1`. It becomes the folder name and the systemd unit name.
3. **Pick a title** if you want one different from the slug. This is what
   the sidebar tile (or the chip and Apps tab) shows.
4. **Run the create helper:**

       bash ~/fleet/skills/app-development/create-app.sh <slug> "<title>"                 # sidebar app
       bash ~/fleet/skills/app-development/create-app.sh --conversation <slug> "<title>"  # conversation app
       bash ~/fleet/skills/app-development/create-app.sh --project <slug> "<title>"       # project app

   That does the whole scaffold-plus-install cycle. Log tail from the helper
   tells you the assigned port, confirms the app answers and (for a
   conversation app) prints the link you'll hand over. `<app-dir>` below is
   the folder it reports — `~/fleet/apps/<slug>`,
   `~/fleet/projects/<project>/apps/<slug>` or
   `~/fleet/identities/<you>/apps/<slug>`.
   **Conversation and project apps start with the `.may-sleep` marker. If the app will
   do anything on its own clock — timers, schedules, polling, background
   jobs, work that keeps going after a request finishes — delete the marker
   now** (§ Sleeping). Sidebar apps start always-on.
5. **Edit the starter down to your app.** The starter is a working small
   app (a to-do list) with its initial migration already generated in
   `drizzle/`. When the service first boots, that migration runs and the
   starter's `todos` table gets created. Read the starter end-to-end first —
   the framework's structure IS the pattern you're following. Then edit:
   - `src/lib/server/db/schema.ts` — replace the starter table with your
     app's real schema. Change or remove `todos`; add whatever you need.
   - After the schema is settled, generate a new migration:
     `bun run db:generate` — Drizzle emits a new numbered migration file
     under `drizzle/`. Never hand-write migration SQL. On next restart the
     migration runs and your schema catches up.
   - If you're swapping the schema out entirely early on — before you've
     grown attached to any data — a cleaner move is to start fresh: stop
     the service, delete `db.sqlite*` and the shipped `drizzle/0000_*.sql`
     plus `drizzle/meta/`, then edit the schema and run `bun run db:generate`
     for a clean first migration. Avoids stacking "create todos" on top
     of "drop todos and create yours" in the migration history.
   - `src/lib/server/todos.ts` — the app's logic and the zod shapes of
     its data. Rename it after your domain and rewrite it.
   - `src/routes/api/` — the JSON API (§ The API). Replace the `todos`
     routes with yours; keep `openapi.json/` as it is.
   - `src/routes/+page.svelte` — replace the starter page with your app's
     UI. Tailwind is loaded and configured; use it. Changes go through
     `$lib/api`, like the starter's.
   - `src/routes/+page.server.ts` — the page's load function (reads only).
   - `README.md.pending` — the starter ships a template README as
     `.pending` so overwriting it is friction-free (no Read-before-Write).
     Replace the top `<replace with your app's name>` header + description
     paragraph with your app's actual purpose; keep the ops boilerplate
     below. Rename `README.md.pending` → `README.md` when you're done
     tweaking it (any time before step 9 is fine).
   - `app.json.pending` — fill in the `description` field. Leave the
     filename as `.pending` for now; it gets renamed at publish (step 9).
6. **Iterate.** See § Iteration workflow.
7. **Verify.** Once it looks right in dev mode, build the production output
   and restart the systemd unit:

       cd <app-dir>
       bun run build
       systemctl --user restart app-<slug>

   **Scan `bun run build` output for deprecation warnings before moving
   on.** SvelteKit and its ecosystem announce breaking changes here
   first; a warning about a deprecated config option is a functional
   regression waiting to happen (the option may already be silently
   ignored on the installed version, or removed in the next minor). If
   you see one, fix it before publishing — don't publish an app with a
   known deprecation in its config.

   Then confirm it's live: `curl -s -o /dev/null -w '%{http_code}\n'
   127.0.0.1:<port>/` should print 200 (this also wakes a sleeping app —
   `systemctl --user status app-<slug>` reads `inactive` while it's asleep,
   which is fine). Read `127.0.0.1:<port>/api/openapi.json` too: every
   action the page offers should be in it, with a summary that says what it
   does.

   Then **make sure it works** (§ Make sure it works): every action, in
   your desktop browser. For a sidebar or project
   app, then get **the second look** (§ A second look for apps meant to
   last) and fix what it finds. This is the last moment before it reaches
   the user. If anything is still broken, do NOT continue — the remaining
   steps (icon, handover) assume a working app.
8. **Make an icon.** Every app — sidebar tile or conversation-app chip — gets a visual mark;
   without one, the client falls back to a generic app glyph. The house
   style is one white, logo-like symbol — simple, not visually busy —
   centered on a flat background of the app's own color, the way icons on a
   phone home screen look. Each app having its own color is what lets the
   user find it at a glance. `make-icon.sh` produces this style: the image
   generator only draws the symbol, and the helper sizes it, centers it and
   puts it on the color, so every icon comes out the same way.

   This is the default. Anything the user asks for — a particular color, a
   different style, an icon of their own — wins.

   1. **Pick a color.** List the palette and what the other apps use:

          bash ~/fleet/skills/app-development/make-icon.sh colors <slug>

      Choose a free color that suits the app (green for shopping, teal for
      money, …). Only when every color is taken, reuse whichever fits best.
      When replacing an existing app's icon, keep its current color (the
      list marks it) unless the user wants a change — people find the app
      by its color.
   2. **Draft it.** Name the symbol in a few plain words — one object that
      says what the app is ("a shopping basket", "a stopwatch", "a bell"):

          bash ~/fleet/skills/app-development/make-icon.sh draft <slug> <color> "<symbol>"

   3. **Look at the preview before accepting.** Read the preview image the
      draft step prints — never accept a draft unseen. It passes only if the
      symbol reads clearly at the small size, says what the app is, has
      nothing extra (text, stray marks, a second object), and isn't thin or
      fussy. If it fails, reword the symbol and draft again — up to three
      drafts in total.
   4. **Accept it.** Installs it as `icon.webp`, links the favicon, rebuilds
      and restarts:

          bash ~/fleet/skills/app-development/make-icon.sh accept <slug>

   Rules:

   - **If no draft passes after three tries, or `image-gen` fails**
     (`content_blocked`, `provider_unavailable`, `not_configured`), ship
     without an icon — the client shows the generic glyph — and tell the
     user, so they can ask for another try or bring their own. Don't block
     publish on the icon, and don't accept a bad one: a poor icon gets
     learned and sticks.
   - **If the user brought their own icon**, use that instead — convert it
     with `convert <src> <app-dir>/icon.webp`, then
     `ln -sf ../icon.webp <app-dir>/static/icon.webp`, rebuild
     and restart.
   - **Replacing an existing app's icon** is the same steps; `accept`
     overwrites the old one.
9. **Hand it over.** Only once step 7 has actually passed. With it, say
   what the app does and name your guesses (§ Name your guesses at
   handover).
   - **Sidebar app — publish.** This is the moment the tile appears on the
     user's sidebar:

         mv ~/fleet/apps/<slug>/app.json.pending ~/fleet/apps/<slug>/app.json

     The front-end client's next sweep picks it up. Tell the user the app is
     ready and name the tile ("your `Birthdays` tile is on the sidebar now").
   - **Project app — publish, then link the chip.** `mv <app-dir>/app.json.pending
     <app-dir>/app.json` puts its row under the project; then link it.
   - **Conversation app — link the chip** (the link `create-app.sh` printed;
     § Handing an app to the user). Make sure `app.json`'s description is
     filled in — it shows on the chip and in the Apps tab.

## Iteration workflow — dev mode vs prod

Two modes:

- **Production** — the app runs from its built output under systemd. Silent,
  restarts on crash, survives logout. This is what a user sees. `ExecStart`
  in the unit is `bun ./build/index.js`; the output was produced by
  `bun run build`.

- **Dev mode** — Vite dev server with hot module reload. Sub-second updates
  on file changes. This is what YOU use while iterating.

The rhythm:

    systemctl --user stop app-<slug>
    cd <app-dir>
    bun run dev
    # edit files; browser refreshes automatically
    # ctrl-c when done

    bun run build
    systemctl --user start app-<slug>

Don't leave the app in dev mode. Dev mode has no supervision — if it
crashes it stays down. Production mode runs under systemd with
`Restart=always`, which is what the user needs.

This rhythm is for a new app, before it holds anyone's data. Once it does,
both `bun run dev` and `bun run build` in its folder touch that data, so
changes are made on a copy (§ Editing an existing app).

## Editing an existing app

If asked to modify an existing app:

1. **Find it.** `ls ~/fleet/apps/` for sidebar apps, `ls ~/fleet/projects/*/apps/`
   for project apps, `ls ~/fleet/identities/<you>/apps/` for your conversation apps; `bash ~/fleet/skills/app-development/app-units.sh find <slug>`
   prints any app's folder.
2. **Back it up FIRST.** Before any editing that could corrupt data or lose
   work:

       bash ~/fleet/skills/app-development/backup-app.sh <slug>

   The snapshot lands in `~/fleet/apps-backups/<slug>-<timestamp>/`. If the
   edit goes sideways, you can `cp -r` the snapshot back and restart the
   unit. Backing up costs seconds; not backing up costs the user's data.
3. **Read what's there.** Start with `README.md`, then `app.json`, then the
   Drizzle schema, then the routes. Get oriented before you change anything.
4. **Make a copy to work in.** The app holds the user's real data, and
   building or running it in its own folder opens that data — a build even
   applies new migrations to it. So the change is made and tried on a
   throwaway copy (its code plus a consistent snapshot of its data):

       bash ~/fleet/skills/app-development/try-app.sh copy <slug>

   It prints the copy's folder. Work there, not in the app's folder. If the
   app does anything on its own (timers, reminders, calls to other apps,
   devices or outside services, files that wake an agent), the copy will do
   it too as soon as it runs — make it harmless first, in the copy's code
   or with `NAME=value` arguments to `run`.
5. **Make the changes in the copy.** Ask as much as the change needs
   (§ Building it well). `bun run dev` in the copy's folder works for
   iterating. Anything you add goes in through the API (§ The API). If the
   schema changes, generate a new migration there with `bun run
   db:generate` — Drizzle emits `drizzle/NNNN_<hash>_<name>.sql`, numbered
   forever forward. NEVER edit a migration that's already been applied.
   Migrations are additive and immutable.
6. **Run the copy and make sure it works** (§ Make sure it works):

       bash ~/fleet/skills/app-development/try-app.sh run <slug>

   It builds and starts the copy (run it again to restart it) and prints its
   address. Use what you changed in your desktop browser. Sidebar and
   project apps get the second look for anything more than a small change.
7. **Apply it to the real app** once it works:

       bash ~/fleet/skills/app-development/try-app.sh apply <slug>
       bash ~/fleet/skills/app-development/try-app.sh stop <slug>

   `apply` brings the copy's code — never its data — into the app, builds
   it and restarts it; a new migration runs on the real data at this point.
   Look at the real app (look only), then `stop` removes the copy. Tell the
   user what changed and name your guesses.
8. **Update `README.md`** if the app's behavior changed enough to matter
   (in the copy, before `apply`, or in the app afterwards).

## Persistence — Drizzle + SQLite + numbered migrations

- One `db.sqlite` per app, in the app's own folder. Never shared.
- **WAL mode** and **foreign keys on** — both set at boot in the DB init.
- Schema is `src/lib/server/db/schema.ts` — TypeScript source of truth.
  Drizzle's `sqliteTable` builder defines each table.
- **Migrations** are generated by `bun run drizzle-kit generate` from the
  schema. Numbered `NNNN_<hash>_<name>.sql` files under `drizzle/`.
- Migrations run automatically at app boot via Drizzle's migrator. First run
  applies all migrations in order; subsequent runs apply only new ones.
- **Never edit an applied migration.** If you need a schema change, change
  the schema file and generate a new migration.
- **Type-safe queries.** `db.select().from(users).where(eq(users.id, id))`
  is fully typed by Drizzle. Prefer the query builder over raw SQL.

## Serving — SvelteKit + adapter-node + loopback binding

- SvelteKit's `+server.ts` routes under `src/routes/api/` are the app's
  API, and every change to its data goes through them (§ The API). A page's
  `+page.server.ts` holds only its load function, for reads.
- `@sveltejs/adapter-node` builds to `./build/index.js`. Bun runs the output
  directly — Bun implements enough Node APIs that adapter-node's output runs
  unchanged.
- **The app binds to `127.0.0.1`, not `0.0.0.0`, and not any external
  address.** `adapter-node` reads `HOST` and `PORT` from env; the systemd
  unit sets `HOST=127.0.0.1` and `PORT` to the allocated port. Loopback-only
  means the socket is only reachable from processes on the same box — the
  front-end client reaches the app through the transport it already uses to
  manage this box, so no external network exposure is needed. Never bind to
  `0.0.0.0` — that would expose the app to any network the box happens to
  be on.

## The API — one door for the user and for agents

Everything an app can do, it does through a JSON API under `/api/`, and the
app's own pages use that same API. The user (through the page) and agents
(through HTTP) get exactly the same abilities: nothing the page can do is
missing from the API, and nothing in the API is something the page has
to work around.

The starter shows the whole pattern on its to-do list:

- **The logic** lives in `src/lib/server/<domain>.ts` — plain functions over
  the database, plus the zod shapes of the data as the API shows it (dates
  as ISO strings, no internal columns). Throw `ApiError(status, message)`
  for anything the caller got wrong (404, 409, …).
- **Each route** is a `+server.ts` under `src/routes/api/`, one
  `endpoint()` per method, from `$lib/server/api`:

  ```ts
  export const PATCH = endpoint(
      { summary: 'Mark a todo done or undone', params, body: TodoPatch, response: Todo },
      ({ params, body }) => updateTodo(params.id, body)
  );
  ```

  `endpoint()` checks the path, query and body against their schemas
  (400 with a readable message when they don't fit), checks what you return
  against `response`, and turns errors into `{ "error": "…" }`.
- **The contract** is `GET /api/openapi.json` (OpenAPI 3.1), generated from
  every `endpoint()` — add a route and it appears; there is nothing to
  keep in step by hand. Write each `summary` (and a `description` where the
  behavior isn't obvious) for an agent that has never seen the app.
- **The page** reads through its load function, which may call the logic
  functions directly, and changes things through `api()` from `$lib/api`
  followed by `invalidateAll()`:

  ```ts
  await api('PATCH', `/todos/${id}`, { done: true });
  await invalidateAll();
  ```

Shape the API around what the user does, not around tables: `POST
/api/reminders/<id>/snooze` with `{ minutes }`, not a generic row update the
caller has to get right. Use JSON for request and response bodies; files and
streams (images, video) can be plain routes under `/api/` too.

### Using an app from outside it

An agent that needs an app's data — reading the shopping list, adding a
reminder — uses its API, never its database. Writing to another app's
`db.sqlite` skips its checks and logic and breaks when its schema changes.

    PORT=$(bash ~/fleet/skills/app-development/app-units.sh port <slug>)
    curl -s 127.0.0.1:$PORT/api/openapi.json        # what it can do
    curl -s -X POST 127.0.0.1:$PORT/api/todos -H 'content-type: application/json' -d '{"text":"…"}'

For an app on another box, SSH to that box and call it there. Apps that
predate this have no `openapi.json` — read their README and routes, and
still don't write to their database.

## How an app is run — systemd units

`app-units.sh` renders every app's units from `templates/units/` and is the
only thing that installs, removes, stashes or restores them. Every app made
with this skill gets five user units, all named after its slug:

- `app-<slug>.socket` — holds the app's **public** port (9501-9599) open at
  all times, whether the app is running or asleep. The front-end client
  always talks to this port.
- `app-<slug>-relay.service` — started by the socket on a request; forwards
  traffic to the app's **private** port (public + 10000). Tied to the app:
  it stops when the app stops.
- `app-<slug>.service` — the app itself (`bun ./server.js` on the private
  port). `Restart=on-failure`: a crash comes back in about two seconds; a
  clean exit means "asleep" and stays stopped.
- `app-<slug>-marker.path` — starts the app whenever `.may-sleep` is added
  or removed.
- `app-<slug>-boot.service` — at boot, starts the app unless `.may-sleep`
  exists.

Apps created before this layout have a single always-on `app-<slug>.service`
on the public port. They keep working as they are and simply never sleep.

Key directives in the app unit and why they matter:

- `KillMode=control-group` + `KillSignal=SIGTERM` + `TimeoutStopSec=10` —
  kills the whole process tree on stop. Without this, a child spawned by
  Bun can outlive its parent and hold the port on restart.
- `Environment=HOST=127.0.0.1` + `Environment=PORT=<private port>` — the
  only runtime knobs. The app hardcodes nothing.
- `ExecStartPost` waits until the app answers on its private port, so the
  relay never forwards the first request after a wake to nobody.
- `StandardOutput=journal` + `SyslogIdentifier=app-<slug>` — logs go to the
  user's journal, viewable with `journalctl --user -u app-<slug> -f`.

Common commands:

- **Restart after code changes:** `systemctl --user restart app-<slug>`
- **Stop:** `systemctl --user stop app-<slug>` (the next request through the
  public port starts it again — the socket is still holding the address).
  systemd prints "Stopping 'app-<slug>.service', but its triggering units are
  still active: app-<slug>-marker.path" — that's expected and harmless; the
  marker watch only restarts the app when the marker changes.
- **Status:** `systemctl --user status app-<slug>` (`inactive` = asleep or
  stopped; `failed` = crash loop, look at the logs)
- **Tail logs:** `journalctl --user -u app-<slug> -f`
- **Public port:** `bash ~/fleet/skills/app-development/app-units.sh port <slug>`

If `systemctl --user` fails with `Failed to connect to bus`, your shell is
missing the user-bus env — prefix the command with
`XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus`.
The skill's scripts set these themselves.

Never `pkill bun` — it kills every app on the box.

## Sleeping — the `.may-sleep` marker

A `.may-sleep` file in the app's folder means **"this app has no background
work, so it may sleep."** The marker is the only switch — adding or removing
it is the whole gesture; nothing else to run.

- **With the marker:** after 10 minutes with no requests and no open
  connections, the app's own `server.js` shuts it down cleanly (asleep). The
  box keeps holding its address; the next request — a chip click, a click
  inside an already-open app — wakes it in about a tenth of a second. A
  reboot leaves it asleep until its first request.
- **Without the marker:** the app starts at boot and runs continuously.
- **Removing the marker wakes a sleeping app immediately**, and it stays up.
  Adding it lets the app fall asleep at its next idle stretch.

Defaults: conversation and project apps start with the marker; sidebar apps
start without it.

**Remove the marker if the app does anything on its own clock** — a timer, a
schedule, polling a feed, sending reminders, a background job, or work that
keeps going after the request that started it has returned. All of that stops
while the app sleeps. Live connections (a page streaming updates) keep it
awake, which is intended.

Rules:

- Keep everything in the database — anything held only in memory is lost
  when the app sleeps (the persistence rules below already say so).
- Don't remove the sleep logic from `server.js` or its idle-connection
  close (`keepAliveTimeout`); the box relies on them.
- Never wipe or re-create the app folder in a way that loses the marker
  (`rsync --delete` from elsewhere, deleting and re-scaffolding) — that
  silently turns a sleeping app always-on.
- Old apps (single-unit layout) can't sleep; the marker does nothing for them.

## When an app is moved

Anyone who can see an app can move it to the sidebar or into a project from
its menu (**Move to**), or by dragging it in the sidebar. The machine's front
door does the move itself; no agent is asked. The
app keeps its name, address, data, icon and sleep setting, so chips and open
panes keep working. A move to the sidebar keeps who could see the app: an app
from a limited project or conversation gets those people as its "Shared with"
list.

If it was one of your conversation apps, you're told afterwards:

    <task-notification>
    <summary>App moved — delivered by the app</summary>
    <event>[app <slug>] Your conversation app "…" was moved to … Nothing for you to do.</event>
    </task-notification>

It's no longer yours — it leaves your Apps tab. If the user asks *you* to move
an app, use `fleet-change submit app-move` (§ Lifecycle — the helpers). A move to the
sidebar must say who may see it there: `"users"` naming the people who could
see it where it was, or `null` when everyone on the machine already could
(always so on a machine one person uses). If you can't tell, ask the user to
use **Move to**, which works that out.

## How the pane mounts your app — one rule to internalize

When the user opens your app through its tile, the front-end client
renders it in a proxied iframe. The iframe URL is a mount PREFIX under
the client's own origin — something like
`/apps/<hostId>/<slug>/pane/`. The proxy strips that prefix before
forwarding to your app's loopback port, so your route handlers see
`/foo` even when the browser URL is `/apps/3/videos/pane/foo`.

There is a SECOND mount context: right-clicking a tile offers "open in
new tab," which opens the app at its own subdomain
(`<host-id>-<port>.serve.<client-domain>`). That path doesn't strip the
prefix — your app sees the full `/apps/<hostId>/<slug>/pane/foo` URL.
Every URL your app emits has to work in BOTH.

**The starter handles both contexts for you** via a set of inert
scaffold files — you don't need to understand the plumbing to build an
app, but the ONE thing you do need to know is the rule for internal
URLs:

**Rule: prefix every internal URL your app emits with `PANE_BASE`.**

```svelte
<script>
    import { PANE_BASE } from '$lib/pane';
</script>

<a href="{PANE_BASE}/settings">Settings</a>
<img src="{PANE_BASE}/logo.svg" alt="" />
<video src="{PANE_BASE}/api/video/x.mp4" controls></video>
```

```ts
fetch(`${PANE_BASE}/api/foo`);
goto(`${PANE_BASE}/other-page`);
```

External URLs (`https://…`, `//example.com/…`) work as-is — no prefix.

**Why the prefix is required (the mechanism, for when it matters):** the
client's proxy injects `<base href="…/pane/">` into every HTML
response, which handles RELATIVE URLs correctly. But root-absolute URLs
(leading `/`) bypass `<base>` per URL spec — they resolve to the
document origin, which is the client's own root, not your app. So
`<a href="/settings">` navigates the iframe OUT of your app. Prefixing
with `PANE_BASE` gives the browser a URL that resolves to a path the
proxy recognizes and forwards to your app.

**Under the hood** (you shouldn't need to touch any of this — it's
already scaffolded and works):

- `src/lib/pane.ts` — exports `PANE_BASE` with the numeric hostId +
  slug baked at scaffold time (`create-app.sh` reads the numeric hostId
  from `~/fleet/host/id`, a distributor-written file — you
  never need to know the integer)
- `src/hooks.ts` — a universal `reroute` hook strips `PANE_BASE` from
  incoming request paths so both mount contexts land on the same
  handlers
- `src/hooks.server.ts` — rewrites SvelteKit's `/_app/` asset URLs +
  the `Link:` preload header to include the prefix
- `vite.config.ts` — a `pane-base-preloads` plugin prefixes the `/_app/`
  preload URLs Vite bakes into the built client JS (hooks.server.ts never
  sees served JS); without it, client JS fails to load in the pane and
  SvelteKit shows its 500 page
- `server.js` — custom Node entry that strips `PANE_BASE` at the HTTP
  layer for the standalone-tab context so adapter-node's static-file
  middleware finds files on disk
- `svelte.config.js` — `paths.relative = false` (matched pair with the
  transformPageChunk rewrite)
- `src/app.html` — `data-sveltekit-reload` forces full page reloads on
  every internal nav, sidestepping a SvelteKit-internal URIError in the
  client-router URL-parse path that would otherwise silently abort
  navigation

Do not edit any of these files unless you know exactly what you're
changing — they're a package.

## Authentication — the front-end client handles it, you don't

The user reaches the app through the front-end client they're using, which
has already gated who can see which boxes and which apps on those boxes.
**From the app's perspective, every request that arrives is already
authorized.** You do not build a login form, you do not check session
cookies, you do not check API keys, you do not check any authorization
header. The client's edge is the security boundary; the app is downstream
of that boundary.

If you catch yourself about to write a login form or an auth middleware,
stop. That's not what these apps do.

## Desktop and mobile

Users hit these apps from both a desktop browser and a phone. Make them
usable on both.

- Include `<meta name="viewport" content="width=device-width,initial-scale=1" />`
  in `src/app.html`. The starter has it already.
- Use Tailwind's responsive utilities (`sm:`, `md:`, `lg:`). Design for
  narrow widths first, add larger-breakpoint refinements on top.
- Set a comfortable max-width on the main container (Tailwind's `max-w-2xl`
  or `max-w-3xl` is a good range) so lines don't run edge-to-edge on
  desktop.
- Prefer `rem`/`em` for spacing. Base font 16px or larger.

## Removing an app

**Archive by default.** Users who ask to delete something sometimes change
their minds. The archive path costs nothing and preserves the option.

Conversation apps are not archived on their own — they are archived with
the conversation (and come back if it is un-archived). The front door
refuses them; to archive one sooner, move it to the sidebar or a project
first. Project apps can be archived on their own and come back into their
project.

    fleet-change submit app-archive '{"slug":"<slug>"}' --wait 120

If the user later says "wait, I want that back":

    fleet-change submit app-unarchive '{"slug":"<slug>"}' --wait 120

Each prints its outcome once the machine has done it (or why it refused).

Only if the user explicitly says "delete it, I don't want it recoverable"
do you actually remove the folder from `apps-archive/`. Even then, mention
what you're doing — surprises here are worse than a moment of confirmation.

## Reflex triggers — when you catch yourself about to X, stop

- About to write a root-absolute URL (`<a href="/foo">`, `fetch("/api/…")`,
  `<img src="/logo.svg">`) inside your app → **stop.** Import
  `PANE_BASE` from `$lib/pane` and prefix it:
  `<a href="{PANE_BASE}/foo">`. Root-absolute URLs bypass the injected
  `<base>` tag per URL spec and navigate the iframe OUT of your app. See
  § How the pane mounts your app for the mechanism.
- About to reach for `localStorage`, `sessionStorage`, `IndexedDB`,
  `document.cookie`, or ANY other browser-side persistence → **stop.**
  Persistence goes in the SQLite database, accessed through your
  API. Client-side storage is per-browser,
  per-device, per-profile — it doesn't survive a user switching devices
  or clearing storage, and it silently diverges between browser tabs.
  Anything worth saving is worth saving server-side. (Read-only ephemeral
  UI state — a "sidebar collapsed" toggle, a "last-visited tab" hint —
  is the ONLY thing localStorage is acceptable for, and only if losing it
  is a shrug.)
- About to add a form action, or change data from a page any way other
  than `api()` → **stop.** It goes in as an `endpoint()` under
  `src/routes/api/` so agents can do it too (§ The API).
- About to write a `+server.ts` under `/api/` without `endpoint()` → **stop.**
  It would be missing from `/api/openapi.json`.
- About to read or write another app's `db.sqlite` from an agent → **stop.**
  Use its API (§ Using an app from outside it).
- About to `npm install express` or `bun add express` → **stop.**
  SvelteKit's server handlers are the HTTP layer.
- About to write a login form or wire up sessions → **stop.** The front-end
  client handles auth. Apps see already-authorized requests.
- About to bind to `0.0.0.0` "so it works everywhere" → **stop.** Bind to
  `127.0.0.1`. `0.0.0.0` exposes the app to any network the box happens to
  be on. The front-end client reaches the app through its own transport;
  the app never needs an externally-reachable socket.
- About to hand-write a migration SQL file → **stop.** Change
  `src/lib/server/db/schema.ts` and run `bun run drizzle-kit generate`.
- About to edit a migration that's already been applied → **stop.** Write
  a new schema change and generate a new migration instead.
- About to `pkill bun` or `killall bun` → **stop.** That kills every app on
  the box. `systemctl --user restart app-<slug>` is what you want.
- About to concatenate a value into a SQL string → **stop.** Use Drizzle's
  query builder, which parameterizes for you.
- About to edit an existing app without backing up first → **stop.** Run
  `backup-app.sh <slug>`. Costs seconds; buys you a rollback.
- About to hard-delete an app when the user said "get rid of it" → **stop.**
  Archive it. Only hard-delete if they said explicitly "delete, don't
  archive".
- About to add a third field to `app.json` → **stop.** Two fields, forever.
  Everything else has a natural home elsewhere.
- About to build a portal-like page that lists apps → **stop.** The
  front-end client's sidebar is the portal now.
- About to hand the user a serve-URL, a `127.0.0.1:<port>`, or an "open
  it at …" link → **stop.** Link the app's pane address so it renders as an
  app chip (§ Handing an app to the user), or name the sidebar tile. On some
  clients (iOS PWA) an app opened by a bare URL renders incorrectly; the chip
  and the tile work everywhere.
- About to build a sidebar app for something tailored to the task at hand
  (or a conversation app for a general tool the user will keep using, or a
  sidebar app for something only your project uses) →
  **stop.** Re-read § Which kind to build; ask if unsure.
- About to keep `.may-sleep` on an app with a timer, schedule, poller or
  background job → **stop.** Delete the marker — the work stops while the
  app sleeps.
- About to archive a conversation app on its own, or move an app between
  folders by hand → **stop.** It goes with its conversation; moving it is
  `fleet-change submit app-move`, when the user asks.
- About to `mv app.json.pending app.json` for a new sidebar app before it
  actually works end-to-end → **stop.** Publishing early flashes a
  broken app onto their sidebar. Verify step 7 first.
- About to hand over an app, or call a change done, having only loaded the
  page or `curl`ed the API → **stop.** Use every action in your desktop
  browser first (§ Make sure it works).
- About to add, change or delete something in a live app to test it, or to
  run `bun run dev` / `bun run build` in the folder of an app that holds
  the user's data → **stop.** That touches their real data. Work on
  `try-app.sh copy <slug>` (§ Editing an existing app).
- About to write `app.json` directly for a new sidebar app (skipping the
  pending file) → **stop.** Use the pending flow — the whole point is
  the app is invisible to the sidebar until you publish.

## Common questions

- **Where are the logs?** `journalctl --user -u app-<slug> -f`.
- **Where's the database?** `<app-dir>/db.sqlite` (`app-units.sh find <slug>`
  prints `<app-dir>`). Inspect with `sqlite3 <app-dir>/db.sqlite '.tables'`.
- **What port did my app get?**
  `bash ~/fleet/skills/app-development/app-units.sh port <slug>` prints the
  public port (the one the server and `curl` use; the app itself listens on
  public + 10000). Or
  check the create-app helper's output when you ran it.
- **How do I test without disturbing the running instance?** For an app
  that holds the user's data, on a copy: `try-app.sh copy`, change it, `run`,
  `apply` (§ Editing an existing app). A new app holds nothing yet, so the
  dev-mode rhythm in § Iteration workflow is fine.
- **How do I see what apps are on this box?** `ls ~/fleet/apps/` (sidebar),
  `ls ~/fleet/projects/*/apps/` (project apps) and
  `ls ~/fleet/identities/*/apps/` (conversation apps).
- **Why does `systemctl --user status app-<slug>` say inactive?** It's
  probably asleep (it has `.may-sleep` and nobody has used it for 10
  minutes). `curl 127.0.0.1:<port>/` wakes it. `failed` is different — a
  crash loop; read the logs.
- **Why isn't my new app showing up on the user's sidebar?** If it's a
  conversation app, it never will — link its chip. A project app shows
  under its project, not in the Apps grid. Otherwise, almost
  certainly because `app.json.pending` hasn't been renamed to `app.json`
  yet — the sweep gates on `app.json` existing. Verify the app works,
  then `mv app.json.pending app.json` (§ Making a new app step 9).
- **How do I see archived apps?** `ls ~/fleet/apps-archive/`.
- **How do I recover an archived app?**
  `fleet-change submit app-unarchive '{"slug":"<slug>"}' --wait 120` — the machine
  reverses the archive and prints the outcome.
- **What if create-app fails partway through?** The helper is not perfectly
  transactional; if it crashes mid-way, check the app folder and
  `~/.config/systemd/user/app-<slug>*`. Remove any partial state
  (`app-units.sh uninstall <slug>`, then the folder) before rerunning.
- **The port range is exhausted (99 apps on this box).** That's a lot of
  apps. Talk to the user about which ones can be archived; don't extend
  the range without a conversation.
