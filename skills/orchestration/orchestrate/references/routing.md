# Worker routing CLI

Run from the `orchestrate` skill directory. Choose a class in [lane operation](lane-operation.md "branch:routing"). The policy lives in `scripts/route-table.mjs`.

Prefer agent-scoped creation with `notifyOnFinish: true`. For `paseo run`, keep `PASEO_AGENT_ID` locally. Across daemons use `env -u PASEO_WORKSPACE_ID paseo run --host ssh://<alias> --label "paseo.parent-agent-id=${PASEO_AGENT_ID:?}"` with a target workspace or directory. The CLI does not register a finish subscription. Verify the parent on the target. The worker host's merged-worker-archiver must list the parent's host in `peerHosts`. Before launch compare the **exact** model ID with `paseo provider models <provider> --json` there; never append a context suffix or remove a provider prefix from an ID.

## Resolve

`node scripts/route.mjs --class CLASS [--scope ordinary|preserved] [--named unstuck|opn-code|persistent] [--escalation] [--catalog FILE] [--owner-model ID --owner-effort LEVEL [--owner-fast on|off]] [--task TASK_JSON --lane SLUG] [--bench]`

- `node scripts/route.mjs --class advisor` prints the advisor profile; it takes no other flags.
- Pass scope only for code (including aliases). Name preserved explicitly for a UI build or OPN code worker.
- For an owner-named route use the owner flags. Supply catalog JSON with `--catalog FILE` or let the CLI query the catalog.
- With task and lane, the CLI records the decision or replays the existing lane. Resume with no route flags or matching flags. Replay does not authorize a rebuild. The record stores route, reason, recorded_at and rowId. Older records derive their row from the route and reason. Use the effective fast field, not historical reason text.
- JSON goes to stdout, summary to stderr. Compare rowId, tableHash and inputsHash; host identifies transport. For REC, recordedRowId identifies the original row. proofRequired indicates a preview still needs target proof.
- Print the table, fixed roles and retired rows with `node scripts/route.mjs --rows`. Evaluate normalized inputs without host reads with `node scripts/route.mjs --inputs <vectors.json>` (from the checkout’s `tests/route_vectors.json`). Compare tableHash and resultsHash. No result of --inputs can record or launch.
- Add `--bench` to print, after the route line, the selected row's bench role results: the top 3 rows and the `(cheapest within 1 SE)` row of each role's table (with JSON output, a `bench` key). `scripts/route-bench.mjs` links each row id to its bench role and evidence table, a path under the root that `~/.config/opc/bench.json` `{"root": "<dir>"}` names.

On the publisher, `node scripts/route.mjs --burn claude|codex|antigravity|off [--until ISO]` writes `~/.config/opc/burn.json`. The change takes effect after publication for new resolutions, not running sessions.

## Launch

Call resolveWorkerRoute({taskClass, catalog, task, lane, scope, named, escalation, ownerRoute, replacement}) in the builder process. Pass the unchanged route to buildManagedWorkerRequest or buildInPlaceWorkerRequest and reason to buildDelegatedBrief. Pass task: readTask(taskPath), lane, taskClass and catalog to the managed builder, brief and record as applicable. For placement see [IMP execution](imp-execution.md "runtime"). Native screen (aliases browser, computer-use, cuse) and sites have standing authorization; any other native Worker requires nativeAuthorization: 'owner-explicit'.

## One persistent job

For one hard ordinary code job, the PM may choose `route.mjs --class code --named persistent`. This requests the mode; the client cannot confirm server activation. Resolve on the target and launch normally with the returned settings. Select Persistent at launch; switching a running session to Persistent can silently clamp the effort. Never downgrade, retry or switch after a possible start.

- Only if the target lacks the exact effort before launch can the resolver return `nativeExec` (`proofRequired`). Require owner permission, `codex --version` exactly 0.177.4, successful `codex login status` with ChatGPT, current account support for the exact model and effort, matching weekly headroom and no paid fallback.
- Run the trusted native `codex` binary once with the returned `nativeExec` argument array verbatim (no shell); pipe the titled brief on stdin. Use a task-owned isolated scratch checkout without inherited project config, no API key or endpoint overrides, normal subscription auth only. Keep `--ignore-rules`: ignoring user config alone still loads user and project execpolicy rules. The pinned CLI accepts the deprecated `-c` override for this invocation only. If unsupported, stop; never edit shared config, copy credentials or resume. Retain the normal worker boundaries, finish report and review. Stop on any error, warning of substitution or missing `turn.completed`.
- First real hard job: record wall time and completed usage (input, cached, output and reasoning tokens where present) against an existing comparable native job if available. Otherwise mark comparison unavailable. No extra calls; neither usage nor timing proves activation. At the next Codex version review, recheck typed events for an effective effort and documented activation marker before changing the pin. No new schedule or gate change.

## PMs

Use the directory containing the project’s own `STATUS.html` as the PM’s cwd. Before creation or transfer, run `paseo ls --global --label role=pm --json` on each involved host. If another unarchived PM owns the destination cwd, stop and report the host, cwd and conflicting agent ID.

Use `--class pm --project NAME` for a project PM, `--class main-pm --project NAME` for a main PM, or `--class pm --named unstuck`. Read the returned profile and fallback chain, not a Worker request. A provider change needs a new agent.

## Call-coach worker

`node scripts/route.mjs --class call-coach`, run by the PM that starts the call, resolves the single `call-coach` worker (prep through stop, including coaching and live page edits). It writes through shell commands, so it is not a read-only class.

## Terminal review fallback

For a terminal provider stop use `--class review` or `--class review-security` with `--task TASK --head SHA --lane ORIGINAL-fallback --fallback-of ORIGINAL --fallback-agent ID` (API: `fallback: {of, agentId}`). Omit the fallback flags to resume a recorded lane.

R1 defines a fix check but had no Worker lane identifier. Name it `ORIGINAL-fix-check` in this task, or `fix-check` when exactly one fallback exists. It stays on the fallback family, or refuses if that family is stopped.

## Security review escalation

Use `--class review-security --escalation --task T --head SHA --lane security-escalation` (suffix `-2`, `-3` for later candidates). See [R1](web-reviewer.md#review-rules "branch:review").

## Screen workers

For browser or desktop interaction use `route.mjs --class screen` (`opn-browser` in place). Follow `$browser` for browser access and [Sites](codex-sites.md "branch:sites") for hosted Sites work.
