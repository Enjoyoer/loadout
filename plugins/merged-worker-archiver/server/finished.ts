import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isPmAgent } from "./evaluate.ts";
import { agentLabelPairs, agentLastActivity, hasNoArchive } from "./stale.ts";
import type { AgentView } from "./types.ts";

export const INACTIVE_MS = 60 * 60_000;

export function finishedWorkerExclusion(agent: AgentView): string | null {
  const labels = agentLabelPairs(agent);
  const roles = labels.filter(([key]) => key === "role");
  if (isPmAgent(agent) || roles.some(([, role]) => /^(?:m?pm(?:-|$)|relay$)/i.test(role ?? ""))) return "protected-role";
  if (roles.length !== 1 || roles[0]![1]?.toLowerCase() !== "worker" || /^(?:MPM|PPM|PM|Relay):/i.test(agent.title?.trim() ?? "")) return "ambiguous-role";
  if (labels.some(([key, value]) => key === "keep" && value === "1")) return "keep";
  if (hasNoArchive(labels)) return "noarchive";
  if (agent.background || agent.internal) return "background";
  if (agent.activeTurn != null || agent.nextTurnPending || agent.lastError || agent.providerUnavailable) return "unsettled-turn";
  if (!Array.isArray(agent.pendingPermissions) || typeof agent.requiresAttention !== "boolean") return "incomplete-state";
  if (agent.attentionReason != null && agent.attentionReason !== "finished") return "attention";
  if (agent.waitingOn || agent.backgroundWork?.runningCount || (agent.backgroundWork && agent.backgroundWork.count !== 0)) return "background-work";
  if (![agent.createdAt, agent.updatedAt, agent.lastUserMessageAt, agent.attentionTimestamp].every(
    value => value === null || (typeof value === "string" && Number.isFinite(Date.parse(value))),
  ) || !agent.createdAt || !agent.updatedAt) return "incomplete-activity";
  return null;
}

/** Age alone never proves a turn finished, including after daemon restart. */
export function finishedFor(agent: AgentView, deliveries: ReadonlyMap<string, number>, now: number) {
  if (agent.status !== "closed" && agent.status !== "idle") return null;
  const last = agentLastActivity(agent, deliveries);
  if (last === null || !Number.isFinite(last) || now - last < INACTIVE_MS) return null;
  return { idleMs: now - last, reason: `finished(${agent.status} >= 60m)` };
}

/** Projected rows do not include stream outcomes. Paseo stamps turnMetrics on completion,
 * not cancellation. Never search past a newer input (including agent_message), error or tool. */
export async function completedAt(client: DaemonClient, id: string): Promise<number> {
  const checkQueue = async () => {
    // Check before history loading (including provider switches) and again after it.
    const queue = await client.listAgentQueue(id);
    if (queue.held !== false || !Array.isArray(queue.items) || queue.items.length !== 0) throw Error("held or queued input");
  };
  await checkQueue();
  const page = await client.fetchAgentTimeline(id, { projection: "projected", direction: "tail", limit: 1 });
  const tail = page.entries.at(-1);
  if (page.agent?.id !== id || page.agent.archivedAt || !["closed", "idle"].includes(page.agent.status) ||
      finishedWorkerExclusion(page.agent) || page.agent.pendingPermissions.length ||
      (page.agent.requiresAttention && page.agent.attentionReason !== "finished")) throw Error("worker changed during timeline read");
  if (page.agentId !== id || page.projection !== "projected" || page.direction !== "tail" || page.error !== null ||
      page.gap !== false || page.reset !== false || page.staleCursor !== false || page.hasNewer !== false ||
      !tail || tail.seqEnd !== page.window.maxSeq || tail.seqEnd !== page.endCursor?.seq) throw Error("incomplete timeline");
  if (tail.item.type !== "assistant_message" || !tail.item.text.trim() || !tail.turnMetrics?.length ||
      !Number.isFinite(Date.parse(tail.timestamp))) throw Error(`no terminal completion (${tail.item.type})`);
  await checkQueue();
  return Date.parse(tail.timestamp);
}

export function formatNotice(ids: readonly string[]): string {
  const count = ids.length === 1 ? "1 finished worker" : `${ids.length} finished workers`;
  return `[merged-worker-archiver] archiving ${count}: ${ids.map((id) => id.slice(0, 8)).join(", ")}`;
}
