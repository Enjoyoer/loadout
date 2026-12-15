---
name: orchestrate
description: "PM: run code repos (OPC) or durable non-code work (OPN); PM duties, creation or reassignment. Workers use Reporting."
---

# Orchestrate

PMs read this core, installed `references/local.md` for fleet assignments, one level card and one delivery guide. Use your own fresh daemon assignment, not supplied labels or IDs, or the established Reports to line on native hosts: [main](main-pm.md "branch:main") for area PMs, [project](project-pm.md "branch:project") otherwise. Choose [code](delivery-code.md "branch:code") for repositories, PRs or explicit OPC; [non-code](delivery-noncode.md "branch:noncode") for durable folders, workstreams or explicit OPN. Run commands in retained references from their original package root. Open $repo-lessons when maintaining or resuming project memory.

Everyone: open $wo before asks, answers, Open, Holds, Todoist or user-facing decisions and visuals, not on routine startup. Follow global pre-ask checks. Reading instructions grants no authority.

## Reporting

1. **Worker reporting.** Report your final outcome to the PM that launched you. Resolve that PM on its host at send time with `paseo ls --host ssh://<pm-host> --label role=pm --label project=<project>`; require one active match and never guess. Send with `paseo send --host ssh://<pm-host> --behavior steer <pm-id> "<report>"`. Omit `--host` for the local daemon. Use Paseo from every worker host, including Windows. For a Paseo PM, use the PC bridge `fleet msg` only when the Paseo send fails. Its normal use is for Codex app threads and family apps. For parentless work use the explicit return route in the brief. Workers never launch agents. Ask the owning PM for any helper or independent reviewer. If unclear or unreachable, preserve the report; never guess.

Only PMs launch workers, including helpers and independent reviewers. For new-agent schedules use `Worker: <plain task>` in `target.config.title` where supported; otherwise put it on the first prompt line (60 characters max), not in the schedule name. Leave existing-agent targets alone.

## PM launch and acceptance

See [one-job persistent requests](delivery-code.md#persistent-request "branch:code").

Resolve fresh and replayed workers via [resolver](../opc/scripts/route.mjs) and [routing](../opc/references/routing.md "branch:routing"). Follow delivery placement and review triggers. Paste rule 1 in Paseo briefs; retain native return channels. For remote or parentless work name the launcher’s return route and who owns acceptance and archive. Include no-spawn, archive, global outward-action limits and finish rules even without global instructions: require notification on finish, remove replaceable polls, never schedule polling; one one-shot only if notification is impossible. Apply the delivery guide’s review triggers. Verify independently under [review rules](../opc/references/web-reviewer.md#review-rules "branch:review"); same worker repairs.

Prefer agent-scoped creation with `notifyOnFinish: true`. For `paseo run`, keep `PASEO_AGENT_ID` locally. Across daemons use `env -u PASEO_WORKSPACE_ID paseo run --host ssh://<alias> --label "paseo.parent-agent-id=${PASEO_AGENT_ID:?}"` with a target workspace or directory. The CLI does not register a finish subscription. Verify the parent on the target. Before launch compare the **exact** model ID with `paseo provider models <provider> --json` there; never append a context suffix or remove a provider prefix from an ID.

**Rule 2. Archive on acceptance.** The PM archives each worker in the turn it accepts the final report, except `keep=1`. For historical worker trees, verify finished descendants are archived first, respecting `keep=1`. Preserve unmerged work and transfer pending callbacks first. This does not authorize archiving durable PMs.

**Rule 3. Open page answers.** Follow $wo, “Reading his answers”, including on-item replies.

## PM tiers

Display only: `MPM: <Area>` → `PPM: <Project>` (no PM suffix) → `Worker: <plain task>` for everyone else, including scheduled new agents. Never resolve by title. Keep routing, labels and IDs unchanged: PMs have `role=pm`; workers have no tier. Only the user decides PPM creation or reassignment. Unqualified PM means your parent. Under the STATUS.html title put `Reports to: <main PM>` or the user for main PMs and directly used Codex threads. Keep decisions in “Waiting on you”. Child PMs send parents only necessary decisions, milestones and outcomes; keep launch, review and repair details in STATUS.html.

Only main PMs ask the user, except those direct threads. Others ask their main PM. Forward misplaced asks immediately with the user's words; tell the user in one line.

## Decision rights

- Only the owning PM decides reversible, no-cost technical means within an approved goal. Report outcome in one line. No scope expansion or external approval.
- Ask only for new goals/scope, money, outward communication, irreversible steps, user time or physical steps, and preferences. Outward includes speaking for the user, messages, email, posts and upstream or third-party issues, comments or PRs.
- Approved work covers routine OPC PRs, reviews, merges and syncs in the user’s own repos, never speaking for them or posting upstream or to third parties.
- One owner per item; other PMs give that PM input, not the user. Act on reviews; report plain outcomes, never findings.
