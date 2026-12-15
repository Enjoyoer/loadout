import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginHookEvents, PluginServerContext } from "@getpaseo/plugin/server";
import type { ArchiverConfig } from "./config.ts";
import { openDaemonClient } from "./daemon.ts";
import { finishedWorkerExclusion } from "./finished.ts";
import { openPeerSession } from "./peer-session.ts";
import { paseoHome } from "./vendor/daemon-target.ts";

// Capture at turn start: by turn.after Paseo may already have consumed an MCP subscription.
async function subscribed(child: string, parent: string) {
  try {
    const rows = JSON.parse(await readFile(join(paseoHome(), "finish-subscriptions.json"), "utf8"));
    return rows.some((row: { childAgentId: string; callerAgentId: string }) =>
      row.childAgentId === child && row.callerAgentId === parent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[merged-worker-archiver] unreadable finish subscriptions");
    return false;
  }
}

async function reported(client: DaemonClient, parent: string, child: string, since: number) {
  // A steer to a busy parent may still be queued. Check before history so a dispatch between reads counts.
  if (client.getLastServerInfoMessage()?.features?.agentMessageQueue) {
    const { items } = await client.listAgentQueue(parent);
    if (items.some(({ sender, enqueuedAt }) => sender.kind === "agent_message" && sender.agentId === child &&
      Date.parse(enqueuedAt) >= since)) return true;
  }
  const options = { projection: "canonical", limit: 200 } as const;
  let page = await client.fetchAgentTimeline(parent, options);
  for (;;) {
    if (page.error || page.staleCursor || page.gap) throw Error(page.error ?? "incomplete parent history");
    if (page.entries.some(({ item, timestamp }) => Date.parse(timestamp) >= since && item.type === "tool_call" &&
      item.name === "agent_message" && item.status === "completed" && item.callId.startsWith("paseo-agent-message:") &&
      item.agentMessage?.event === "message" && item.agentMessage.sender.id === child)) return true;
    if (!page.hasOlder || !page.startCursor || page.entries.some(entry => Date.parse(entry.timestamp) < since)) return false;
    page = await client.fetchAgentTimeline(parent, { ...options, direction: "before", cursor: page.startCursor });
  }
}

type End = PluginHookEvents["agent.turn.after"];
async function notify(event: End, since: number, config: ArchiverConfig) {
  const { id, parentAgentId: parent } = event.agent;
  if (!parent || parent === id) return;
  const local = await openDaemonClient();
  const timeout = config.commandTimeoutSeconds * 1000;
  const failed = event.outcome.kind === "failed";
  async function deliver(client: DaemonClient, target: string) {
    const pm = (await client.fetchAgent({ agentId: target, timeout }))?.agent;
    if (!pm) return false;
    if (pm.id !== target || pm.archivedAt || pm.labels?.role !== "pm") return true;
    if (!failed && await reported(client, target, id, since)) return true;
    const text = `Worker ${id} ${failed ? "errored" : "finished without a report to you"}.`;
    await client.sendAgentMessage(target, text, { activeTurnBehavior: "steer", sourceAgentId: id,
      messageId: `worker-notice:${id}:${event.turnId ?? since}` });
    return true;
  }
  try {
    const child = (await local.client.fetchAgent({ agentId: id, timeout }))?.agent;
    if (!child || child.archivedAt || finishedWorkerExclusion(child) || child.labels?.["paseo.parent-agent-id"] !== parent ||
        child.labels["paseo.parent-server-id"]) return; // Remote agent-scoped launches use Paseo's own subscription.
    if (!failed && (child.status !== "idle" || child.pendingPermissions?.length || child.backgroundWork?.count)) return;
    if (await deliver(local.client, parent)) return;
    for (const host of config.peerHosts) {
      const peer = await openPeerSession(host, timeout, timeout * 3).catch(() => null);
      if (!peer) continue;
      try { if (await deliver(peer.client, parent)) return; } finally { await peer.close(); }
    }
    console.warn(`[merged-worker-archiver] worker-notice parent not found child=${id}`);
  } finally { await local.close(); }
}

export function registerWorkerNotices(server: PluginServerContext, load: () => Promise<ArchiverConfig | null>) {
  const turns = new Map<string, { since: number; native: Promise<boolean> }>();
  const key = (event: PluginHookEvents["agent.turn.before"]) => event.agent.id + ":" + event.turnId;
  const start = server.addHook("agent.turn.before", async event => {
    const { id, parentAgentId } = event.agent;
    if (parentAgentId) turns.set(key(event), { since: Date.now(), native: subscribed(id, parentAgentId) });
  });
  const end = server.addHook("agent.turn.after", async event => {
    const turn = turns.get(key(event));
    turns.delete(key(event));
    const { id, parentAgentId } = event.agent;
    if (!parentAgentId || event.outcome.kind === "canceled") return;
    // Providers may fail before emitting turn_started. Only use an identifiable failure in that case.
    if (!turn && (!event.turnId || event.outcome.kind !== "failed")) return;
    if (await (turn?.native ?? subscribed(id, parentAgentId))) return;
    const config = await load();
    if (config?.armed) await notify(event, turn?.since ?? Date.now(), config);
  });
  return () => { start(); end(); turns.clear(); };
}
