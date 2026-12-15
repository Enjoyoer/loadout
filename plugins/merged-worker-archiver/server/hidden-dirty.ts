import { spawn } from "node:child_process";
import { defineSettings } from "@getpaseo/plugin";
import type { PluginHookAgent, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

// SSH joins remote argv for a login shell. Allow only literal, absolute POSIX paths
// with simple components, including for local execution. No command templates.
const receiver = z.string().regex(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/|\.local\/)*open-page$/);
const destination = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("local"), path: receiver }),
  z.strictObject({ mode: z.literal("ssh"), path: receiver, alias: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/) }),
]);
type Destination = z.output<typeof destination>;
const settingsDefinition = defineSettings({
  id: "hidden-dirty", scope: "host", version: 1,
  schema: z.strictObject({ target: destination.nullable().default(null) }),
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function valid(id: unknown): id is string {
  return typeof id === "string" && uuid.test(id);
}

// Use the OS OpenSSH installation, not PATH. Windows needs its system directory
// for Winsock, ProgramData for system SSH configuration and the account profile for keys.
export function command(target: Destination, id: string, platform = process.platform, source = process.env) {
  if (!valid(id)) throw new Error("invalid dirty ID");
  const args = ["hidden-dirty", id];
  const env: NodeJS.ProcessEnv = {};
  let file = "/usr/bin/ssh";
  if (platform === "win32") {
    const { SystemRoot, ProgramData, USERPROFILE } = source;
    if (target.mode !== "ssh" || !SystemRoot || !/^[a-z]:\\Windows$/i.test(SystemRoot) ||
        !ProgramData || !/^[a-z]:\\ProgramData$/i.test(ProgramData) ||
        !USERPROFILE || !/^[a-z]:(?:\\[a-z0-9_-][a-z0-9_. -]*)+$/i.test(USERPROFILE)) {
      throw new Error("invalid Windows SSH environment");
    }
    env.SystemRoot = SystemRoot;
    env.ProgramData = ProgramData;
    env.USERPROFILE = USERPROFILE;
    file = SystemRoot + "\\System32\\OpenSSH\\ssh.exe";
  }
  if (target.mode === "local") return { file: target.path, args, env };
  return { file, env, args: ["-nT", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oForwardAgent=no",
    "-oClearAllForwardings=yes", "-oConnectTimeout=10", "-oServerAliveInterval=5", "-oServerAliveCountMax=2",
    "--", target.alias, target.path, ...args] };
}

export function registerHiddenDirty(server: PluginServerContext, launch: typeof spawn = spawn) {
  const settings = server.registerSettings(settingsDefinition);
  const pending = new Set<string>();
  const failed = new Set<string>();
  let controller = new AbortController();
  let revision: string | undefined;
  let stopped = false;
  let draining = false;

  function reset() {
    controller.abort();
    controller = new AbortController();
    pending.clear();
    failed.clear();
    revision = undefined;
  }
  function accept(state: Awaited<ReturnType<typeof settings.read>>) {
    if (state.status !== "ready" || !state.values.target) {
      reset();
      return null;
    }
    if (revision !== undefined && revision !== state.revision) reset();
    revision = state.revision;
    return state.values.target;
  }
  const unsubscribe = settings.subscribe((state) => { accept(state); });
  async function currentTarget() {
    const before = controller;
    try {
      const state = await settings.read();
      if (!stopped && before === controller) {
        const target = accept(state);
        if (target) return { target, signal: controller.signal };
      }
    } catch {
      if (before === controller) {
        reset();
        console.warn("[merged-worker-archiver] hidden-dirty settings unavailable");
      }
    }
    return null;
  }

  function execute(target: Destination, id: string, signal: AbortSignal) {
    return new Promise<number | null>((resolve, reject) => {
      const { file, args, env } = command(target, id);
      const child = launch(file, args, { signal, shell: false, stdio: "ignore", windowsHide: true, env,
        timeout: 30_000, killSignal: "SIGKILL" });
      child.once("error", reject);
      child.once("close", resolve);
    });
  }

  // Retain the key through preflight, then remove BEFORE launch: an end during
  // delivery must enqueue another pass even if this attempt succeeds.
  async function drain() {
    for (const id of pending) {
      const { signal } = controller;
      const current = await currentTarget();
      if (!current || signal.aborted) continue;
      pending.delete(id);
      const code = await execute(current.target, id, signal).catch(() => null);
      if (!signal.aborted && code !== 0) {
        if (!pending.has(id)) failed.add(id);
        console.warn(`[merged-worker-archiver] hidden-dirty id=${id} exit=${code ?? "spawn-or-signal"}`);
      }
    }
    draining = false;
  }
  function mark(id: string) {
    const key = id.toLowerCase();
    failed.delete(key);
    pending.add(key);
    if (!draining) {
      draining = true;
      queueMicrotask(() => void drain());
    }
  }

  async function observe({ id, parentAgentId }: PluginHookAgent, context?: PluginHookContext) {
    if (stopped || !valid(id)) return;
    // Promote only failures already known at edge arrival. Preflight checks
    // settings again before launch, including when the edge itself has no PM.
    const retries = new Set(failed);
    for (const retry of retries) mark(retry);
    function enqueue(key: string) {
      if (!retries.has(key.toLowerCase())) mark(key);
    }
    const current = await currentTarget();
    if (!current || current.signal.aborted) return;
    const { signal } = current;
    if (valid(parentAgentId) && parentAgentId.toLowerCase() !== id.toLowerCase()) enqueue(parentAgentId);
    if (!context) return;
    let snapshot;
    try {
      snapshot = await context.paseo.agents.ref(id).refresh();
    } catch {
      // An unavailable snapshot is an ID-only lookup, never evidence of a PM.
    }
    const agent = snapshot?.agent;
    if (signal.aborted || (agent && agent.id !== id)) return;
    const labels = agent?.labels;
    const isPm = labels?.role === "pm" || labels?.role === "mpm";
    const pm = isPm && labels.project?.trim();
    const unresolved = !labels?.role || (isPm && !pm);
    if (pm || unresolved) enqueue(id);
  }

  const removeStart = server.addHook("agent.turn.before", async ({ agent }) => { void observe(agent); });
  const recheck = async ({ agent }: { agent: PluginHookAgent }, context: PluginHookContext) => {
    void observe(agent, context);
  };
  const removeArchive = server.addHook("agent.archive.after", recheck);
  const removeEnd = server.addHook("agent.turn.after", recheck);
  return () => {
    stopped = true;
    unsubscribe();
    reset();
    removeStart();
    removeArchive();
    removeEnd();
  };
}
