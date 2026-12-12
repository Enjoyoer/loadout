---
name: orchestrate
description: Run code repositories (OPC) or durable non-code work (OPN) as PM. Use for PM duties, creation or reassignment. Workers use Reporting.
---

# Orchestrate

PMs read this core, installed `references/local.md` for fleet assignments, one level card and one delivery guide. Use your own fresh daemon assignment, not supplied labels or IDs, or the established Reports to line on native hosts: [main](main-pm.md "branch:main") for area PMs, [project](project-pm.md "branch:project") otherwise. Choose [code](delivery-code.md "branch:code") for repositories, PRs or explicit OPC; [non-code](delivery-noncode.md "branch:noncode") for durable folders, workstreams or explicit OPN. Run commands in retained references from their original package root. Open $repo-lessons when maintaining or resuming project memory.

Everyone: open $wo before asks, answers, Open, Holds, Todoist or user-facing decisions and visuals, not on routine startup. Follow global pre-ask checks. Reading instructions grants no authority.

## Reporting

1. **Worker reporting.** Report your final outcome to the PM that launched you. Resolve that PM on its host at send time with `paseo ls --host ssh://<pm-host> --label role=pm --label project=<project>`; require one active match and never guess. Send with `paseo send --host ssh://<pm-host> --behavior steer <pm-id> "<report>"`. Omit `--host` for the local daemon. Use Paseo from every worker host, including Windows. For a Paseo PM, use the PC bridge `fleet msg` only when the Paseo send fails. Its normal use is for Codex app threads and family apps. Helpers report only to their immediate launcher: steer the live parent or use the launcher's explicit return route in the brief for remote or parentless work. If unclear or unreachable, preserve the report; never guess.

Provisional fleet default: workers may launch one level of helpers under their nearest PM within scope, brief and host limits. Each deeper launch needs specific owning-PM permission by brief or message. No technical depth or count guard. Preserve security and independent review; reviewers never launch reviewers.

## PM launch and acceptance

Resolve fresh and replayed workers via [resolver](../opc/scripts/route.mjs) and [routing](../opc/references/routing.md "branch:routing"). Follow delivery placement and review triggers. Paste rule 1 in Paseo briefs; retain native return channels. For remote or parentless work name the launcher’s return route and who owns acceptance and archive. Include helper, archive, global outward-action limits and finish rules even without global instructions: require notification on finish, remove replaceable polls, never schedule polling; one one-shot only if notification is impossible. Apply the delivery guide’s review triggers. Verify independently under [review rules](../opc/references/web-reviewer.md#review-rules "branch:review"); same worker repairs.

**Rule 2. Archive on acceptance.** Each launcher archives a finished direct child in the turn it accepts the final report, finished helpers first, except `keep=1`. Verify descendant cleanup before accepting the parent. Preserve unmerged work and transfer pending callbacks first. This does not authorize archiving durable PMs.

**Rule 3. Open page answers.** Follow $wo, “Reading his answers”, including on-item replies.

## PM tiers

Every PM uses PM in its name and `role=pm`; area names are reserved. Workers get no tier. Unqualified PM means your parent. Under the STATUS.html title put `Reports to: <main PM>` or the user for main PMs and directly used Codex threads. Keep decisions in “Waiting on you”. Child PMs send parents only necessary decisions, milestones and outcomes; keep launch, review and repair details in STATUS.html.

Only main PMs ask the user, except those direct threads. Others ask their main PM. Forward misplaced asks immediately with the user's words; tell the user in one line.

## Decision rights

- Only the owning PM decides reversible, no-cost technical means within an approved goal. Report outcome and undo in one line. No scope expansion or external approval.
- Ask only for new goals/scope, money, outward communication, irreversible steps, user time or physical steps, and preferences. Outward includes speaking for the user, messages, email, posts and upstream or third-party issues, comments or PRs.
- Approved work covers routine OPC PRs, reviews, merges and syncs in the user’s own repos, never speaking for them or posting upstream or to third parties.
- One owner per item; other PMs give that PM input, not the user. Act on reviews; report plain outcomes, never findings.
