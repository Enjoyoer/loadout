---
name: personal-skills
description: "Sync Loadout repo skills, Paseo plugins and provider settings fleetwide to Codex, Claude Code and Paseo installs."
---

# Personal skills

Use root README.md for manifest, destinations and validation. User chooses packages. Run commands beside this SKILL.md.

## Sync the fleet

**Only sync path:** `python3 scripts/sync.py --dry-run`, show table, then on agreement `python3 scripts/sync.py`. Same scope both times. Default all eligible hosts and their sync scopes; narrow on request with --host NAME or --only fleet,skills,...; --update-claude permits claude update below minVersion. Component scripts for diagnosis, except approved pre-stage below.

Order: fleet validate → fleet push → skills → plugins → providers → client-config. Start report with printed fleet source. Show host × scope results (same, updated, would update, conflict, blocked, skipped, stopped, source, FAILED). Conflict, blocked or FAILED mean nonzero. Report files and blockers per host; unreachable stays outstanding, never omit or claim success without verification. Out-of-scope or absent = skipped.

Invalid fleet stops all. Shared setup failure fails that step for all and stops later scopes. Fleet push failure stops that host's later scopes; conflict means hand edits, name files. Other errors/timeouts fail that host/step; continue other hosts. SSH keepalives; limits in minutes: push 3, skills/providers/client-config 5, client-config with update 15, plugins 20.

## Fleet

Resolve via `python3 scripts/fleet.py resolve`: $LOADOUT_FLEET else `${XDG_CONFIG_HOME:-~/.config}/loadout/fleet/` or `%APPDATA%\loadout\fleet\` on Windows. No fleet means no sync despite “current host only”; create a one-host fleet for local. See [format](fleet/README.md); example never a target. Edit only at source; never overwrite/remove via sync, publish, quote publicly, commit or send to Git/public services. Unpublished files (offers, backups, token files) stay at source; tokens only to named client-config hosts. Never commit catalog, router URLs or offers.

Use target paths/shell, local source and SSH remotes. Node payloads over stdin, verify SHA256 envelope before execution, no command-line secrets. Clear inherited PASEO_HOST, PASEO_HOME, PASEO_AGENT_ID and PASEO_AGENT_CWD; target only configured paseo_home or ~/.paseo and corresponding daemon (offer reload sets only target offer as PASEO_HOST).

## Source and selection

Pin ordinary local checkout HEAD once. Read MANIFEST.json (schema_version 3, hash_basis git-blob) and selected published files at same commit via one git cat-file --batch for blobs. Verify bytes and SHA256 **before** destination checks. Checkout-less recipients must reverify before writing. Private [overlay](fleet/README.md#private-skills) skills/<name>/ installs identically; published-name collision stops run. Never commit overlay.

## Destinations

Flatten skills/<category>/<name>/ under skills/<name>/ in CODEX_HOME (default ~/.codex), ~/.claude and configured official Pi provider's <runtime-root>/agent. Client present if binary or skills root exists. Pi generated settings point there; per-agent homes copy AGENTS.md. Skills stage installs global instructions only from fleet, never credentials, model settings or other client config. Install `scripts/bin/` and [private fleet helpers](fleet/README.md#helpers-in-bin) (`common/` and host OS) flat into `~/.local/bin`. Private names win.

Unique lowercase hyphenated slash/<name>.md → Codex and Pi prompts/<name>.md on every OS. Codex /prompts:<name> deprecated; Pi /<name> after /reload; Claude /<skill-name> natively, no duplicate. wo has no separate prompt: Claude/Codex /wo, Pi /skill:wo.

## Skill installation and retirement

skills_sync.py skips exclude_skills and MAINTAINER_ONLY (published for CI, never installed). Leave unselected files. Only full runs retire obsolete files including former maintainer copies and vanished packages, then empty directories; never excluded packages or on --skills. Dry-run lists removals and keeps per client directory. Report retired Pi names in agent settings.overlay.json skillsExclude; launcher warns and skips unknowns, sync never writes agents/. Run available validators. Report packages, commits, destinations, written/current files, skipped clients and blockers.

## Antigravity customizations

Only antigravity_customizations: true and full skills run: native ~/.gemini/config/plugins/loadout/ (Windows user profile), all selected skills, private references/local.md and rules/AGENTS.md. No personal hooks/customizations. Discovery defaults on; refuse disabled plugin, foreign directory or edits. Write marker last; never change settings or register policy.

For initial rollout, install compatible stock readers before changing the fleet. Hold launches externally. Back up the exact bundle and `loadout/global-sync.json` (including absence and modes) with concurrent sync stopped. Run `python3 scripts/skills_sync.py --host NAME --antigravity-only --dry-run`, then the same command without `--dry-run` for an approved pre-stage. This one-host exception needs no enabled provider, targets only the bundle and its ownership records, and does not push fleet files. Verify a plain enabled provider (stock command or absolute native executable followed only by `acp`), plugin settings and hashes before admitting a proof turn. Require first-turn rule and skill readback and a benign control before releasing the hold. To undo, with launches and sync still held, verify no intervening edits, restore both preimages or remove only newly created items, then verify hashes and permissions. Restore any provider change separately.

## Paseo plugins

Trusted unsandboxed daemon code. Require separate host paseo or explicit user authorization for **each** step in plugins_sync.py:

1. stage IDs: manifest plugins/plugin_files at plugins/<id>/ → <plugin_root>/<id>/. Run npm ci and package check (fallback typecheck) there. Stop failed plugin on that host. Skip checks only with unchanged source, node_modules present and recorded pass. Preserve unpublished files.
2. install IDs only: check daemonVersion via `paseo daemon status --json`, never CLI version. Enforce manifest paseo pin; block mismatch, raise only via published change after live verification. Require root pluginsEnabled true in daemon config.json (missing false); otherwise stop, follow paseo-plugin and require explicit user permission. `paseo plugin install <plugin_root>/<id>` or `paseo plugin reload <id>` if installed there.
3. Confirm enabled and running via paseo plugin ls and check paseo plugin logs <id> for load errors.

loadout/plugins-sync.json tracks checked source/result separately from confirmed activation. Reload unless exact source confirmed (including missing record); record owed before install/reload, clear only on confirmation. Retry owed next run. Dry-run shows checks/removals and blocks failed gates or another install directory. Move manually: paseo plugin remove deletes plugin-settings/<id> arming; after removal sync then reload.

## Paseo provider pickers

paseo_providers.py merges pinned [provider rows](fleet/README.md#paseo-providersjson) into target config.json, preserving other providers/local fields. Reload via local/SSH or configured paseo_offer; verify exact picker labels. Dry run neither writes nor reloads. Optional launch routes only Paseo-launched Claude Code and Codex.

Report write and reload separately. Never undo successful write on reload failure. Retry owed reload even unchanged (dry-run would update; repeated failure FAILED). Unchanged with nothing owed: reload failure warns, stays same.

[Pi](fleet/README.md#pi-surface-on-stock-paseo) uses same rows. Install pinned package via reviewed host-specific apply script before runtime sync. Generated runtime includes fleet-routing.mjs; choose Pi in each client picker, model defaults insufficient.

## Client config

client_config.py writes only [managed keys](fleet/README.md#client-configjson) in Codex config.toml and Claude settings.json, removes only removeTop/removeEnv. With providers scope hold only routing removals (report held), not other managed writes, until current providers are written and reloaded. token_file secret over SSH stdin only, never print. Report each client per host, local reportOnly values and Claude version versus minVersion.

[Streamable HTTP MCP](fleet/README.md#fleet-mcp-servers): require both scopes per listed host, launcher from providers first, no tokens in config. Dry-run both before approved rollout; sync twice (providers, client-config, providers).

## Scheduled maintenance

Sync never installs or schedules [stable updates](scripts/auto-update/README.md) (one backup, health check, one rollback) or [weekly Git maintenance](scripts/git-maintenance/README.md) (skip busy repos, fsck and compare all refs before/after gc, preserve reflogs/worktrees, stop on differences).

## Publishing a package change

Commit skills/plugins first. Generate manifest from that commit, commit separately. Verify all active paths, bytes and SHA256 in both trees; review diff before publishing. Never import foreign history or local state.
