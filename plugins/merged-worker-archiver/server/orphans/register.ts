import { probe } from "../vendor/fs-probe.ts";
import path from "node:path";
import { paseoHome } from "../vendor/daemon-target.ts";
import { readConfig } from "./config.ts";
import { OrphanProjectSweeper } from "./sweeper.ts";

// Delete a Paseo project row
// only when BOTH hold at evaluation time: the project has zero active (non-archived)
// workspaces AND its root path no longer exists on disk. It never deletes repository
// files or git branches. Dry-run unless orphanProjects.armed is true.
export function registerOrphans(loadConfig: () => Promise<{ orphanProjects?: unknown } | null>) {
  const log = (line: string) => console.log(line);
  const sweeper = new OrphanProjectSweeper({
    log,
    error: (line) => console.error(line),
  }, {
    async config() {
      const config = await loadConfig();
      if (config?.orphanProjects === undefined) {
        try {
          const legacy = path.join(paseoHome(), "plugin-settings", "orphan-project-sweeper", "config.json");
          if (await probe(legacy)) {
            log("[orphan-project-sweeper] legacy settings detected; copy values to merged-worker-archiver/config.json values.orphanProjects; fallback=dry-run");
          }
        } catch (error) {
          log(`[orphan-project-sweeper] legacy settings check failed: ${String(error)}; fallback=dry-run`);
        }
      }
      return readConfig(config?.orphanProjects, log);
    },
  });

  // A startup sweep that retries until the daemon accepts connections, then a slow periodic sweep.
  sweeper.scheduleStartupSweep();

  return () => {
    sweeper.stop();
  };
}
