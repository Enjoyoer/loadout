---
name: browser
description: "Route browser work to a Codex extension browser worker; during Codex weekly stops use the routed Pi Sonnet worker. Fallback: Claude in Chrome. Never Computer Use for web pages."
metadata:
  version: "1.4.0"
---

# Browser

Code first: when the task can be done through files, an API, a CLI, or a download or upload, do it that way. Drive the web UI only as the fallback.

Off-screen check: confirm that the task is done with a readback that does not re-read the same screen. Download the saved file and inspect it, read the setting back through the API or CLI, or open a different view. If only the screen is available, zoom or crop to the exact value and report that the check was visual.

| Task | Host or session | Path |
|---|---|---|
| Browse a website or use an existing desktop browser profile | Host with the intended profile and the Codex extension | Visible **browser worker (Codex extension)**. Use the Codex **chrome** plugin through `node_repl`. |
| A fresh published weekly stop marks Codex `blocked: true` | The PM's host | The routed Pi Sonnet browser worker with the Paseo browser tools ([below](#start-a-browser-worker-codex-extension)). A task that needs the user's existing desktop browser profile uses the Claude Code Chrome fallback instead. |
| Codex extension fails | Intended host and profile with authorized Claude in Chrome | Use the Claude Code Chrome fallback below. If it is unavailable, stop and report the blocker. |
| Run an authorized headless test without a person's browser profile | Approved test host | `$playwright` for the test only, not as a fallback for browser work. |
| Sign in | Supported browser and host | `$bw-login`, only when the task authorizes sign-in. For its CDP path, launch your own automation Chromium or Chrome profile in scratch, never the user's profiles. |
| Desktop app, OS settings or dialog, remote GUI session | Host with Computer Use | `screen` worker with Computer Use, under the rules below. |
| Read public X material | Supported host | `$browse-x`, only for X. |

Browser work uses the Codex extension, the routed Pi Sonnet worker's Paseo browser tools during a Codex weekly stop, or the Claude in Chrome fallback, never Computer Use. Use Computer Use only for desktop apps or OS settings when the user asks or the task needs it: cover the screen first; stop at passwords, 2FA, UAC prompts and purchases; on family Macs only when idle, per the fleet runbook; on the user's PC only with the user's OK in that task. Never start or close the user's browsers without the user's OK. Never use a hidden shell job to browse. Keep browsing visible. Stop before buying, submitting, posting, or signing in unless the task authorizes that step. Before an authorized Send or Submit, take a fresh snapshot and verify the field contains exactly the intended text. If not, clear it, report it, and do not submit. Prefer clicking Send to pressing Enter.

Only the owning PM launches browser workers, including fallbacks, as `Worker: <plain task>`. Workers return any handoff to that PM instead of launching agents. A desktop worker drives only its own host’s browser. For cross-host browser work, the PM that needs it launches the worker directly on the host with the intended profile using `paseo run --host ssh://<browser-host> --title 'Worker: <plain task>'`. Use a working directory on the target host; do not inherit the caller's local workspace ID. Pass the exact model, effort and mode verified for that host. The worker reports directly to the launching PM over Paseo; include rule 1 from `orchestrate/SKILL.md#reporting` in its brief. Do not route through another PM. Check `references/local.md`, if installed beside this skill, for fleet profiles, launch recipes and host restrictions.

## Start a browser worker (Codex extension)

Before launching, read the current published stop with `publishedWeeklyStop()` from the installed OPC skill's `scripts/route-inputs.mjs`. `codex` and `codex-other-unknown` mean Codex is stopped: skip the Codex extension launch. `node scripts/route.mjs --class screen` (or `opn-browser` in place) then resolves Pi `fleet/claude-sonnet-5-5` high, Fast off; start that worker as the browser worker and tell it to drive web pages with the Paseo browser tools. If the task needs the user's existing desktop browser profile, use the Claude Code Chrome fallback instead. `both` means neither path can start; report the stop (the resolver refuses with `browser-codex-stop`). A missing or expired stop, or exhausted included quota with usable credits, does not itself trigger the fallback.

From the installed OPC skill, `node scripts/route.mjs --class screen` resolves the worker profile (native Codex outside a Codex weekly stop). `screen` is the resolver's class ID, not permission to use Computer Use on browser tasks. Title the agent `Worker: <plain task>` and tell it to drive web pages only through the Codex **chrome** plugin. Verify the native Codex catalog serves the exact resolved model and the provider offers the `full-access` mode. Keep the worker visible on the host with the intended browser profile. In the brief, name the host and plugin browser ID from `references/local.md`, not the product name. Do not add a “stop if the product is not listed” condition. Do not use the Codex **browser** plugin in Paseo or CLI; it is for the Codex app's in-app browser, not the extension.

## Codex chrome plugin

In the worker's `node_repl`, `process` is unavailable. Use `nodeRepl.homeDir` on macOS. On Windows it can be null; use a `file:///C:/Users/<account>/...` URL with the actual account's plugin directory instead.

```js
const pluginPath = nodeRepl.homeDir + '/.codex/plugins/cache/openai-bundled/chrome/latest/scripts/browser-client.mjs';
const { setupBrowserRuntime } = await import(pluginPath);
const rt = await setupBrowserRuntime();
const browsers = await rt.browsers.list();
const browser = await rt.browsers.get(browserId);
const tab = await browser.tabs.new();
await tab.goto(url);
```

The plugin lists browsers by engine, not product. A Chromium browser such as Helium appears as `Chrome`, type `extension`. Set `browserId` to the host's ID from `references/local.md`, or to the sole entry's ID if no ID is recorded there. Do not stop because the product name is missing. If the list is empty or `tabs.new()` fails, stop and report the list. If the plugin file is missing, this host has no Codex extension. Do not try another path on this host; ask your PM for a worker on the host with the profile in `references/local.md`. Report that no list was available.

In a user profile with a password manager extension, focusing a username or password field can open the manager's inline autofill menu, and the plugin then refuses every read, click and close with "another extension UI is open on this page". After focusing such a field, press Escape once before the next read. If the guard still fires, treat this as an extension failure. Follow the fallback below; for a separately authorized sign-in, `$bw-login` may use its own automation profile.

Tabs close at turn end. To leave a page for the user, call `await tab.markDeliverable()`, report the title and URL, and keep the worker until the user confirms. The extension cannot activate a tab for the user. Use `markHandoff()` instead to keep a tab for your own later turn. Close any other tabs you opened unless a named later step needs them; report tabs kept and why.

- For an authorized local attachment in the Codex extension, start `waitForEvent("filechooser")` before clicking Attach, then await the chooser and call `await chooser.setFiles([absolutePath])`. The extension does not expose `locator.setInputFiles`.
- Verify the attachment. After a timeout, confirm nothing attached before trying another method.
- Stay within the authorized route: in Paseo’s in-app browser use `browser_upload` with the approved workspace file and referenced input. Otherwise use Playwright upload only in an already authorized task-owned profile that needs no user profile or session.
- If neither applies, leave the existing page ready for the user’s native picker. Do not use Computer Use, restart the browser or submit.

## Claude Code Chrome fallback

Use this only after a Codex extension failure, or during a fresh published Codex weekly stop for a task that needs the user's existing desktop browser profile. On extension failure, hand off any verified page state and stop the failed path before the fallback starts. On a weekly stop, start the fallback directly; do not launch a stopped Codex worker to invoke it.

Use one visible Claude Code browser worker on the intended host, with working Chrome integration and an authorized profile. Verify the integration accesses only the intended browser and account before visiting the site. Use a fresh tab and preserve the same action limits. If the integration, profile access, or Claude usage is unavailable, report the blocker. Never fall back to Computer Use.

```sh
claude -p --chrome --allowedTools 'mcp__claude-in-chrome__*' -- '<task>'
```
