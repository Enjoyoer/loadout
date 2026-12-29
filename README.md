# Loadout

This is how I work with coding agents like Claude Code and Codex. It's a set of skills: folders of plain instructions that teach an agent one way of doing a job.

In our tests on small jobs, a plain agent did as well without them. What they're good for: you write down once how you want a job done, like agreeing on a score first or asking before buying, and don't have to explain it every time. This is how I like it done. Take what you like.

## Start here

Paste this to your agent:

> Read https://github.com/Enjoyoer/loadout and walk me through it, one skill at a time. Install nothing until I say yes.

It asks what you do, shows you one skill that fits, and waits. Try it without installing, take the next one, or stop whenever.

Just want everyday rules, no extra tools? See the [example AGENTS.md](examples/AGENTS.md). Copy the lines you like into `AGENTS.md` in your project folder (`CLAUDE.md` for Claude Code).

## Skills

| Skill | Say | What it does | What it needs |
|---|---|---|---|
| [`attribution`](skills/orchestration/attribution/SKILL.md) | "Where does the time go?" | Measures what uses your time, disk space or money, and lists what you could cut. | Nothing |
| [`unstuck`](skills/orchestration/unstuck/SKILL.md) | "Why isn't this done?" | Looks for what holds a project up and proposes a short way out. | Nothing |
| [`hill-climb`](skills/orchestration/hill-climb/SKILL.md) | "Make this faster" | Agrees a score with you, then works in rounds and keeps only what the score proves. | A fresh chat or subagent for each round's builder |
| [`trial`](skills/orchestration/trial/SKILL.md) | "Is this idea worth adopting?" | Tries an idea on your own past work before you adopt it. | A fresh chat or subagent for each replay |
| [`orchestrate`](skills/orchestration/orchestrate/SKILL.md) | "Split this up and run it" | One chat plans a big job, gives the parts to your app's own subagents and checks their work. | Nothing |
| [`repo-lessons`](skills/orchestration/repo-lessons/SKILL.md) | "Write a handoff" | Keeps a project's status and lessons in two files. | Nothing |
| [`tco-search`](skills/research-docs/tco-search/SKILL.md) | "Which printer is cheapest over five years?" | Compares what things cost to buy and to keep. Never buys. | Web access |
| [`browse-reddit`](skills/web-browser/browse-reddit/SKILL.md) | "What does Reddit say about this?" | Reads public Reddit posts. | Node.js 22.18 or newer and a Monid key; the skill says where to get one and how to set it |
| [`call-coach`](skills/planning-writing/call-coach/SKILL.md) | "Coach me on this call" | Shows you short prompts while you are on a call. | Claude Code, Codex or a similar agent, Node.js with `playwright-core` and a Chromium browser, Otter, and a private Tailscale network |

A subagent is a second agent your app starts for one part of a job. "Fresh" means it hasn't seen your chat. In `hill-climb`, a program or a person can score the work, but every round needs a fresh builder. `trial` needs fresh ones for the replays, and for judging and checking the results.

Don't have what it needs? Skip it. It can make your agent worse.

### My setup, for reference

These three are built around my own computers. Read them for ideas, don't install them.

| Skill | Say | What it does | What it needs |
|---|---|---|---|
| [`wo`](skills/orchestration/wo/SKILL.md) | "What's open?" | Lists the decisions that wait for you. | Private scripts of mine that are not included |
| [`bw-login`](skills/operations-integrations/bw-login/SKILL.md) | "Sign into this site" | Signs in with Bitwarden without the agent seeing the password. | Bitwarden and private scripts of mine that are not included |
| [`browser`](skills/web-browser/browser/SKILL.md) | "Do this on the website" | Picks the right way to work in a browser. | Paseo, the Codex browser extension and notes about my computers |

## For the agent

You are the guide. The person may be new to all of this: use plain words and ask one question at a time. Keep each message short enough for a phone screen: the result first, at most one small table, and the details only when they ask.

1. Clone this repository into a temporary folder and check out the newest numbered tag.
2. Say in two sentences what this is, including that a plain agent did as well in our tests. Ask what they use you for. Do not look through their files to find out unless they say you may.
3. Start with the skill that fits their answer best. Ask what they have before you offer a skill that needs something, and offer only skills whose needs they have. Leave out the ones under "My setup, for reference" unless they ask, and then only explain them. Never install a skill whose needs are missing, not even as a try when they ask for it: every later agent would follow it and fail. Say what is missing, say no in a friendly way and suggest what does the job without it. A private script that is not included cannot be downloaded anywhere.
4. Read the skill first. Then say what it does, one example from what they told you, what it needs and what it could change on their computer. Offer four choices: try it now without installing, install it, next skill, stop. Wait for the answer. A yes to a skill is not a yes to signing in, sending, publishing, merging, deploying, installing, restarting, buying or deleting: ask for each.
5. Some lines name my own tools, such as Paseo, a "PM", `open-item` or another skill as `$name`. Do not ask the person to get them. Do that step in the simplest way you have, or skip it, and say so if it matters. Where a page says you may do something without asking, that is for the agents on my computers: ask first.
6. After a clear yes to installing, check that the skill has everything it needs. Use `~/.claude/skills/<skill>` (Claude Code) or `~/.agents/skills/<skill>` (Codex). If that path already exists, show the differences and stop. Don't merge, overwrite or delete anything. Otherwise create that new folder and copy only the chosen skill into it. Record the skill name, installed tag and full path in `~/.loadout.md`, one line per skill; create that file if it is missing. Tell the person it is there. Ask again before installing any other tool.
7. When they stop, list what you installed and where. Suggest removing a folder only if you created it for this install and verified that it still matches the installed tag exactly, with no added files. Otherwise keep it and preserve any edits. Ask before deleting temporary copies.

## Update when you want

Nothing updates by itself. Each [release](https://github.com/Enjoyoer/loadout/releases) has a number and a short list of changes. When you want to check, say:

> Read `~/.loadout.md`, the note on my installed Loadout skills. If it is missing, look for an older note, ask me, and then write it there. For each skill, compare its recorded base tag (initially the installed tag) with the copy at its recorded path and with the latest release to separate my edits from upstream changes. Preserve my edits. Change only what I pick.
>
> After a verified full update, record the new base tag in `~/.loadout.md`. For partial, mixed or uncertain updates, mark the base unknown. If the base is missing or unknown, show local versus latest differences without attributing them until you verify an exact match to a release and record its tag.

Edit your copies however you want. They're yours.

## Skills I use but didn't write

- [frontend-design](https://github.com/anthropics/claude-plugins-public/tree/main/plugins/frontend-design) by Anthropic, [wizard](https://github.com/mattpocock/skills/tree/main/skills/engineering/wizard) by Matt Pocock and [browse-x](https://github.com/pc-style/x-md/tree/main/skills/browse-x) by the makers of x.md. Get them from the people who made them.

## License

[MIT](LICENSE), except the parts listed in [third-party notices](THIRD_PARTY_NOTICES.md).
