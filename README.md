# Loadout

This is how I work with coding agents like Claude Code and Codex. It's a set of skills: folders of plain instructions that teach an agent one way of doing a job.

You write down once how you want a job done, like agreeing on a score first or asking before buying, and don't have to explain it every time.

## Install

Paste this to your agent:

```text
Read https://github.com/Enjoyoer/loadout/blob/main/docs/INSTALL.md
and walk me through it, one skill at a time.
Install nothing until I say yes.
```

It asks what you do, shows you one skill that fits, and waits. Try it without installing, take the next one, or stop whenever.

Or copy one yourself. Already have a skill with that name? Stop there, or you lose your edits. On a Mac or Linux, for Claude Code:

```bash
git clone https://github.com/Enjoyoer/loadout &&
mkdir -p ~/.claude/skills &&
cp -R loadout/skills/orchestration/attribution ~/.claude/skills/
```

For Codex, use `~/.agents/skills` instead of `~/.claude/skills`, in both lines.

## Skills

<img src="docs/images/loadout-overview.svg" width="560" alt="Nine skills in four groups: find out, do it, keep it, on a call">

| Skill | Say, and what it does | Needs |
|---|---|---|
| **Find out** | | |
| [`attribution`](skills/orchestration/attribution/SKILL.md) | "Where does the time go?"<br>Measures what uses your time, disk space or money, and lists what you could cut. | Nothing |
| [`unstuck`](skills/orchestration/unstuck/SKILL.md) | "Why isn't this done?"<br>Looks for what holds a project up and proposes a short way out. | Nothing |
| [`tco-search`](skills/research-docs/tco-search/SKILL.md) | "Which printer is cheapest over five years?"<br>Compares what things cost to buy and to keep. Never buys. | Web access |
| [`browse-reddit`](skills/web-browser/browse-reddit/SKILL.md) | "What does Reddit say about this?"<br>Reads public Reddit posts. | Node.js 22.18 or newer, a Monid key |
| [`trial`](skills/orchestration/trial/SKILL.md) | "Is this idea worth adopting?"<br>Tries an idea on your own past work before you adopt it. | Subagents or fresh chats |
| **Do it** | | |
| [`orchestrate`](skills/orchestration/orchestrate/SKILL.md) | "Split this up and run it"<br>Plans a big job, gives the parts to your app's own subagents and checks their work. | Nothing |
| [`hill-climb`](skills/orchestration/hill-climb/SKILL.md) | "Make this faster"<br>Agrees a score with you, then works in rounds and keeps only what the score proves. | Subagents or fresh chats |
| **Keep it** | | |
| [`repo-lessons`](skills/orchestration/repo-lessons/SKILL.md) | "Write a handoff"<br>Keeps a project's status and lessons in two files. | Nothing |
| **On a call** | | |
| [`call-coach`](skills/planning-writing/call-coach/SKILL.md) | "Coach me on this call"<br>Shows you short prompts while you are on a call. | Claude Code, Codex or similar, Node.js, playwright-core, a Chromium browser, Otter, Tailscale on both devices. Inside Paseo it only prepares the call |

A subagent is a second agent your app starts for one part of a job. A fresh chat is one that hasn't seen yours. [More on what each skill needs](docs/INSTALL.md#what-each-skill-needs).

Don't have what it needs? Skip it. It can make your agent worse.

## What you get back

A real run of `attribution` on a new Next.js project (`create-next-app` 16.5.3), installed and built once. The request: where does the disk space go, and what can I delete? Try each cut in a copy. The answer, shortened:

```text
Total: 522 MB.
Your own files: 0.3 MB of that.

next                     224 MB  43%
@next/swc, the compiler   94 MB  18%
eslint and its packages   89 MB  17%
all other packages        88 MB  17%
.next, the build output   26 MB   5%

Cuts, each tried in a copy:
- node_modules and .next: 521 MB.
  Back with npm ci and a build.
- eslint and its config: 90 MB, for good.
  Still builds, but you can't lint.
- .next/cache: 20 MB.
  Back after the next build.
```

## What we tested

In our tests on small jobs, a plain agent did as well without these skills. They don't make your agent smarter. They tell it how you like a job done. Two also bring a script: `browse-reddit` reads Reddit, and `call-coach` runs the page you see during a call.

## Just the rules

Just want everyday rules, no extra tools? See the [example AGENTS.md](examples/AGENTS.md). Copy the lines you like into `AGENTS.md` in your project folder (`CLAUDE.md` for Claude Code).

## Updates

Nothing updates by itself. When you want to check, [paste this prompt](docs/INSTALL.md#update-when-you-want). Edit your copies however you want. They're yours.

## My setup

`wo`, `bw-login` and `browser` are built around my own computers. [Read them for ideas](docs/my-setup.md), don't install them.

## Skills I use but didn't write

[frontend-design](https://github.com/anthropics/claude-plugins-public/tree/main/plugins/frontend-design) by Anthropic, [wizard](https://github.com/mattpocock/skills/tree/main/skills/engineering/wizard) by Matt Pocock and [browse-x](https://github.com/pc-style/x-md/tree/main/skills/browse-x) by the makers of x.md. Get them from the people who made them.

## License

[MIT](LICENSE), except the parts listed in [third-party notices](THIRD_PARTY_NOTICES.md).
