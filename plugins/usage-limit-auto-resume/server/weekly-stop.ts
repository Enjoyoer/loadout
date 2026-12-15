// The published weekly stop per provider, from OPC's route-policy bundle ~/.config/opc/route-inputs.json (decision
// 443a). Read through OPC's own reader, vendored byte-identical as ./vendor/route-inputs.mjs (canonical
// skills/orchestration/orchestrate/scripts/route-inputs.mjs, checked by scripts/check_vendored.py): the same owner-only file
// checks on every host (POSIX owner and mode, Windows reparse and ACL readback), the same validation, and the same
// per-entry window as its publishedWeeklyStop. Anything not proven is "unknown".
// The read is synchronous: on Windows each read runs the ACL readback through PowerShell, and a read that races the
// publisher's atomic replace retries for about 1 s (Atomics.wait), blocking this plugin process meanwhile. Both happen
// only on a move decision.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Profile } from "./fallback.ts";
import type { AgentSnapshot } from "./model.ts";
import type { QuotaPool } from "./quota.ts";
import { readRouteInputs, routeInputsPath, utcTime } from "./vendor/route-inputs.mjs";

export type WeeklyStop = "clear" | "blocked" | "unknown";

type StopEntry = { blocked: boolean; as_of: string; hold_until: string } | null | undefined;

/** One provider's published weekly stop now: blocked or clear only inside its entry's window of a fresh valid bundle. */
export async function readWeeklyStop(pool: QuotaPool, now = Date.now(), file: string = routeInputsPath()): Promise<WeeklyStop> {
  const doc = readRouteInputs(now, file) as { weekly_stop?: { providers?: Record<QuotaPool, StopEntry> } | null } | null;
  const entry = doc?.weekly_stop?.providers?.[pool];
  const asOf = entry ? utcTime(entry.as_of) : null, until = entry ? utcTime(entry.hold_until) : null;
  if (!entry || asOf == null || until == null || !(asOf <= now && now < until)) return "unknown";
  return entry.blocked ? "blocked" : "clear";
}

/** The pool a fleet router's weekly hard stop refusal names ("Weekly hard stop (owner 503): the codex pool is ..."). */
export const weeklyStopPool = (error: string) => error.match(/\bWeekly hard stop\b[^\n]*?\bthe (claude|codex) pool\b/)?.[1] as QuotaPool | undefined;

/**
 * The route.mjs row for the agent's class, from OPC's installed resolver run as OPC runs it: the class from the
 * `opc.class` or `class` label, else `pm` (with `--project`) for `role=pm`, else `watcher` at low or minimal effort and
 * `code` otherwise. A Pi row as a profile, or why there is none.
 */
export async function routeProfile(agent: AgentSnapshot): Promise<Profile | string> {
  const labels = agent.labels ?? {};
  const effort = agent.thinkingOptionId ?? "";
  const kind = labels["opc.class"] || labels.class || (["pm", "mpm"].includes(labels.role ?? "") ? "pm" : ["low", "minimal"].includes(effort) ? "watcher" : "code");
  const script = path.join(process.env.CODEX_HOME || path.join(homedir(), ".codex"), "skills", "orchestrate", "scripts", "route.mjs");
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [script, "--class", kind, ...(kind === "pm" ? ["--project", labels.project ?? ""] : [])], { timeout: 30_000, windowsHide: true });
    const row = JSON.parse(stdout) as { provider?: string; model?: string; effort?: string; fast?: boolean };
    if (!row.provider?.startsWith("pi/") || !row.model || !row.effort) return `route-not-pi class=${kind} provider=${row.provider}`;
    return { model: row.model, thinkingOptionId: row.effort, serviceTier: row.fast ? "fast" : null };
  } catch (error) {
    const why = String((error as { stderr?: string }).stderr || (error as Error).message).trim().split("\n").at(-1)!.slice(0, 160);
    return `route-failed class=${kind} reason=${JSON.stringify(why)}`;
  }
}
