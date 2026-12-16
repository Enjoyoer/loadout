import { execFile } from "node:child_process";
import { z } from "zod";
import type { Config } from "./config.ts";

// A Grok Build account the stock `grok` usage source cannot read (its own GROK_HOME), reported from the account's CLI:
// `grok usage --json`. OPC routing gates its Grok overflow on this source's `weekly` window (usedPct below its policy
// maximum). Anything but a clean included-plan reading is unavailable, so the gate fails closed: a status other than ok,
// pay-as-you-go spend above zero, a timeout, a failed run or unparseable output. No settings means no source.
export const GROK_USAGE_SOURCE_ID = "grok-xsub";
const TIMEOUT_MS = 15_000;

const UsageSchema = z.object({
  status: z.string(),
  period: z.string().optional(),
  usedPercent: z.number().finite().min(0),
  resetsAt: z.string().nullish(),
  payAsYouGo: z.object({ usedCents: z.number().finite() }).passthrough().nullish(),
}).passthrough();

type GrokSettings = NonNullable<Config["grokUsage"]>;
type Report =
  | { status: "available"; windows: { id: string; label: string; usedPct: number; remainingPct: number; resetsAt: string | null }[] }
  | { status: "unavailable"; problem: { kind: "no_quota"; detail: string } };

const unavailable = (detail: string): Report => ({ status: "unavailable", problem: { kind: "no_quota", detail } });

export function grokReport(stdout: string): Report {
  let parsed: z.infer<typeof UsageSchema>;
  try { parsed = UsageSchema.parse(JSON.parse(stdout)); } catch { return unavailable("unreadable grok usage output"); }
  if (parsed.status !== "ok") return unavailable(`grok usage status ${parsed.status}`);
  if (parsed.period !== undefined && parsed.period !== "weekly") return unavailable(`grok usage period ${parsed.period}`);
  if (parsed.payAsYouGo?.usedCents == null || parsed.payAsYouGo.usedCents > 0) return unavailable("pay-as-you-go spend is not zero");
  const usedPct = parsed.usedPercent;
  return { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct, remainingPct: Math.max(0, 100 - usedPct),
    resetsAt: parsed.resetsAt ?? null }] };
}

const runUsage = (settings: GrokSettings) => new Promise<string>((resolve, reject) => {
  execFile(settings.command, ["usage", "--json"], {
    timeout: TIMEOUT_MS, maxBuffer: 1 << 16, windowsHide: true,
    env: { ...process.env, GROK_HOME: settings.grokHome, CURSOR_CONFIG_DIR: settings.cursorConfigDir },
  }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

// Registered once; each discover and fetch reads the host settings again, so setting or clearing them needs no reload.
export function registerGrokUsage(server: { registerUsageSource?: (source: any) => void }, readSettings: () => Promise<GrokSettings | null>) {
  if (typeof server.registerUsageSource !== "function") return;
  server.registerUsageSource({
    id: GROK_USAGE_SOURCE_ID,
    label: "Grok Build (second account)",
    input: z.object({}).strict(),
    discover: async (scope: { kind: string }) => scope.kind === "global" && await readSettings() ? [{ key: "default", input: {} }] : [],
    fetch: async () => {
      const settings = await readSettings();
      if (!settings) return unavailable("grok usage source not configured");
      try { return grokReport(await runUsage(settings)); } catch { return unavailable("grok usage run failed or timed out"); }
    },
  });
}
