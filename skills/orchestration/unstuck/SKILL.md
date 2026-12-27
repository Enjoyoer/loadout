---
name: unstuck
description: "Find out why a project is stalled and plan the shortest way out. Use when a project is stuck, someone asks why it still isn't done, the scope keeps growing, or they wonder whether to start over."
---

# Unstuck

Read `references/local.md` first if it exists. If you worked on this project yourself, hand the review to a fresh agent, or say so in the report. Change nothing until the user answers: no code, commits, installs or messages to others.

## 1. Measure

In as few commands as you can, before reading anyone's explanation. Count logs with commands (`grep -c`, `sort | uniq -c`) instead of reading them; open only files the numbers point to.

- How often the core goal really worked end to end, from logs, records or the user, never from tests. Date the last success and what changed after it.
- Lines of code and of tests, commits per week, places the code refuses to run, pull requests and review rounds. Say what you could not reach.
- Tests that caught a real bug, against tests that only restate the code.

Then read the notes and history. Every account, the user's included, is a claim to check.

## 2. Judge

Date each jump in scope that the goal did not need. Test these against the numbers and the likeliest rival explanation:

- (a) The cause is a loop, such as checks that refuse by default plus reviews that reward adding more.
- (b) A rewrite would fail the same way.
- (c) Cutting down to the proven core is fastest. Proven means by live runs or tests that caught real bugs.
- (d) An existing tool already does the hard part.
- (e) Step back: is this the right design at all? Name the simplest setup a newcomer would choose today for the same goal (stock or vendor tools, a managed service, a short script) and compare it with the current one on the measured numbers: live successes, failure rate, lines, upkeep, security. Include how the project treats what its own earlier versions left behind.

## 3. Report

One short reply, no file:

1. The cause in one line, and what evidence would change it.
2. A small table: key numbers and dated scope jumps.
3. A line each on (a) to (e), inconclusive ones included; answer starting over directly: keep, cut down or replace. A line on how the user's own rules or requests fed the problem, or that the numbers show they did not.
4. The shortest path to one real end-to-end success.
5. The user's decisions, numbered, each with a recommended default, so "yes to all" is a full answer: what to delete and keep, and any that apply of branches and pull requests to close, rules to change, a tool to adopt and its license, review needed, agents to stop, and what may touch production or real accounts.

## 4. After the answer

Do only what was approved: delete down to the proven core first, new tools separately. Merge only when tests are green, the core still runs and the code shrank. Add no checks until the core has run once, live. Then take over, or keep reviewing if the user prefers.
