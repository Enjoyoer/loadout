import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isPmAgent } from "./evaluate.ts";
import { agentLabelPairs, agentLastActivity, FLAG_INTERVAL_MS, hasNoArchive } from "./stale.ts";
import type { AgentView } from "./types.ts";
import { writeJsonAtomically } from "./vendor/atomic-json.ts";
import { paseoHome } from "./vendor/daemon-target.ts";
import { isAbsent } from "./vendor/fs-probe.ts";

// Finished-worker archive (setting finishedWorkerArchive, full sweeps only). A worker agent that is done is archived on
// its own, with the normal agent archive (no workspace, worktree or file is touched), when all of these hold:
//
// - it is not a PM or long-lived agent: no role=pm, role=pm-* or role=relay label (with no role label, no standalone "PM" in its
//   title), no tier=program or tier=project label, no keep=1 or noarchive label, and it is not a background agent;
// - it is `closed` with no activity for CLOSED_AFTER_MS, or `idle` with none for IDLE_AFTER_MS;
// - no pending permission or attention other than `finished`, no daemon background work (a pull request watch), no
//   unarchived agent names it as parent (on this daemon or a peerHosts daemon), no active or paused heartbeat targets
//   it, and usage-limit-auto-resume owes it no resume (the stale sweep's agent gates).
//
// Each archive is logged; the PM up its parent labels is told once a day per daemon: "archived N finished workers: ids".

/** A closed agent is finished once it has had no activity this long. */
export const CLOSED_AFTER_MS = 60 * 60_000;
/** An idle agent is finished once it has had no activity this long. */
export const IDLE_AFTER_MS = 24 * 60 * 60_000;

/** Why an agent is never a finished worker (counted, not logged), or null. */
export function finishedWorkerExclusion(agent: AgentView): string | null {
  const labels = agentLabelPairs(agent);
  const value = (key: string) => labels.find(([labelKey]) => labelKey === key)?.[1]?.toLowerCase() ?? null;
  const role = value("role");
  // A role label decides (a worker titled "... PM pace mode" is still a worker); without one a standalone "PM" in the title keeps it.
  if (role === "pm" || role?.startsWith("pm-") || (role === null && isPmAgent(agent))) return "pm";
  if (role === "relay") return "relay";
  const tier = value("tier");
  if (tier === "program" || tier === "project") return "tier";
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

/** One PM's archived workers not yet told, on this daemon (host absent) or a peer. */
export interface NoticeEntry {
  owner: string;
  host?: string;
  /** Archived agent ids, oldest first. */
  ids: string[];
  /** When the first of them was archived. */
  since: string;
  /** When this daemon last messaged this PM about archived workers, if ever. */
  lastSentAt?: string;
}

export interface NoticeStateStore {
  read(): Promise<Map<string, NoticeEntry>>;
  write(entries: ReadonlyMap<string, NoticeEntry>): Promise<void>;
}

/** Pending ids older than this are dropped unsent (a PM that stays busy or gone for a week). */
export const NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** One PM is told at most once per this interval (23 h, as the stale sweep's daily message). */
export const NOTICE_INTERVAL_MS = FLAG_INTERVAL_MS;

/**
 * <PASEO_HOME>/plugin-state/merged-worker-archiver/finished-notices.json, keyed by pmKey. Only a missing file reads as
 * empty; an unreadable or malformed one throws, and then nothing is archived that sweep (nothing could be told).
 */
export class NoticeStore implements NoticeStateStore {
  readonly filePath: string;

  constructor(filePath = path.join(paseoHome(), "plugin-state", "merged-worker-archiver", "finished-notices.json")) {
    this.filePath = filePath;
  }

  async read(): Promise<Map<string, NoticeEntry>> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isAbsent(error)) return new Map();
      throw new Error(`cannot read ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const state = JSON.parse(raw) as { version?: unknown; owners?: unknown } | null;
    if (!state || state.version !== 1 || !state.owners || typeof state.owners !== "object" || Array.isArray(state.owners)) {
      throw new Error(`invalid ${this.filePath}`);
    }
    const entries = new Map<string, NoticeEntry>();
    for (const [key, value] of Object.entries(state.owners as Record<string, unknown>)) {
      const entry = value as Partial<NoticeEntry> | null;
      const valid = entry && typeof entry.owner === "string" && Array.isArray(entry.ids) && entry.ids.every((id) => typeof id === "string")
        && typeof entry.since === "string" && (entry.host === undefined || typeof entry.host === "string")
        && (entry.lastSentAt === undefined || typeof entry.lastSentAt === "string");
      if (!valid) throw new Error(`invalid entry ${key} in ${this.filePath}`);
      entries.set(key, entry as NoticeEntry);
    }
    return entries;
  }

  async write(entries: ReadonlyMap<string, NoticeEntry>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeJsonAtomically(this.filePath, { version: 1, owners: Object.fromEntries(entries) }, { mode: 0o600 });
  }
}

export function formatNotice(ids: readonly string[]): string {
  const count = ids.length === 1 ? "1 finished worker" : `${ids.length} finished workers`;
  return `[merged-worker-archiver] archived ${count}: ${ids.map((id) => id.slice(0, 8)).join(", ")}`;
}
