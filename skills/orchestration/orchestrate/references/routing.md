# Worker routing CLI

Run from the `orchestrate` skill directory. Choose a class in [lane operation](lane-operation.md "branch:routing"). `scripts/route-table.mjs` chooses the base row. `scripts/route-ladders.mjs` lists its ordered quota profiles.

## Launch

Launch every agent, PMs included, with `node scripts/route.mjs --class CLASS [--project NAME] [--host ssh://ALIAS] [--cwd DIR] --title TITLE [--label K=V]... (--brief-file FILE | "PROMPT")`. `--title` is required. Use `MPM: ` for `main-pm`. The `pm` class accepts `PPM: ` for project PMs or `Worker: ` for probes, canaries and unstuck reviewers. All other classes require `Worker: `. It resolves the route, runs `paseo run` with it, sets `role` (and `project`), links the parent across hosts, and prints the new agent ID. Never pass a provider, model, effort or mode yourself. The worker host's merged-worker-archiver must list the parent's host in `peerHosts`.

## Quota ladders

`--refused-pool claude|codex` skips that subscription on a ladder. Fixed rows, including preserved, named, owner-selected and recorded routes, refuse a matching pool rather than silently switching models. Native Antigravity uses a separate pool.

Fresh launches use one schema-1 `pq --json` read (argv from `~/.config/opc/routing.json`). A pool above 10% weekly uses normal; at 10% or less it uses low. Exhaustion advances to the next eligible pool. Published holds take precedence. Without a valid meter, keep rung 1 marked unmetered unless independently blocked. Never move to an unmetered fallback. A stale Fable cap alone does not demote plan. An unserved profile stops the launch. Native pools reserve 2% in both windows. With no shared move history, use the latest implied window start (next reset minus 5 hours or 7 days) as a conservative return fence. Both observations must follow it by 30 minutes, be at most 15 minutes old, and show more than 10% five-hour headroom. A new resolution starts from the top. Recorded lanes replay their original profile; do not migrate a running agent at 10%. Every Antigravity target requires a new launch.

Compare `opc.row` and `opc.rung` launch labels against tool outcomes by agent ID. A managed record also retains `rowId` and `route.rungId`. Reviews use recorded code lanes first, then the pushing agent (optional `--pushing-agent ID` across connected hosts), then commit trailers at `--head` in the task repository or launch `--cwd`. Unknown authors and mixed Claude/OpenAI work hold; native and subscription Claude count as one family. Ordinary review prefers Sonnet 5.5 xhigh for an OpenAI author and Astra 6.3 low for a Claude author, at both normal and low quota; the existing eligible Antigravity fallback remains. Security review and planning use their own unchanged ladders.

## Resolve

`node scripts/route.mjs --class CLASS [--scope ordinary|preserved] [--named unstuck|opn-code|persistent] [--escalation] [--catalog FILE] [--owner-model ID --owner-effort LEVEL [--owner-fast on|off]] [--task TASK_JSON --lane SLUG] [--bench]`

- Pass scope only for code (including aliases). Name preserved explicitly for a UI build or OPN code worker.
- For an owner-named route use the owner flags. Supply catalog JSON with `--catalog FILE` or let the CLI query the catalog.
- With task and lane, the CLI records the decision or replays the existing lane. Resume with no route flags or matching flags. Replay does not authorize a rebuild. The record stores route, reason, recorded_at and rowId. Older records derive their row from the route and reason. Use the effective fast field, not historical reason text.
- JSON goes to stdout, summary to stderr. Compare rowId, tableHash and inputsHash; host identifies transport. For REC, recordedRowId identifies the original row. proofRequired indicates a preview still needs target proof.
- Print the table and retired rows with `node scripts/route.mjs --rows`. Evaluate normalized inputs without host reads with `node scripts/route.mjs --inputs <vectors.json>` (from the checkout’s `tests/route_vectors.json`). Compare tableHash and resultsHash. No result of --inputs can record or launch.
- Add `--bench` to print, after the route line, the selected row's bench role results: the top 3 rows and the `(cheapest within 1 SE)` row of each role's table (with JSON output, a `bench` key). `scripts/route-bench.mjs` links each row id to its bench role and evidence table, a path under the root that `~/.config/opc/bench.json` `{"root": "<dir>"}` names.

- Cursor-host overflow (`*-GRK`): eligible code takes `grok-xsub/grok-4.7` (mode `default`, ACP `auto_accept`), only while the `grok-xsub` usage report's `weekly` window reads under 98%. Never route another model to `grok-xsub`.

On the publisher, fleet sync installs `burn` in `~/.local/bin` and its script under `${CODEX_HOME:-~/.codex}/skills/orchestrate/scripts/`. `burn` shows the manual setting and published burn. `burn codex|claude|off [until]` writes `~/.config/opc/burn.json` (optional UTC timestamp). Manual burn, including off, overrides automatic reset burn until expiry. Publication affects new routes only. Classes without a burn row, including review, review-security, plan and main-pm, use their ordinary routes.

## Launch

Call resolveWorkerRoute({taskClass, catalog, task, lane, scope, named, escalation, ownerRoute, replacement}) in the builder process. Pass the unchanged route to buildManagedWorkerRequest or buildInPlaceWorkerRequest and reason to buildDelegatedBrief. Pass task: readTask(taskPath), lane, taskClass and catalog to the managed builder, brief and record as applicable. For placement see [IMP execution](imp-execution.md "runtime"). Native screen (aliases browser, computer-use, cuse) and sites have standing authorization; native Antigravity ladder rungs authorize only their exact new launch. Any other native Worker requires nativeAuthorization: 'owner-explicit'.

## One persistent job

For one hard ordinary code job, the PM may choose `route.mjs --class code --named persistent`. This requests the mode; the client cannot confirm server activation. Resolve on the target and launch normally with the returned settings. Select Persistent at launch for a named job. Regular Astra sessions also accept Persistent from the picker. Never downgrade, retry or switch after a possible start.

- Only if the target lacks the exact effort before launch can the resolver return `nativeExec` (`proofRequired`). Require owner permission, `codex --version` exactly 0.177.4, successful `codex login status` with ChatGPT, current account support for the exact model and effort, matching weekly headroom and no paid fallback.
- Run the trusted native `codex` binary once with the returned `nativeExec` argument array verbatim (no shell); pipe the titled brief on stdin. Use a task-owned isolated scratch checkout without inherited project config, no API key or endpoint overrides, normal subscription auth only. Keep `--ignore-rules`: ignoring user config alone still loads user and project execpolicy rules. The pinned CLI accepts the deprecated `-c` override for this invocation only. If unsupported, stop; never edit shared config, copy credentials or resume. Retain the normal worker boundaries, finish report and review. Stop on any error, warning of substitution or missing `turn.completed`.
- First real hard job: record wall time and completed usage (input, cached, output and reasoning tokens where present) against an existing comparable native job if available. Otherwise mark comparison unavailable. No extra calls; neither usage nor timing proves activation. At the next Codex version review, recheck typed events for an effective effort and documented activation marker before changing the pin. No new schedule or gate change.

## PMs

Use the directory containing the project’s own `STATUS.html` as the PM’s cwd. Before creation or transfer, run `paseo ls --global --label role=pm --json`, and again with `role=mpm`, on each involved host. If another unarchived PM owns the destination cwd, stop and report the host, cwd and conflicting agent ID.

Use `--class pm --project NAME` for a project PM, `--class main-pm --project NAME` for a main PM, or `--class pm --named unstuck`. Read the returned profile, not a Worker request. Use `--anchor PM` for a recorded Opus-medium project PM. A provider change needs a new agent.

## Call-coach worker

`node scripts/route.mjs --class call-coach`, run by the PM that starts the call, resolves the single `call-coach` worker (prep through stop, including coaching and live page edits). It writes through shell commands, so it is not a read-only class.

## Terminal review fallback

For a terminal provider stop use `--class review` or `--class review-security` with `--task TASK --head SHA --lane ORIGINAL-fallback --fallback-of ORIGINAL --fallback-agent ID` (API: `fallback: {of, agentId}`). Omit the fallback flags to resume a recorded lane.

## Security review escalation

Use `--class review-security --escalation --task T --head SHA --lane security-escalation` (suffix `-2`, `-3` for later candidates). See [R1](web-reviewer.md#review-rules "branch:review").

## Screen workers

For browser or desktop interaction use `route.mjs --class screen` (`opn-browser` in place). Follow `$browser` for browser access and [Sites](codex-sites.md "branch:sites") for hosted Sites work.
