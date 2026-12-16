import { z } from "zod";
import { PEER_HOST_PATTERN } from "./peers.ts";

// Host-scoped plugin settings, stored by Paseo at
// <PASEO_HOME>/plugin-settings/merged-worker-archiver/config.json as
// {"version":1,"values":{...}}. Every field has a safe default, so a missing file means
// "dry-run with defaults". `armed` is the only switch that allows real archiving.
// Unknown keys make the settings invalid (fail closed).
export const ConfigSchema = z
  .object({
    armed: z.boolean().default(false),
    // Validated separately so a malformed orphan policy cannot stop worker cleanup.
    orphanProjects: z.unknown().optional(),
    /**
     * Archive attempts per sweep; the rest are deferred to the next sweep. An armed archive call
     * that fails still uses a slot, and dry-run previews the same number as would-archive.
     */
    maxArchivesPerSweep: z.number().int().min(1).default(5),
    /** Slow backstop for merges done outside Paseo (for example the GitHub web UI). */
    sweepIntervalMinutes: z.number().min(1).max(24 * 60).default(60),
    graceMinutes: z.number().min(0).max(7 * 24 * 60).default(0),
    commandTimeoutSeconds: z.number().min(1).max(120).default(15),
    useGh: z.boolean().default(true),
    /** Coalescing window after agent.turn_ended before the project is evaluated. */
    eventDebounceSeconds: z.number().min(0).max(60).default(3),
    /** Re-checks for clean, idle, not-yet-merged worktrees after an event evaluation. */
    followUpDelaysSeconds: z.array(z.number().min(1).max(3600)).max(5).default([15, 60, 180]),
    allowAgentlessWorkspaces: z.boolean().default(false),
    /**
     * Also archive a finished worktree that has no PR: clean, pushed (or exactly its base), no open
     * PR for its branch, no `noarchive` label, and idle for at least finishedGraceMinutes.
     */
    archiveFinishedWithoutPr: z.boolean().default(true),
    finishedGraceMinutes: z.number().min(0).max(7 * 24 * 60).default(120),
    logNonCandidates: z.boolean().default(false),
    /**
     * Workspace cleanup (full sweeps only): stale agentless workspace records are archived, merged
     * clean agentless worktrees are archived, and unmerged or dirty agentless worktrees are reported
     * to their PM once. It acts only when both `armed` and this are true; otherwise it logs
     * would-archive and would-notify lines.
     */
    armWorkspaceCleanup: z.boolean().default(false),
    /** No activity for at least this long makes an agentless workspace stale (default 3 days). */
    staleWorkspaceMinutes: z.number().min(1).max(365 * 24 * 60).default(3 * 24 * 60),
    /**
     * Other Paseo daemons, as `ssh://<alias>` targets for the paseo CLI, asked in order for the PM of a
     * kept agentless worktree when this daemon has none. Empty: only this daemon is asked.
     */
    peerHosts: z
      .array(z.string().regex(PEER_HOST_PATTERN, "peer host must be ssh://<alias> (letters, digits, '.', '_', '-')"))
      .max(8)
      .refine((hosts) => new Set(hosts).size === hosts.length, "peer hosts must be unique")
      .default([]),
    /**
     * Stale sweep (full sweeps only): non-PM agents idle at least staleAgentMinutes, and worktree or scratch
     * workspaces with no live agent idle at least staleWorkspaceMinutes, are flagged to their PM, one message per PM
     * and at most one per day. Off by default. Flagging needs only this switch.
     */
    staleSweep: z.boolean().default(false),
    /** Idle time before the stale sweep flags a non-PM agent (default 3 days). */
    staleAgentMinutes: z.number().min(1).max(365 * 24 * 60).default(3 * 24 * 60),
    /**
     * Opt-in archiving for the stale sweep: items whose PM has one of these agent ids, or whose project has one of
     * these names (case-insensitive), are archived instead of flagged when `armed` is true and every safety gate
     * passes. An item that fails a gate is flagged with the reason.
     */
    staleArchivePms: z.array(z.string().trim().min(1)).max(100).default([]),
    staleArchiveProjects: z.array(z.string().trim().min(1)).max(100).default([]),
    /**
     * Opt every stale item in to archive, as if its PM and project were listed above, including items with no PM to
     * route to. Same switch (`armed`), gates and fresh re-check; an item that fails a gate is flagged, or logged
     * stale-unrouted, with the reason.
     */
    staleArchiveAll: z.boolean().default(false),
    /**
     * Never flagged or archived by the stale sweep: agent ids, workspace ids, or labels as `key` (any value) or
     * `key=value`, for example `keep=1`.
     */
    staleExclude: z.array(z.string().trim().min(1)).max(200).default([]),
    /**
     * Finished-worker archive (full sweeps only, see finished.ts): a non-PM agent closed for 60 min or idle for 24 h is
     * archived on its own, and its PM told once a day. `on` acts without `armed`; `dry-run` only logs; `off` skips it.
     */
    finishedWorkerArchive: z.enum(["off", "dry-run", "on"]).default("on"),
    /**
     * Files naming watcher targets (`~` expanded; `*` and `?` in the file name only). Every full agent id in a matched
     * file is never archived by any path, like a heartbeat target; a matched file that cannot be read blocks every
     * agent archive that pass.
     */
    watchTargetFiles: z.array(z.string().trim().min(1)).max(50).default([]),
  })
  .strict();

export type ArchiverConfig = z.output<typeof ConfigSchema>;

export const SETTINGS_ID = "config";
export const SETTINGS_VERSION = 1;

export function defaultConfig(overrides: Partial<ArchiverConfig> = {}): ArchiverConfig {
  return ConfigSchema.parse(overrides);
}
