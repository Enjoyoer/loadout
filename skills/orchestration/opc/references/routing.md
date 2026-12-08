# Worker routing CLI

Run from the OPC skill directory. For choosing a class, UI and research work, named-start fallback conduct and the route-inputs contract, use [lane operation](lane-operation.md "branch:routing").

## Resolve

`node scripts/route.mjs --class CLASS [--scope ordinary|preserved] [--named unstuck|opn-code] [--escalation] [--catalog FILE] [--owner-model ID --owner-effort LEVEL [--owner-fast on|off]] [--task TASK_JSON --lane SLUG] [--bench]`

- Ordinary `code` uses exact Pi Sol medium (`fleet/gpt-6.2-sol`), Fast off, whatever the pace or Codex override (owner 2026-12-08). The spawn recheck refuses a changed row. This affects new ordinary workers only, not recorded lanes (a lane recorded on the former Opus medium or Astra medium default still replays), running agents, PMs, reviews or preserved work. It requires managed placement and ignores Devin and parity turns.
- A published Codex weekly stop (route-inputs `weekly_stop`, codex `blocked: true` within its hold) is hard and outranks pace, the Codex override and quota preference for fresh defaults: ordinary `code` takes a verified managed agy-opc Neon High, then a verified managed agy-opc Opus High, then exact served fleet Opus xhigh. Each agy step needs its own fresh positive pool availability, no published hold, a matching bound replacement proof, and the existing target, launcher and launch checks. There is no Opus medium substitution for code. CODE-STOP-NH and CODE-STOP-OH need a caller-supplied target-bound serving proof (`parseProofs` in `route.mjs`), and no supported proof producer exists, local or remote, so in practice stopped ordinary code lands on fleet Opus xhigh (CODE-STOP-XH); do not expect agy, and revisit a producer only if Codex stops recur (Config and owner decision 2026-12-08, option A). `pm` takes fleet Opus medium (PM-STOP-OPUS), `research` takes Opus high (RESEARCH-STOP, owner 2026-12-08: "Research stop: Opus high"; a lane recorded on its former Fable high still replays), `smoke` and `watcher` take Sonnet low (SMOKE-STOP, WATCHER-STOP), and the browser classes `screen`, `opn-browser`, `browser-hard` and `sites` take Pi Sonnet high ([below](#screen-workers)), all Fast off. Claude unknown counts as available. The Claude row counts only when exactly one catalog row carries its label, it is a Claude model (the exact id where the row names one) and it serves the effort. Use exact Pi catalog IDs (`fleet/claude-…`) for stop alternatives, not launch-provider strings such as `pi/fleet/…`. Nested-prefix catalog aliases are outside the supported input contract; the resolver does not normalize them. Selection and every fresh managed or in-place launch apply the stop-row check. A Claude weekly stop excludes fleet Claude, not the separate Antigravity pools. If no eligible row remains, resolution refuses (`codex-weekly-stop`). `blocked: false`, an expired hold or no section keeps every default. Codex stopping or clearing refuses a stale fresh research, smoke, watcher, browser-class or ordinary code launch; a Claude-only change and owner-named launches do not. A stop route is recognised by class, Claude model, effort and Fast, and a recorded stop row id must match that shape. Call-coach takes Sonnet high (CC-SONNET-STOP, [below](#call-coach-worker)). Recorded lanes, owner-named routes, the unstuck start, preserved code, OPN, reviews and the off-pace ladders are unchanged. Outside a Codex stop, a fresh default project PM (no `--project` row, no named start, no task) takes exact served Pi Terra medium, Fast off, whatever the pace. The resolver-only PM interface accepts no target-bound agy serving proof, so under a stop it does not offer agy Opus, an agy default or an inherited agy fallback. A per-project PM row stays primary; its fallback is the stop-aware class default without Terra (PM, PM-SOL or PM-STOP-OPUS), none when that refuses.
- Pass scope only for code (including aliases). Name preserved explicitly for a UI build or OPN code worker.
- For owner-named routes use the owner flags. Code refuses an owner-named GPT, including Sol and Astra. Do not use owner flags to request the ordinary task default.
- Supply catalog JSON or let the CLI query the Pi catalog (for opn-browser both native Codex and Pi; its `--catalog` file holds native Codex rows or `{codex, pi}`). For a replay specify a catalog to identify Luna rows without a catalog fetch.
- With task and lane, the CLI records the decision or replays the existing lane. Resume with no route flags or matching flags. Replay does not authorize a rebuild. The record stores route, reason, recorded_at and rowId. Older records derive their row from the route and reason. Use the effective fast field, not historical reason text.
- JSON goes to stdout, summary to stderr. Compare rowId, tableHash and inputsHash; host identifies transport. For REC, recordedRowId identifies the original row. proofRequired indicates a preview still needs target proof.
- Print the table, fixed roles and retired rows with `node scripts/route.mjs --rows`. Evaluate normalized inputs without host reads with `node scripts/route.mjs --inputs ../../../tests/route_vectors.json`. Compare tableHash and resultsHash. No result of --inputs can record or launch.
- Add `--bench` to print, after the route line, the selected row's bench role results: the top 3 rows and the `(cheapest within 1 SE)` row of each role's table (with JSON output, a `bench` key). `scripts/route-bench.mjs` links each row id to its bench role and evidence table, a path under the root that `~/.config/opc/bench.json` `{"root": "<dir>"}` names. A row whose provider, model or effort changes must change its bench evidence or carry `bench: 'none (<reason>)'`; CI enforces it with `node scripts/check-route-bench.mjs --base <ref>`.

## Launch

Call resolveWorkerRoute({taskClass, catalog, task, lane, scope, named, escalation, ownerRoute, replacement}) in the builder process. Pass the unchanged route to buildManagedWorkerRequest or buildInPlaceWorkerRequest and reason to buildDelegatedBrief. Pass task: readTask(taskPath), lane, taskClass and catalog to the managed builder, brief and record as applicable. A fresh default or UI route must be at most 60 seconds old and bound to this task, lane, class, target and unchanged policy. Omit provider and agentSettings unless they match the resolved surface. For placement see [IMP execution](imp-execution.md "runtime"). Native screen (aliases browser, computer-use, cuse), browser-hard and sites have standing authorization; any other native Worker requires nativeAuthorization: 'owner-explicit'.

## PMs

Owner rule (2026-12-08): “Mpms must stay on opus or neon only”. This applies to every main-pm profile, including owner-named profiles, project overrides and fallbacks.

Use --class pm for a project or child PM, --class main-pm for Config, Work or Personal, or --class pm --named unstuck. Add --project <name> for a PM: a per-project row in route-table.mjs (PROJECT_PM) replaces the class default and names its source; with no row the output is unchanged. A row with no next of its own has nextFallback = the stop-aware class default without the Terra row (Opus medium, Sol medium off pace, or PM-STOP-OPUS's Opus medium under a Codex stop; not what the command without --project shows when that selects Terra): when the row's model is out of quota, the owning PM moves the PM there and back after the reset. Nothing moves it automatically: the usage-limit plugin swaps only Pi agents in place, and a provider change needs a new agent. Read the profile and, for main-pm, fallbackChain; do not record or pass a PM decision to a Worker builder. For the named OPN code start use --class code --scope preserved --named opn-code. Its Sol High fallback is a profile only, not a code Worker authorization.

## Call-coach worker

`node scripts/route.mjs --class call-coach`, run by the PM that starts the call, resolves the single `call-coach` worker (prep through stop, including coaching and live page edits). It writes through shell commands, so it is not a read-only class.

| Class | Model | Effort | Fast | Fallback |
|---|---|---|---|---|
| `call-coach` | Pi Sonnet (`fleet/claude-sonnet-5-5`), row CC-SONNET | high | off | Pi Terra (`fleet/gpt-6.1-terra`) high, Fast off, row CC-TERRA |

- Terra takes over when the catalog does not serve Sonnet high, Claude is off pace (`pace` forced), or Claude is weekly-stopped (except CC-SONNET-STOP below). If Codex is also stopped the resolver refuses (`call-coach-stopped`) and the call does not start; the PM never substitutes.
- While only Codex is published weekly-stopped (`codex` or `codex-other-unknown`) and the catalog serves Sonnet high, row CC-SONNET-STOP selects Pi Sonnet high, Fast off, whatever Claude's pace. Claude weekly-stopped too, or Sonnet high not served, still refuses (`call-coach-stopped`). The row ends with the stop; CC-SONNET and CC-TERRA are otherwise unchanged. Owner decision C32, 2026-12-08: "C32: call coach on Sonnet high while Codex is stopped".
- Owner decision 2026-12-03, after a live call on Pi Sonnet high: "make it a perma change i think, sonnet high first, then terra high as a fallback". It replaces call-coach 1.4.0's Pi Opus low.

## Terminal Pi review fallback

Pass `--head SHA` (API: `head` on both `resolveWorkerRoute` and `recordWorkerRoute`; spreading the resolved decision carries it) on a primary review to bind the exact candidate commit and allow a later fallback. A task-bound security review requires it. Pass the task path to validateManagedWorkerLaunch so OPC records the primary agent and workspace. For a confirmed provider stop only, the PM uses --class review (or review-security), --task TASK --head SHA --lane ORIGINAL-fallback --fallback-of ORIGINAL --fallback-agent ID. API: `fallback: {of, agentId}`. The resolver checks the latest launch against the authenticated local daemon, its terminal error, and the candidate commit recorded on both the failed route and its launch, and refuses if the other family is weekly-stopped. It reuses the original security evidence. Missing launch evidence, network errors, RSEC-ESC, and fallback chains do not qualify. To resume an already recorded fallback, omit the fallback flags and replay it normally. No fallback is approval.

R1 defines a fix check but had no Worker lane identifier. Name it `ORIGINAL-fix-check` in this task, or `fix-check` when exactly one fallback exists. It stays on the fallback family, or refuses if that family is stopped. Web Pro rounds do not change.

## Security review escalation

Use --class review-security --escalation --task T --head SHA --lane security-escalation (suffix -2, -3 for later candidates). A route record alone never authorizes escalation. The CLI refuses when the Sol-first selection or its qualifying terminal outcome cannot be verified. See [R1](web-reviewer.md#review-rules "branch:review"). Schema 2 and 3 review routing reads provider weekly stops only from the published route-inputs bundle. When the selected provider is stopped and the other is explicitly available, OPC takes the other review row. Both stopped refuses, unknown keeps the default, and Opus escalation cannot switch providers. For primary reviews pass --task and --lane: records without a code class, including historical owner-named routes, cannot establish Anthropic code authorship.

## Screen workers

A task that mentions a browser, website, screen, clicking, a settings UI, an app window or "computer use" gets a `screen` Worker (`route.mjs --class screen`), never a plain `code` Worker. The `screen` default and `opn-browser`, its in-place mode, run native Codex Terra high, Fast off (owner 2026-12-08: "Routing down: browser Terra high", all browser work; it supersedes 412a's Sol medium). For its launch recipe read `$browser` (Start the Paseo worker).

- `browser-hard`, the escalation for fragile `screen` work, runs native Codex Sol xhigh, Fast off (Config/Tri 12/08: "browser-hard -> Sol xhigh (frontier)"; Sol high and Terra xhigh are off-frontier). A lane recorded on its former Sol high still replays (R-BROWSER-HARD-SOL-HIGH). `sites` is unchanged ([Sites](codex-sites.md)).
- The browser classes run native Codex by rule. The exception is a published Codex weekly stop (`codex` or `codex-other-unknown`): `screen`, `browser-hard` and `sites` take Pi Sonnet (`fleet/claude-sonnet-5-5`) high, Fast off (rows SCREEN-STOP, BROWSER-HARD-STOP, SITES-STOP, recorded task defaults), and `opn-browser` takes the same in the PM's own workspace (row OPNB-STOP, resolver-only, launched by `buildInPlaceWorkerRequest` with Pi capabilities). High matches the Terra high normal route. Each needs exactly one served Pi Sonnet high row; when it is not served, or Claude is weekly-stopped too, the resolver refuses (`browser-codex-stop`). The rows end with the stop, and a stop starting or clearing refuses a stale launch. Source: Config/Tri 12/08 browser stop gap (native Codex browser workers hung "Reconnecting" during the stop).
- A Pi Sonnet stop worker uses the Paseo browser tools. For a page that needs the desktop browser profile, follow `$browser`'s Claude Code Chrome fallback (#462).

## Antigravity replacement

Pass `replacement: {task, lane, target, proof?, unavailable?, remote?, fableUnavailable?}` to `resolveWorkerRoute` and `recordWorkerRoute`. Any other key, or a recorded lane, makes the context inert, and the class row applies. There is no caller Devin override.
- `proof` and local `unavailable` take one entry or a 1–2 item array per model (`model: 'gemini-4-neon-high' | 'claude-opus-5-5-high'`, `finding: 'not-serving'`).
- `fableUnavailable` is positive fresh Fable cannot-serve evidence for the same target.
- A local `agy-opc` launch passes the `inspect_provider` draft as `capabilities` with `checked_at` (RFC 3339 UTC, at most 2 minutes old).
- Register every replacement launch with `validateManagedWorkerLaunch(prepared, created, taskPath)`.
- When a launched `agy-opc` Worker of a recorded lane ends in error, run `node scripts/agy-holds.mjs record-terminal --task TASK_JSON --lane SLUG --agent AGENT_ID` before reporting or relaunching.

## Remote Neon targets

`scripts/remote-target.mjs` (`readRemoteAgyTarget`, alias `readRemoteNeonTarget`) reads an armed entry of the published registry over the authenticated `@getpaseo/cli` 0.18.1, 0.19.2, 0.19.3, 0.20.1 or 0.20.2 SDK, fresh for 2 minutes.
- A resolve read (no `workspace`) admits.
- A launch read of the managed workspace passes `model`, `allowBackup: true` for the remote Pi backup, or `cursorLaunch: true` for the Cursor host.
- Both reads refuse caller `unavailable` and `capabilities`.
- A launch-only, Pi-only or Cursor-only read, a not-ready status or a partial model or mode subset never proves remote agy unavailable.
