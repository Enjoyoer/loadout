import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const DEFAULT_PQ_ARGV = Object.freeze(['~/.local/bin/pq', '--json']);

/** The pq argv: routing.json's `pq` key when it is a nonempty string array, else the OPC default. */
export function pqArgv(home = homedir(), routingPath = path.join(home, ".config", "opc", "routing.json")) {
  let argv = DEFAULT_PQ_ARGV;
  try {
    const value = JSON.parse(readFileSync(routingPath, "utf8"));
    if (Array.isArray(value?.pq) && value.pq.length && value.pq.every((arg) => typeof arg === "string" && arg)) argv = value.pq;
  } catch {
    // Missing or unreadable routing.json: the default applies, as in OPC.
  }
  const [command = "~/.local/bin/pq", ...args] = argv;
  return [command === "~" || command.startsWith("~/") ? path.join(home, command.slice(1)) : command, ...args];
}

/** @typedef {{ document: unknown } | { error: string }} PqResult */

/** Runs pq without a shell, settles on the first complete JSON document, and gives up after timeoutMs.
 * @param {readonly string[]} argv
 * @param {number} timeoutMs
 * @returns {Promise<PqResult>}
 */
export function runPq(argv, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", done = false;
    const [file, ...args] = argv;
    let child;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.unref();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: `pq gave no answer in ${timeoutMs / 1000}s` }), timeoutMs);
    try {
      child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      finish({ error: `pq unavailable (${error instanceof Error ? error.message : String(error)})` });
      return;
    }
    if (!child) return;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 16 << 20) return finish({ error: "pq output too large" });
      try { finish({ document: JSON.parse(stdout) }); } catch { /* not complete yet */ }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish({ error: error.code === "ENOENT" ? `pq unavailable (${file} not found)` : `pq unavailable (${error.message})` }));
    child.on("close", (exit) => finish({ error: `pq unavailable (${stderr.trim().split(/\r?\n/)[0] || `exit ${exit}`})` }));
  });
}
