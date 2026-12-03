# Gated git maintenance

`git-maintenance.mjs` packs refs, writes the commit graph and runs `git gc` in every git checkout under the folders it is given, once a week from a host scheduler. Each repo is checked before and after; a repo that is busy or fails its first check is skipped, and any change to a ref or a worktree HEAD stops the whole run. Node and git are the only dependencies.

```
node git-maintenance.mjs run --root ~/Projects [--root D:\DProjects] [--dry-run] [--skip-synced]
     [--gate <word> ...]
     [--notify <word> ... --notify-label role=pm --notify-label project=<name> [--notify-host ssh://<host>]]
```

## What it does

1. **Gate (optional).** `--gate` words form one command, for example a host's interactive-idle probe. It must print a JSON line with `"ok": true`; anything else skips the whole run. A gate that prints `"ok": false` is closed and sends nothing; a gate that fails to run, exits non-zero or prints no such line is reported as failed.
2. **Find repos.** Folders directly under each `--root`, or one level deeper, that hold a real `.git` folder. A checkout's own subfolders, hidden folders, symbolic links, linked worktrees and submodules (a `.git` file) are not searched. Nothing under a cloud-sync folder (CloudStorage, Mobile Documents, My Drive, Google Drive, OneDrive, Dropbox, iCloud) is touched.
3. **Synced repos (`--skip-synced`).** A repo is skipped when a Syncthing folder syncs it: a `.stfolder` in the repo, or in a folder above it whose `.stignore` does not exclude the repo's top folder there with a `/<name>` line. Use it on every host but one of a synced pair, so only one host ever rewrites a synced `.git`.
4. **Busy check.** A repo is skipped when, in its `.git` folder or any of its worktrees' folders, a git lock file exists (`index.lock`, `HEAD.lock`, `packed-refs.lock`, `config.lock`, `shallow.lock`, `gc.pid`, `commit-graph.lock`) or the index or the HEAD log changed in the last hour.
5. **First check.** `git fsck --connectivity-only` must pass, and the script records every ref with its object and every worktree's HEAD. A failing first check skips that repo, and the run goes on.
6. **Maintenance.** `git gc` in the foreground, which also packs refs and writes the commit graph. Reflog entries and worktree records never expire (`gc.reflogExpire`, `gc.reflogExpireUnreachable` and `gc.worktreePruneExpire` set to `never`), so a commit reachable only from a reflog or a removed worktree is kept. Other unreachable objects older than two weeks are pruned as usual, for example a stash dropped more than two weeks ago.
7. **Second check.** The same fsck and record. A failing second check, a failed maintenance step, or any difference in the record stops the run: no further repo is touched.

Each run writes `~/.local/state/loadout/git-maintenance/last.json` (and appends to `runs.jsonl` there): the repos done with their `.git` size before and after and any `*.sync-conflict*` files found in their `.git` afterwards, the repos skipped and why, and where it stopped. A clean run sends nothing. When the run stopped (also on an unexpected error, which stops it the same way), a repo failed its first check, a root is missing, the gate failed, or a maintained `.git` holds sync-conflict files, it sends one line through `paseo` to the one agent matching the `--notify-label` labels (`--notify-host` reaches another host's daemon), and sends nothing if no single agent matches.

## Schedulers

`scheduler/` holds inert templates for Sunday 04:30 local time: launchd (`com.loadout.git-maintenance.plist`), systemd user timer and service (`loadout-git-maintenance.timer`, `.service`) and Task Scheduler (`loadout-git-maintenance.xml`, logged-on user only, no wake, no catch-up, nothing at logon). No sync installs them. On Windows, give `--notify` the node executable and paseo's CLI script, not a `.cmd` shim. Each template names its undo.
