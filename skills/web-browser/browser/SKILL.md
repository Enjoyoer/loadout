---
name: browser
description: "Choose the right path for browser and computer-use work: Paseo browser, Helium, Chrome, Codex in-app browser, Claude Code, a logged-in site, or a desktop app."
metadata:
  version: "1.1.1"
---

# Browser

| Task | Host or session | Path |
|---|---|---|
| Browse a public site or an available signed-in Paseo tab | PM workspace with Paseo browser | Use Paseo `browser_*` tools. The PM keeps single clicks and read-only looks; delegate longer flows to one visible `screen` worker in place (`opn-browser`) sharing those tabs. |
| Use an existing desktop browser profile | Mac with Chrome or Helium, or Windows with Helium and the Codex extension | Visible Paseo `screen` worker, Codex **chrome** plugin through `node_repl`. |
| Use Codex's **browser** plugin / in-app browser | Codex app thread only | Use the app's browser tools. Never use this plugin in Paseo or CLI; it fails with “browser access host is unavailable”. |
| Desktop **chrome** plugin fails | Host with Claude Code Chrome integration and valid OAuth | Same visible worker runs the Claude Code fallback below. |
| Script a headless flow without a person's browser profile | Approved test host | `$playwright`. |
| Sign in | Supported browser and host | `$bw-login`, only when the task authorizes sign-in. For its CDP path, launch your own automation Chromium or Chrome profile in scratch, never the user's profiles. |
| Desktop app, OS settings or dialog, remote GUI session | Host with Computer Use | `screen` worker with Computer Use, under the rules below. |
| Read public X material | Supported host | `$browse-x`, only for X. |

Use the browser for web pages. Use computer use for desktop apps or OS settings when the user asks or the task needs it: cover the screen first; stop at passwords, 2FA, UAC prompts and purchases; on family Macs only when idle, per the fleet runbook; on the user's PC only with the user's OK in that task. Never start or close the user's browsers without the user's OK. Never use a hidden shell job to browse. Keep browsing visible. Stop before buying, submitting, posting, or signing in unless the task authorizes that step. Before an authorized Send or Submit, take a fresh snapshot and verify the field contains exactly the intended text. If not, clear it, report it, and do not submit. Prefer clicking Send to pressing Enter.

A desktop worker drives only its own host’s browser. Route a cross-host task through the PM on the host with the needed profile. Check `references/local.md`, if installed beside this skill, for fleet profile availability.

## Start the Paseo worker

Browser and computer-use tasks run on a `screen` worker: from the installed OPC skill, `node scripts/route.mjs --class screen` shows its native Codex route. Its in-place mode, sharing the PM's Paseo tabs, is `--class opn-browser`, with the same model settings. For the in-place mode, call `resolveWorkerRoute` and `buildInPlaceWorkerRequest` in the same process with `taskClass: 'opn-browser'` and the same lane. Pass native Codex `inspect_provider` with `list_models` rows as `capabilities.models` to the builder. Start the worker in the PM's workspace. The chosen model must appear exactly once and offer exactly one `full-access` mode and no other unattended mode. No Pi, owner override, surface override, native authorization override, target override, placement override, or route recording.

## Codex chrome plugin

In the worker's `node_repl`, `process` is unavailable. Use `nodeRepl.homeDir` on macOS. On Windows it can be null; use a `file:///C:/Users/<account>/...` URL with the actual account's plugin directory instead.

```js
const pluginPath = nodeRepl.homeDir + '/.codex/plugins/cache/openai-bundled/chrome/latest/scripts/browser-client.mjs';
const { setupBrowserRuntime } = await import(pluginPath);
const rt = await setupBrowserRuntime();
const browser = await rt.browsers.get('1'); // Use the ID of the intended browser from rt.browsers.list().
const tab = await browser.tabs.new();
await tab.goto(url);
```

Check Helium's own profile and native messaging registration if discovery fails. The desktop app need not stay open once the extension and native host are installed. A browser started before installation may need one authorized restart for discovery. Do not restart the Windows PC browser yourself.

In a user profile with a password manager extension, focusing a username or password field can open the manager's inline autofill menu, and the plugin then refuses every read, click and close with "another extension UI is open on this page". After focusing such a field, press Escape once before the next read. If the guard still fires, switch to your own automation profile (the `$bw-login` CDP path) instead.

Tabs close at turn end. To leave a page for the user, call `await tab.markDeliverable()`, report the title and URL, and keep the worker until the user confirms. The extension cannot activate a tab for the user. Use `markHandoff()` instead to keep a tab for your own later turn. Close any other tabs you opened unless a named later step needs them; report tabs kept and why.

## Claude Code fallback

In the same visible worker, use a fresh tab and keep the action limits above. Check integration OAuth before relying on this fallback.

```sh
claude -p --chrome --allowedTools 'mcp__claude-in-chrome__*' -- '<task>'
```
