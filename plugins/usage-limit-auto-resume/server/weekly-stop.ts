// The published weekly stop per provider, read from OPC's route-policy bundle ~/.config/opc/route-inputs.json (decision
// 443a, schema 2 or 3). A plugin is installed on its own and cannot import OPC's reader
// (skills/orchestration/opc/scripts/route-inputs.mjs), so this is a minimal read of the same file with the same
// validation for the one section it needs: the whole bundle refused when unparsable, holding a repeated key, with other
// top-level keys, or outside its publication window; the weekly_stop section unknown when malformed; and a provider's
// entry counts only from its as_of up to (not at) its hold_until. Anything not proven is "unknown".
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { repeatsKey, type QuotaPool } from "./quota.ts";

export type WeeklyStop = "clear" | "blocked" | "unknown";

const MAX_BYTES = 1 << 20;
const MAX_WINDOW_MS = 600 * 1000;
const ROOT_KEYS = ["schema", "published_at", "expires_at", "routing", "devin", "agy_quota", "agy_holds", "main_pm_hold_target", "remote_targets", "weekly_stop"];

export const routeInputsPath = () => path.join(homedir(), ".config", "opc", "route-inputs.json");

const RFC3339_UTC = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?Z$/;
function utcTime(value: unknown): number | null {
  const m = typeof value === "string" ? RFC3339_UTC.exec(value) : null;
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const time = Date.UTC(year, month - 1, day, hour, minute, second, Number((m[7] ?? "0").padEnd(3, "0")));
  const date = new Date(time);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day &&
    date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second ? time : null;
}
const plain = (value: unknown): value is Record<string, unknown> => value != null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: unknown, keys: string[]): value is Record<string, unknown> => plain(value) &&
  JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

/** Each provider's published weekly stop at `now` from the bundle's text; every provider unknown when not proven. */
export function parseWeeklyStop(text: string, now: number): Record<QuotaPool, WeeklyStop> {
  const unknown: Record<QuotaPool, WeeklyStop> = { claude: "unknown", codex: "unknown" };
  if (text.length > MAX_BYTES) return unknown;
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return unknown; } // probe-ok: fails closed, an unparsable bundle proves no stop clear; expires 2027-05-22
  if (!plain(doc) || repeatsKey(text) || (doc.schema !== 2 && doc.schema !== 3)) return unknown;
  if (!exactKeys(doc, doc.schema === 3 ? [...ROOT_KEYS, "codex_override"] : ROOT_KEYS)) return unknown;
  const published = utcTime(doc.published_at), expires = utcTime(doc.expires_at);
  if (published == null || expires == null || !(expires > published && expires - published <= MAX_WINDOW_MS)) return unknown;
  if (!(published <= now && now < expires)) return unknown;
  const stop = doc.weekly_stop;
  if (!exactKeys(stop, ["as_of", "providers"]) || utcTime(stop.as_of) == null || !exactKeys(stop.providers, ["claude", "codex"])) return unknown;
  const entries = Object.values(stop.providers);
  // A malformed entry makes the bundle malformed, as OPC's reader refuses it whole.
  if (!entries.every((entry) => entry === null || (exactKeys(entry, ["blocked", "as_of", "hold_until"]) && typeof entry.blocked === "boolean" &&
    utcTime(entry.as_of) != null && utcTime(entry.hold_until) != null))) return unknown;
  const state = (entry: unknown): WeeklyStop => {
    if (!plain(entry)) return "unknown";
    const asOf = utcTime(entry.as_of)!, until = utcTime(entry.hold_until)!;
    return asOf <= now && now < until ? entry.blocked === true ? "blocked" : "clear" : "unknown";
  };
  return { claude: state(stop.providers.claude), codex: state(stop.providers.codex) };
}

/**
 * One provider's published weekly stop now. The file must be a regular file of this user with no group or other access
 * in a directory of this user that no one else can write (where the host has uids); a missing, unsafe or unreadable file
 * is unknown.
 */
export async function readWeeklyStop(pool: QuotaPool, now = Date.now(), file = routeInputsPath()): Promise<WeeklyStop> {
  try {
    const [dir, stat] = await Promise.all([lstat(path.dirname(file)), lstat(file)]);
    if (!dir.isDirectory() || !stat.isFile() || stat.size > MAX_BYTES) return "unknown";
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      if (dir.uid !== uid || (dir.mode & 0o022) !== 0 || stat.uid !== uid || (stat.mode & 0o077) !== 0) return "unknown";
    }
    const text = await readFile(file, "utf8");
    const after = await lstat(file);
    if (!after.isFile() || after.ino !== stat.ino || after.dev !== stat.dev) return "unknown";
    return parseWeeklyStop(text, now)[pool];
  } catch {
    return "unknown"; // probe-ok: fails closed, a missing or unreadable bundle proves no stop clear; expires 2027-05-22
  }
}
