// Failed-turn alert (owner 2026-12-08: "why doesnt the error alert you or other mpms?"). When a turn ends failed and the
// plugin will not resume it soon, one steer message goes to the agent's parent, else its project's PM, else the
// config PM, each resolved at send time and only when exactly one agent matches. One alert per agent and cause, one
// recovery line when that agent next ends a turn ok or sits idle without an error, and a global cap per hour.
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { AgentSnapshot } from "./model.ts";
import { writeJsonAtomically } from "./vendor/atomic-json.ts";
import { paseoHome } from "./vendor/daemon-target.ts";

/** What the plugin does about the failed turn: resumes it soon (no alert), holds it until a time, or gave up. */
export type AlertPlan = { kind: "soon" } | { kind: "hold"; until: string; cause: string } | { kind: "gave-up"; reason: string; cause: string };

export type AlertConfig = { failureAlerts: boolean; failureAlertMaxPerHour: number };

type Recipient = { serverId: string | null; agentId: string; via: "parent" | "project-pm" | "config-pm" };
type Candidate = Recipient & { status: string };
type Open = { agentId: string; cause: string; at: string; recipient: Recipient };
type State = { version: 1; open: Open[]; sent: string[] };

const SECRET = /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:bearer|token|key|secret|password|authorization)[=: ]+\S+|[A-Za-z0-9_+/=-]{32,})/gi;

/** The error as one short line for an agent reader: control characters and line breaks folded, token-like runs redacted. */
export function errorLine(message: string, max = 200): string {
  const line = message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().replace(SECRET, "[redacted]");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A stable cause for an error text: digits and quoted values folded, so a repeat of the same failure keys the same. */
export function errorCause(message: string): string {
  const folded = message.toLowerCase().replace(/"[^"]*"|'[^']*'/g, "''").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 160);
  return createHash("sha256").update(folded).digest("hex").slice(0, 12);
}

const nonEmpty = (value: string | undefined) => (value?.trim() ? value.trim() : null);

export class AlertStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly filePath: string;
  constructor(filePath = path.join(paseoHome(), "plugin-state", "usage-limit-auto-resume", "alerts.json")) {
    this.filePath = filePath;
  }

  // A missing or unreadable file reads as empty: at worst one alert repeats; it never blocks resumes.
  async read(): Promise<State> {
    try {
      const state = JSON.parse(await readFile(this.filePath, "utf8")) as State;
      if (state?.version === 1 && Array.isArray(state.open) && Array.isArray(state.sent)) return state;
    } catch { /* probe-ok: empty alert state only allows one repeated alert; expires 2027-06-08 */ }
    return { version: 1, open: [], sent: [] };
  }

  update<T>(change: (state: State) => T): Promise<T> {
    const run = this.queue.then(async () => {
      const state = await this.read();
      const result = change(state);
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await writeJsonAtomically(this.filePath, state, { mode: 0o600 });
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

type Api = Pick<PaseoApi, "agents"> & { hosts?: PaseoApi["hosts"] };

// held: whether an agent of this daemon has a resume record parked (its own failure waits).
export function createAlerter(deps: { store: AlertStore; acquire: () => Promise<Api>; log: (line: string) => void; now?: () => number; held?: (agentId: string) => Promise<boolean> }) {
  const now = deps.now ?? Date.now;
  const { store, log } = deps;

  // Every agent with these labels on this daemon and on each online connected host. Null when an online host could
  // not be read: a unique match cannot be proven then.
  async function matches(api: Api, labels: Record<string, string>, self: string | null): Promise<Candidate[] | null> {
    const found: Candidate[] = [];
    const scan = async (target: Pick<PaseoApi, "agents">, serverId: string | null) => {
      const result = await target.agents.list({ filter: { labels, includeBackground: true }, page: { limit: 200 } });
      for (const entry of result.entries) {
        const agent = entry.agent as AgentSnapshot;
        if (!agent.archivedAt) found.push({ serverId, agentId: agent.id, via: "project-pm", status: agent.status });
      }
    };
    await scan(api, self);
    if (!api.hosts) return found;
    const directory = await api.hosts.list().catch(() => null);
    for (const host of directory?.hosts ?? []) {
      if (host.status !== "online" || !host.serverId || host.serverId === self) continue;
      try {
        const remote = await api.hosts.client(host.serverId);
        try { await scan(remote, host.serverId); } finally { await remote.dispose().catch(() => undefined); }
      } catch (error) {
        log(`failure-alert-host-unreadable serverId=${host.serverId} reason=${JSON.stringify(errorLine(String((error as Error)?.message ?? error), 120))}`);
        return null;
      }
    }
    return found;
  }

  async function onServer<T>(api: Api, serverId: string | null, self: string | null, use: (target: Pick<PaseoApi, "agents">) => Promise<T>): Promise<T> {
    if (!serverId || serverId === self || !api.hosts) return use(api);
    const remote = await api.hosts.client(serverId);
    try { return await use(remote); } finally { await remote.dispose().catch(() => undefined); }
  }

  // The parent, else the single project PM, else the single config PM; never the failing agent itself (a project PM
  // failing goes on to the config PM; the config PM failing gets nothing).
  // A recipient in error, or with its own resume parked here, would only fail on the alert or lose that resume to it.
  async function errored(candidate: Candidate, self: string | null): Promise<boolean> {
    if (candidate.status === "error") return true;
    const local = !candidate.serverId || candidate.serverId === self;
    return local && !!deps.held && await deps.held(candidate.agentId);
  }

  // The parent, else the single project PM, else the single config PM; never the failing agent itself (a project PM
  // failing goes on to the config PM; the config PM failing gets nothing) and never a recipient in error (it goes on to
  // the next candidate).
  async function resolve(api: Api, agent: AgentSnapshot, self: string | null): Promise<Recipient | { skip: string }> {
    const labels = agent.labels ?? {};
    const parentId = nonEmpty(labels["paseo.parent-agent-id"]);
    const parentServer = nonEmpty(labels["paseo.parent-server-id"]);
    if (parentId && parentServer && parentId !== agent.id) {
      const parent = await onServer(api, parentServer, self, async (target) => (await target.agents.ref(parentId).refresh())?.agent ?? null)
        .catch(() => null) as AgentSnapshot | null;
      if (!parent || parent.archivedAt) log(`failure-alert-parent-unavailable agentId=${agent.id} parentId=${parentId}`);
      else if (await errored({ serverId: parentServer, agentId: parentId, via: "parent", status: parent.status }, self)) log(`failure-alert-recipient-in-error agentId=${agent.id} recipient=${parentId} via=parent`);
      else return { serverId: parentServer, agentId: parentId, via: "parent" };
    }
    const project = nonEmpty(labels.project);
    for (const [via, wanted] of [["project-pm", project], ["config-pm", "config"]] as const) {
      if (!wanted) continue;
      const found = await matches(api, { role: "pm", project: wanted }, self);
      if (found === null) return { skip: `${via}-unprovable` };
      if (found.length > 1) return { skip: `${via}-ambiguous count=${found.length}` };
      const only = found[0];
      if (!only) continue;
      if (only.agentId === agent.id) {
        if (via === "config-pm") return { skip: "recipient-is-self" };
        continue;
      }
      if (await errored(only, self)) {
        log(`failure-alert-recipient-in-error agentId=${agent.id} recipient=${only.agentId} via=${via}`);
        if (via === "config-pm") return { skip: "config-pm-in-error" };
        continue;
      }
      const { status: _status, ...recipient } = only;
      return { ...recipient, via };
    }
    return { skip: "no-recipient" };
  }

  const underCap = (state: State, config: AlertConfig) => {
    const hourAgo = now() - 3_600_000;
    state.sent = state.sent.filter((at) => Date.parse(at) > hourAgo);
    return state.sent.length < config.failureAlertMaxPerHour;
  };

  async function send(api: Api, recipient: Recipient, self: string | null, text: string, messageId: string) {
    await onServer(api, recipient.serverId, self, (target) => target.agents.ref(recipient.agentId).send(text, { messageId, activeTurnBehavior: "steer" }));
  }

  async function selfServer(api: Api): Promise<{ serverId: string | null; label: string }> {
    const directory = await api.hosts?.list().catch(() => null);
    return { serverId: directory?.self.serverId ?? null, label: directory?.self.label ?? "this host" };
  }

  /** After a failed turn is handled: alert once per agent and cause when the plugin will not resume it soon. */
  async function failed(agentId: string, error: string, plan: AlertPlan, config: AlertConfig): Promise<void> {
    if (!config.failureAlerts || plan.kind === "soon") return;
    const state = await store.read();
    if (state.open.some((open) => open.agentId === agentId && open.cause === plan.cause)) return;
    const api = await deps.acquire();
    const agent = (await api.agents.ref(agentId).refresh())?.agent as AgentSnapshot | undefined;
    // Gone, or running newer work already: nothing sits in error.
    if (!agent || agent.archivedAt || agent.status === "running") return;
    const self = await selfServer(api);
    const recipient = await resolve(api, agent, self.serverId);
    if ("skip" in recipient) { log(`failure-alert-skipped agentId=${agentId} cause=${plan.cause} reason=${recipient.skip}`); return; }
    const at = new Date(now()).toISOString();
    const claimed = await store.update((current) => {
      if (current.open.some((open) => open.agentId === agentId && open.cause === plan.cause)) return "duplicate";
      if (!underCap(current, config)) return "capped";
      current.open.push({ agentId, cause: plan.cause, at, recipient });
      current.sent.push(at);
      return "claimed";
    });
    if (claimed !== "claimed") { if (claimed === "capped") log(`failure-alert-capped agentId=${agentId} cause=${plan.cause}`); return; }
    const doing = plan.kind === "hold" ? `holding until ${plan.until}` : `gave up (${plan.reason})`;
    const hint = agent.labels?.role === "pm" ? "update the agent model to what route.mjs gives now (update_agent settings.model)" : "resolve route.mjs again";
    const text = `[usage-limit-auto-resume] FAILED TURN agent=${agent.id} title=${JSON.stringify(agent.title ?? "")} host=${self.label} model=${agent.model ?? "unknown"}\nerror: ${errorLine(error)}\nplugin: ${doing}\nfix: ${hint}`;
    try {
      await send(api, recipient, self.serverId, text, `ulr-alert-${createHash("sha256").update(`${agentId}|${plan.cause}|${at}`).digest("hex").slice(0, 24)}`);
      log(`failure-alert-sent agentId=${agentId} cause=${plan.cause} to=${recipient.agentId} via=${recipient.via}`);
    } catch (sendError) {
      // Not delivered: the claim is dropped, so the next failure with this cause tries again.
      await store.update((current) => { current.open = current.open.filter((open) => !(open.agentId === agentId && open.at === at)); });
      log(`failure-alert-send-failed agentId=${agentId} to=${recipient.agentId} reason=${JSON.stringify(errorLine(String((sendError as Error)?.message ?? sendError), 120))}`);
    }
  }

  /** The agent ended a turn ok or sits idle without an error: one recovery line to whoever got its alerts. */
  async function recovered(agentId: string, config: AlertConfig): Promise<void> {
    const opens = (await store.read()).open.filter((open) => open.agentId === agentId);
    if (opens.length === 0) return;
    const cleared = await store.update((current) => {
      const mine = current.open.filter((open) => open.agentId === agentId);
      current.open = current.open.filter((open) => open.agentId !== agentId);
      return mine;
    });
    if (cleared.length === 0 || !config.failureAlerts) return;
    const recipient = cleared.at(-1)!.recipient;
    const api = await deps.acquire();
    const self = await selfServer(api);
    try {
      await send(api, recipient, self.serverId, `[usage-limit-auto-resume] RECOVERED agent=${agentId} host=${self.label}: its turns run again`,
        `ulr-recovered-${createHash("sha256").update(`${agentId}|${cleared.at(-1)!.at}`).digest("hex").slice(0, 24)}`);
      log(`failure-alert-recovered agentId=${agentId} to=${recipient.agentId}`);
    } catch (error) {
      log(`failure-alert-recovery-failed agentId=${agentId} reason=${JSON.stringify(errorLine(String((error as Error)?.message ?? error), 120))}`);
    }
  }

  /** On each sweep: an alerted agent now idle without an error recovered; an archived or gone one is dropped quietly. */
  async function sweep(config: AlertConfig): Promise<void> {
    const ids = [...new Set((await store.read()).open.map((open) => open.agentId))];
    if (ids.length === 0) return;
    const api = await deps.acquire();
    for (const id of ids) {
      const agent = (await api.agents.ref(id).refresh().catch(() => null))?.agent as AgentSnapshot | undefined;
      if (!agent || agent.archivedAt) { await store.update((current) => { current.open = current.open.filter((open) => open.agentId !== id); }); continue; }
      if (agent.status === "idle" && !agent.requiresAttention && !agent.lastError) await recovered(id, config);
    }
  }

  return { failed, recovered, sweep };
}
