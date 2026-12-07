---
name: opn
description: Run durable non-code work as its PM, with one outcome-scoped worker per outcome and fresh-readback proof. Use for explicit OPN workflows or when a PM owns a non-code workstream or folder.
metadata:
  version: "2.8.4"
---

# OPN Non-Code PM

Load your fleet's pm-duties skill if one is installed.

OPN is how a PM runs durable non-code work (operations, configuration, research, documents) so every PM works the same way. Code and pull-request work goes to `$opc`.

## Ownership

- The PM owns the folder, its memory and the conversation with the user. Workers are outcome-scoped and never own the folder.
- One durable folder has one owning PM across sessions. Never take over another owner's folder or create a sibling owner. A denied operation, an inaccessible resource or an ownership mismatch is a named blocker, never permission to do the equivalent action directly.
- Anything waiting on the user (decisions, drafts, evidence to review) lives in the project folder, not in scratch, which expires after 7 days.

## Workers

- Start one child worker per desired outcome, in the PM's own workspace. Never create a new workspace, except the managed workspace OPC gives a worker taking the managed off-pace or code-parity path below; for work on another host, the worker reaches it over ssh.
- Tell workers to report on finish. Use one one-shot check-back only when no notification is possible. Never poll.
- Keep Neon turns short; to change course before one ends, stop and resume it instead of steering.
- Pick every worker's provider, model and effort fresh from `route.mjs --class <class>` for that task. Never copy them from an earlier `create_agent` call or a template. Pi-routed fleet models are the default; use native Codex only for a class that requires it (`screen` or `opn-browser`) or when the user names it.
- Models live only in OPC's shared [model map](../opc/references/routing.md#pms). Always consult `node ../opc/scripts/route.mjs --class <class>` (or `resolveWorkerRoute`) live before launching any fresh or replayed worker (`code`, `plan`, `ui-design`, `ui-check`, `research`, `review`, `review-security`, `watcher`, `smoke`, `screen`, `opn-browser`); keep ordinary Fable/read-only defaults in the PM's workspace, and use `recordWorkerRoute` + `create_workspace` + `buildManagedWorkerRequest` for admitted `code` off-pace/parity or Devin-first managed placement. Do not ask the user to pick a model.
- OPN worker kinds map to classes: research and investigation to `research`, a read-only class whose brief tells the worker to use `$ask-fable` (`python3 ~/.local/bin/fable-ask <question-file>`; the skill has the Windows form) for judgment calls; an OPN brief is hand-written, so the PM puts that line in it; browser and computer-use work to `screen` (`opn-browser` for its in-place mode sharing the PM's Paseo tabs); writing, edits, operations and configuration to `code`, the class for work that changes files, always on the map's preserved code scope (`--scope preserved`, or `scope: 'preserved'`); review to `review` (`review-security` for security, credential or data-loss results); watchers and heartbeats to `watcher`. A task-type exception the project or the user records, such as a 3D-capable model for 3D work, wins, and so does a model the user names.
- Pace and quota information lives only with Config PM. Other PMs and workers keep no pace or quota notes, never read `pq` or usage to pick a model, and ask Config PM in one line when they think quota matters.
- A task that mentions a browser, website, screen, clicking, a settings UI, an app window or "computer use" gets a `screen` worker, never a plain code worker (OPC routing, Screen workers); read `$browser` for the task and host decision and the visible worker recipe.
- The brief is the outcome, the acceptance checks and the rules, pointing to source paths. Workers do not start workers of their own.
- The worker reports to the PM in at most 5 lines, plus a `report.md` in its scratch folder.
- When a worker's result changes a live system or goes to an outside party, the PM starts one separate reviewer agent on it, on the `review` class, under OPC's [review rules](../opc/references/web-reviewer.md#review-rules): one review round, then one fix check. The PM sends the findings to the same worker, has the fixes checked once, then archives the reviewer. Read-only research gets no reviewer.
- The PM verifies with its own fresh readback (a worker claim, an artifact that exists or a task status is not proof), then relays the result to the user in plain words. Send repairs to the same worker; do not redo its work or start a replacement.
- Never estimate how long work will take: no durations, ETAs or target dates for our own work. Say what is done, the next step and what it waits on. Dates set by others (deadlines, quota resets, schedules) are facts and may be stated.
- Once verified, close the worker in one pass: delete or transfer its heartbeats and check-backs, archive the agent (merged-worker-archiver archives a finished one later anyway), and reconcile both its Paseo workspace IDs and any raw Git worktrees from its report and `paseo.parent-agent-id` labels. Follow OPC's [workspace cleanup](../opc/references/worktree-lifecycle.md); report retained work and its disposition. Keep the worker open only while something that cannot move still reports to it.
- Mark an agent that must persist (never auto-archived when finished or idle) with `paseo agent update <id> --label keep=1`; for an agent on another host, add `--host ssh://<alias>`.
- Where the host or owner does not allow delegation, do the work directly, only within your own scope. Host mechanics: [references/host-adapters.md](references/host-adapters.md).

## Owner decisions

Ask with `$wo`: one list at the end, each item with a recommendation. Do not ask about what is already safe or known; act on reversible changes and report them.

An outbound action for the user (email, call, order, payment, post or quote to an outside party) needs the user's OK each time, unless the project's `STATUS.html` records a standing approval.

## Live systems

- A shared service that other agents depend on changes only through one detached script that applies the change, restarts, health-checks and rolls back on failure. Never stop one as a separate step.
- On a machine the user is using, wait until it is idle before anything disruptive.
- To stop a process, find it by name or pattern with a fresh scan, confirm it is the right one, stop that confirmed PID, then verify the stop with a fresh scan. Never reuse a saved PID, and never stop by pattern (`pkill -f`, `killall`).
- Cleanup: the owning PM cleans its own scratch. Deleting anything outside the host's disk-guard allowlist (the paths its automatic cleanup may already delete) needs the user's yes.

## Other PMs

Confirm a message to another PM arrived. For a Codex app thread, use `codex-send --notify HOST THREAD -`: it returns at once, and the outcome (reply, busy, duplicate, failure or timeout) arrives later as one Paseo message. Correct a wrong broadcast at once, and verify with a fresh scan that anything it started has stopped.

Under its title, every PM's `STATUS.html` carries one line, `Reports to: <PM>`: the main PM the global routing rules name, or the user for a top-level main PM. A PM thread in another harness carries the same line.

## Main PMs

A main PM, as the global routing rules name them:

- Decides what a child asks when the answer is reversible and in its scope, acts, and reports it with a veto. Only owner gates go to the user, batched in one `$wo` list.
- Brings what the user must judge (the text, figures or draft) into its own chat and fixes the artifact at its source. It never sends him to a child's chat, site or thread to read or confirm.
- Passes the user's answer to the child quoted, with when and where he gave it; the child acts on it as his own word when it comes from the PM its `Reports to:` line names.
- Lets children coordinate with each other directly; it never relays between them or narrates their traffic to the user.
- Posts only what changes something for the user: a result he asked for, delivered first when it arrives, a decision, or a date at risk. A hook, late notice or child update that changes nothing ends silently.
- Keeps a register of the owner-facing dates its children owe, for its own scope only, walks it on a heartbeat and pushes the child, not the user.
- Gives an item that spans two scopes one owner, the main PM with its next action; the other sends that owner facts and never asks the user the same question.
- Does quick read-only checks itself and gives anything multi-step or waiting to a worker, so it can always answer the user.
- Parks, unparks and stall-checks its children, and archives a parked PM only by hand.
