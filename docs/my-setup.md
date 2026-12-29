# My setup, for reference

These three are built around my own computers. Read them for ideas, don't install them: your agent would follow them and fail.

| Skill | Say, and what it does | Why it won't work for you |
|---|---|---|
| [`wo`](../skills/orchestration/wo/SKILL.md) | "What's open?"<br>Lists the decisions that wait for you. | It runs on private scripts of mine, `open-item` and `open-page`, that are not included. |
| [`bw-login`](../skills/operations-integrations/bw-login/SKILL.md) | "Sign into this site"<br>Signs in with Bitwarden without the agent seeing the password. | It needs Bitwarden and private scripts of mine, `bw-login`, `bw-paste` and `ente-fill`, that are not included. |
| [`browser`](../skills/web-browser/browser/SKILL.md) | "Do this on the website"<br>Picks the right way to work in a browser. | It needs Paseo, the Codex browser extension and notes about my computers. |

You can't download the private scripts anywhere.

The skills you can install are in the [README](../README.md#skills).
