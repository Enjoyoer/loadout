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

PMs delegate the work above and keep only the small work OPC and OPN permit. A PM's model never passes to its workers. An owner-named or burn route ends with its task. The scout is a fixed role; the web reviewer is a separate fixed role only for owner-enabled browser review. The default review is read-only on the exact PR head, with the [Simplifier remit](simplifier-review.md "runtime").

## Local-only repositories

A repository with no `origin` remote (local-only by design) gets a task with `remote: null` from `createTask`; it supports only `delivery: 'local'` (the default). Adding or removing `origin` later is drift: create a fresh task.

## UI work

1. Create a UI task with `createTask({..., ui: true})` and pass `ui: true` to `selectTopology`. UI tasks run no scouts and no web reviewer. Its lanes take only `ui-design` (default) or `ui-check`.
2. `ui-design` takes current screenshots and code, makes no repository edits or PR, and returns a short spec and a static mockup at a scratch path the PM names. Run at most one per task; a second needs the owner's OK.
3. The build runs in a separate normal `code` task, always with `--scope preserved`. It implements the spec and mockup exactly, plus the logic, and opens the PR with [before and after screenshots](pr-evidence.md "branch:evidence").
4. `ui-check` is optional and runs once. The code lane applies its fix list.

Copy-only changes with no layout change are `code` only.

## Research

A `research` lane is read-only. Its brief tells the Worker to return findings with sources and to ask Fable through `$ask-fable` (`python3 ~/.local/bin/fable-ask <question-file>`) for a judgment call. Research lanes recorded before the split carry `kind: plan`; replay them with no route flags or `--class plan`.


## Launch and recovery

Choose the review class from the diff. A UI or game input guard is `review` unless a changed line touches one of the six security boundaries. OPC enforces this for fresh security lanes: pass repeatable `--security FILE:LINE:BOUNDARY` (API: `security: [{file, line, boundary}]`). Use exactly `auth`, `credentials`, `permissions-sandbox`, `network-exposure`, `backup`, or `deletion-archive`. For a task, pass `--head SHA` (API: `head`), the full candidate commit ID. OPC checks added or modified lines in `base_sha..SHA` in the task repository's shared object store, regardless of which worktree produced the candidate. Class-only readback checks shape only. Recorded lanes replay unchanged. For a terminal Pi review provider stop the PM, never the Worker, may request one recorded other-family lane on the same head; use the [routing procedure](routing.md#terminal-pi-review-fallback "branch:routing").

Aliases: code-bounded, test-fix, automation and mechanical are code; review-critical and review-general are review; security is review-security; browser, computer-use and cuse are screen; ui is ui-design. Unknown classes go to the owner. Before a Fable launch, count running Fable agents across the fleet; at most five, including PMs and plan lanes.

Never skip the Worker builder with a raw create_agent. Outside the builder, set the label with labels:{"opc.service-tier":"fast"} on create_agent or update_agent, or with paseo agent update <id> --label opc.service-tier=fast. Verify it with get_agent_status or the Fast pill before reporting; the Pi router sends Fast on every Luna turn regardless of label. The browser brief keeps the owner’s input safe because an agent click in the shared app can move focus into the page.

Named unstuck PM and OPN code fallback applies only from Opus High, never from the ordinary code default. Missing Opus High in the catalog is visible at resolve. A confirmed Opus launch failure or quota stop is also an approved trigger, but neither worker route records nor the bundle binds such an outcome to this named start. The PM reconciles the actual launch; do not select a fallback from a caller assertion, an uncertain launch or a missing catalog. Ordinary OPC code stops and reports; it never takes this fallback.

Never copy switch values, retry_at, raw error text, quota or reset figures, payment-project identifiers or account labels into reasons, briefs, records, logs, remote hosts or the repository. Never access credentials or CPA. For manual Cursor and retry conduct see [recovery](recovery.md "branch:recovery").

## Route inputs

The shared route inputs come from one bundle Config's publisher writes atomically, with the same bytes, to every host: `~/.config/opc/route-inputs.json` (Windows `%USERPROFILE%\.config\opc\route-inputs.json`), read only through `scripts/route-inputs.mjs`. It holds the forcing switch and exclusion lists (`routing`), the Devin decision (`devin`), the agy quota flags (`agy_quota.held`), the target-bound holds (`agy_holds`), the daemon whose holds skip the `main-pm` agy steps (`main_pm_hold_target`), and the remote target registry (`remote_targets`). The file must be safe: on POSIX a regular non-symlink file owned by the user, mode `0600`, in a user-owned directory with no group or other write, at most 1 MiB; on Windows no reparse point on the file or its directories and, read back through system PowerShell (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` by absolute path) `Get-Acl` by SID, owner and every allow rule only the user, SYSTEM or Administrators, with the directory's rules protected. It is fresh only from `published_at` up to `expires_at` (a window over 0 and at most 600 seconds), and each section keeps its own freshness. A missing, unsafe, stale or wholly malformed bundle (bad JSON, a repeated key, an unknown or missing top-level key) is missing: soft policy takes its class defaults, and an off-pace route that needs holds or a target refuses. A malformed section is unknown for its rule only. Selection never reads the raw producer files (`routing.json`, `devin-ready.json`, `agy-quota.json`, `agy-model-holds.json`, `neon-remote-targets.json`) or a fresher local copy; the raw readers (`readOwnerJson`, `evaluateAgyQuotaProjection`, `readModelHolds`, `readRemoteTargets`, `localServerId`) stay for the publisher.

Schema 2 adds `weekly_stop`. Schema 3 retains those exact keys and requires `codex_override`: null or an object containing exactly `start`, `end`, `as_of` (RFC 3339 UTC), and `source` (`x-reset-push` or `manual`). Start must precede end, and `as_of` cannot be later than publication. A malformed override disables only that section. The publisher handles manual overrides and reset detection. The bundle carries no Codex five-hour signal. Five-hour exhaustion is a normal run failure, not an automatic fallback. Consumers apply the window from start inclusive to end exclusive, only while the bundle is fresh. An active Codex weekly stop takes precedence. Schema 1 and 2 never enable the override.

The optional `agy_quota.available` map is not authorization. The central projection is not a per-host account check. Published holds can deny a PM profile but never prove target availability.

Schema 3 optionally carries `quotaBalance: {preferred, asOf}` inside `routing.antigravityFallback.state`. Only Config decides the preference, from Codex's lead over its pace and Claude's room on an account, and the projection names the preferred family or null. Its timestamp must equal the enclosing `as_of` in UTC millisecond ISO format, no later than publication. The preference lasts only within the source window (at most ten minutes) and the bundle window (at most five minutes). A malformed projection disables only the preference, not pace or exclusions. Config may emit `quotaBalance` only for `on-pace` or a soft `off-pace-gap`; it must omit the field for exhaustion, stale last-known caps, and all other forced states. Keep projection off until all readers accept it.

Only an unpinned, unnamed ordinary PM, a task-free primary general review, a fresh ordinary code lane or a fresh research lane (task-bound included) can change rows. An on-pace `codex` preference selects served Sol high for review, and served Sol medium for the PM only when Terra is not served. A `claude` preference (owner 2026-12-11) moves a fresh default PM from Terra to served Opus medium (PM-QUOTA-OPUS), ordinary code from Terra to exact served Opus medium (CODE-QUOTA-OPUS, managed-only) and research from Terra to exact served Opus high (RESEARCH-QUOTA, the RESEARCH-STOP output); clearing it returns all three to Terra high. A weekly stop, an active Codex override, or an unserved Claude row disables the preference; the spawn recheck refuses a research or ordinary code launch whose row changed. A preference does not change a recorded lane or a running agent.

The following inputs stay local on every host: the code parity counters in `code-alternation.json` (never synced, keyed by the verified launcher, under the existing lock; a new launcher starts at zero everywhere), and the local daemon's identity from `paseo daemon status` (only `localDaemon: running` with `connectedDaemon: reachable`; 0.18.1's `auth_failed` is no daemon), which binds a local target. Every Paseo command and SDK comes from the installed CLI by absolute path, never a relative or checkout `PATH` entry: on POSIX the first `paseo` in an absolute `PATH` directory outside the working checkout, whose SDK is used only when it resolves to an exact `@getpaseo/cli` 0.18.1, 0.19.2, 0.19.3, 0.20.1, 0.20.2 or 0.20.3 package; on Windows the deployed `%LOCALAPPDATA%\paseo-<version>\release` package (0.20.3 first) run with Node. Target delivery is separate from policy: a local target is this host's own platform and authenticated daemon, a remote one an armed registry entry with a fresh authenticated attestation, and a recorded `pace-backup` or `cursor-overflow` lane relaunches only on its receipt's target, refusing the same way on every host; a legacy receipt with no target is refused. A route decision, a record and a launch each read one validated bundle snapshot, and the launch recheck reads one more: a fresh non-ordinary route is refused as stale when the effective policy (normalized lists, never the publication times) or the local daemon changes before launch. A local Worker launches only into the workspace `readLocalManagedWorkspace` read for its own lane's managed worktree and branch on the authenticated local daemon; an ordinary code lane records only while that daemon is authenticated and is managed-only, never an in-place request. A remote launch attestation must name the managed workspace's id and path and the recorded branch with its exact generated worktree slug. A decision 359 agy turn whose placement cannot be verified (no admissible target, a local target that is not the authenticated daemon, or unknown holds) refuses instead of becoming the Opus turn, and writes no counter. Exclusion tokens match with Windows and POSIX separators made equal. The owner-only file gate binds each read to the file and the directories it checked (on Windows including each directory's change time, which an ACL edit moves): a file or parent changed between the checks and the end of the read refuses it, and no approval is reused. No new host-dependent reader is added without an owner decision.

Historical per-model holds remain readable. Worker quota writes and opposite-model probes are retired; do not run `record-terminal`.
