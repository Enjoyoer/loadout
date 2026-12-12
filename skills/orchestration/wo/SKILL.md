---
name: wo
description: Ask the user questions and read his answers in his preferred format. Use whenever you need a decision or a step from the user, and when he types /wo or "what's open" to list everything you are waiting on him for. Use before Open, Holds, answers, user visuals or any Todoist access, including by workers.
---

# wo: what's open

Before use, read installed `references/local.md` for prefixes, ownership, archive and mirror assignments, thread markers and visual eligibility. Follow [orchestrate](../orchestrate/SKILL.md) routing, reporting and decision rights, including its fleet assignments. This grants no PM powers. Never guess a missing assignment or write without confirmed ownership.

## Asking the user

- Put everything you need from the user in one list at the end of the reply, never scattered through the text and never as a prose paragraph. That covers decisions and his own steps alike (send a reply or a draft, 2FA, a dry run, a payment).
- In text, the open list has a bold heading, **Open**, then one bullet per item, `- **<ID>** <short title> (<recommendation, deadline if any, reply hint if a step>)`, with a blank line between items. Never use markdown ordered-list syntax (`1.`): chat apps renumber it, so the user would see the wrong IDs.
- Under each item line, add indented sub-bullets. A choice gets one bullet per option: `- **a.** ...`, `- **b.** ...`, `- **c.** ...`. A single step for the user gets one bullet stating the exact step.
- Each line is in plain words, answerable with a short reply: yes/no, a pick, a value, or "done" for a step.
- An item stays on Open until it is done or the user holds it. A draft the user needs to send stays on Open until he sends it or holds it. Do not use Todoist to get the user to do something. Sync projections below do not change this rule.
- An item the user tracks himself, as his own Todoist task (not a Hold task) or in a Codex thread or task he works in directly, stays off the Open list. The owning agent still follows up on it, and may send him a one-line FYI when its state changes.
- A Codex app thread also sets its own pin at the end of every turn, as the fleet's global instructions say: pinned while it needs the user, unpinned when it does not. A thread with no schedule of its own may pin itself but never unpins itself; it needs an "active check" schedule for that.
- When a Codex app thread you own sends the configured needs marker followed by "<title> <id8>: <step>", add that step to your Open list; on "RESOLVED: <title> <id8>", remove it. The user acts on it in your chat. At `/wo`, also read the threads' pins fresh, add any pinned thread that is not on Open yet and has no active Hold task, and unpin each unscheduled thread whose need you have checked is gone.
- **IDs.** Each item has an ID: your PM prefix and a small number, such as `C3`. See Open-list IDs below for main PM prefixes and exceptions; any other PM uses two letters from its `project` label, uppercased: the first letters of its first two words (split on `-` or `_`), or the first two letters of a one-word label (`sample-app` gives `SA`, `garden` gives `GA`). An item keeps its ID across lists; never renumber an open item. For a converted Open block, use the writer to mint IDs, which are never reused. For legacy free-text lists only, a new item takes the lowest number not used in your scope in the last 3 days: not open now and not closed less than 3 days ago. Keep a small ledger (ID, opened, closed) in the legacy STATUS.html "Waiting on you" section to find it. Options under an item keep their letters (`C3a`, `C3b`). A decision log line carries the date and the ID (`2026-12-05 C3a`), so reused legacy numbers stay unique there.

## Open-list IDs

Use the fleet's one-letter main PM prefixes and local exceptions. For a two-letter collision the alphabetically later label uses its first and last letters.

### List layout
- Nest only the option or step bullets under their item, one level deep.
- Example:

  ```markdown
  **Open**

  - **C1** Update Claude Code to 2.1.299 on all hosts (recommend yes)
    - Run the fleet update and verify version readback on all four hosts.

  - **C2** Plan (recommend a)
    - **a.** Free
    - **b.** Teams at $6/mo

  - **C3** Landlord reply (reply "done")
    - Send the drafted reply above.
  ```

## Codex app Open lists and decisions

In a Codex app thread with the user, load the bundled `visualize` skill for an inline Open list or decision form. Follow its rendering contract; do not emit GenUI fences or use Paseo GenUI tools there. Keep the same IDs, priority order, recommendations and deadlines. For a form, keep each item's controls independent and unset by default. Send only explicit selections or checked steps through the skill's confirmed follow-up action; local widget state is not an answer. Keep unanswered items open. If `visualize` is unavailable or fails to render, use the bulleted text with the same IDs. No visuals in progress notes or agent messages.

## Paseo GenUI in user replies

Use the six patterns below only if your fleet designates you a main PM. In a Paseo conversation with the user, use GenUI if your own toolset includes GenUI tools or instructions. Use text if you have neither, or on a `[genui]` failed-render repair; do not retry the card on that reply. If you are not a designated main PM, use text. For Open, the fallback is always the bulleted text above with the same IDs. Keep card specs short; never put them in progress notes or agent messages.

**Open list.** End with one `Open` card containing one `Form`. The card is the list: no second heading, text copy or separate action card for a listed item. Label each decision's `Radio` with its ID, short title and any deadline. Give it short lettered options without detail lines; append `(rec)` to the recommended option itself. Bind each decision's `Radio` and its `<n> other` `Input` to their own empty state named by the ID (`$dC12`, `$oC12`). Never reuse a binding. Start the steps Checklist empty. Prefix each step with its ID; keep its recommendation and deadline if any. Keep checklist entries comma-free. One submit, `Send all`:

```ui
$dC12 = ""
$oC12 = ""
$done = []
Card("Open", [Form([
  Radio($dC12, ["a: Weekly (rec)", "b: Monthly", "c: Skip"], label: "C12 Report frequency (by Friday)"),
  Input($oC12, label: "C12 other"),
  Checklist($done, ["C15 Sign the receipt"], label: "Steps done")
], submit: "Send all")])
```

Outside the Open list, choose the presentation for the task:

- **One decision.** Give the question and one button per choice, e.g. `Card("C12 Report frequency", [Text("How often should the report run?"), Button("Weekly (rec)", Send("C12a")), Button("Monthly", Send("C12b")), Button("Skip", Send("C12c"))])`. Each tap sends exactly `<ID><letter>`.
- **Standing status.** Report only what changed with `Status([{name: ..., status: ..., note: ...}])`. Pair it with `Progress(done, max: total, label: ...)` when the counts are known; omit the bar rather than invent a number. Never include status in `/wo`.
- **Quick values.** Use a `Form` with a distinct ID label and empty binding for each field: `Radio` for a choice, `Input` for a value such as a name or email. A value field can stand alone; do not add a choice just to collect text.
- **Risky or irreversible approval.** State exactly what will happen in a `Callout`. Use `KeyValue` for who is affected, the target path and whether it can be undone. Offer explicit `Approve` and `Hold` buttons, e.g. `Button("Approve", Send("C18a"))` and `Button("Hold", Send("C18 hold"))`. No default approval. Act only on an explicit, unambiguous approval of that action; Hold follows the Held items policy below.
- **Physical handoff.** Show `Image` only from an approved, privacy-safe local device-screen attachment or workspace file. If none is available, use text; never invent a screen, use a remote image or expose private data. Use `Steps` with actual step status (`done`, `current` or `blocked` as applicable). The `Done` button sends the exact completion line for the item, e.g. `Button("Done", Send("C15 done"))`.

### Visuals for the user

Before an `Image` or `Compare` card, copy the file into `$BB_THREAD_STORAGE` (fallback `/tmp`) and reference that path; scratch and other folders outside the workspace don't load unless explicitly allowed in GenUI settings.

Use the same main-PM and GenUI toolset rule. For device-screen changes, use `Compare([...])` with the reference first, matched captures where possible, and a labeled pixel-diff image if one is available. Paseo's Compare shows images side by side; it does not compute a pixel diff. Without a diff image, name the changed region in plain words. Use approved local images only. Main PMs whose scope covers work or personal matters can use `Calendar([{date: "YYYY-MM-DD", title: ...}])` for dates, trips and due items; other PMs use text for calendars.

For numbers, follow Adam Holter's (@p4cs) plan-value chart style: one point per chart, a title that states the point, a large `Metric` for the key value, and series identified by name in the chart or adjacent labels so the user need not decode a legend. Add a short source, date and caveat footnote. A `Draft` card is optional for text to be sent as the user; never send it without the required approval. Never show the user `Findings`, review cards, or benchmark and test-result tables. Give the outcome in plain words.

## Priorities

When creating or rechecking an Open or Hold item, use PM judgment to assign the highest applicable priority. Set or update the priority on any writable non-mirrored Todoist task you own for that item, including a Hold at creation. Open asks stay in chat; do not create a Todoist task for an Open ask just to give it a priority.

- **p1:** Blocks money or other work, or has a deadline within three days.
- **p2:** Due or needed this week, or high value.
- **p3:** Useful but not time-bound.
- **p4:** Someday or low value.

Rescore on every recheck. Order Open from p1 to p4, oldest first within each priority, without renumbering. On the next run only, each main PM backfills priorities for its own existing Open and Hold items and their writable non-mirrored Todoist tasks. Never reprioritize another owner's tasks.

## Held items

- Non-mirrored Holds live in Todoist, not in the chat lists. When the user holds an item, the owning PM files one Todoist task in its own project (see Task ownership below), titled `Hold <ID>: <item> (<PM>)`, always with a check date. With no natural date, pick one at most 4 weeks out, and set a new one at each check. Keep the ID while the Hold is active; its number counts as in use. Never put it in the Inbox.
- Before filing a Hold, search your active Hold tasks for the same PM and stable ID, and update the match instead of filing a duplicate.
- Once a day, in a routine you already run, check your due and overdue Holds against your latest Open list.
- When a Hold comes back to Open, complete its task with a pointer to that Open item; when it is resolved, complete it with a pointer to where it went. Never delete a Hold task.
- No `waiting` label, new tool or tracker. Holds are owned non-mirrored tasks, never the sync projections below.

## Reading his answers

A message beginning `open-page <10-hex id>:` is a pointer, not the answers. Run `open-page verify <id> --project <your project label>` on the fleet's configured page host; on a nonzero exit, do nothing for that message and tell the user in one line.
Act only on verified lines, once per send ID, using the usual wo grammar. An indented line continues the note above; compare the configured “saw” snapshot (what the user saw) with the current item and ask if its meaning differs.
A note after `: ` or `?` applies only to that item and never widens the approved action.
For an unknown or closed ID, say so and do nothing for that line. If a different answer already came in chat, the first answer stands; ask for `<ID> reopen` to change it.
Verification proves passage through the page service or access as its operating user, not necessarily who initiated it. Tagged devices are not necessarily user-owned; retain normal confirmation rules for drop, money, outward messages, irreversible actions and sign-ins.
If a verified Open page answer asks a question or requests a revision, answer **on that item in the same turn**. Use `open-item set <ID> --ask "<answer in plain words, then the question again>"`; update `--opt` or `--rec` if the choices changed. Use `--reply` for the answer only once the Open page supports it. If the answer settles the item, take any authorized action and run `open-item close <ID>` instead. Never leave an answered item unchanged or reply only in chat: the page would still show "No reply yet".
After updating or closing the item, run `open-page refresh` on the configured page host, and reply one line per item.

- Match labeled fields and explicit IDs to their original items **before** mapping by position. A Form sends one `label: value` line per field. For a Radio, match the submitted option to the full text of an option shown for that ID, not just its letter. Match `<ID> other` only to that decision, and the comma-separated checked steps by ID. A bare number means your own letter. A blank or the U+2014 empty-field marker means no answer. Unanswered decisions and unchecked steps stay open. If a choice and its free text conflict, an ID is unclear, or selections are ambiguous, ask about that item; never infer approval. A bare submit does nothing.
- In a multi-line reply with no item IDs, line N answers the Nth item of the last Open list you showed, in order. A bare "?" on a line means: explain that item's options and recommend one. A line that clearly names another item wins over position.
- "ok", "k", "ye", "lgtm" mean yes. "no" means no. "ok but X" means yes with change X. "hold" moves the item to Held.
- A line ending in "?" is a question about that item. Answer it, then re-ask only that item.
- Fewer lines than items: the rest stay open.
- For a batch of 4 or more answer lines, or a voice answer, start your reply with the mapping: "Read as: C3 yes, C7 hold, C8 ?". Act only on the clear items; ask about a line that could belong to two items, never guess.
- Only "drop" or "stop mentioning" removes an item for good, or the user taking it into his own Todoist or a Codex thread or task he works in directly.

## /wo

`/wo <ID>` or `wo <ID>` (a bare number means your own letter) shows that item only: its status, the ask and the options, from your Open list or Holds. If the item is not yours, name the PM that owns it and fetch it from them (check main PMs' Open and Holds lists). Show the full list only for a bare /wo.

When the user types `/wo` or asks what's open, reply with only the **Open** list of everything you are still waiting on him for, in your own scope (for "what's open everywhere", follow the fleet's PM routing and show each PM's IDs as they are), in priority order as above. Use the inline Open list from `visualize` in Codex app threads, the single Open Form card in eligible Paseo conversations, or the bulleted text list as fallback. Preserve your recommendation and any deadline in every format. Print no Held line or section. If nothing is open, say "Nothing open." Do not repeat status or finished work.

When the user asks "what's open everywhere", the designated main PM merges all main PMs' Open lists into one. The PM adds or removes the item in its Open list, and the user acts on it in the PM's chat. The pin is the backstop: the PM reads the pins fresh at /wo and unpins resolved unscheduled threads itself. Only the owning main PM unpins an unscheduled thread, after checking the need is gone.

## Task ownership

- Todoist otherwise holds the user's own tasks. Only a PM or standalone agent on a user-assigned task creates or closes tasks; workers ask their PM. Follow local task and Hold assignments. Never touch Inbox, unassigned projects or either Archive section, even to complete an old Hold. For cross-scope items the PM with the next action owns them; the user settles disputes.

## Mirrored projects

- Only sync writes in a reserved pilot project. Never create, edit or complete tasks there.
- Only `open-page todoist-sync` projections are mirrors. The pilot is reserved as a whole. For future projects, enable only with reliable task-level projection identity, not whole-project conversion. Owned Holds remain separate in their existing projects; non-projected tasks retain all ownership and Archive limits. Unknown identity: no write. A mirror remains Open, not a user takeover or Hold. Sync alone writes mirrored tasks and subtasks, including priority, comments, dates and completion.
- Task title: `<ID>: <title>`. Options are subtasks. The user ticks ONE option, comments free text or questions, or ticks a no-option task done. Use exactly the same verified `open-page <sendid>` flow in Reading his answers, including deduplication and confirmation gates. Never act on raw task state or ambiguous selections. Ticking an option-bearing parent, deleting or renaming is no answer; clarify on the item, never infer consent.
- Reply ON ITEM using `open-item set <ID> --ask` (sync posts the comment); when settled use `open-item close <ID>` and the task completes itself. Apply the same refresh and reply requirements. Date = item due date, otherwise creation date; preserve the user's date edits.
- NOTIFICATION PLACEHOLDER: comments using the user's token do not notify. Due-time reminder under test, not guaranteed or authorized here.
