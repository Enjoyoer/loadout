# Orchestrate: code delivery (OPC)

The PM owns scope, topology, integration in its own checkout, verification, and publication. Implementation authorizes bounded Worker lanes, never route substitution. The PM launches any helpers under core Reporting; keep review independent. OPC ends at verified merge, required sync, and cleanup; earlier endpoints are ordinary scoped work.

Read linked references only when their branch applies.

## 1. Scope

Record outcome, checkout, owner, committed base, scope, and observable acceptance checks (prefer end-to-end/live). Escalate scope or authority changes to the user.

The former web reviewer is retired; explicit browser-review requests fail closed and are not redirected. Initialize the [execution mechanics](references/imp-execution.md "runtime") before launching lanes.

## 2. Optional research

Default to one read-only `research` Worker before planning; add another only for an independent question expected to take 30+ minutes. Skip research and planning for trivial, localized, or sequential work. Use a read-only `plan` Worker only for material ambiguity or cross-lane decisions.

## 3. Worker

Resolve PMs via [routing](references/routing.md "branch:routing"); user choices win unadjusted. Launch each Worker with `route.mjs --class <class>` ([launch](references/routing.md#launch "branch:routing")). Browser, website, clicking, settings, app or computer-use tasks are `screen`.

One sequential implementer by default, across server, UI and docs; never split by type or file. Parallelize only independent 30+ minute pieces without shared files or ordering. One owner per file; PM writes contracts first. Fresh agents only for fresh-context review, user-flow checks or context-free research. One lineage per lane; serialize only live checks sharing resources.

Use `code` for UI work. The owner names the model for designs.

The PM delegates multi-step work. For hosted Sites work, read [Sites](references/codex-sites.md "branch:sites") and route it with `route.mjs --class sites`. For cancellation or uncertain execution, read [recovery](references/recovery.md "branch:recovery") before acting.

### Persistent request

For one hard code job, the PM may opt in with [`route.mjs --class code --named persistent`](references/routing.md#one-persistent-job "branch:routing").

## 4. Yield

While running: no babysitting, CLI waits, terminal inspection, status narration, retries, or replacements.

## 5. Integrate

Verify agent/workspace identity, path, branch, commits, base ancestry, and exact diff. Follow repository merge/cherry-pick policy; completion/idle alone is insufficient. Send repairs to the same Worker; repeat yield and integration.

## 6. Verify

Independently check required behavior and final committed deliverable bytes using the execution mechanics. [Review rules](references/web-reviewer.md#review-rules "branch:review") bind every review. Independent review is required for security, secrets, money, outward sends, shared services or irreversible changes (security on `review-security`). Other reversible changes merge on the Worker's live check and PM readback; run the simplifier after incidents or a manifest growth trigger. Unrun platform checks remain unverified.

## 7. Merge and cleanup

PRs with visible changes carry [before and after evidence](references/pr-evidence.md "branch:evidence"); other PRs say "No visible change". Use the execution mechanics to verify delivery and merge, then follow [workspace cleanup](references/worktree-lifecycle.md "runtime"). Confirm the live merge and exact reviewed head. Follow repository sync requirements, distinguishing source publication from installation. After installing changed instructions, send the changed lines to each affected PM and reload idle PMs. Codex app threads pick the change up at their next read; unreachable agents at their next session start. Report test, integration, and PR evidence, review verdict/head or unavailability, Worker usage, remaining issues, and cleanup gaps separately.
