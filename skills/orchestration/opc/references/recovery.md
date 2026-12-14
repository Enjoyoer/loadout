# Recovery and cancellation

## External squash

For an external squash, verify that the local work is included before closing. Report it separately from helper success.

Inspect the failed component: Worker execution separately from controller/messaging health, page loading separately from authentication. A network or proxy error (`Connection error`, 502 `backend unavailable`) is retried on the same route with a continue follow-up to the same Worker; it never changes model or effort. Rate limits and real launch failures stop the Worker. Only the PM may start one recorded other-family fallback for a managed review after OPC verifies a terminal provider stop on the same candidate head; see [routing](routing.md#terminal-review-fallback "branch:routing"). Retired web reviewer rounds have no fallback. Preserve existing state. A lost message or unknown/still-running launch never authorizes replacement; slow loading alone does not justify restart or another login. Never bypass a human challenge. Scripts enforce; task records and receipts are bookkeeping, not security boundaries.

For managed Workers, call `cancel_agent({agentId})` on the recorded identity and confirm the owned run stopped through Paseo. Retain workspace and commits for integration or explicit abandonment under [cleanup](worktree-lifecycle.md "runtime"). Cancellation alone does not authorize archival.

An interrupted `delivery.mjs test` returns `status: blocked` and a `cleanup` result. For a stale writer lock, `node scripts/task-state.mjs unlock <task.json>` removes the lock without checking whether the writer is still running.

For a `cursor-overflow` lane, pass `--model` with the resolved ID. Give each Worker one bounded task, label it `lane=cursor-overflow`, paste rule 1 from [orchestrate](../../orchestrate/SKILL.md#reporting "branch:maintenance") into its brief, and restore the `~/.cursor/cli-config.json` model to `default` if it changed. A create failing in under 2 seconds with `Authentication required` gets one retry after refreshing the `cursor` provider snapshot; never run `cursor-agent login`. Never turn on on-demand spending or accept a plan switch or unify offer; "Upgrade your plan to continue" means stop.
