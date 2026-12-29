---
name: browser
description: "Route browser work with the screen or opn-browser class. Use the browser extension or Paseo browser tools for web pages."
metadata:
  version: "1.4.1"
---

# Browser

Read `references/local.md` first if installed. Unless the user, global rules or local instructions explicitly authorize the action, ask through the main PM (directly in a standalone chat) before merging, archiving, deploying, publishing, installing, restarting, signing in, sending or deleting. Host bans always apply. Money, accounting writes, outward actions and irreversible steps (including unrecoverable deletions) require specific user authorization. Send as the user only on a task request or their scoped written project exception. Never start a browser or Playwright on a prohibited host, even headless or seeded. Use only explicitly permitted existing sessions there.

Prefer files, APIs, CLIs and direct transfers.

Never use browser automation to run a search engine.

Verify via download, API, CLI or another view. For screen-only checks, zoom or crop to the value; report visual verification.

| Task | Host or session | Path |
|---|---|---|
| Browse a website or use an existing desktop browser profile | Host with the intended profile and the Codex extension | Visible **browser worker (Codex extension)**. Use the Codex **chrome** plugin through `node_repl`. |
| The resolver returns a non-Codex browser route | The PM's host | The routed browser worker with the Paseo browser tools ([below](#start-a-browser-worker)). If the task needs the user's existing desktop browser profile, report the blocker instead. |
| Codex extension fails | Same host | Stop and report the blocker to the PM. |
| Run an authorized headless test without a person's browser profile | Approved test host | [Playwright](#authorized-automation) for the test only, not as a fallback for browser work. |
| Sign in | Supported browser and host | `$bw-login`, as your owner's instructions allow. For its CDP path, only on an allowed host, launch your own automation Chromium or Chrome profile in scratch, never the user's profiles. |
| Desktop app, OS settings or dialog, remote GUI session | Host with Computer Use | `screen` worker with Computer Use, under the rules below. |
| Read public X material | Supported host | `$browse-x`, if installed, only for X. |

Never use Computer Use for web pages. Use Computer Use only for desktop apps or OS settings when the user asks or the task needs it: cover the screen first; stop at UAC or administrator prompts and purchases; sign in only through `$bw-login`; on family Macs only when idle, per the fleet runbook; on the user's PC only with the user's OK in that task. Never start or close the user's browsers without the user's OK. Never use a hidden shell job to browse. Keep browsing visible. Stop before buying, submitting or posting unless the task authorizes that step. Prefer clicking Send to pressing Enter.

CAPTCHA, codes and approvals: follow your owner's instructions; without any, stop and ask. Marketplace research tools stop at a challenge and use another source.

Only the owning PM launches browser workers, as `Worker: <plain task>`. Workers return any handoff to that PM instead of launching agents. A desktop worker drives only its own host’s browser. For cross-host browser work, the PM that needs it launches the worker on the host with the intended profile, if the Paseo part of `orchestrate` is installed: `orchestrate/scripts/route.mjs --class screen --host ssh://<browser-host> --cwd <dir on that host> --title 'Worker: <plain task>' --brief-file <brief>`. The worker reports directly to the launching PM over Paseo; include rule 1 from `orchestrate/paseo.md#reporting` in its brief. Do not route through another PM. Check `references/local.md`, if installed beside this skill, for fleet profiles, launch recipes and host restrictions.

Close only tabs you opened. Keep them only for user action or a named later step; report which and why. Take a fresh snapshot before using element references and repeat after navigation, significant page changes or a stale reference. Without a snapshot, explain why and use placeholders in examples, never script around missing references.

## Authorized automation

A headless VM without the Codex **chrome** plugin cannot use the desktop extension route. For an authorized profile-free test there, use `heavy --browser` as the outermost job with sandboxed Playwright (`chromiumSandbox: true`) and a fresh, unique profile in task scratch. See `references/local.md` for the pinned package path and launch recipe. Close the context and remove the profile afterward. Stop and report sandbox failures. This is not a fallback for a missing profile or session.

For approved tests or the CDP path in `$bw-login`, set `PWCLI` to the absolute path of `scripts/playwright_cli.sh` beside this file. Run `bash "$PWCLI"` (sync may drop execute bits). It uses npx with pinned stable `playwright-core`, not the separate prerelease CLI package. Keep artifacts in task scratch.

Set `{"browser":{"browserName":"chromium","launchOptions":{"channel":"chrome","chromiumSandbox":true}}}` in `~/.playwright/cli.config.json` or the session config. On Linux without Chrome use channel `chromium` (`bash "$PWCLI" install-browser chromium`). Never pass `--no-sandbox` or set `chromiumSandbox` to false, including in session configs. Stop and report if sandboxing fails.

Only where host policy permits Windows launches, the wrapper seeds Chrome and Edge profiles before launch to prevent failed blank-password logons and account lockout. Leave `browser.isolated` unset. For direct launches, run `scripts/seed_local_state.ps1 -Profile <dir>` first, even for new profiles. Stop if seeding fails. Windows profile guard exit 2 means no browser started.

## Start a browser worker

If the Paseo part of `orchestrate` is installed, run from the directory that holds it `node orchestrate/scripts/route.mjs --class screen` (`opn-browser` in place). On a non-Codex browser route, use the Paseo browser tools instead of the extension. Report a resolver refusal.

For the extension, tell the worker to drive web pages only through the Codex **chrome** plugin. Verify the selected catalog serves the exact resolved model and the provider offers the `full-access` mode. Keep the worker visible on the host with the intended browser profile. In the brief, name the host and the browser's `metadata.extensionInstanceId` from `references/local.md`, not the product name. Do not add a “stop if the product is not listed” condition. Do not use the Codex **browser** plugin in Paseo or CLI; it is for the Codex app's in-app browser, not the extension.

## Codex chrome plugin

**Paseo workers: use `node_repl` for all browser and extension access, never `cua_repl`.** `cua_repl` runs with `--require-browser-access` and needs `BROWSER_USE_ACCESS_PIPE_PATH` and `BROWSER_USE_ACCESS_VERIFYING_IDENTITY`, which only the Codex desktop app sets. If you see "The browser access host is unavailable", you called `cua_repl`. The browser and extension are not down: switch to `node_repl` at once and continue. Do not report a blocker for this error.

In `node_repl`, use the session’s live **chrome** client path if available. Otherwise import `chromeClient` from the installed `scripts/chrome-client.mjs` by absolute file URL. Pass the plugin root URL (trailing slash) to find the newest numeric version with a client. `process` is unavailable. If `nodeRepl.homeDir` is null on Windows, use `new URL('file:///C:/Users/<account>/.codex/plugins/cache/openai-bundled/chrome/')` for `chromeRoot`.

```js
const { pathToFileURL } = await import('node:url');
const { chromeClient } = await import('file:///absolute/path/to/browser/scripts/chrome-client.mjs');
const chromeRoot = pathToFileURL(nodeRepl.homeDir + '/.codex/plugins/cache/openai-bundled/chrome/');
const pluginPath = await chromeClient(chromeRoot);
const { setupBrowserRuntime } = await import(pluginPath);
const rt = await setupBrowserRuntime();
const browsers = await rt.browsers.list();
const browser = await rt.browsers.get(browserId);
const tab = await browser.tabs.new();
await tab.goto(url);
```

The plugin lists browsers by engine, not product. A Chromium browser such as Helium appears as `Chrome`, type `extension`. Set `browserId` to the ID of the row whose `metadata.extensionInstanceId` matches `references/local.md`, or to the sole entry's ID if none is recorded there. Do not stop because the product name is missing. If the list is empty or `tabs.new()` fails, stop and report the list. If the plugin file is missing, this host has no Codex extension. Do not try another path on this host; ask your PM for a worker on the host with the profile in `references/local.md`. Report that no list was available.

In a user profile with a password manager extension, focusing a username or password field can open the manager's inline autofill menu, and the plugin then refuses every read, click and close with "another extension UI is open on this page". After focusing such a field, press Escape once before the next read. If the guard still fires, treat this as an extension failure and report it; for a sign-in, `$bw-login` may use its own automation profile.

Tabs close at turn end. To leave a page for the user, call `await tab.markDeliverable()`, report the title and URL, and keep the worker until the user confirms. The extension cannot activate a tab for the user. Use `markHandoff()` instead to keep a tab for your own later turn.

- For an authorized local attachment in the Codex extension, start `waitForEvent("filechooser")` before clicking Attach, then await the chooser and call `await chooser.setFiles([absolutePath])`. The extension does not expose `locator.setInputFiles`.
- Verify the attachment. After a timeout, confirm nothing attached before trying another method.
- Stay within the authorized route: in Paseo’s in-app browser use `browser_upload` with the approved workspace file and referenced input. Otherwise use Playwright upload only in an already authorized task-owned profile that needs no user profile or session.
- If neither applies, leave the existing page ready for the user’s native picker. Do not use Computer Use, restart the browser or submit.
