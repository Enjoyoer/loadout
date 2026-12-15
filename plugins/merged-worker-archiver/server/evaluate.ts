import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ArchiverConfig } from "./config.ts";
import { checkFinishedWithoutPr, checkMerged, type MergeCheckDeps } from "./merge-check.ts";
import { paseoHome } from "./vendor/daemon-target.ts";
import type { AgentView, Decision, FileSystem, WorkspaceView } from "./types.ts";

export interface EvaluateDeps {
  merge: Omit<MergeCheckDeps, "timeoutMs" | "useGh">;
  fs: FileSystem;
  now: () => number;
  /** Host-native roots; injectable for isolated verification. */
  cleanupRoots?: readonly string[];
  /** Paseo's managed worktrees directory; injectable for isolated verification. */
  managedWorktreesRoot?: string;
}

const comparable = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);

/**
 * The no-PR path archives only inside Paseo's own worktrees directory (real paths, case-insensitive on Windows),
 * and never a Paseo project's root. Unknown project roots or unresolvable paths are a skip.
 */
async function noPrLocationSkip(directory: string, projectRoots: readonly string[] | null, deps: EvaluateDeps): Promise<string | null> {
  if (!projectRoots) return "project-roots-unknown";
  const root = deps.managedWorktreesRoot ?? join(resolve(paseoHome()), "worktrees");
  const [realRoot, realDirectory] = await Promise.all([deps.fs.realpath(root), deps.fs.realpath(directory)]);
  if (!realRoot || !realDirectory) return "ambiguous(worktree path not resolvable)";
  if (!isDescendant(comparable(realRoot), comparable(realDirectory))) return "outside-paseo-worktrees";
  for (const projectRoot of projectRoots) {
    const realProject = (await deps.fs.realpath(projectRoot)) ?? resolve(projectRoot);
    if (comparable(realProject) === comparable(realDirectory) || comparable(resolve(projectRoot)) === comparable(resolve(directory))) return "project-root";
  }
  return null;
}

function isDescendant(root: string, directory: string): boolean {
  const child = relative(root, directory);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

export async function isDisposableDirectory(directory: string, deps: EvaluateDeps): Promise<boolean> {
  if (!isAbsolute(directory)) return false;
  const roots = deps.cleanupRoots ?? [
    join(resolve(paseoHome()), "worktrees"),
    join(homedir(), ".cache", "fleet-scratch"),
  ];
  for (const root of roots) {
    if (!isDescendant(root, directory)) continue;
    const [realRoot, realDirectory] = await Promise.all([deps.fs.realpath(root), deps.fs.realpath(directory)]);
    if (realRoot && realDirectory && isDescendant(realRoot, realDirectory)) return true;
  }
  return false;
}

const ELIGIBLE_AGENT_STATUSES = new Set(["idle", "closed"]);
const BLOCKING_WORKSPACE_STATUSES = new Set(["running", "needs_input", "failed"]);
const PM_TITLE = /^(?:MPM|PPM):|(^|[^A-Za-z])PM([^A-Za-z]|$)/;

/** Opt-out for the no-PR path: an agent labelled `noarchive` (any value). */
export function hasNoArchiveLabel(agent: AgentView): boolean {
  return Object.keys(agent.labels ?? {}).some((key) => key.trim().toLowerCase() === "noarchive");
}

// Merge-check skips that mean "clean, but not merged", plus "only ignored files" (the no-PR path re-checks
// those and discards only regenerable output). Only these may fall through; every error, changed or untracked
// file, or ambiguous result stays a skip.
const NO_PR_FALLTHROUGH = ["dirty(ignored=", "not-merged(", "no-branch-commits", "no-base(", "branch-is-base", "unmerged-commits(", "pr-head-mismatch(", "pr-base-mismatch("];

export function isPmAgent(agent: AgentView): boolean {
  const role = agent.labels?.role?.trim().toLowerCase();
  if (role === "pm" || role === "mpm") return true;
  if (role === "worker" || typeof agent.title !== "string") return false;
  const title = agent.title.trim();
  return !title.startsWith("Worker:") && PM_TITLE.test(title);
}

function latestTimestamp(values: ReadonlyArray<string | null | undefined>): number | null {
  let latest: number | null = null;
  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) continue;
    if (latest === null || parsed > latest) latest = parsed;
  }
  return latest;
}

/** Pure agent/workspace gates. Returns a skip reason, or null when git may be consulted. */
export function preGitSkipReason(
  workspace: WorkspaceView,
  agents: readonly AgentView[],
  config: ArchiverConfig,
  now: number,
  emptyDisposable = false,
  graceMinutes = config.graceMinutes,
): string | null {
  if (workspace.archivingAt) return "already-archiving";
  if (!workspace.workspaceDirectory) return "no-directory";
  if (agents.some(isPmAgent)) return "pm-agent";
  if (!emptyDisposable && agents.length === 0 && !config.allowAgentlessWorkspaces) return "no-agents";

  for (const agent of agents) {
    const short = agent.id.slice(0, 8);
    if (agent.status === "running" || agent.status === "initializing") return `agent-${agent.status}(${short})`;
    if (!ELIGIBLE_AGENT_STATUSES.has(agent.status)) return `agent-status-${agent.status}(${short})`;
    if ((agent.pendingPermissions?.length ?? 0) > 0) return `pending-permission(${short})`;
    if (agent.requiresAttention && agent.attentionReason !== "finished") {
      return `attention-${agent.attentionReason ?? "unknown"}(${short})`;
    }
  }

  if (BLOCKING_WORKSPACE_STATUSES.has(workspace.status)) return `workspace-${workspace.status}`;
  const runningScript = workspace.scripts?.find((script) => script.lifecycle === "running");
  if (runningScript) return `script-running(${runningScript.scriptName})`;

  const lastActivity = latestTimestamp([
    workspace.activityAt,
    workspace.statusEnteredAt,
    ...agents.flatMap((agent) => [agent.updatedAt, agent.lastUserMessageAt, agent.attentionTimestamp]),
  ]);
  if (lastActivity === null) return "ambiguous(no activity timestamp)";
  const graceMs = graceMinutes * 60_000;
  const idleMs = now - lastActivity;
  if (idleMs < graceMs) {
    const remaining = Math.ceil((graceMs - idleMs) / 60_000);
    return `grace-period(idle=${Math.max(0, Math.floor(idleMs / 60_000))}m, remaining=${remaining}m)`;
  }
  return null;
}

/**
 * Decide one workspace. `agents` must be the complete set of non-archived agents whose
 * workspaceId is this workspace.
 */
export async function evaluateWorkspace(
  workspace: WorkspaceView,
  agents: readonly AgentView[],
  config: ArchiverConfig,
  deps: EvaluateDeps,
  /** Root paths of every Paseo project, for the no-PR path; null when unknown (that path then skips). */
  projectRoots: readonly string[] | null = null,
): Promise<Decision> {
  // Pre-git skips report the branch Paseo last observed; git-checked decisions report
  // the branch git itself resolved.
  const observedBranch = workspace.gitRuntime?.currentBranch ?? null;
  const decision = (action: Decision["action"], reason: string, branch: string | null = observedBranch, base: string | null = null, candidate = true): Decision => ({
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    agentIds: agents.map((agent) => agent.id),
    branch,
    base,
    action,
    reason,
    candidate,
  });

  // Keep the existing worktree merge/cleanliness gates: its official archive may
  // remove the worktree directory. This exception cleans up non-worktree records.
  const emptyDisposable = workspace.workspaceKind !== "worktree"
    && Boolean(workspace.workspaceDirectory)
    && await isDisposableDirectory(workspace.workspaceDirectory!, deps);
  if (workspace.workspaceKind !== "worktree" && !emptyDisposable) return decision("skip", `not-worktree(${workspace.workspaceKind})`, observedBranch, null, false);
  if (emptyDisposable && agents.length > 0) return decision("skip", "non-archived-agents");

  const preSkip = preGitSkipReason(workspace, agents, config, deps.now(), emptyDisposable);
  if (preSkip) return decision("skip", preSkip);

  const directory = workspace.workspaceDirectory!;
  const isDirectory = await deps.fs.isDirectory(directory);
  if (isDirectory === false) return decision("skip", "path-missing(left to Paseo)");
  if (isDirectory === null) return decision("skip", "ambiguous(path not statable)");

  if (emptyDisposable) return decision("archive", "empty-disposable-workspace");

  const merge = await checkMerged(directory, {
    ...deps.merge,
    timeoutMs: config.commandTimeoutSeconds * 1000,
    useGh: config.useGh,
  });
  if (merge.merged) return decision("archive", merge.reason, merge.branch, merge.base);

  // No-PR path. The skip keeps the merge reason first, so follow-ups still see a pending merge.
  const skipUnmerged = (detail?: string) =>
    decision("skip", detail ? `${merge.reason}; no-pr: ${detail}` : merge.reason, merge.branch ?? observedBranch, merge.base);
  if (!config.archiveFinishedWithoutPr || !NO_PR_FALLTHROUGH.some((prefix) => merge.reason.startsWith(prefix))) return skipUnmerged();
  if (agents.some(hasNoArchiveLabel)) return skipUnmerged("noarchive-label");
  const locationSkip = await noPrLocationSkip(directory, projectRoots, deps);
  if (locationSkip) return skipUnmerged(locationSkip);
  const finishedGrace = Math.max(config.graceMinutes, config.finishedGraceMinutes);
  const graceSkip = preGitSkipReason(workspace, agents, config, deps.now(), false, finishedGrace);
  if (graceSkip) return skipUnmerged(graceSkip);
  const finished = await checkFinishedWithoutPr(directory, {
    ...deps.merge,
    timeoutMs: config.commandTimeoutSeconds * 1000,
    useGh: config.useGh,
  });
  if (!finished.finished) return skipUnmerged(finished.reason);
  return decision("archive", finished.reason, finished.branch, finished.base ?? merge.base);
}

