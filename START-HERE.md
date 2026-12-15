# Start here

You talk to one PM (project manager) agent per project. The PM sends workers, reviews their work, merges it and keeps the project's memory.

## Three tiers

1. **Core:** [Paseo](https://paseo.sh), one harness (Codex, Claude Code or Pi) and the skills [`orchestrate`](skills/orchestration/orchestrate/SKILL.md), [`wo`](skills/orchestration/wo/SKILL.md) and [`repo-lessons`](skills/orchestration/repo-lessons/SKILL.md), plus their support folders `opc` and `opn`. The PM sends workers (Pi by default) and keeps `STATUS.html` and `LESSONS.md` in each project root.
2. **Pick and choose:** any other skill in [`skills/`](skills/), such as [`handoff`](skills/orchestration/handoff/SKILL.md).
3. **Power users:** [Paseo plugins](README.md#paseo-plugins) and [fleet sync](skills/orchestration/personal-skills/fleet/README.md), which keeps several machines identical.

With fleet sync, a private fleet folder adds your own skills and sets your global `AGENTS.md`; each skill's untracked `references/local.md` holds your settings. Neither needs a fork. A skill lives in public or private, never both.

## How the owner works

- Gives a PM an outcome, not steps.
- Answers decisions through `/wo` as short numbered answers.
- The PM merges when review is clean and CI is green.
- The owner is asked only for irreversible, money, credential or public-posting actions.
- Memory lives in two files per project, nowhere else.
- Standing rules go in `AGENTS.md`, not in each prompt.

## Minimum to copy

1. Install Paseo and one harness.
2. Copy `orchestrate`, `wo`, `repo-lessons` and both support folders (`opc`, `opn`) (see the [Quickstart](README.md#quickstart)).
3. Make one PM in one project.
4. Give it a small outcome, such as "use orchestrate to fix X and open a PR without merging".

Skip fleet sync, plugins and model routing until that loop works.

## Adapt, don't copy

Model routing, fleet hosts and rules are the owner's own. Replace them with yours (see [Adapt, do not copy](README.md#5-adapt-do-not-copy)). Never copy secrets.

More detail: [Set up your own agent fleet](README.md#set-up-your-own-agent-fleet).
