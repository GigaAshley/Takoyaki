# Shape: Sharing instructions only for agents on machines several people share

**Opened:** 2027-01-02

## What this is

Agents on a machine with two or more people get a sharing guide when they load, and again after every compaction. It sits next to the id skill, as the long-term guide does. Agents on a machine with one person never see it, and nothing points them to it. From now on, anything about several people sharing one machine goes in the guide, never in the id skill. The rule in the box-maintainer role's id-skill editing guide changes to say so.

## Shape

- **The guide.** One file next to the id skill. It's sent to every host like the rest of the id skill, and there's only one copy of it. Nobody edits it on a host.
- **The loading check.** When an agent loads, and when it loads again after a compaction, the check counts the people on the machine's people list. With two or more, the guide's text comes in with the load. It gets its own space there, so it never crowds out the agent's identity, role or project files. With one person or none, the check adds nothing. This follows the same rule the app already uses to decide whether its sharing controls appear, so the guide and the app switch on together. The check is built to carry more than one guide, each with its own condition. This shape delivers only the multi-person guide; the cross-host guide comes in the campaign's second shape.
- **What the guide says.** It follows the id skill's style and has no length target. Every line must be something an agent would do differently without it. It has two layers:
  - What an agent must do or know to behave correctly, exact and complete:
    - who an agent is shared with, set on the agent itself and on each of its roles;
    - projects and conversations limited to certain people, including that a project an agent creates starts out shared with the person who asked for it;
    - each person's own About-you file, and which agents get it;
    - who can see an app, including "Shared with" when an app is moved to the sidebar;
    - per-person pins;
    - the spawn error for when the app can't tell who a new agent should be visible to;
    - that none of this is a security boundary, because access to the machine is the only real limit.
  - The interface: each "Shared with" control, named as the user sees it, where it is, one line on what it's for, and what the agent can do from its side.
  Every fact is checked against the code before drafting.
- **The rule change.** The id-skill editing guide changes from "multi-user features never go in the id skill" to "they go in the sharing guide, never the id skill itself". Approval for the guide works exactly like the id skill: every edit needs the user's yes on the exact text. The rule covers the id skill only. The manager and app-development skills keep the sharing details they already have.

## Philosophy

Agents shouldn't carry instructions for features they can't use. Most machines running the app have one person on them; on one instance there are about a hundred users, each with a host of their own. For those agents, sharing instructions are noise at best. At worst an agent reaches for them when someone asks "how do I share this?" and gives an answer that doesn't apply. On a one-person machine the first step toward sharing is giving someone else access to the machine, which is an admin job, and once that happens the guide turns on by itself. So keeping those agents unaware costs nothing.

The guide is a companion file, not a second id skill or a patch applied to the id skill on some hosts. Those would mean two copies that drift apart, or an id skill that differs from host to host.

## Prior context

- The long-term guide is the model. It's a companion file next to the id skill, loaded by its own check only when an agent is long-term, and it comes back after every compaction.
- Every session already gets the machine's people list, and per-person About-you files go only to the agents shared with each person.
- The app's own sharing answers, and its app-move planning, treat a machine as multi-user when it has more than one person.
- Today the id-skill editing guide says multi-user features never go in the id skill. As a result, agents on shared machines get no guidance on sharing at all.
- At the user's request, another Takoyaki agent just removed sharing-only content from the id skill: the view-only notes on shared roles and shared skills, and the visibility spawn error. The spawn error belongs in this guide. The two view-only notes are about sharing across an instance's machines, which goes to the second shape.

## What would make it wrong

- An agent on a one-person machine sees anything about sharing: the guide, a pointer to it, or a mention of it.
- An agent on a shared machine loses the guide after a compaction.
- The guide pushes the agent's own identity, role or project files out of the load.
- The guide and the app disagree about whether a machine is shared.
- The guide describes a sharing control or behaviour that isn't how the app actually works.
- Two copies of sharing guidance exist, or sharing lines creep back into the id skill.
- The guide grows interface detail an agent doesn't need, or states something as a security boundary when it isn't.

## Scope edges

- **In:** the guide, the loading check (able to carry more than one guide), sending the guide to every host, tests for the check, the editing-rule change, and the guide's first content as listed above.
- **Out:** the sharing details in the manager and app-development skills; a mid-conversation notice when a machine gains or loses a second person (agents pick the guide up at their next load).
- **Deferred:** the cross-host sharing guide for roles and skills, which is the campaign's second shape.
- **Deferred:** agents changing who things are shared with. That's the campaign's sharing-command shape, which adds the guide's part on changing who sees what, and the agent-side notes on **Shared with** and **Share…**.
- **Tempting but no:** a one-line pointer in the id skill ("see the sharing guide if…"). That would expose one-person machines to the concept.

## Handoff notes

- Work is done by anchor-box-maintainer-4 in its own Takoyaki tree. The campaign artifact sits next to this file.
- Three things need the user's yes on the exact text before they're committed: the guide's wording, the editing-guide rule change, and any role-file pointer. Each is asked separately.
- The first deploy after this lands must confirm the guide loads on a shared machine and stays silent on a one-person one. t1000 has one person.

---

## Close-Out

**Closed:** 2027-01-02
**Overall verdict:** closed-hit

### Shape features (conformance)

- **What this is** — present · Agents on a machine with two or more people get the sharing guide when they load and again after every compaction. It sits next to the id skill, as the long-term guide does. Agents on one-person machines get nothing and no pointer.
- **Shape: The guide** — present · One file next to the id skill, sent to every host with the rest of the id skill. It is marked as the same everywhere and not edited on a host.
- **Shape: The loading check** — present · On load and on the reload after compaction it counts people on the people list, with a repeated person counted once. With two or more it adds the guide in its own space; with one or none it adds nothing. It follows the same rule the app uses, and each guide can have its own condition. Only the multi-person guide is delivered.
- **Shape: What the guide says** — present · All seven agreed topics are covered, and there is an interface section for the Shared with controls. Extra content is also included, which the user endorsed.
- **Shape: The rule change** — present · The editing guide now sends multi-user features to the sharing guide, never the id skill. The guide needs the same yes on exact text. The rule covers the id skill only.
- **Philosophy** — present · It is a companion file, not a second id skill or a per-host patch. One-person machines stay unaware.
- **Prior context** — present · Built on the long-term guide's pattern. The spawn error removed from the id skill now lives in the guide; the cross-host notes were left for the second shape.
- **What would make it wrong: An agent on a one-person machine sees anything about sharing** — present · The check is silent with no list, an empty list, one person, or one person listed twice. The id skill has no pointer.
- **What would make it wrong: An agent on a shared machine loses the guide after a compaction** — present · It is registered on the load prompt and on the skill reload, and a test covers the reload.
- **What would make it wrong: The guide pushes the agent's own files out of the load** — present · It runs as its own hook with its own space. If it grows too big, a shared machine gets a "read this now" line instead.
- **What would make it wrong: The guide and the app disagree about whether a machine is shared** — present · Same access rule, same more-than-one-person switch.
- **What would make it wrong: The guide describes a control or behaviour that isn't how the app works** — cannot-verify · Facts were not re-checked in the conformance review; the implementer checked them against the code and the user approved the exact text.
- **What would make it wrong: Two copies, or sharing lines creep back into the id skill** — present · One copy; no sharing lines were added to the id skill.
- **What would make it wrong: Unneeded interface detail, or a false security boundary** — present · The interface section is short, and the guide says sharing is organisation, not security.
- **Scope edges** — present · In-scope items are all present; out, deferred and tempting-but-no items were not built.

### Additions (in the result, not in the shape)

- Guide content beyond the agreed list: who the agent is working for; the everyone-wide preferences file versus each person's own About you; notifying and calling reach one person; per-person services needing to know which person the agent is acting for; passing the person acted for on project changes, with moves never widening who sees a project and archiving telling the affected people; who scheduled conversations are shared with; new conversations and projects starting shared with their creator; the two parts of About you in Preferences — endorsed-as-drift

### Follow-ups

- First deploy must confirm the guide loads on a shared machine and stays silent on a one-person one (t1000 has one person) — deferred
- Cross-host sharing guide for roles and skills (the campaign's second shape) — new-shape
- Agents changing who things are shared with, plus the agent-side notes on Shared with and Share… (the sharing-command shape) — new-shape

### Notes

the user endorsed the extra guide content: it was found while checking the code, and she approved the exact wording with it in. The box-maintainer role file gained pointers to the sharing guide and its approval rule, the role-file pointer the handoff anticipated. Small extra behaviour, on shared machines only: if the guide file is missing, the agent is told to tell the user, and if it is too big for its space, the agent is told to read it instead.
