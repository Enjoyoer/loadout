// Test helper for decision 443a's local placement rule: registers a lane's managed worktree with the fake local daemon
// (the fake @getpaseo/cli package's SDK serves FAKE_LOCAL_WORKSPACES) and reads it back through the real
// readLocalManagedWorkspace, as a PM does after create_workspace.
import { managedWorkerNames } from '../skills/orchestration/orchestrate/scripts/paseo-worker.mjs';
import { readLocalManagedWorkspace } from '../skills/orchestration/orchestrate/scripts/remote-target.mjs';

export function registerLocalWorkspace({ taskId, lane, workspaceId = `wks-${lane}`, cwd = `/tmp/wt-${lane}`, branchName = null }) {
  const names = managedWorkerNames({ taskId, lane });
  const entries = JSON.parse(process.env.FAKE_LOCAL_WORKSPACES || '[]').filter(entry => entry.id !== workspaceId);
  entries.push({ id: workspaceId, workspaceKind: 'worktree', worktreeSlug: names.worktreeSlug, workspaceDirectory: cwd,
    gitRuntime: { currentBranch: branchName ?? names.branchName }, archivingAt: null });
  process.env.FAKE_LOCAL_WORKSPACES = JSON.stringify(entries);
  return { workspaceId, worktreeSlug: names.worktreeSlug, branchName: names.branchName };
}

export async function localWorkspace(options) {
  return readLocalManagedWorkspace(registerLocalWorkspace(options));
}
