# Operating Worker lanes

## Choose a class

| Class | Use for |
|---|---|
| `code` | implementation, bounded edits, CI fixes, automation code, mechanical edits; copy, labels, states, error text and renames in UI work |
| `ui-design` | read-only design spec and static mockup for a new screen, layout change or new component |
| `ui-check` | read-only, one pass: compare after-screenshots to the mockup, return a fix list |
| `plan` | read-only root cause, specs, implementation plans |
| `research` | read-only research and investigation returned as findings with sources; anything that writes, builds or changes a system is `code` |
| `review` | read-only simplifier review of the exact PR head |
| `review-security` | read-only correctness review of a diff touching auth, secrets or credentials, permissions or sandboxing, firewall or network exposure, backups, or deletion and archive paths |
| `screen` | browser and computer use: websites, data entry, browser automation, desktop applications, OS settings and dialogs, remote GUI sessions; `opn-browser` is its in-place mode in the PM's workspace |
| `sites` | hosted Codex Sites interaction ([Sites](codex-sites.md "branch:sites")) |
| `smoke` | smokes, canaries |
| `watcher` | watchers, heartbeats, scheduled jobs |
| `call-coach` | the one call-coach worker, prep through stop ([routing](routing.md#call-coach-worker "branch:routing")) |

PMs delegate the work above and keep only the small work OPC and OPN permit. The default review is read-only on the exact PR head, with the [Simplifier remit](simplifier-review.md "runtime").

## Local-only repositories

A repository with no `origin` remote (local-only by design) gets a task with `remote: null` from `createTask`; it supports only `delivery: 'local'` (the default). Adding or removing `origin` later is drift: create a fresh task.

## UI work

1. Create a UI task with `createTask({..., ui: true})` and pass `ui: true` to `selectTopology`. UI tasks run no scouts and no web reviewer. Its lanes take only `ui-design` (default) or `ui-check`.
2. `ui-design` takes current screenshots and code, makes no repository edits or PR, and returns a short spec and a static mockup at a scratch path the PM names. Run at most one per task; a second needs the owner's OK.
3. The build runs in a separate normal `code` task, always with `--scope preserved`. It implements the spec and mockup exactly, plus the logic, and opens the PR with [before and after screenshots](pr-evidence.md "branch:evidence").
4. `ui-check` is optional and runs once. The code lane applies its fix list.

Copy-only changes with no layout change are `code` only.

## Research

A `research` lane is read-only. Its brief tells the Worker to return findings with sources and to ask the advisor through `$ask-fable` (`python3 ~/.local/bin/fable-ask <question-file>`) for a judgment call. Research lanes recorded before the split carry `kind: plan`; replay them with no route flags or `--class plan`.


## Launch and recovery

Choose the review class from the diff. A UI or game input guard is `review` unless a changed line touches one of the six security boundaries. Record `review-security` evidence with repeatable `--security FILE:LINE:BOUNDARY` (API: `security: [{file, line, boundary}]`). Use exactly `auth`, `credentials`, `permissions-sandbox`, `network-exposure`, `backup`, or `deletion-archive`. Recorded lanes replay unchanged. For a terminal review provider stop the PM, never the Worker, may request one recorded other-family lane on the same head; use the [routing procedure](routing.md#terminal-review-fallback "branch:routing").

Never copy switch values, retry_at, raw error text, quota or reset figures, payment-project identifiers or account labels into reasons, briefs, records, logs, remote hosts or the repository. Never access credentials or CPA. For manual Cursor and retry conduct see [recovery](recovery.md "branch:recovery").
