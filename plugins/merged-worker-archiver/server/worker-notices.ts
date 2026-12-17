import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginHookEvents, PluginServerContext } from "@getpaseo/plugin/server";
import type { ArchiverConfig } from "./config.ts";
import { openDaemonClient } from "./daemon.ts";
import { NotifyStore } from "./notify-store.ts";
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

// Serialize read-modify-write across concurrent hooks. Claim before sending, including across reloads.
const errors = new NotifyStore(join(paseoHome(), "plugin-state", "merged-worker-archiver", "worker-errors.json"));
let pending = Promise.resolve();
function updateFailure(id: string, parent: string | null) {
  const change = pending.then(async () => {
    const entries = await errors.read();
    if (parent) {
      if (entries.has(id)) return false;
      entries.set(id, { agentId: parent, at: new Date().toISOString(), status: "sending" });
    } else if (!entries.delete(id)) return false;
    await errors.write(entries);
    return true;
  });
  pending = change.then(() => {}, () => {});
  return change;
}

const notices = new NotifyStore(join(paseoHome(), "plugin-state", "merged-worker-archiver", "worker-notices.json"));

// Serialize the turn hook with sweeps so a first sighting cannot overwrite a delivered notice.
export function unreportedSince(id: string, parent: string, now: number, sweep?: { last: number; dryRun: boolean }) {
  const change = pending.then(async () => {
    const entries = await notices.read();
    const prior = entries.get(id);
    if (sweep && prior?.agentId === parent) {
      const at = Date.parse(prior.at);
      if (!Number.isFinite(at)) throw Error("invalid worker notice time");
      if (at >= sweep.last) return at;
    }
    if (!sweep?.dryRun) {
      entries.set(id, { agentId: parent, at: new Date(now).toISOString(), status: sweep ? "unconfirmed" : "sent" });
      await notices.write(entries);
    }
    return now;
  });
  pending = change.then(() => {}, () => {});
  return change;
}

/** Agent messages to `agent` at or after `since`, queued first (a dispatch between reads still counts); throws when its history is unreadable. */
async function agentMessages(client: DaemonClient, agent: string, since: number) {
  const found: Array<{ at: number; sender: string; text: string }> = [];
  // A steer to a busy agent may still be queued.
  if (client.getLastServerInfoMessage()?.features?.agentMessageQueue) {
    for (const { sender, enqueuedAt, text } of (await client.listAgentQueue(agent)).items)
      if (sender.kind === "agent_message" && Date.parse(enqueuedAt) >= since) found.push({ at: Date.parse(enqueuedAt), sender: sender.agentId, text });
  }
  const options = { projection: "canonical", limit: 200 } as const;
  let page = await client.fetchAgentTimeline(agent, options);
  for (;;) {
    if (page.error || page.staleCursor || page.gap) throw Error(page.error ?? "incomplete history");
    for (const { item, timestamp } of page.entries)
      if (Date.parse(timestamp) >= since && item.type === "tool_call" && item.name === "agent_message" && item.status === "completed" &&
        item.callId.startsWith("paseo-agent-message:") && item.agentMessage?.event === "message")
        found.push({ at: Date.parse(timestamp), sender: item.agentMessage.sender.id, text: item.agentMessage.text });
    if (!page.hasOlder || !page.startCursor || page.entries.some(entry => Date.parse(entry.timestamp) < since)) return found;
    page = await client.fetchAgentTimeline(agent, { ...options, direction: "before", cursor: page.startCursor });
  }
}

/** The child messaged its parent at or after `since` (queued or in the parent's history); throws when that history is unreadable. */
export async function reported(client: DaemonClient, parent: string, child: string, since: number) {
  // fleet-send names the sender's short id; the PC bridge (fleet msg) names a Paseo agent's full id.
  const fromChild = (sender: string, text: string) => {
    if (sender === child) return true;
    if (sender !== "fleet-send") return false;
    const head = text.split("\n", 1)[0]!;
    return (head.startsWith("[relayed by fleet-send from ") && head.includes("(" + child.slice(0, 8) + ") on ")) ||
      (head.startsWith("[fleet bridge message relayed from the PC ") && head.includes("(Paseo agent " + child + ", "));
  };
  return (await agentMessages(client, parent, since)).some(({ sender, text }) => fromChild(sender, text));
}

/** The newest prompt to `agent`: `since` (its last user message) or a later agent message; throws when its history is unreadable. */
export async function lastPrompt(client: DaemonClient, agent: string, since: number) {
  return Math.max(since, ...(await agentMessages(client, agent, since)).map(({ at }) => at));
}

type End = PluginHookEvents["agent.turn.after"];
async function notify(event: End, since: number, config: ArchiverConfig, defer?: () => void) {
  const { id, parentAgentId: parent } = event.agent;
  if (!parent || parent === id) return;
  const local = await openDaemonClient();
  const timeout = config.commandTimeoutSeconds * 1000;
  const failed = event.outcome.kind === "failed";
  async function deliver(client: DaemonClient, target: string) {
    const pm = (await client.fetchAgent({ agentId: target, timeout }))?.agent;
    if (!pm) return false;
    if (pm.id !== target || pm.archivedAt || !["pm", "mpm"].includes(pm.labels?.role ?? "")) return true;
    if (!failed && await reported(client, target, id, since)) return true;
    if (defer) { defer(); return true; }
    if (failed && !await updateFailure(id, target)) return true;
    const title = (event.agent.title || "Worker").replace(/\s+/g, " ");
    const text = `${title} (${id}) ${failed ? "errored" : "finished without a report to you"}.`;
    await client.sendAgentMessage(target, text, { activeTurnBehavior: "steer", sourceAgentId: "merged-worker-archiver",
      messageId: `worker-notice:${id}:${event.turnId ?? since}` });
    if (!failed) await unreportedSince(id, target, Date.now());
    return true;
  }
  try {
    const child = (await local.client.fetchAgent({ agentId: id, timeout }))?.agent;
    const role = child?.labels?.role?.toLowerCase();
    if (!child || child.archivedAt || child.background || role === "pm" || role === "mpm" || role?.startsWith("pm-") || role === "relay" ||
        child.labels?.["paseo.parent-agent-id"] !== parent ||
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
  const turns = new Map<string, { turnId: string | null; since: number; native: Promise<boolean>; timer?: NodeJS.Timeout }>();
  const start = server.addHook("agent.turn.before", async ({ agent: { id, parentAgentId }, turnId }) => {
    clearTimeout(turns.get(id)?.timer);
    if (parentAgentId) turns.set(id, { turnId, since: Date.now(), native: subscribed(id, parentAgentId) });
    else turns.delete(id);
  });
  const end = server.addHook("agent.turn.after", async event => {
    const { id, parentAgentId } = event.agent;
    const turn = turns.get(id);
    if (!parentAgentId || (turn && turn.turnId !== event.turnId)) return;
    const completed = event.outcome.kind === "completed";
    try {
      if (completed) await updateFailure(id, null);
      if (event.outcome.kind === "canceled" || (!turn && (!event.turnId || completed))) return;
      if (await (turn?.native ?? subscribed(id, parentAgentId))) return;
      const config = await load();
      if (!config?.armed) return;
      if (!completed || !turn) return await notify(event, turn?.since ?? Date.now(), config);
      await notify(event, turn.since, config, () => {
        if (turns.get(id) !== turn || turn.timer) return;
        turn.timer = setTimeout(() => {
          turns.delete(id);
          void load().then(current => current?.armed ? notify(event, turn.since, current) : undefined)
            .catch(error => console.warn("[merged-worker-archiver] worker notice failed", error));
        }, 180_000);
        turn.timer.unref();
      });
    } finally {
      if (!turn?.timer && turns.get(id) === turn) turns.delete(id);
    }
  });
  return () => { start(); end(); for (const turn of turns.values()) clearTimeout(turn.timer); turns.clear(); };
}
