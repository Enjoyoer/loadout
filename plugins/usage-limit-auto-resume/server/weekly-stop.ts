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
import { promisify, stripVTControlCharacters } from "node:util";
import { errorLine } from "./alert.ts";
import { isMainPm, type Profile } from "./fallback.ts";
import type { AgentSnapshot } from "./model.ts";
import { agentPool, type QuotaPool } from "./quota.ts";
import { probe } from "./vendor/fs-probe.ts";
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

export { weeklyStopPool } from "./model.ts";

export function routeArgs(agent: AgentSnapshot): string[] {
  const labels = agent.labels ?? {};
  if (isMainPm(agent) || labels.role === "pm") {
    const opus = !isMainPm(agent) && (labels["opc.row"] === "PM" ||
      (!labels["opc.row"] && agent.model === "fleet/claude-opus-5-5" && agent.thinkingOptionId === "medium"));
    return ["--class", isMainPm(agent) ? "main-pm" : "pm", "--project", labels.project ?? "", ...(opus ? ["--anchor", "PM"] : [])];
  }
  return ["--class", labels["opc.class"] || labels.class || labels["opc.kind"] || labels.kind || "code"];
}

export function piRoot() {
  return process.env.LOADOUT_PI_ROOT || (process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local"), "loadout", "pi-1.0.0")
    : path.join(homedir(), ".local", "share", "loadout-pi-1.0.0"));
}

export async function routeProfile(agent: AgentSnapshot): Promise<Profile | string> {
  const args = routeArgs(agent);
  const kind = args[1];
  if (!kind || !/^[a-z][a-z0-9-]*$/.test(kind) || (args.length > 2 && !/^[a-z0-9_-]+$/.test(args[3] ?? ""))) return "route-invalid-labels";
  const refused = agentPool(agent.provider, agent.model);
  if (refused) args.push("--refused-pool", refused);
  const root = piRoot();
  const script = path.join(root, "agent", "skills", "orchestrate", "scripts", "route.mjs");
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [script, ...args], { timeout: 30_000, windowsHide: true });
    const row = JSON.parse(stdout);
    if (row.relaunchOnly || row.launchable === false || row.proofRequired || typeof row.model !== "string" || !row.model ||
        row.provider !== "pi/" + row.model || typeof row.effort !== "string" || !row.effort || typeof row.fast !== "boolean") {
      return `route-unusable class=${kind} provider=${errorLine(String(row.provider))}`;
    }
    return { model: row.model, thinkingOptionId: row.effort, serviceTier: row.fast ? "fast" : "standard" };
  } catch (error) {
    const { stderr, killed } = error as { stderr?: string; killed?: boolean };
    const lines = stripVTControlCharacters(stderr ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    // An uncaught Node exception can start with a file and source excerpt before the diagnostic.
    const first = lines.find(line => /^\w*Error(?: \[\w+\])?:/.test(line)) ?? lines[0] ?? "";
    const why = (await probe(script, { follow: true })) === null ? "missing route.mjs; check LOADOUT_PI_ROOT"
      : killed ? "resolver timed out"
      : error instanceof SyntaxError ? "invalid resolver JSON"
      : !first || /^(?:at |node:|Node\.js |file:|[A-Za-z]:[\\/]|\/)/.test(first) ? "resolver failed without a diagnostic"
      : errorLine(first.replace(/(?:file:\/\/|[A-Za-z]:[\\/]|(?<!\w)\/)[^'"\n]*/g, "[path]"), 160);
    return `route-failed class=${kind} reason=${JSON.stringify(why)}`;
  }
}
