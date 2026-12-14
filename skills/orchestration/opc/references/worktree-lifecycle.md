# Workspace cleanup

Record raw worktrees at creation (host/path/branch or HEAD). At close reconcile raw paths and workspace IDs with `git worktree list --porcelain` and Paseo. Transfer or delete heartbeats and check-backs. Follow [orchestrate](../../orchestrate/SKILL.md#reporting "branch:maintenance") for agent archival.

Paseo 0.18.1 archive can destroy changes after inspection.

Detached scratch needs preserved commits or explicit PM abandonment. Keep canonical/pinned/shared active workspaces, processes, locks, unfinished Git operations, credentials, profiles and sole copies. For raw worktrees use `git worktree remove -- <path>` without force; verify removal. Report uncertainty/refusal. No recursive deletion, prune or sweep.
