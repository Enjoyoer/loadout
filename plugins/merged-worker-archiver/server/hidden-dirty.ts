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

function execute(file: string, args: string[], signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { signal, shell: false, stdio: "ignore", windowsHide: true, env: {} });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject());
  });
}

function command(target: Destination, id: string): [string, string[]] {
  if (!valid(id)) throw new Error("invalid dirty ID");
  const args = ["hidden-dirty", id];
  if (target.mode === "local") return [target.path, args];
  const ssh = process.platform === "win32" ? "C:\\Windows\\System32\\OpenSSH\\ssh.exe" : "/usr/bin/ssh";
  return [ssh, ["-nT", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oForwardAgent=no",
    "-oClearAllForwardings=yes", "-oConnectTimeout=10", "--", target.alias, target.path, ...args]];
}

export function registerHiddenDirty(server: PluginServerContext, run = execute) {
  const settings = server.registerSettings(settingsDefinition);
  const controller = new AbortController();
  const { signal } = controller;
  const pending = new Map<string, Destination>();
  let draining = false;
  const failed = () => {
    if (!signal.aborted) console.warn("[merged-worker-archiver] hidden-dirty handoff failed");
  };

  // Remove before dispatch: an edge during delivery must survive a concurrent
  // inbox drain (in particular, the last running child may just have ended).
  async function drain() {
    for (const [id, target] of pending) {
      pending.delete(id);
      if (signal.aborted) break;
      try {
        await run(...command(target, id), signal);
      } catch {
        failed();
      }
    }
    draining = false;
  }
  function mark(id: string, target: Destination) {
    if (signal.aborted) return;
    pending.set(id.toLowerCase(), target);
    if (!draining) {
      draining = true;
      queueMicrotask(() => void drain());
    }
  }

  async function observe({ id, parentAgentId }: PluginHookAgent, context?: PluginHookContext) {
    if (signal.aborted || !valid(id)) return;
    const parent = valid(parentAgentId) && parentAgentId.toLowerCase() !== id.toLowerCase() ? parentAgentId : null;
    if (!context && !parent) return;
    const state = await settings.read();
    if (signal.aborted || state.status !== "ready" || !state.values.target) return;
    const target = state.values.target;
    // A direct parent can be on another daemon. Only the receiver proves PM ownership.
    if (parent) mark(parent, target);
    if (!context) return;
    let snapshot;
    try {
      snapshot = await context.paseo.agents.ref(id).refresh();
    } catch {
      // An unavailable snapshot is an ID-only lookup, never evidence of a PM.
    }
    const agent = snapshot?.agent;
    if (agent && agent.id !== id) return;
    const labels = agent?.labels;
    // Unresolved candidates and confirmed PMs use the same ID-only wire format.
    // Never substitute another agent from the same project.
    const pm = labels?.role === "pm" && labels.project?.trim();
    const unresolved = !labels?.role || (labels.role === "pm" && !pm);
    if (pm || unresolved) mark(id, target);
  }

  const childEdge = async ({ agent }: { agent: PluginHookAgent }) => { void observe(agent).catch(failed); };
  const removeStart = server.addHook("agent.turn.before", childEdge);
  const removeArchive = server.addHook("agent.archive.after", childEdge);
  const removeEnd = server.addHook("agent.turn.after", async ({ agent }, context) => {
    void observe(agent, context).catch(failed);
  });
  return () => {
    controller.abort();
    pending.clear();
    removeStart();
    removeArchive();
    removeEnd();
  };
}
