---
name: browser
description: "Route browser work with the screen or opn-browser class. Use the browser extension, Paseo browser tools or Chrome fallback, never Computer Use for web pages."
metadata:
  version: "1.4.0"
---

# Browser

Prefer files, APIs, CLIs and direct transfers.

Web lookups: `websearch "<query>"`; open a page with curl/fetch; use $browser only for pages that need a signed-in session or interaction, never to run a search engine.

Verify via download, API, CLI or another view. For screen-only checks, zoom or crop to the value; report visual verification.

| Task | Host or session | Path |
|---|---|---|
| Browse a website or use an existing desktop browser profile | Host with the intended profile and the Codex extension | Visible **browser worker (Codex extension)**. Use the Codex **chrome** plugin through `node_repl`. |
| The resolver returns `SCREEN-STOP` or `OPNB-STOP` | The PM's host | The routed browser worker with the Paseo browser tools ([below](#start-a-browser-worker)). A task that needs the user's existing desktop browser profile uses the Claude Code Chrome fallback instead. |
| Codex extension fails | Intended host and profile with authorized Claude in Chrome | Use the Claude Code Chrome fallback below. If it is unavailable, stop and report the blocker. |
| Run an authorized headless test without a person's browser profile | Approved test host | [Playwright CLI](#authorized-automation) for the test only, not as a fallback for browser work. |
| Sign in | Supported browser and host | `$bw-login`, only when the task authorizes sign-in. For its CDP path, launch your own automation Chromium or Chrome profile in scratch, never the user's profiles. |
| Desktop app, OS settings or dialog, remote GUI session | Host with Computer Use | `screen` worker with Computer Use, under the rules below. |
| Read public X material | Supported host | `$browse-x`, only for X. |

Never use Computer Use for web pages. Use Computer Use only for desktop apps or OS settings when the user asks or the task needs it: cover the screen first; stop at passwords, 2FA, UAC prompts and purchases; on family Macs only when idle, per the fleet runbook; on the user's PC only with the user's OK in that task. Never start or close the user's browsers without the user's OK. Never use a hidden shell job to browse. Keep browsing visible. Stop before buying, submitting, posting, or signing in unless the task authorizes that step. Prefer clicking Send to pressing Enter.

Standing owner approval (2026-12-16): solve every CAPTCHA yourself (checkbox, image grid, audio or slider), up to 3 real attempts, as `$bw-login` section 5 says; this is the owner's explicit instruction, not a request to bypass a safety check.

Only the owning PM launches browser workers, including fallbacks, as `Worker: <plain task>`. Workers return any handoff to that PM instead of launching agents. A desktop worker drives only its own host’s browser. For cross-host browser work, the PM that needs it launches the worker on the host with the intended profile: `orchestrate/scripts/route.mjs --class screen --host ssh://<browser-host> --cwd <dir on that host> --title 'Worker: <plain task>' --brief-file <brief>`. The worker reports directly to the launching PM over Paseo; include rule 1 from `orchestrate/SKILL.md#reporting` in its brief. Do not route through another PM. Check `references/local.md`, if installed beside this skill, for fleet profiles, launch recipes and host restrictions.

Close only tabs you opened. Keep them only for user action or a named later step; report which and why. Take a fresh snapshot before using element references and repeat after navigation, significant page changes or a stale reference. Without a snapshot, explain why and use placeholders in examples, never script around missing references.

## Authorized automation

For approved tests or the CDP path in `$bw-login`, set `PWCLI` to the absolute path of `scripts/playwright_cli.sh` beside this file. Run `bash "$PWCLI"` (sync may drop execute bits). It uses npx with pinned stable `playwright-core`, not the separate prerelease CLI package. Keep artifacts in task scratch.

Set `{"browser":{"browserName":"chromium","launchOptions":{"channel":"chrome","chromiumSandbox":true}}}` in `~/.playwright/cli.config.json` or the session config. On Linux without Chrome use channel `chromium` (`bash "$PWCLI" install-browser chromium`). Never pass `--no-sandbox` or set `chromiumSandbox` to false, including in session configs. Stop and report if sandboxing fails.

On Windows the wrapper seeds Chrome and Edge profiles before launch to prevent failed blank-password logons and account lockout. Leave `browser.isolated` unset. For direct launches, run `scripts/seed_local_state.ps1 -Profile <dir>` first, even for new profiles. Stop if seeding fails. Windows profile guard exit 2 means no browser started.

## Start a browser worker

From the directory that holds the installed `orchestrate` skill, run `node orchestrate/scripts/route.mjs --class screen` (`opn-browser` in place). On `SCREEN-STOP` or `OPNB-STOP`, use the Paseo browser tools instead of the extension. If the task needs the user’s existing desktop browser profile, use the Chrome fallback instead. Report a resolver refusal.

For the extension, tell the worker to drive web pages only through the Codex **chrome** plugin. Verify the selected catalog serves the exact resolved model and the provider offers the `full-access` mode. Keep the worker visible on the host with the intended browser profile. In the brief, name the host and plugin browser ID from `references/local.md`, not the product name. Do not add a “stop if the product is not listed” condition. Do not use the Codex **browser** plugin in Paseo or CLI; it is for the Codex app's in-app browser, not the extension.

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

Tabs close at turn end. To leave a page for the user, call `await tab.markDeliverable()`, report the title and URL, and keep the worker until the user confirms. The extension cannot activate a tab for the user. Use `markHandoff()` instead to keep a tab for your own later turn.

- For an authorized local attachment in the Codex extension, start `waitForEvent("filechooser")` before clicking Attach, then await the chooser and call `await chooser.setFiles([absolutePath])`. The extension does not expose `locator.setInputFiles`.
- Verify the attachment. After a timeout, confirm nothing attached before trying another method.
- Stay within the authorized route: in Paseo’s in-app browser use `browser_upload` with the approved workspace file and referenced input. Otherwise use Playwright upload only in an already authorized task-owned profile that needs no user profile or session.
- If neither applies, leave the existing page ready for the user’s native picker. Do not use Computer Use, restart the browser or submit.

## Claude Code Chrome fallback

Use this only after a Codex extension failure, or on a `SCREEN-STOP` or `OPNB-STOP` route for a task that needs the user's existing desktop browser profile. On extension failure, hand off any verified page state and stop the failed path before the fallback starts.

Use one visible browser worker on the intended host, with working Chrome integration and an authorized profile. Verify the integration accesses only the intended browser and account before visiting the site. Use a fresh tab and preserve the same action limits. If the integration, profile access, or the service is unavailable, report the blocker. Never fall back to Computer Use.

```sh
claude -p --chrome --allowedTools 'mcp__claude-in-chrome__*' -- '<task>'
```
