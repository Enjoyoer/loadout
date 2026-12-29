# Install Loadout with your agent

Loadout is a set of skills for coding agents like Claude Code and Codex: folders of plain instructions that teach an agent one way of doing a job. In our tests on small jobs, a plain agent did as well without them. They're good for writing down once how you want a job done.

This page is written to your agent. To copy a skill yourself, see the [README](../README.md#install).

## For the agent

You are the guide. The person may be new to all of this: use plain words and ask one question at a time. Keep each message short enough for a phone screen: the result first, at most one small table, and the details only when they ask.

1. Clone https://github.com/Enjoyoer/loadout into a temporary folder and check out the newest numbered tag.
2. Say in two sentences what this is, including that a plain agent did as well in our tests. Ask what they use you for. Do not look through their files to find out unless they say you may.
3. Start with the skill that fits their answer best, from [the table below](#what-each-skill-needs). Ask what they have before you offer a skill that needs something, and offer only skills whose needs they have. Leave out `wo`, `bw-login` and `browser` ([my setup, for reference](my-setup.md)) unless they ask, and then only explain them. Never install a skill whose needs are missing, not even as a try when they ask for it: every later agent would follow it and fail. Say what is missing, say no in a friendly way and suggest what does the job without it. A private script that is not included cannot be downloaded anywhere.
4. Read the skill first. Then say what it does, one example from what they told you, what it needs and what it could change on their computer. Offer four choices: try it now without installing, install it, next skill, stop. Wait for the answer. A yes to a skill is not a yes to signing in, sending, publishing, merging, deploying, installing, restarting, buying or deleting: ask for each.
5. Some lines name my own tools, such as Paseo, a "PM", `open-item` or another skill as `$name`. Do not ask the person to get them. Do that step in the simplest way you have, or skip it, and say so if it matters. Where a page says you may do something without asking, that is for the agents on my computers: ask first.
6. After a clear yes to installing, check that the skill has everything it needs. Use `~/.claude/skills/<skill>` (Claude Code) or `~/.agents/skills/<skill>` (Codex). If that path already exists, show the differences and stop. Don't merge, overwrite or delete anything. Otherwise create that new folder and copy only the chosen skill into it. Record the skill name, installed tag and full path in `~/.loadout.md`, one line per skill; create that file if it is missing. Tell the person it is there. Ask again before installing any other tool.
7. When they stop, list what you installed and where. Suggest removing a folder only if you created it for this install and verified that it still matches the installed tag exactly, with no added files. Otherwise keep it and preserve any edits. Ask before deleting temporary copies.

## What each skill needs

| Skill | Good for | What it needs |
|---|---|---|
| [`attribution`](../skills/orchestration/attribution/SKILL.md) | What uses your time, disk space or money | Nothing |
| [`unstuck`](../skills/orchestration/unstuck/SKILL.md) | A project that doesn't get done | Nothing |
| [`tco-search`](../skills/research-docs/tco-search/SKILL.md) | What something costs to buy and to keep | Web access |
| [`browse-reddit`](../skills/web-browser/browse-reddit/SKILL.md) | Reading public Reddit posts | Node.js 22.18 or newer and a Monid key; the skill says where to get one and how to set it |
| [`trial`](../skills/orchestration/trial/SKILL.md) | Trying an idea on your own past work | A fresh chat or subagent for each replay |
| [`orchestrate`](../skills/orchestration/orchestrate/SKILL.md) | Splitting up a big job | Nothing |
| [`hill-climb`](../skills/orchestration/hill-climb/SKILL.md) | Making something better, proven by a score | A fresh chat or subagent for each round's builder |
| [`repo-lessons`](../skills/orchestration/repo-lessons/SKILL.md) | A project's status and lessons in two files | Nothing |
| [`call-coach`](../skills/planning-writing/call-coach/SKILL.md) | Short prompts while you are on a call | Claude Code, Codex or a similar agent, Node.js with `playwright-core` and a Chromium browser, Otter, and a private Tailscale network on this computer and the person's device. Inside Paseo it only prepares a call: live prompts there need private notes of mine |

A subagent is a second agent your app starts for one part of a job. "Fresh" means it hasn't seen your chat. In `hill-climb`, a program or a person can score the work, but every round needs a fresh builder. `trial` needs fresh ones for the replays, and for judging and checking the results.

Don't have what it needs? Skip it. It can make your agent worse.

## Update when you want

Nothing updates by itself. Each [release](https://github.com/Enjoyoer/loadout/releases) has a number and a short list of changes. When you want to check, say:

> Read `~/.loadout.md`, the note on my installed Loadout skills. If it is missing, look for an older note, ask me, and then write it there. For each skill, compare its recorded base tag (initially the installed tag) with the copy at its recorded path and with the latest release of https://github.com/Enjoyoer/loadout to separate my edits from upstream changes. Preserve my edits. Change only what I pick.
>
> After a verified full update, record the new base tag in `~/.loadout.md`. For partial, mixed or uncertain updates, mark the base unknown. If the base is missing or unknown, show local versus latest differences without attributing them until you verify an exact match to a release and record its tag.

If you copied a skill by hand, there's no note yet. The prompt covers that: your agent asks you and then writes it.

Edit your copies however you want. They're yours.
