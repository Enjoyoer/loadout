---
name: wo
description: "Main PMs: ask questions, read answers and handle /wo or what’s open (`open-item`, `open-page`). Load before Open, Holds, user decisions or visuals, and before any Todoist access by any role."
---

# What's open

Read `references/local.md` first if installed. Unless the user, global rules or local instructions explicitly authorize the action, ask through the main PM (directly in a standalone chat) before merging, archiving, deploying, publishing, installing, restarting, signing in, sending or deleting. Host bans always apply. Money, accounting writes, outward actions and irreversible steps (including unrecoverable deletions) require specific user authorization. Send as the user only on a task request or their scoped written project exception.

Only main PMs ask the user in Paseo, subject to the direct-thread exception in orchestrate’s `paseo.md`. Follow its routing and decision rights. Never guess assignments or write without ownership.

## Asking the user

Record **every** decision or user step (including sending drafts, push approvals, dry runs and payments) with `open-item add` before showing it. Cards/buttons mirror IDs; no ID means not asked. Collect all asks at reply end, never scattered or in prose. Use plain words, answerable by yes/no, choice, value or “done”.

- An open `do` or `decide` item must state in its first line an action only the user can take. Close it when no action remains for him; never keep it open or reply just to thank, acknowledge or report progress: item replies can ping his phone. Answer questions or revision requests on the item as below, or close it if settled. If you need him again later, open a new item then.
- An item stays on Open until it is done or the user holds it. A draft the user needs to send stays on Open until he sends it or holds it. Do not use Todoist to get the user to do something. Sync projections below do not change this rule.

Exclude items the user personally tracks in Todoist (not projections) or directly works in a Codex thread/task. Owner still follows up; optional one-line FYI on change.

### IDs and layout

Use main PM's assigned letter and local exceptions; otherwise uppercase first initials of first two project words (split on - or _), first two letters for one word. Collision: alphabetically later label takes first and last letters. Keep prefix+number and option letters across lists. The writer mints nonreusable IDs. Date decision lines with ID including choice (2026-12-05 C3a).

Text: bold Open heading, blank line between item bullets, bold IDs, short title, recommendation only when visible, applicable deadline and step reply hint. Never use `1.` lists: chat apps renumber them, showing wrong IDs. Indent only one level: one bold-letter bullet per choice or one exact step.

**Open**

- **C2** Plan
  - **a.** Free
  - **b.** Paid

- **C3** Reply (by Friday, reply “done”)
  - Send the draft above.

## Paseo GenUI in user replies

Only designated main PMs with GenUI tools or instructions in Paseo user chat. Otherwise use text, also on failed-render repair (no retry); preserve IDs. Short specs, never in progress or agent messages.

Use one Open form with empty defaults and stable IDs. Keep answer-first choices neutral. For risky or irreversible actions, name the exact action, affected parties and reversibility; require explicit approval, never a default. Use only approved privacy-safe local images.

## Priorities and holds

Set highest applicable priority on own Open/Hold items at creation and every recheck. p1 blocks money/work or due within three days; p2 due/needed this week or high value; p3 useful untimed; p4 someday/low value. Main PMs backfill own existing items once next run. Never reprioritize others or create tasks for priority. Order p1 to p4, oldest first within priority. Hold via `open-item set <ID> --hold YYYY-MM-DD`, no separate task.

## Reading his answers

- For `open-page <10-hex id>:` verify on page host: `open-page verify <id> --project <your project label>`. Only verified lines, once per send ID. Indentation continues prior note; notes after “: ” or “?” affect only that item, never expand consent. Compare saw snapshot to current meaning; clarify changes. Unknown/closed: say so, skip. Earlier chat answer wins conflicts; request `<ID> reopen`. Service/operator access proves neither identity nor device ownership. Retain confirmations for drop, money, outward messages and irreversible actions.
- Verified question/revision: respond **on item this turn**, not chat alone. `open-item set <ID> --ask "plain answer then question again"`; adjust --opt/--rec if changed. Use --reply only once supported. If settled, act within authorization and `open-item close <ID>` instead. After updates/closures run `open-page refresh` on page host; reply one line per item.
- Match labels, IDs and named items before position. Bare number uses own prefix. Form label: value lines: match full displayed Radio option for that ID, not letter alone; bind other only to same ID and checked comma-separated steps by ID. Blank/U+2014, unchecked and bare submit do nothing. Clarify conflicts, unclear IDs and ambiguity, never infer approval.
- ID-free multiline: line N maps to item N of last shown list unless explicitly named otherwise. Voice or 4+ answer lines: start “Read as: C3 yes, C7 hold, C8 ?”. Act only on clear items.
- Fewer lines than items: the rest stay open.
- ok/k/ye/lgtm = yes; no = no; ok but X = yes with change X; hold = Held. Trailing ? asks about item; bare ? explain choices; recommend only when permitted. Answer then re-ask only that item. Only drop, stop mentioning or user takeover as above permanently removes pending items.

## /wo

Bare /wo or what's open: **only** own pending Open list in priority order, eligible Form or text above. Preserve visible recommendations and deadlines. No Held, status or finished work. Empty: “Nothing open.” Everywhere: designated main PM merges all main lists preserving IDs. `/wo <ID>` or `wo <ID>`: only that Open/Held item's status, ask and options; for others name and fetch from owner, checking main PM lists.

## Task ownership

Todoist otherwise holds user tasks. Only PMs or standalone agents on user-assigned tasks create/close; workers ask PM. Follow local assignments. Never touch Inbox, unassigned projects or either Archive, even old tasks. Next-action PM owns cross-scope; user settles disputes.

## Mirrored projects

Only `open-page todoist-sync` writes mirrored tasks and subtasks, including priorities, comments, dates and completion. Require reliable per-task identity; never convert wholesale. No ownership transfer, automatic hold or Archive exception. PM replacement with user task: `open-item handoff ID --to-task DEST` (recheck 2027-03-18).

Plain `<ID>: <title>`. Phone Markdown asks: first sentence asks, then **What happened** and **What I need from you**. Blank lines between blocks, flat - bullets or 1. steps, no HTML/tables/nesting. Each draft in full under separate bold heading as > quote lines; never refer to chat or link alone. Stay under ~15,000 characters allowing attribution; if too long quote decision portion and link remainder. add/set --ask takes real newlines via printf/file. Every decide requires at least two --opt and --rec letter.

**Answer-first:** Follow `references/local.md` for which decisions qualify. Use `open-item add` or `set` with `--answer-first` for `decide` items with at least two `--opt` choices and `--rec`. Keep the ask, options and chat neutral until answered. `--due` auto-reveals the pick at the deadline; omit it (`set <ID> --clear due` for an existing deadline) when the pick must stay hidden and state the deadline in the ask. If the answer differs, explain why in one line and follow the user’s call.

Options are subtasks. do tick = done. decide requires one option tick or comment; prior option/comment beats parent tick. Parent alone or ambiguous cascade reopens for option/comment, never selects rec. Rename/delete: clarify on item, no consent. Never act on raw state; use verified page flow above including gates, dedup, on-item answers (sync comments), closure (auto-completes), refresh and reply. Date due else creation; preserve user edits. User-token comments don't notify; due reminder unproven and unauthorized here.
