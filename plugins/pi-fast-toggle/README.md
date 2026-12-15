# Pi Fast toggle

Per-agent composer controls. Requires **Paseo 0.21.3 or newer**. Fast requests a service tier for eligible Pi agents. Effort offers the selected model's advertised thinking levels for any provider. Neither changes models, global provider defaults, prompts, or other agents. Fast never changes thinking; Effort never changes labels.

## Keyboard shortcuts: desktop and web only

**Before using the Fast shortcut, clear or rebind Toggle focus mode in Settings > Keyboard shortcuts.** When this was checked on an older Paseo, that action used the same keys and its earlier window-capture listener won. This plugin does not change settings or override that router. Click **Fast** when the prerequisite is not met.

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Toggle Fast for the focused composer | Ctrl+Shift+F | Cmd+Shift+F |
| Open the plugin-owned Thinking level menu | Ctrl+Shift+M | Cmd+Shift+M |

Use exactly these modifiers, without Alt or an additional Ctrl/Cmd. Focus the composer input or its Effort pill first. A visible agent, transcript, body, or last-used pane is not a keyboard target. Hidden tabs, terminals, editors, unrelated fields, menus and dialogs do not qualify. Plain Ctrl/Cmd+F is unchanged. Repeated owned presses do not start another action.

The new shortcuts and Effort UI are desktop/browser only; the existing mobile Fast pill is unchanged. Browser chrome or DevTools can consume shortcuts before the page sees them, including Chromium profile switching and Firefox responsive design mode on Ctrl+Shift+M. Custom Paseo bindings may also conflict. Clickable pills remain the fallback.

## Thinking level

- Effort is a stable pill for each non-archived workspace agent, including providers without Fast. The menu opens immediately with **Loading effort...**, then uses that agent's provider catalog and working directory on the same host. It is not Paseo's built-in effort picker.
- Model IDs match exactly, or by a unique advertised alias. An unset model uses only a unique explicit catalog default. Missing/ambiguous models or empty options show an unavailable state without writing anything. Option IDs, labels and ordering come from the catalog, not a fixed low/medium/high list.
- A check marks the requested level. With no requested level, the effective level or explicit catalog default is marked **default**. Unknown current levels get no invented checkmark. A different effective level is shown separately. One-option catalogs remain visible.
- Up/Down wrap, Home/End jump and Enter applies the highlighted row. Selecting an already requested level closes without a write. During **Applying...**, options cannot write again. Escape dismisses without interrupting the agent, including while a write is pending; dismissal cannot cancel an already sent write.
- Writes set only the thinking option, over the plugin's own daemon connection. The server refreshes the agent, validates its provider/model and catalog membership, rechecks after catalog work, then verifies requested-state readback. This is not atomic compare-and-set: external model changes can race, and changed/unconfirmed outcomes are reported, not silently retried. Changes apply to subsequent turns, not retroactively to an in-progress turn.
- Failures retain the previous check and offer **Refresh / retry**. An uncertain write must be inspected before another selection is enabled. Errors are sanitized; daemon addresses, paths and backend bodies are not shown.
- Effort does not require a Pi runtime.

### Host limits (checked on an older Paseo)

The installed `@getpaseo/plugin` client contracts expose neither keybindings, focused-pane lookup, an imperative popover opener, nor shell layout/focus overrides. The web bundle confirms `workspace-pane-*`, `message-input-root` and `data-composer-input`: the adapter derives one pressable from its own icon, finds the smallest shared ancestor with one visible composer inside that pane, and requires both keyboard target and active element to belong to it. Missing or ambiguous DOM evidence disables keyboard actions, not composer editing or clickable controls.

The supported shell imposes these deviations from the intended menu design:

- The plugin body is 232 px wide with 8 px padding, 32 px rows and a six-row scroll area. The host adds its own padding, a 280 px minimum shell width and a 12 px composer anchor gap, rather than a 232 px shell and 6 px gap. Placement, viewport clamping and compact browser sheets remain host-owned. No private styles or stores are patched.
- The host consumes Escape and traps boundary Tab before plugin listeners. Escape safely closes the host overlay. **Tab retains the host's menu focus behavior instead of dismissing into composer tab navigation**; use Escape to return. The plugin restores a captured composer selection after keyboard selection/Escape only while the original input and pane remain valid. Outside pointer dismissal disables plugin restoration; the shell's own focus behavior remains host-owned.
- The host shares a pill's open state across all mounts of the same host/workspace/agent registration. **M fails closed for duplicate visible panes of the same agent**, and ambiguous clickable menus disable choices. Close the duplicate pane before using Effort. F still resolves exactly one focused instance and serializes on the shared host/agent action.

These markers and overlay behaviors are implementation details, not public focus contracts. The native shell, authentication and duplicate-pane constraints are intentionally not bypassed.

## Behavior

- Eligible agents have provider `pi`, an active workspace, and a configured `openai-responses` model whose exact router catalog row advertises `service_tiers[].id = "priority"`. Web routes, Anthropic routes, native providers, missing models, and unavailable catalogs have no pill.
- The pill shows what `fleet-routing.mjs` requests on these routes: **Fast: On** for `fast`/`priority` (or a legacy `opc.fast-requested=true` with no tier label); **Fast: Off** for `standard`/`default`, for `inherit`, and for no choice (an absent or empty `opc.service-tier` label without a legacy `opc.fast-requested=true`), since Fast is off by default fleet-wide and the extension sends an explicit Standard there; and **Fast: Ultrafast** for `ultrafast`. A Luna model (`gpt-<version>-luna`) always shows **Fast: On**, or **Fast: Ultrafast** only for an `ultrafast` label when that model's catalog row lists `ultrafast`: the extension sends Fast on every Luna turn whatever the label says (owner 2026-11-17). This is requested label state, not a promise about latency or the tier served upstream.
- Pressing Off writes `opc.service-tier=fast`. Pressing On (including Ultrafast) writes `opc.service-tier=standard`, except on Luna, where Fast is fixed on and a press writes nothing. Each press refreshes the agent and capability, writes only that label over the plugin's own daemon connection, and verifies readback. Unrelated labels remain intact.
- Changes affect the **next Pi turn**. An already-started turn retains its routing decision. No Pi reload or agent restart is needed for label changes: `fleet-routing.mjs` reads labels in `before_agent_start`.
- Installation and opening the composer do not write agent labels. An unlabeled agent shows Fast: Off, matching the request the extension sends; an unlabeled Luna agent shows Fast: On. Turning Fast on writes an explicit `fast`, which overrides both the default and a legacy label. Turning Fast off writes `standard` rather than removing the label: Paseo's `update_agent` cannot delete a label, an explicit value is confirmed by readback, and it keeps Standard if the fleet default changes. This plugin does not rewrite fleet defaults or legacy routing behavior.
- Capability lookup uses the same `/models?client_version=0.160.0` endpoint, exact `slug ?? id` match, and `priority` catalog ID as the extension. Display discovery caches catalogs for ten minutes, including concurrent lookups; a press fetches a fresh catalog. Catalog errors hide the pill and block writes.
- The directory subscription handles existing agents, pagination, live label/model changes, reconnect snapshots, removals, and late async results after cleanup. The button uses Paseo's native icon, label, accessible title, pending state, and error toast on desktop and compact/mobile layouts.

There is no Command Center item: agent items had no per-model visibility predicate when this was checked on an older Paseo. An unconditional item would expose Fast for non-capable models, contrary to this plugin's scope.

## Server hooks

These run even without Fast routing settings. Disable the three former standalone plugins before upgrading. Keep the history state directory for crash recovery.

### PM bootstrap

Install the orchestrate skill and its private `references/local.md` for each PM provider. Set `role=pm` (`role=mpm` for a main PM) and `project=<slug>` at creation. On each interactive open (including resume, reload and provider switch), the hook appends one reminder to the system prompt for PMs only. Missing or non-slug project names get a generic PM reminder. An in-session model change keeps the session prompt; reload after changing labels. Providers must support appended system prompts. The hook does not read files or enforce compliance.

### Workspace folder titles

For a directory source, `workspace.create.before` fills an omitted title with the folder name. After creation (including worktrees), `workspace.create.after` replaces only blank names or names matching the current branch, `main`, `master`, `trunk` or `develop` with the basename of the actual working directory. Each rename is logged.

### History of deleted worktrees

Paseo starts the provider in the agent's stored directory to load history. If that worktree is gone, the spawn would fail with ENOENT. The shared `agent.open.before` hook checks the directory before applying the PM reminder.

- **History open of a missing worktree directory:** the plugin creates a link at the missing path that points to an empty, read-only directory, `<PASEO_HOME>/plugin-state/history-cwd-fallback/empty` (a junction on Windows). The provider starts there, so the timeline opens. Six seconds after the last history open that needed it, the plugin removes the link. That is long enough for the provider to start, and no longer. The provider keeps running in the empty directory, which stays valid. The agent's stored directory never changes.
- **Where it links:** only a path strictly inside Paseo's worktrees root, which is `worktrees.root` in `<PASEO_HOME>/config.json` when set and otherwise `<PASEO_HOME>/worktrees`. Containment is decided on the resolved path text, without following links. The path's parent must already exist. Every directory from the root down to that parent must be a real directory, not a link, and must hold no `.git` entry, so a link never lands inside a live git work tree. The plugin never creates a directory there. For any other missing path it does nothing, and the history read fails as it would without the plugin.
- **Present directory:** nothing happens. The provider runs in its real directory, exactly as without the plugin.
- **Any other open of a linked path:** this covers a new turn, an unarchive and a new agent. The plugin refuses it with `Working directory does not exist`, as Paseo itself refuses once the link is gone. A real turn never runs in the stand-in.

Sending a message to an archived agent whose worktree is missing works like this. Paseo first loads the agent for history, which the plugin cannot tell apart from a timeline open, so that load may create the link. Paseo then opens the agent for the turn, and the plugin refuses that open. The agent stays archived and no turn runs.

Each link is recorded in `<PASEO_HOME>/plugin-state/history-cwd-fallback/links.json` before it is made. When the plugin stops, it removes its links at once. After a crash, it removes any recorded link the next time it starts. A path is removed only while it is still a link to the plugin's own empty directory. If something wrote into that directory through a link, the plugin leaves the link in place and stops making new links until the directory is empty again. Either case writes a log line. A ledger that cannot be read is moved aside (`links.json.bad-<time>`) and logged. Links made by the running plugin are still removed, because it keeps its own record of them.

#### Known limits

- **The six-second window.** While a link exists, the missing worktree looks present to the rest of Paseo. If someone restores the agent's archived workspace in those seconds, Paseo takes its "unarchive" path instead of "restore". It does not recreate the worktree, and it rewrites the workspace record as a plain directory workspace (`kind: "directory"`, with no branch or worktree root). After the link is gone, that workspace can no longer be restored as a worktree; the git branch and its commits are unaffected. Opening an archived agent and then clicking restore within six seconds hits this. Wait a few seconds after opening the agent before you restore. Likewise, `paseo run --cwd <that path>` in the window creates a stray directory workspace at that path before the plugin refuses the agent. The title hooks do not prevent this.
- **A crashed plugin.** If the plugin process dies while a link exists, the link stays and the refusal of other opens is off. A send to that agent can then unarchive it and run a real turn in the read-only stand-in. Paseo marks the plugin `failed` and does not restart it; a reload or daemon restart removes the link.
- **Refusal is by path text.** An alias of a live link is not refused: a different letter case in the root part on a case-insensitive disk, the real path under a symlinked worktrees root, or a symlink elsewhere that points in. Paseo stores agent directories in one form, so this needs a hand-made directory.
- **The root's own ancestors are not checked for git.** The `.git` guard covers the worktrees root and the directories below it. If `worktrees.root` is inside a git repository, a link shows in that repository's `git status` for those seconds. If the root is reached through a symbolic link, Paseo stores real paths that are outside the configured root, so the plugin does nothing.
- An agent whose working directory was a subdirectory of a deleted worktree, or whose directory lay outside the worktrees root, still cannot open its history. That is no worse than without the plugin.
- On Windows the empty directory is not read-only, since an ACL deny did not stop writes in testing. The plugin checks that the directory is empty before each link and before each removal.
- History opens that need a link run one at a time. A worktrees root on a slow or hung network mount can delay them past Paseo's plugin request timeout. Paths outside the root are never touched on disk.
- A ledger moved aside after a crash loses the links it listed. Those links stay until they are removed by hand.
- Removal checks the link and then removes it. A link replaced by something else in the moment between those two steps could still be removed.
- Two plugin processes sharing one Paseo home, for example one left orphaned by a daemon crash, could each overwrite the other's ledger entries.

## Configure and install, only on an authorized host

Plugins are trusted, unsandboxed code. This plugin reads the existing Pi runtime catalog and runs that runtime's credential helper to authenticate router catalog reads. It does not modify credentials or account settings. Do not point it at an untrusted runtime directory.

The host setting `runtimeRoot` is the directory containing the existing Loadout Pi `runtime.json`, `credential.py`, and `agent/models.json`. Those files remain private. No real runtime path or credential belongs in this public package. With no setting, Fast remains hidden and cannot change labels. Effort does not use this setting.

1. Confirm the selected daemon and app are inside the pinned range and `pluginsEnabled` is already true. If not, obtain permission to enable trusted plugins first. Do not restart a daemon.
2. Prepare a source directory on that host:

   ```bash
   cd <plugin-directory>
   npm ci
   npm run check
   paseo --host <daemon-endpoint> plugin install "$PWD"
   ```

3. Set `<PASEO_HOME>/plugin-settings/pi-fast-toggle/routing.json` to:

   ```json
   {"version":1,"values":{"runtimeRoot":"<existing-pi-runtime-root>"}}
   ```

   Preserve an existing settings file before editing it. Settings are read per inspection/press. A newly configured runtime may need one agent update or composer/client reconnect to discover the pill; changing an existing agent's label takes effect at its next turn without a reload.

4. Require `pi-fast-toggle` to be `running` in `paseo --host <daemon-endpoint> plugin ls`, with no load error in `plugin logs pi-fast-toggle`. Open a disposable Pi agent on a tier-capable catalog model. Verify the initial Off state with no label; one turn's private `route-evidence.jsonl` request shows `tierSource=fleet-default`, `tierStatus=fleet-default-standard`, and `service_tier=default`. Toggle On, verify `opc.service-tier=fast`, and check the next turn for `tierSource=opc.service-tier`, `tierIntent=fast`, and `service_tier=priority`. Toggle Off and repeat for `standard`/`default` in the **same session and model**.
5. Verify an Anthropic/Web Pi model and a native provider have no Fast pill. Verify desktop and compact/mobile appearance on the intended app. This package's action fixture exercises the actual client registration and callbacks against a disposable daemon, but it is not a rendered app screenshot test.

Failed capability, model recheck, update, or readback surfaces an error instead of claiming success. Paseo exposes no atomic expected-model/expected-label precondition for this update; selection is rechecked immediately before the label-only write, but a concurrent external model edit can still race it.

## Rollback

```bash
paseo --host <daemon-endpoint> plugin disable pi-fast-toggle
```

Disabling/removing the plugin removes the UI, keyboard listeners and pending registrations, but deliberately **does not erase agent labels or requested thinking levels**. If a disposable or explicitly authorized agent must return to Standard, first record its original label and then run:

```bash
paseo --host <daemon-endpoint> agent update <agent-id> --label opc.service-tier=standard
```

Restore an originally explicit tier verbatim instead when appropriate. For an originally absent label, Paseo's supported update cannot delete a key: `--label opc.service-tier=` restores the extension's inheritance/legacy fallback. Do not apply either command to unrelated or active business agents without separate authorization. Restore the settings backup if this installation changed existing settings, then optionally `plugin remove pi-fast-toggle`; directory sources are retained. No daemon/agent restart is part of installation or rollback.

## Post-deploy acceptance (operator only)

This change was not installed or reloaded on a host during implementation, and no user settings were edited. The installed types and shipped web bundle of an older Paseo were inspected; rendered desktop/browser acceptance remains a deployment gate.

1. Demonstrate the default Focus mode conflict, then manually clear/rebind it. Verify F toggles exactly once, leaves layout unchanged, retains Ultrafast semantics, and does not affect plain Find. Test Mac and Windows/Linux modifiers.
2. Use two distinct agents in split panes, hidden tabs, duplicate-agent panes and two hosts. Verify only the focused composer changes; unrelated fields, transcript/body, terminals, editors and dialogs remain untouched. Verify duplicate-agent Effort fails closed.
3. Verify menu current/default/effective markers, one option, empty options, catalog failure and retry; arrows, Home/End, Enter, Escape, native Tab trapping, outside click and caret restoration. Confirm backend `thinkingOptionId` and the built-in picker agree.
4. Check light/dark themes, narrow/wide windows, browser interception, clickable fallbacks and mobile no-op. Check the host-owned shell width/gap and compact sheet behavior.
5. Exercise model/provider changes, archive, disconnect/reconnect, plugin reload, slow writes and repeated presses. Confirm no extra listeners, stale updates, changes to labels/defaults or other agents, and no retroactive claim for an active turn.

## Verify

```bash
npm ci
npm run check
# Repository root:
python3 -m unittest discover -s tests
```

Unit tests cover label state, exact catalog capability, client action/cleanup/races/pagination, and fail-closed gates. 0.1.6 was installed on a disposable 0.15.3 daemon with its MCP endpoint disabled: the plugin's RPCs wrote `fast`, then `standard`, then a thinking level on a disposable Pi agent, each read back, with its other labels and model unchanged.
