---
name: browser
description: "Route browser work through the Codex Chrome extension, then the Paseo native in-app browser, then Claude in Chrome. Never use Computer Use for web pages."
metadata:
  version: "1.5.0"
---

# Browser

Code first: when the task can be done through files, an API, a CLI, or a download or upload, do it that way. Drive the web UI only as the fallback.

Off-screen check: confirm that the task is done with a readback that does not re-read the same screen. Download the saved file and inspect it, read the setting back through the API or CLI, or open a different view. If only the screen is available, zoom or crop to the exact value and report that the check was visual.

| Task | Host or session | Path |
|---|---|---|
| Browse a website or use an existing desktop browser profile | Host with the intended profile and the Codex extension | Visible **browser worker (Codex extension)**. Use the Codex **chrome** plugin through `node_repl`. |
| Codex extension fails or is stopped | Connected Paseo browser host in the intended workspace | Use the Paseo native in-app browser if its context meets the task ([below](#paseo-native-in-app-browser)). |
| Paseo in-app browser is unavailable or its context cannot meet the task | Intended host and profile with authorized Claude in Chrome | Use the Claude Code Chrome fallback below. If it is unavailable, stop and report the blocker. |
| Run an authorized headless test without a person's browser profile | Approved test host | `$playwright` for the test only, not as a fallback for browser work. |
| Sign in | Supported browser and host | `$bw-login`, only when the task authorizes sign-in. For its CDP path, launch your own automation Chromium or Chrome profile in scratch, never the user's profiles. |
| Desktop app, OS settings or dialog, remote GUI session | Host with Computer Use | `screen` worker with Computer Use, under the rules below. |
| Read public X material | Supported host | `$browse-x`, only for X. |

Browser work follows this order: Codex Chrome extension, Paseo native in-app browser, Claude in Chrome. Never use Computer Use for web pages. Use Computer Use only for desktop apps or OS settings when the user asks or the task needs it: cover the screen first; stop at passwords, 2FA, UAC prompts and purchases; on family Macs only when idle, per the fleet runbook; on the user's PC only with the user's OK in that task. Never start or close the user's browsers without the user's OK. Never use a hidden shell job to browse. Keep browsing visible. Stop before buying, submitting, posting, or signing in unless the task authorizes that step. Before an authorized Send or Submit, take a fresh snapshot and verify the field contains exactly the intended text. If not, clear it, report it, and do not submit. Prefer clicking Send to pressing Enter.

A desktop worker drives only its own host’s browser. Route a cross-host task through the PM on the host with the needed profile. Check `references/local.md`, if installed beside this skill, for fleet profile availability.

## Start a browser worker (Codex extension)

Before launching, read the current published stop with `publishedWeeklyStop()` from the installed OPC skill's `scripts/route-inputs.mjs`. `codex` and `codex-other-unknown` mean Codex is stopped: skip the Codex extension launch and try the Paseo native in-app browser. A missing or expired stop, or exhausted included quota with usable credits, does not itself trigger the fallback. A `both` stop makes the existing browser-class resolver refuse; it does not by itself establish that the Paseo browser tools require Codex. Use an already eligible agent with those tools where available, without launching a stopped provider. If no eligible agent or suitable browser host is available, report the blocker and consider the Claude fallback only if Claude is not stopped. When `screen` or `opn-browser` resolves the Pi Sonnet stop route, that worker can use the Paseo browser tools.

From the installed OPC skill, `node scripts/route.mjs --class screen` resolves the worker profile (native Codex outside a Codex weekly stop). `screen` is the resolver's class ID, not permission to use Computer Use on browser tasks. Name the lane **browser worker (Codex extension)** and tell it to drive web pages only through the Codex **chrome** plugin. Verify the native Codex catalog serves the exact resolved model and the provider offers the `full-access` mode. Keep the worker visible on the host with the intended browser profile. Do not use the Codex **browser** plugin in Paseo or CLI; it is for the Codex app's in-app browser, not the extension.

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

In a user profile with a password manager extension, focusing a username or password field can open the manager's inline autofill menu, and the plugin then refuses every read, click and close with "another extension UI is open on this page". After focusing such a field, press Escape once before the next read. If the guard still fires, treat this as an extension failure. Follow the fallback below; for a separately authorized sign-in, `$bw-login` may use its own automation profile.

Tabs close at turn end. To leave a page for the user, call `await tab.markDeliverable()`, report the title and URL, and keep the worker until the user confirms. The extension cannot activate a tab for the user. Use `markHandoff()` instead to keep a tab for your own later turn. Close any other tabs you opened unless a named later step needs them; report tabs kept and why.

## Persistent routing and recovery

For recurring or unattended browser work, keep the fallback order and the required site, host, account and session context in the owning workflow's durable instructions. On each run, check the current provider stops and the availability of each path. If a path fails, preserve the failure and any verified state, then try the next eligible path without waiting for a separate instruction. Recheck the preferred path on the next run; do not permanently pin a fallback because of a transient failure. Report the path used and any remaining blocker to the owning PM. Do not restart or start a user's browser without the user's authorization, bypass sign-in or CAPTCHA rules, or expand the task to credentials or financial actions. A workflow's owner implements and verifies its own recovery; this routing rule alone does not repair a site or service.

## Paseo native in-app browser

After extension failure or a published Codex stop, stop the failed path and carry forward only verified page state. Use the Paseo browser tools in the intended workspace, selecting the intended connected host with `browser_list_hosts` and checking its context before accessing the site. Use an eligible agent that has those tools; do not assume the in-app browser requires Codex or substitute a stopped provider. Its session is distinct from a desktop browser profile: do not assume it shares cookies, accounts, extensions, or authenticated state. If the task requires an existing desktop profile or another context the in-app browser cannot provide, skip it and use Claude in Chrome. Do not transfer credentials or private page state to a different context without authorization. Keep the same visibility, sign-in, action, and privacy rules. If the in-app browser or a suitable host is unavailable, proceed to the Claude fallback.

## Claude Code Chrome fallback

Use this only after the Codex extension and Paseo in-app browser have failed or are unavailable, or when the in-app browser cannot provide the required context or desktop profile. Hand off only verified page state and stop the failed path before the fallback starts. Respect published provider stops; do not launch a stopped worker.

Use one visible Claude Code browser worker on the intended host, with working Chrome integration and an authorized profile. Verify the integration accesses only the intended browser and account before visiting the site. Use a fresh tab and preserve the same action limits. If the integration, profile access, or Claude usage is unavailable, report the blocker. Never fall back to Computer Use.

```sh
claude -p --chrome --allowedTools 'mcp__claude-in-chrome__*' -- '<task>'
```
