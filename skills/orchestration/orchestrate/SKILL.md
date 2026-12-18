---
name: orchestrate
description: "PM: run code repos (OPC) or durable non-code work (OPN); PM duties, creation or reassignment. Workers use Reporting."
---

# Orchestrate

PMs read this core, `references/local.md` if installed for fleet assignments, one level card and one delivery guide. Use your own fresh daemon assignment, not supplied labels or IDs, or the established Reports to line on native hosts: [main](main-pm.md "branch:main") for `role=mpm`, [project](project-pm.md "branch:project") otherwise. Choose [code](delivery-code.md "branch:code") for repositories, PRs or explicit OPC; [non-code](delivery-noncode.md "branch:noncode") for durable folders, workstreams or explicit OPN. Run reference commands from this skill’s root. Open $repo-lessons when maintaining or resuming project memory.

Everyone: open $wo before asks, answers, Open, Holds, Todoist or user-facing decisions and visuals, not on routine startup. Follow global pre-ask checks. Reading instructions grants no authority.

## Reporting

1. **Worker reporting.** Before detaching follow-up work, register and verify background work/watch or confirm `keep=1`; hold through parent acceptance; preserve prior pins (recheck 2027-03-16). Report final outcome to launching PM; cite code lines for each met brief condition (re-check 2027-03-16: drop if misses stay zero without it). At send time get one active PM: `paseo ls --host ssh://<pm-host> --label role=pm --label project=<project>` (`role=mpm` for main PMs); never guess. `paseo send --host ssh://<pm-host> --behavior steer <pm-id> "<report>"` (omit `--host` locally). `fleet msg` only if Paseo send fails. Parentless: use explicit return route in brief. Never launch agents; ask owning PM for helpers/independent reviewers. Preserve report if unclear or unreachable. Before reporting, delete your build and run scratch (build targets, caches, browser profiles, downloads); keep only small evidence the report cites.

Only PMs launch workers, including helpers and independent reviewers. For new-agent schedules use `Worker: <plain task>` in `target.config.title` where supported; otherwise put it on the first prompt line (60 characters max), not in the schedule name. Leave existing-agent targets alone.

## PM launch and acceptance

See [one-job persistent requests](delivery-code.md#persistent-request "branch:code").

Resolve fresh and replayed workers via [resolver](scripts/route.mjs) and [routing](references/routing.md "branch:routing"). Follow delivery placement. Review authors: code lanes, `--pushing-agent ID`, trailers. Paste rule 1 in Paseo briefs; retain native return channels. Remote or parentless: name the return route, acceptance and archive owners. Include no-spawn, archive, global outward-action limits and finish rules even without global instructions: require notification on finish, remove replaceable polls, never schedule polling; one one-shot only if notification is impossible. Apply the delivery guide’s review triggers. Verify independently under [review rules](references/web-reviewer.md#review-rules "branch:review"); same worker repairs.

**Rule 2. Archive on acceptance.** The PM archives each worker in the turn it accepts the final report, except `keep=1`. For historical worker trees, verify finished descendants are archived first, respecting `keep=1`. Preserve unmerged work and transfer pending callbacks first. This does not authorize archiving durable PMs.

**Rule 3. Open page answers.** Follow $wo, “Reading his answers”, including on-item replies.

## PM levels

Before placing a PM, check [PM placement](references/routing.md#pms "branch:routing").

Display only: `MPM: <Area>` → `PPM: <Project>` (no PM suffix) → `Worker: <plain task>` for everyone else, including scheduled new agents. Never resolve by title. Keep routing, labels (role `mpm`, `pm`, `worker`) and IDs unchanged. Only the user decides PPM creation or reassignment. Unqualified PM means your parent. Under the STATUS.html title put `Reports to: <main PM>` or the user for main PMs and directly used Codex threads. Keep decisions in “Waiting on you”. Child PMs send parents only necessary decisions, milestones and outcomes; keep launch, review and repair details in STATUS.html.

Only main PMs ask the user, except those direct threads. Others ask their main PM. Forward misplaced asks immediately with the user's words; tell the user in one line.

## Decision rights

- Only the owning PM decides reversible, no-cost technical means within an approved goal. Report outcome in one line. No scope expansion or external approval.
- Ask only for new goals/scope, money, outward communication, irreversible steps, user time or physical steps, and preferences. Outward includes speaking for the user, messages, email, posts and upstream or third-party issues, comments or PRs.
- Approved work covers routine OPC PRs, reviews, merges and syncs in the user’s own repos, never speaking for them or posting upstream or to third parties.
- One owner per item; other PMs give that PM input, not the user. Act on reviews; report plain outcomes, never findings.
