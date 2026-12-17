import { isPmAgent } from "./evaluate.ts";
import { agentLabelPairs, agentLastActivity, hasNoArchive } from "./stale.ts";
import type { AgentView } from "./types.ts";

// Finished-worker archive (setting finishedWorkerArchive, full sweeps only). A worker agent that is done is archived on
// its own, with the normal agent archive (no workspace, worktree or file is touched), when all of these hold:
//
// - it is not a PM or long-lived agent: no role=pm, role=mpm, role=pm-* or role=relay label (without a role label,
//   use the PM title fallback), no keep=1 or noarchive label, and it is not a background agent;
// - it is `closed` with no activity for CLOSED_AFTER_MS, or `idle` with none for IDLE_AFTER_MS; a daemon restart or
//   shutdown closes every session, so an agent whose last activity predates this daemon (the plugin load) gets the idle
//   window even when closed;
// - if it has a PM, it reported since its last prompt or stayed inactive for 24h after the missing-report notice
//   (first eligible sweep if no current notice is recorded);
// - no pending permission or attention other than `finished`, no daemon background work (a pull request watch), no
//   unarchived agent names it as parent (on this daemon or a peerHosts daemon), no active or paused heartbeat targets
//   it, and usage-limit-auto-resume owes it no resume (the stale sweep's agent gates).
//
// Each archive is logged. The PM up its parent labels is told first, one line per sweep for all of its workers
// ("archiving N finished workers: ids"); its workers are archived only once that line was sent.

export const UNREPORTED_AFTER_MS = 24 * 60 * 60_000;

/** A closed agent is finished once it has had no activity this long. */
export const CLOSED_AFTER_MS = 60 * 60_000;
/** An idle agent is finished once it has had no activity this long. */
export const IDLE_AFTER_MS = 24 * 60 * 60_000;

/** Why an agent is never a finished worker (counted, not logged), or null. */
export function finishedWorkerExclusion(agent: AgentView): string | null {
  const labels = agentLabelPairs(agent);
  const value = (key: string) => labels.find(([labelKey]) => labelKey === key)?.[1]?.toLowerCase() ?? null;
  const role = value("role");
  // A role label decides (a worker titled "... PM pace mode" is still a worker); without one use the shared title fallback.
  if (role === "pm" || role === "mpm" || role?.startsWith("pm-") || (role === null && isPmAgent(agent))) return "pm";
  if (role === "relay") return "relay";
  if (value("keep") === "1") return "keep";
  if (hasNoArchive(labels)) return "noarchive";
  if (agent.background) return "background";
  return null;
}

/**
 * The finished test: `closed` or `idle` with no activity for that status's window, or null. Activity is the newest of
 * `createdAt`, `updatedAt`, `lastUserMessageAt`, `attentionTimestamp` and the newest delivered message (agentLastActivity).
 * Paseo records no close time for an agent, so the last activity stands in for it: closed with that before `startedAt`
 * (this daemon's start) may be a session the restart closed, and counts as idle.
 */
export function finishedFor(agent: AgentView, deliveries: ReadonlyMap<string, number> | null, now: number, startedAt: number): { idleMs: number; reason: string } | null {
  if (agent.status !== "closed" && agent.status !== "idle") return null;
  const last = agentLastActivity(agent, deliveries);
  if (last === null) return null;
  const closed = agent.status === "closed" && last >= startedAt;
  if (now - last < (closed ? CLOSED_AFTER_MS : IDLE_AFTER_MS)) return null;
  return { idleMs: now - last, reason: `finished(${agent.status} >= ${closed ? "60m" : "24h"})` };
}

export function formatNotice(ids: readonly string[]): string {
  const count = ids.length === 1 ? "1 finished worker" : `${ids.length} finished workers`;
  return `[merged-worker-archiver] archiving ${count}: ${ids.map((id) => id.slice(0, 8)).join(", ")}`;
}
