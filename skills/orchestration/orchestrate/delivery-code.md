# Orchestrate: code delivery (OPC)

The PM owns scope, topology, integration in its own checkout, verification, and publication. Implementation authorizes bounded Worker lanes, never route substitution. The PM launches any helpers under core Reporting; keep review independent. OPC ends at verified merge, required sync, and cleanup; earlier endpoints are ordinary scoped work.

Read linked references only when their branch applies.

## 1. Scope

Record outcome, checkout, owner, committed base, scope, and observable acceptance checks (prefer end-to-end/live). Escalate scope or authority changes to the user.

The former web reviewer is retired; explicit browser-review requests fail closed and are not redirected. Initialize the [execution mechanics](../opc/references/imp-execution.md "runtime") before launching lanes.

## 2. Optional scouting

Default to one scout; add another only for an independent question expected to take 30+ minutes. Skip scouting and planning for trivial, localized, or sequential work. Use a read-only `plan` Worker only for material ambiguity or cross-lane decisions.

## 3. Worker

Resolve PMs via [routing](../opc/references/routing.md "branch:routing"); user choices win unadjusted. Resolve each Worker's provider, model and effort fresh: `route.mjs --class <class>`. Never copy from `create_agent` history or templates. Default to Pi-routed fleet models; native Codex only for native classes, user-named work or the one-job `--named persistent` exception; browser, website, clicking, settings, app or computer-use tasks are `screen`.

One sequential implementer by default, across server, UI and docs; never split by type or file. Parallelize only independent 30+ minute pieces without shared files or ordering. One owner per file; PM writes contracts first. Fresh agents only for fresh-context review, user-flow checks or context-free research. One lineage per lane; serialize only live checks sharing resources.

Visual design (screen, layout, component) gets one read-only `ui-design` lane and optional `ui-check`; `code` builds. Copy-only UI changes stay `code`.

When no Worker holds the checkout, the PM does work under about 20 tool calls itself. For hosted Sites work, read [Sites](../opc/references/codex-sites.md "branch:sites") and route it with `route.mjs --class sites`. For cancellation or uncertain execution, read [recovery](../opc/references/recovery.md "branch:recovery") before acting.

### Persistent request

For one hard code job explicitly chosen by its PM, [one-job routing](../opc/references/routing.md#one-persistent-job "branch:routing") `route.mjs --class code --named persistent` requests persistent mode; the client cannot confirm the server activated it (Codex 0.177.4 events carry no marker). Use verified Pi first or proof-required native Codex before launch only. Never substitute Medium, retry or switch after a possible start.

## 4. Yield

While running: no babysitting, CLI waits, terminal inspection, status narration, retries, or replacements.

Keep Neon turns short; stop and resume instead of steering to change course mid-turn.

## 5. Integrate

Verify agent/workspace identity, path, branch, commits, base ancestry, and exact diff. Follow repository merge/cherry-pick policy; completion/idle alone is insufficient. Send repairs to the same Worker; repeat yield and integration.

## 6. Verify

Independently check required behavior and final committed deliverable bytes using the execution mechanics. Reuse a receipt only while head, bytes, command, and evidence remain unchanged; otherwise rerun. [Review rules](../opc/references/web-reviewer.md#review-rules "branch:review") bind every review. Security-sensitive diffs review on `review-security`. A small PR (not security-sensitive, changing no live system, and under about 50 changed lines) gets no review agent unless the user asks: the Worker's own checks and the PM's readback cover it. Unrun platform or browser checks remain unverified.

## 7. Merge and cleanup

PRs with visible changes carry [before and after evidence](../opc/references/pr-evidence.md "branch:evidence"); other PRs say "No visible change". Use the execution mechanics to verify delivery and merge, then follow [workspace cleanup](../opc/references/worktree-lifecycle.md "runtime"). Confirm the live merge and exact reviewed head. Follow repository sync requirements, distinguishing source publication from installation. After installing changed instructions, send the changed lines to each affected PM and reload idle PMs. Codex app threads pick the change up at their next read; unreachable agents at their next session start. Report test, integration, and PR evidence, review verdict/head or unavailability, Worker usage, remaining issues, and cleanup gaps separately.
