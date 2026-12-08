// The published weekly stop per provider, from OPC's route-policy bundle ~/.config/opc/route-inputs.json (decision
// 443a). Read through OPC's own reader, vendored byte-identical as ./vendor/route-inputs.mjs (canonical
// skills/orchestration/opc/scripts/route-inputs.mjs, checked by scripts/check_vendored.py): the same owner-only file
// checks on every host (POSIX owner and mode, Windows reparse and ACL readback), the same validation, and the same
// per-entry window as its publishedWeeklyStop. Anything not proven is "unknown".
// The read is synchronous: on Windows each read runs the ACL readback through PowerShell, and a read that races the
// publisher's atomic replace retries for about 1 s (Atomics.wait), blocking this plugin process meanwhile. Both happen
// only on a move decision.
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
