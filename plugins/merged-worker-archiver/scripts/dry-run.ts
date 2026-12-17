import { readConfig as readOrphanConfig } from "../server/orphans/config.ts";
import { OrphanProjectSweeper } from "../server/orphans/sweeper.ts";
import { readFile } from "node:fs/promises";
import { ConfigSchema, type ArchiverConfig } from "../server/config.ts";
import { openDaemonClient } from "../server/daemon.ts";
import { createCommonDirResolver, nodeFileSystem, runCommand } from "../server/io.ts";
import { NotifyStore, type NotifyStateStore } from "../server/notify-store.ts";
import { openPeerSession } from "../server/peer-session.ts";
import { ReceiptReader } from "../server/receipts.ts";
import { FlagStore, ResumeStateFile, type FlagStateStore } from "../server/stale.ts";
import { Sweeper, type ArchiverApi } from "../server/sweeper.ts";

// Read-only preview of one full sweep. Nothing is archived, sent, or written: the sweep runs with
// forceDryRun, and the API and state store it gets refuse every write as a second guard.
//   npm run dry-run -- [--host <host:port>] [--config <values.json>] [--grace <minutes>] [--cleanup-only] [--stale]
// --stale previews the stale sweep (as if staleSweep were on) and prints only its lines.
// --finished previews the finished-worker archive (even when finishedWorkerArchive is off) and prints only its lines.

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

async function readConfig(path: string | null, graceOverride: number | null): Promise<ArchiverConfig> {
  let raw: Record<string, unknown> = {};
  if (path) {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("config must be an object");
    raw = parsed as Record<string, unknown>;
  }
  if (graceOverride !== null) raw.graceMinutes = graceOverride;
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) throw new Error(`invalid config: ${result.error.message}`);
  return result.data;
}

function readOnly(api: ArchiverApi): ArchiverApi {
  return {
    ...api,
    workspaces: { list: (options) => api.workspaces.list(options), archive: async () => { throw new Error("dry-run never archives"); } },
    agents: { ...api.agents, archive: async () => { throw new Error("dry-run never archives"); } },
    sendAgentMessage: async () => { throw new Error("dry-run never sends"); },
  };
}

async function previewOrphans(): Promise<void> {
  if (process.argv.includes("--help")) {
    console.log("Usage: npm run dry-run:orphans -- [--host <host:port>] [--config <values.json>]");
    console.log("Preview one local daemon sweep. Always dry-run, even when config has armed=true.");
    return;
  }
  const configPath = argValue("--config");
  const values: unknown = configPath ? JSON.parse(await readFile(configPath, "utf8")) : {};
  const log = (line: string) => console.log(line);
  const config = readOrphanConfig(values, log);
  const sweeper = new OrphanProjectSweeper({ log, error: (line) => console.error(line) }, {
    config: async () => config,
  });
  try {
    await sweeper.sweep({ forceDryRun: true, source: "cli-dry-run" });
  } finally {
    sweeper.stop();
  }
}

async function run(): Promise<void> {
  const host = argValue("--host");
  if (process.argv.includes("--finished") && (host || process.argv.includes("--stale") || process.argv.includes("--orphans") || process.argv.includes("--cleanup-only"))) {
    throw Error("Run --finished alone on the daemon host with its own PASEO_HOME and settings");
  }
  if (host) process.env.PASEO_HOST = host;
  if (process.argv.includes("--orphans")) return previewOrphans();
  const graceText = argValue("--grace");
  const grace = graceText === null ? null : Number(graceText);
  if (grace !== null && (!Number.isFinite(grace) || grace < 0)) throw new Error("--grace must be a non-negative number");
  const cleanupOnly = process.argv.includes("--cleanup-only");
  const staleOnly = process.argv.includes("--stale");
  const finishedOnly = process.argv.includes("--finished");
  const config = await readConfig(argValue("--config"), grace);
  const connection = await openDaemonClient();
  const store = new NotifyStore();
  const notifyStore: NotifyStateStore = { read: () => store.read(), write: async () => { throw new Error("dry-run never writes state"); } };
  const flags = new FlagStore();
  const flagStore: FlagStateStore = { read: () => flags.read(), write: async () => { throw new Error("dry-run never writes state"); } };
  const sweeper = new Sweeper({
    acquireApi: async () => ({ api: readOnly(connection.api), release: async () => undefined }),
    log: (line) => {
      if (finishedOnly) return console.log(line);
      if (staleOnly) {
        if (/"kind":"(agent|workspace)"|"action":"(would-notify|notify-unrouted)"|stale-skipped|sweep-done|sweep-aborted|notify-peer-error/.test(line)) console.log(line);
        return;
      }
      if (!cleanupOnly || line.includes('"cleanup":"') || line.includes("sweep-done") || line.includes("sweep-aborted") || line.includes("notify-state") || line.includes("notify-peer-error")) console.log(line);
    },
    merge: { run: runCommand, fs: nodeFileSystem },
    fs: nodeFileSystem,
    now: () => Date.now(),
    resolveCommonDir: createCommonDirResolver(runCommand, () => config.commandTimeoutSeconds * 1000),
    notifyStore,
    flagStore,
    resumeState: new ResumeStateFile(),
    deliveries: new ReceiptReader(),
    // Peers (peerHosts) are only looked up: their sessions refuse to send.
    peerConnector: async (host, timeoutMs, lifetimeMs) => {
      const session = await openPeerSession(host, timeoutMs, lifetimeMs);
      return { ...session, send: async () => { throw new Error("dry-run never sends"); } };
    },
  });
  try {
    if (finishedOnly) {
      const finished = await sweeper.finishedPass(readOnly(connection.api), config, true);
      console.log(JSON.stringify({ finished }));
      if (finished.skipped) process.exitCode = 1;
      return;
    }
    const result = await sweeper.sweep({ ...config, armed: false, armWorkspaceCleanup: false, ...(staleOnly ? { staleSweep: true } : {}) }, { trigger: "cli-dry-run", forceDryRun: true });
    if (result.error) {
      console.error(`dry-run failed: ${result.error}`);
      process.exitCode = 1;
    }
  } finally {
    await connection.close().catch(() => undefined);
  }
}

void run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
