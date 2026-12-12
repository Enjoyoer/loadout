# Workspace cleanup

Record raw worktrees at creation (host/path/branch or HEAD). At close reconcile raw paths and workspace IDs with `git worktree list --porcelain` and Paseo. Transfer or delete heartbeats and check-backs. Follow [orchestrate](../../orchestrate/SKILL.md#reporting "branch:maintenance") for agent archival.

Retain managed worktrees with named PM and reason: Paseo 0.18.1 archive can destroy changes after inspection. Do not archive until the backend preserves changed trees.

For raw worktrees verify repository and branch match the merged PR and its head contains local HEAD (see [external squash](recovery.md#external-squash "branch:recovery")). Preserve unverified or dirty work, including ignored files except disposable caches. Detached scratch needs preserved commits or explicit PM abandonment. Keep canonical/pinned/shared active workspaces, processes, locks, unfinished Git operations, credentials, profiles and sole copies. Use `git worktree remove -- <path>` without force; verify removal. Report uncertainty/refusal. No recursive deletion, prune or sweep.
