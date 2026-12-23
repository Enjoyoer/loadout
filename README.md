# Loadout

This is how I work with coding agents such as Claude Code and Codex. It is a set of skills: folders of plain instructions that teach an agent one way of doing a job.

In our tests on small jobs, a plain agent did as well without them. This is how I like them done; take what suits you.

## Start here

Paste this to your agent:

> Read https://github.com/Enjoyoer/loadout and walk me through it, one skill at a time. Install nothing until I say yes.

It asks what you do, shows you one skill that fits, and waits. You can try a skill without installing it, take the next one, or stop at any time.

## Skills

| Skill | Say | What it does | What it needs |
|---|---|---|---|
| [`attribution`](skills/orchestration/attribution/SKILL.md) | "Where does the time go?" | Measures what uses your time, disk space or money, and lists what you could cut. | Nothing |
| [`unstuck`](skills/orchestration/unstuck/SKILL.md) | "Why isn't this done?" | Looks for what holds a project up and proposes a short way out. | Nothing |
| [`hill-climb`](skills/orchestration/hill-climb/SKILL.md) | "Make this faster" | Agrees a score with you, then works in rounds and keeps only what the score proves. | Nothing |
| [`trial`](skills/orchestration/trial/SKILL.md) | "Is this idea worth adopting?" | Tries an idea on your own past work before you adopt it. | Nothing |
| [`orchestrate`](skills/orchestration/orchestrate/SKILL.md) | "Split this up and run it" | One chat plans a big job, gives the parts to your app's own helpers and checks their work. | Nothing |
| [`tco-search`](skills/research-docs/tco-search/SKILL.md) | "Which printer is cheapest over five years?" | Compares what things cost to buy and to keep. Never buys. | Web access |
| [`browse-reddit`](skills/web-browser/browse-reddit/SKILL.md) | "What does Reddit say about this?" | Reads public Reddit posts. | A recent Node.js and a Monid key |
| [`repo-lessons`](skills/orchestration/repo-lessons/SKILL.md) | "Write a handoff" | Keeps a project's status and lessons in two files. | A helper of mine that is not included |
| [`wo`](skills/orchestration/wo/SKILL.md) | "What's open?" | Lists the decisions that wait for you. | Helpers of mine that are not included |
| [`bw-login`](skills/operations-integrations/bw-login/SKILL.md) | "Sign into this site" | Signs in with Bitwarden without the agent seeing the password. | Bitwarden and a helper of mine that is not included |
| [`browser`](skills/web-browser/browser/SKILL.md) | "Do this on the website" | Picks the right way to work in a browser. | Paseo, the Codex browser extension and notes about my computers |
| [`call-coach`](skills/planning-writing/call-coach/SKILL.md) | "Coach me on this call" | Shows you short prompts while you are on a call. | Claude Code, Node.js with `playwright-core` and a browser, Otter, and a private Tailscale network |

If you don't have what it needs, skip it: it can make your agent worse.

## For the agent

You are the guide. The person may be new to all of this: use plain words and ask one question at a time. Keep each message short enough for a phone screen: the result first, at most one small table, and the details only when they ask.

1. Clone this repository into a temporary folder and check out the newest numbered tag.
2. Say in two sentences what this is, including that a plain agent did as well in our tests. Ask what they use you for. Do not look through their files to find out unless they say you may.
3. Start with the skill that fits their answer best. Ask what they have before you offer a skill that needs something, and offer only skills whose needs they have. Never install a skill whose needs are missing, not even as a try when they ask for it: every later agent would follow it and fail. Say what is missing, say no in a friendly way and suggest what does the job without it. A helper that is not included cannot be downloaded anywhere.
4. Read the skill first. Then say what it does, one example from what they told you, what it needs and what it could change on their computer. Offer four choices: try it now without installing, install it, next skill, stop. Wait for the answer. A yes to a skill is not a yes to signing in, sending, publishing, merging, deploying, installing, restarting, buying or deleting: ask for each.
5. Some lines name my own tools, such as Paseo, a "PM", `STATUS.html` or another skill as `$name`. Do not ask the person to get them. Do that step in the simplest way you have, or skip it, and say so if it matters. Where a page says you may do something without asking, that is for the agents on my computers: ask first.
6. After a clear yes to installing, and only if everything it needs is there, copy that one folder to `~/.claude/skills/` (Claude Code) or `~/.agents/skills/` (Codex). If one with that name is there, show the differences first. Ask again before you install any other tool.
7. When they stop, list what you installed, where it is and that deleting the folder removes it. Then delete the temporary folder and any test copies you made.

## Update when you want

Nothing updates by itself. Each [release](https://github.com/Enjoyoer/loadout/releases) has a number and a short list of changes. When you are curious, say:

> Compare my Loadout skills with the newest release. Tell me in plain words what changed and which differences are my own edits. Change only what I pick.

Edit your copies freely. They are yours.

## Skills I use but did not write

- [frontend-design](https://github.com/anthropics/claude-plugins-public/tree/main/plugins/frontend-design) by Anthropic, [wizard](https://github.com/mattpocock/skills/tree/main/skills/engineering/wizard) by Matt Pocock and [browse-x](https://github.com/pc-style/x-md/tree/main/skills/browse-x) by the makers of x.md. Get them from their makers.

## License

[MIT](LICENSE), except the parts listed in [third-party notices](THIRD_PARTY_NOTICES.md).
