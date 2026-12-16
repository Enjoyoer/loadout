import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { isPmAgent } from "./evaluate.ts";
import { agentLabelPairs, agentLastActivity, hasNoArchive } from "./stale.ts";
import type { AgentView } from "./types.ts";
import { paseoHome } from "./vendor/daemon-target.ts";
import { isAbsent } from "./vendor/fs-probe.ts";

// Finished-worker archive (setting finishedWorkerArchive, full sweeps only). A worker agent that is done is archived on
// its own, with the normal agent archive (no workspace, worktree or file is touched), when all of these hold:
//
// - it is not a PM or long-lived agent: no role=pm, role=mpm, role=pm-* or role=relay label (without a role label,
//   use the PM title fallback), no keep=1 or noarchive label, and it is not a background agent;
// - it is `closed` with no activity for CLOSED_AFTER_MS, or `idle` with none for IDLE_AFTER_MS;
// - no pending permission or attention other than `finished`, no daemon background work (a pull request watch), no
//   unarchived agent names it as parent (on this daemon or a peerHosts daemon), no active or paused heartbeat targets
//   it, and usage-limit-auto-resume owes it no resume (the stale sweep's agent gates).
//
// Each archive is logged. The PM up its parent labels is told first, one line per sweep for all of its workers
// ("archiving N finished workers: ids"); its workers are archived only once that line was sent.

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
 */
export function finishedFor(agent: AgentView, deliveries: ReadonlyMap<string, number> | null, now: number): { idleMs: number; reason: string } | null {
  const window = agent.status === "closed" ? CLOSED_AFTER_MS : agent.status === "idle" ? IDLE_AFTER_MS : null;
  if (window === null) return null;
  const last = agentLastActivity(agent, deliveries);
  if (last === null || now - last < window) return null;
  return { idleMs: now - last, reason: `finished(${agent.status} >= ${agent.status === "closed" ? "60m" : "24h"})` };
}

/** Ids an older version archived and still owed a PM, from its finished-notices.json. */
export interface OldNotice {
  owner: string;
  host?: string;
  ids: string[];
}

export interface OldNoticeSource {
  /** The old file's owed notices, after deleting the file (so each is sent at most once); [] when there is none. */
  take(): Promise<OldNotice[]>;
}

/**
 * <PASEO_HOME>/plugin-state/merged-worker-archiver/finished-notices.json, left by versions that told a PM a day after
 * the archive. Read once and deleted; a malformed file is deleted with nothing owed.
 */
export class OldNoticeFile implements OldNoticeSource {
  readonly filePath: string;

  constructor(filePath = path.join(paseoHome(), "plugin-state", "merged-worker-archiver", "finished-notices.json")) {
    this.filePath = filePath;
  }

  async take(): Promise<OldNotice[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isAbsent(error)) return [];
      throw error;
    }
    await rm(this.filePath, { force: true });
    let owners: unknown;
    try {
      owners = (JSON.parse(raw) as { owners?: unknown } | null)?.owners;
    } catch {
      return [];
    }
    if (!owners || typeof owners !== "object") return [];
    return Object.values(owners as Record<string, Partial<OldNotice> | null>).flatMap((entry) =>
      entry && typeof entry.owner === "string" && Array.isArray(entry.ids) && entry.ids.length > 0 && entry.ids.every((id) => typeof id === "string")
        ? [{ owner: entry.owner, ...(typeof entry.host === "string" ? { host: entry.host } : {}), ids: entry.ids }]
        : [],
    );
  }
}

/** The PM's line; `archived` for ids an older version already archived (OldNoticeFile). */
export function formatNotice(ids: readonly string[], archived = false): string {
  const count = ids.length === 1 ? "1 finished worker" : `${ids.length} finished workers`;
  return `[merged-worker-archiver] ${archived ? "archived" : "archiving"} ${count}: ${ids.map((id) => id.slice(0, 8)).join(", ")}`;
}
