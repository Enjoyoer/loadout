import { readdirSync, readFileSync, writeFileSync } from 'node:fs'; // raw-write-ok: shared Pi latch file; expires 2027-06-19
import { watch } from 'node:fs/promises';
import { isAbsent } from './server/vendor/fs-probe.ts';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defineSettings } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi, PaseoClient } from "@getpaseo/client";
import type { FetchAgentTimelineResponseMessage } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { ConfigSchema, SETTINGS_ID, SETTINGS_VERSION, type Config } from "./server/config.ts";
import { openDaemonClient, resolveDaemonTarget, type AgentSettingsPort } from "./server/daemon.ts";
import { ReturnStore, type Profile } from "./server/fallback.ts";
import { readStoredProfiles, readStoredUserMessageAt } from "./server/stored-agent.ts";
import { daemonRun, sameDaemonRun } from "./server/daemon-run.ts";
import { createFallbackRunner } from "./server/fallback-runner.ts";
import { agentPool, QuotaReader, type PoolQuota, type QuotaPool } from "./server/quota.ts";
import { weeklyUserPrompt, weeklyStopPool, afterTransientFailure, applyClaimTurn, attemptCount, carryBackoff, buildFailedTransientRecord, buildRecord, buildTransientRecord, boundUser, cancelClaim, closeDecision, failureSignature, restartSettle, resumeInterrupted, holdsClaim, isActive, RESTART_SETTLE_MS, isExpectedUser, isOwnLatestMessage, isOptedOut, isRpcTimeoutWaiting, lastInput, endedTurnRows, turnInput, verifyUsageInput, isSameAgentAndSession, isTransientAssistantText, isUsageLimitAssistantText, isPark, messageId, presendCancel, quotaDecision, releaseClaim, resumePrompt, rpcTimeoutDecision, runsOwnTurn, scheduleUsage, shouldResume, supersedeForNewUserTurn, transientRejectionState, turnMark, turnText, USAGE_ENDING_GATES, verificationDecision, verifyTransientTimeline, staleFailure, type AgentClose, type AgentSnapshot, type ClaimCancel, type ResumeRecord, type ResumeState, type InFlightClaim, type TimelineEntry, type TurnInput } from "./server/model.ts";
import { ResumeStore, StateUnreadableError, TurnLedger, TurnsUnreadableError, type RunningTurn } from "./server/store.ts";
import { endedReads, killAgent } from "./server/vendor/ended-read.ts";
import { piRoot, readWeeklyStop, routeProfile, type WeeklyStop } from "./server/weekly-stop.ts";
import { AlertStore, createAlerter, errorCause, type AlertPlan } from "./server/alert.ts";
import { registerGrokUsage } from "./server/grok-usage.ts";

const log = (line: string) => console.log(`[usage-limit-auto-resume] ${line}`);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
// Thrown before anything reaches the socket, so the message was never delivered.
const isTransportNotConnected = (error: unknown) => /^Transport not connected\b/.test(errorMessage(error));

type OpenedClient = PaseoClient & { agentSettings?: AgentSettingsPort };

// The daemon run: the parent process, with its start where the host shows it (daemon-run.ts). Read once.
let thisRun: string | null = null;
const currentDaemon = () => thisRun ??= daemonRun();
// A daemon worker killed with -9 leaves this plugin process running for a while beside the new worker's, and it would
// sweep the same state on the new daemon as the old run. It acts no more once its parent is gone: its parent pid changed
// (Linux, macOS) or its IPC channel to the parent closed (every host, Windows included, where an orphan keeps its parent
// pid). Paseo closes that channel itself only when it stops the plugin.
const parentPid = process.ppid;
const orphaned = () => process.ppid !== parentPid || (typeof process.send === "function" && !process.connected);
// A reply, an error reply included, shows the daemon answered.
const isDaemonReply = (error: unknown) => error instanceof Error && (error.name === "DaemonRpcError" || error.name === "DaemonProtocolError");
// How long the plugin waits for the daemon to answer before it takes it for stopping (daemonProbe). Paseo gives a stopping
// plugin 2 seconds before it terminates it, and the record must be written within them.
const DAEMON_PROBE_TIMEOUT_MS = 1_000;
// How long one check of a close waits for the reads that tell a park from a kill (parkOf). A check that gets no answer
// is tried again on later sweeps while the close holds the agent's work, for PARK_CHECK_WINDOW_MS after the close; a
// close still unanswered then is a close as before. A stopping daemon answers none, and its close is that run's
// shutdown anyway.
const PARK_CHECK_TIMEOUT_MS = 10_000;
const PARK_CHECK_WINDOW_MS = 10 * 60_000;
// After a turn end the daemon did not answer, the next sweep comes this soon: a daemon that was only slow then answers it,
// and the turn ends as it always did, instead of waiting a whole poll interval for a restart (restartGate, reviewTurns).
const REPROBE_SWEEP_MS = 3_000;
// The failure a turn cut off by a graceful stop or a crash is resumed for (cutTurn).
const CUT_OFF = "turn cut off by a daemon stop";
// A failed turn whose resume is due later than this is not resumed soon, and alerts (failure alert).
const ALERT_SOON_MS = 15 * 60_000;

export default function contribute(server: PluginServerContext, openClient: () => Promise<OpenedClient> = openDaemonClient, quota = new QuotaReader(), returns = new ReturnStore(), stored: (agentId: string) => Promise<Profile[]> = readStoredProfiles, daemon: () => string = currentDaemon, kill: (agentId: string) => Promise<void> = killAgent, storedUserAt: (agentId: string) => Promise<string | null> = readStoredUserMessageAt, _retiredPaceReader?: unknown, weeklyStop: (pool: QuotaPool) => Promise<WeeklyStop> = (pool) => readWeeklyStop(pool), route = routeProfile) {
  const settings = server.registerSettings(defineSettings({ id: SETTINGS_ID, scope: "host", version: SETTINGS_VERSION, schema: ConfigSchema }));
  registerGrokUsage(server, async () => { const state = await settings.read(); return state.status === "ready" ? state.values.grokUsage : null; });
  const store = new ResumeStore();
  // Each agent's running turn, noted at its start and removed at its end (noteRunning, settleRunning).
  const turns = new TurnLedger();
  // The turn of each agent whose end this process last settled, so a start note still in flight never brings it back.
  const lastEnded = new Map<string, string>();
  // When each agent last finished a turn with a normal reply, so a new failure does not carry an old backoff past it.
  const lastSuccess = new Map<string, number>();
  let timer: NodeJS.Timeout | null = null;
  let startupInspectionTimer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  // Claimed synchronously at turn end, before the record becomes visible to timer sweeps.
  const weeklyTurns = new Map<string, string | null>();
  // Set by cleanup. From then on nothing schedules or starts a sweep: not the startup chain, an interval tick, or a
  // hook handler that is still finishing.
  let stopped = false;
  let client: OpenedClient | null = null;
  // The open in flight, if any (acquire).
  let opening: Promise<OpenedClient> | null = null;
  let stateErrorLogged = false;
  let turnsErrorLogged = false;
  // One entry per agent with a send in flight; see processRecord.
  const inFlight = new Map<string, InFlightClaim>();
  // The newest agent.closed this process saw per agent, set before any await so a send about to be claimed sees it
  // before its store write lands (see closeGate).
  const closes = new Map<string, AgentClose>();
  // Bumped by every close and archive of an agent this process sees, the plugin's own profile swap included, from one
  // counter, so a value is never seen twice. A turn-end read runs only while the value it began with holds
  // (endedTimeline).
  const lifecycles = new Map<string, number>();
  let lastLifecycle = 0;
  const endLifecycle = (agentId: string) => { lifecycles.set(agentId, ++lastLifecycle); };
  // Bumped by every agent.turn_started, before any await. A turn end's work runs only while no turn of the
  // agent began since that end (endedTimeline, bindFailure): a newer turn means newer work, so the ended turn is stale.
  const turnStarts = new Map<string, number>();
  // Synchronous, so it is checked again right before each timeline read and claim: a close seen while the caller awaited
  // holds the record (closeGate decides it on the next sweep).
  // Per record, the versions of the record and of its closed agent at the last completed timeline read of that agent
  // (reverifyTransient). The read loads a closed agent, and while it stays closed it gives the same answer again.
  const closedReads = new Map<string, string>();
  // Closes seen but not yet told a park or a close (checkClose). Any of them holds all the agent's work.
  // Each is stored at once with its mark (checkUntil), so a plugin reload during the check keeps holding it, and the
  // plugin's start checks this run's marked closes again.
  const unchecked = new Map<AgentClose, { claimTurn: boolean; checking: boolean; deferred: boolean; checkUntil: string }>();
  const hasUnchecked = (agentId: string) => [...unchecked.keys()].some((close) => close.agentId === agentId);
  // Closes this process has taken up (seen, or re-checked at start). For them `unchecked` is the truth, so a stored mark
  // whose clearing write has not landed yet does not hold a record; a stored mark not taken up yet still does.
  const closeKey = (close: AgentClose) => `${close.agentId}|${close.at}|${close.daemon}`;
  const takenUp = new Set<string>();
  const heldByClose = (record: ResumeRecord) => {
    if (hasUnchecked(record.agentId)) return true;
    const seen = closes.get(record.agentId);
    const decision = seen ? closeDecision(seen, record, daemon()) : "go";
    return decision === "hold" || decision === "end";
  };
  // The wait reason last logged per record and attempt, so a record waiting out its delay (or an unarmed host, or a PM
  // profile change) is logged once per retry, not on every poll.
  const skipLogged = new Map<string, string>();
  const logOnce = (record: ResumeRecord, reason: string, line: string) => {
    const key = `${attemptCount(record)}:${reason}`;
    if (skipLogged.get(record.recordId) === key) return;
    skipLogged.set(record.recordId, key);
    log(line);
  };
  // The startup chain, sweeps and hook handlers still running, so idle() can wait for them after cleanup. None of
  // them rejects.
  const tasks = new Set<Promise<unknown>>();
  const track = (task: Promise<unknown>) => {
    tasks.add(task);
    const settle = () => { tasks.delete(task); };
    void task.then(settle, settle);
  };

  // An unreadable state file fails closed until the owner fixes or moves it; say so once, not on every poll or event.
  function failed(action: string, error: unknown) {
    if (!(error instanceof StateUnreadableError)) {
      log(`${action} reason=${JSON.stringify(errorMessage(error))}`);
      return;
    }
    if (error instanceof TurnsUnreadableError) {
      if (turnsErrorLogged) return;
      turnsErrorLogged = true;
      console.error(`[usage-limit-auto-resume] turns-unreadable reason=${JSON.stringify(errorMessage(error))} effect="turns a daemon stop or crash cuts off are not resumed until turns.json is fixed or moved aside"`);
      return;
    }
    if (stateErrorLogged) return;
    stateErrorLogged = true;
    console.error(`[usage-limit-auto-resume] state-unreadable reason=${JSON.stringify(errorMessage(error))} effect="no record is detected, resumed, or retried until the state file is fixed or moved aside"`);
  }

  async function config(): Promise<Config | null> {
    const state = await settings.read();
    if (state.status !== "ready") {
      log(`config-invalid reason=${JSON.stringify(state.error)}`);
      return null;
    }
    return state.values;
  }

  async function acquire(): Promise<NonNullable<typeof client>> {
    // The client never reconnects, so one lost transport (sleep, a stalled daemon) would fail every later sweep; open a fresh one instead.
    if (client?.getConnectionState().status === "connected") return client;
    // Callers that need a client while one is opening share that open, so only one client ever exists.
    opening ??= (async () => {
      try {
        await release();
        const opened = await openClient();
        // Cleanup ran while it opened: nothing would ever close it, so close it now.
        if (stopped) {
          await opened.close().catch(() => undefined);
          throw new Error("plugin stopped");
        }
        client = opened;
        return opened;
      } finally {
        opening = null;
      }
    })();
    return opening;
  }

  async function release() {
    if (!client) return;
    const current = client;
    client = null;
    await current.close().catch(() => undefined);
  }

  async function fetchAgent(api: PaseoApi, agentId: string): Promise<AgentSnapshot | null> {
    const result = await api.agents.ref(agentId).refresh();
    return result?.agent ? result.agent as AgentSnapshot : null;
  }

  // Every timeline read loads an unloaded agent, so each one is watched: a close or archive this process sees while it
  // is in flight, or a fetch after it showing the agent archived, deleted, or closed when it was open before, ends the
  // read. The agent it loaded again is put back as the user left it, and the read's work is dropped: no record is made,
  // resumed or sent for it; the close or archive itself holds and ends the agent's records. A read of an agent that
  // was already closed (unloaded, as every agent is after a daemon restart) is one this plugin makes on purpose.
  const ends = endedReads({
    kill,
    log: (agentId, read, ended) => log(`read-raced-end agentId=${agentId} read=${read} end=${ended.end} restored=${ended.restored}${ended.reason ? ` reason=${JSON.stringify(ended.reason)}` : ""}`),
    readsClosed: true,
  });
  const agentPort = (api: PaseoApi, agentId: string) => ({
    fetch: () => fetchAgent(api, agentId),
    archive: () => api.agents.ref(agentId).archive(),
  });

  // Open and loaded. A fetch never loads an agent: a loaded agent's snapshot carries activeTurn (null when idle), the
  // stored snapshot of an unloaded one has none.
  const loadedAndOpen = (agent: AgentSnapshot | null) =>
    !!agent && agent.status !== "closed" && !agent.archivedAt && agent.activeTurn !== undefined;

  // The newest turn input of a complete timeline page is the record's own latest message. An incomplete page proves
  // nothing. Null when the agent ended while the page was read (ends).
  async function ownMessageIsLatest(api: PaseoApi, record: ResumeRecord, before: AgentSnapshot): Promise<boolean | null> {
    const read = await ends.read(record.agentId, "verify", agentPort(api, record.agentId), before,
      () => api.agents.ref(record.agentId).timeline.refetch({ direction: "before", limit: 200 }));
    if (read.ended) return null;
    const page = read.value;
    if (page.error || page.gap || page.staleCursor || page.hasNewer) return false;
    return isOwnLatestMessage(record, lastInput(page.entries.map((entry) => entry.item)));
  }

  const isUsageLimitError = (message: string, code?: string) => failureSignature(message, code) !== null;

  const quotaOptions = (currentConfig: Config) => ({
    ttlMs: currentConfig.quotaCacheSeconds * 1000,
    timeoutMs: currentConfig.pqTimeoutSeconds * 1000,
    bufferMs: currentConfig.quotaResetBufferSeconds * 1000,
  });

  // PM quota fallback. It shares this plugin's client, quota reading, triggers and send claims; it has no loop of its own.
  const alerter = createAlerter({ store: new AlertStore(), acquire, log, held: async (agentId) => (await store.activeForAgent(agentId))?.state === "parked" });
  const fallback = createFallbackRunner({
    returns,
    records: store,
    acquire,
    quota: (pool: QuotaPool, currentConfig: Config, options?: { fresh?: boolean }): Promise<PoolQuota> => currentConfig.quotaAware
      ? quota.pool(pool, { ...quotaOptions(currentConfig), ...(options?.fresh ? { ttlMs: 0 } : {}) })
      : Promise.resolve({ status: "unknown", pool, reason: "quotaAware off" }),
    stored,
    weeklyStop,
    route,
    sending: (agentId) => inFlight.get(agentId)?.settled,
    weeklyPending: (agentId) => weeklyTurns.has(agentId),
    reopenPark: async (api, agent) => {
      const { id } = agent;
      const close = { agentId: id, at: new Date().toISOString(), daemon: daemon() };
      if (!(await parkOf(close, false))?.idleSince || await store.closeOf(id) || closes.has(id) || stopped) return;
      await ends.read(id, "weekly-restore", agentPort(api, id), agent,
        () => api.agents.ref(id).timeline.refetch({ direction: "before", limit: 1 }));
    },
    log,
    failed,
  });

  // A profile-sensitive decision (an identity change) reads the record and then the agent, across awaits, before any
  // send is claimed. A plugin-owned profile change (a fallback swap, a stage step or a restore) can land in between:
  // the agent then shows the new profile while the record still holds the old one, or the change's settlement has
  // already rebound the record. Such a decision is stale. It is deferred, and the active record is left for the rebind
  // or the next sweep. True when stale: a change is in progress or unverified, or the stored record changed since it
  // was read.
  async function profileRaced(record: ResumeRecord): Promise<boolean> {
    if (fallback.isBusy(record.agentId) || await fallback.blocksSend(record.agentId)) return true;
    const current = (await store.read()).find((value) => value.recordId === record.recordId);
    return !current || current.updatedAt !== record.updatedAt || !sameBinding(record)(current);
  }
  // A decision a read record leads to is written only while the record still holds the profile it was read on: a
  // rebind landed since then wins.
  const sameBinding = (record: ResumeRecord) => (value: ResumeRecord) => value.model === record.model && value.configFingerprint === record.configFingerprint;
  const deferRaced = (record: ResumeRecord) => logOnce(record, "pm-profile-change-raced", `decision-deferred agentId=${record.agentId} recordId=${record.recordId} reason=pm-profile-change-raced`);

  // The pool's quota for a record's provider and model, from one cached pq reading. Unknown when quota awareness is
  // off, pq is missing, slow, failing, or speaks another schema: the callers then behave exactly as without it.
  async function poolQuotaFor(record: Pick<ResumeRecord, "provider" | "model">, currentConfig: Config): Promise<PoolQuota> {
    if (!currentConfig.quotaAware) return { status: "unknown", pool: null, reason: "quotaAware off" };
    return quota.pool(agentPool(record.provider, record.model), quotaOptions(currentConfig));
  }

  const quotaSettings = (currentConfig: Config) => ({ resetBufferSeconds: currentConfig.quotaResetBufferSeconds, maxDelaySeconds: currentConfig.maxDelaySeconds });

  // A new usage record resumes about a minute after the pool's earliest real reset rather than after the flat delay.
  async function scheduled(record: ResumeRecord, currentConfig: Config): Promise<ResumeRecord> {
    if (record.kind === "transient") return record;
    const pool = await poolQuotaFor(record, currentConfig);
    const next = scheduleUsage(record, pool, { ...quotaSettings(currentConfig), messageBufferSeconds: currentConfig.resetBufferSeconds });
    if (next.notBefore !== record.notBefore) log(`quota-scheduled agentId=${record.agentId} recordId=${record.recordId} pool=${pool.pool} notBefore=${next.notBefore}`);
    if (next.quotaHold) log(`quota-hold agentId=${record.agentId} recordId=${record.recordId} reason=${JSON.stringify(next.quotaHold.reason)}`);
    return next;
  }

  // A long retry can fill the entire tail page. Walk back to the newest turn input, rather than treating a missing row
  // in 200 entries as an ambiguous send. Older pages naturally have hasNewer; anchor them to the fresh tail's epoch.
  // `before` is the agent snapshot the caller's send checks passed on. Null when the agent ended while it was read
  // (ends): the caller then sends and decides nothing.
  async function transientTimeline(api: PaseoApi, record: ResumeRecord, before: AgentSnapshot, name = "transient") {
    const read = await ends.read(record.agentId, name, agentPort(api, record.agentId), before,
      () => walkTimeline(api, record.agentId, (entries) => !!lastInput(entries.map((entry) => entry.item)), () => !heldByClose(record)));
    return read.ended ? null : read.value;
  }

  // The tail of the agent's timeline, walked back until `enough` holds or it starts. `readable` is checked before each
  // read, since a read loads a closed agent again.
  async function walkTimeline(api: PaseoApi, agentId: string, enough: (entries: TimelineEntry[]) => boolean, readable: () => boolean | Promise<boolean>) {
    const timeline = api.agents.ref(agentId).timeline;
    if (!(await readable())) throw new Error("agent-closed");
    let page = await timeline.refetch({ direction: "before", limit: 200 });
    if (page.error || page.gap || page.staleCursor || page.hasNewer) throw new Error("timeline-incomplete");
    const epoch = page.epoch;
    let entries = page.entries;
    while (!enough(entries) && page.hasOlder) {
      const cursor = page.startCursor;
      if (!cursor || cursor.epoch !== epoch) throw new Error("timeline-incomplete");
      if (!(await readable())) throw new Error("agent-closed");
      page = await timeline.refetch({ direction: "before", cursor, limit: 200 });
      if (page.error || page.gap || page.staleCursor || page.epoch !== epoch || !page.entries.length ||
          (page.startCursor && page.startCursor.seq >= cursor.seq)) throw new Error("timeline-incomplete");
      entries = [...page.entries, ...entries];
    }
    return entries;
  }

  // Paseo sends agent.turn_ended with an empty timeline, so the tail is read
  // instead, back to the turn's own input, and only the turn's own rows are kept (endedTurnRows): a newer turn's input
  // and answer in the tail are never this turn's. Called before the handler's first await, so the read is as close to
  // the end as it can be. The read loads an unloaded agent again, so each page is read only right after a fetch (which
  // never loads one) shows the agent loaded and open, and only while no close or archive was seen since the event, during
  // that fetch included: a fetch answered before a close it was in flight with still shows the agent open. A failed or
  // skipped read is no timeline, as the empty event was, so only a failed outcome's own error can still make a record.
  // A read still loads an agent closed or archived while it is in flight, so such an agent is put back (ends) and the
  // turn is dropped: null, so no record is made, resumed or sent for it. A turn of the agent that began since this one
  // ended (`newerTurn`) is newer work: this turn is stale and dropped too. Paseo dispatches a turn's end before the next
  // turn can start, so every such turn is counted; another turn's input in the tail alone proves nothing.
  async function endedTimeline(api: PaseoApi, agentId: string, turnId: string | null, newerTurn: () => boolean): Promise<AgentTimelineItem[] | null> {
    const closeSeen = closes.get(agentId);
    const lifecycle = lifecycles.get(agentId);
    const current = () => !stopped && !newerTurn() && closes.get(agentId) === closeSeen && lifecycles.get(agentId) === lifecycle;
    const stale = () => { log(`stale-turn-end agentId=${agentId} turnId=${turnId} reason=newer-turn`); return null; };
    // The snapshot the first read was issued on; null while none was.
    let before: AgentSnapshot | null = null;
    const readable = async () => {
      if (!current()) return false;
      const agent = await fetchAgent(api, agentId).catch(() => null);
      if (!current() || !loadedAndOpen(agent)) return false;
      before ??= agent;
      return true;
    };
    const watching = ends.watch(agentId, "turn-end", agentPort(api, agentId));
    try {
      const entries = await walkTimeline(api, agentId, (rows) => endedTurnRows(rows, turnId).done, readable).catch(() => []);
      // Nothing was read.
      if (!before) return newerTurn() ? stale() : [];
      if ((await watching.decide(before)).ended) return null;
      if (newerTurn()) return stale();
      return endedTurnRows(entries, turnId).rows.map((entry) => entry.item);
    } finally {
      watching.done();
    }
  }

  // Decided before anything reads the agent's timeline, since that read loads a closed agent again (closeDecision).
  // The close is the agent's, so this holds every record of the agent, whenever and by whichever handler it was
  // created. True when the record may go on.
  async function closeGate(record: ResumeRecord, currentConfig: Config): Promise<boolean> {
    const run = daemon();
    const stored: AgentClose[] = [];
    for (const each of await store.closesOf(record.agentId)) {
      if (sameDaemonRun(each.daemon, run)) { stored.push(each); continue; }
      await store.clearClose(each);
      log(`agent-close-cleared agentId=${record.agentId} reason=daemon-restarted closedAt=${each.at}`);
    }
    let close = stored.filter((each) => !each.checkUntil).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null;
    if (!(await restartGate(record, currentConfig, run))) return false;
    // A close still being told a park or a close, here or stored by an earlier start of the plugin in this daemon run,
    // holds the record, however old it is.
    if (hasUnchecked(record.agentId) || stored.some((each) => each.checkUntil && !takenUp.has(closeKey(each)))) {
      logOnce(record, "agent-close-unchecked", `send-held agentId=${record.agentId} recordId=${record.recordId} reason=agent-close-unchecked`);
      return false;
    }
    // A close this process saw whose store write has not landed yet.
    const seen = closes.get(record.agentId);
    if (seen && (!close || Date.parse(seen.at) > Date.parse(close.at))) close = seen;
    const decision = closeDecision(close, record, run);
    if (decision === "go" || decision === "stale") return true;
    if (decision === "hold") {
      logOnce(record, "agent-closed", `send-held agentId=${record.agentId} recordId=${record.recordId} reason=agent-closed closedAt=${close!.at}`);
      return false;
    }
    const closedAt = close!.at;
    const ended = await store.update(record.recordId, (value) => isActive(value) && closeDecision(close, value, run) === "end"
      ? { ...value, state: "superseded", terminalReason: "agent-closed", updatedAt: new Date().toISOString() } : value);
    if (ended?.terminalReason === "agent-closed" && ended.state === "superseded") log(`record-superseded agentId=${record.agentId} recordId=${record.recordId} reason=agent-closed closedAt=${closedAt}`);
    return false;
  }

  // A send a graceful stop cut off (markInterrupted), and the first send after a restart. True when the record may go on.
  // - Cut off in an earlier daemon run: parked again (resumeInterrupted), and sent once due.
  // - Cut off in this run: nothing acts on it while the daemon still does not answer. A daemon that answers again did not
  //   stop (its reply was only slow when the turn ended), so the record settles as such a turn always did.
  // - Parked again and not sent since, first seen by this run: its first send waits RESTART_SETTLE_MS (restartSettle).
  async function restartGate(record: ResumeRecord, currentConfig: Config, run: string): Promise<boolean> {
    const unchanged = (value: ResumeRecord) => value.state === record.state && value.updatedAt === record.updatedAt;
    const interruption = record.interrupted;
    if (interruption && !sameDaemonRun(interruption.daemon, run)) {
      let resumed = false;
      const next = await store.update(record.recordId, (value) => unchanged(value) ? (resumed = true, resumeInterrupted(value, currentConfig, run)) : value);
      if (resumed && next) log(`retry-scheduled agentId=${record.agentId} recordId=${record.recordId} attempts=${attemptCount(next)} notBefore=${next.notBefore} reason=daemon-restarted`);
      return false;
    }
    if (interruption) {
      if (await daemonProbe(record.agentId) !== "answered") return false;
      const updatedAt = new Date().toISOString();
      let dismissed = false;
      // A cancel ends the record as before. A failed retry goes on to re-verification as before; a failed usage resume is
      // a failed turn like any other, so it is parked again.
      await store.update(record.recordId, (value) => !unchanged(value) ? value : (dismissed = true,
        value.terminalReason === "retry-turn-canceled" ? { ...value, state: "superseded", interrupted: null, updatedAt }
          : value.terminalReason === "resumed-turn-canceled" ? { ...value, state: "uncertain", interrupted: null, updatedAt }
            : value.kind !== "transient" ? resumeInterrupted(value, currentConfig, run) : { ...value, interrupted: null, updatedAt }));
      if (dismissed) log(`retry-interruption-dismissed agentId=${record.agentId} recordId=${record.recordId} reason=daemon-answered`);
      return false;
    }
    if (restartSettle(record, run)) {
      const next = await store.update(record.recordId, (value) => unchanged(value) ? restartSettle(value, run) ?? value : value);
      if (next?.settleRun === run) log(`retry-scheduled agentId=${record.agentId} recordId=${record.recordId} attempts=${attemptCount(next)} notBefore=${next.notBefore} reason=daemon-restarted`);
      return false;
    }
    return true;
  }

  // Whether the daemon answers the plugin now: one agent fetch, which never loads an agent. A stopping daemon drops every
  // request and refuses new connections from the moment it freezes its sockets, before it closes any agent, and the
  // plugin's own cleanup then closes its client. So no reply within DAEMON_PROBE_TIMEOUT_MS, a transport that is not
  // connected, a closed client and a refused connection are no answer; any reply, an error reply included, is one.
  // "answered", or why not.
  async function daemonProbe(agentId: string): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => resolve("timeout"), DAEMON_PROBE_TIMEOUT_MS); });
    const fetched = (async () => { await fetchAgent(await acquire(), agentId); return "answered"; })()
      .catch((error: unknown) => isDaemonReply(error) ? "answered" : JSON.stringify(errorMessage(error)));
    try {
      return await Promise.race([fetched, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Notes a turn start with the agent's latest user message time, read from the daemon now: after a restart only an
  // unchanged time shows that no newer message came (cutTurn). Skipped once a newer turn of the agent began or this one
  // ended meanwhile. The daemon records a message the provider echoes (a new agent's first prompt) or a steer only after
  // the turn began, so each sweep while the turn runs, and its cut-off end, note the time again.
  function noteRunning(agentId: string, turnId: string, api: PaseoApi | undefined) {
    const startedAt = new Date().toISOString();
    const starts = turnStarts.get(agentId);
    track((async () => {
      const agent = await fetchAgent(api ?? await acquire(), agentId);
      if (!agent) return;
      await turns.start({ agentId, turnId, startedAt, daemon: daemon(), lastUserMessageAt: agent.lastUserMessageAt ?? null },
        () => turnStarts.get(agentId) === starts && lastEnded.get(agentId) !== turnId);
    })().catch((error) => failed(`turn-note-failed agentId=${agentId} turnId=${turnId}`, error)));
  }

  // A completed turn, or one whose end the daemon still answered (`probe`), is over: its note goes. One whose end it did
  // not answer keeps it: a graceful stop cut it off, and the next daemon run resumes it (cutTurn). A daemon that was only
  // slow answers the sweep that follows a few seconds later, which drops the note (reviewTurns).
  function settleRunning(agentId: string, turnId: string, probe: Promise<string> | null) {
    track((async () => {
      if (probe && await probe !== "answered") {
        // The daemon is stopping, so its stored record holds the agent's latest user message time.
        const stamp = await storedUserAt(agentId).catch(() => null);
        if (stamp) await turns.restamp({ agentId, turnId }, stamp);
        if (!stopped) setTimeout(() => { if (!stopped) track(sweep()); }, REPROBE_SWEEP_MS).unref?.();
        return;
      }
      lastEnded.set(agentId, turnId);
      await turns.end({ agentId, turnId });
    })().catch((error) => failed(`turn-note-failed agentId=${agentId} turnId=${turnId}`, error)));
  }

  // The noted turns, before any record acts. One of this daemon run that is no longer the agent's running turn ended
  // unseen (during a plugin reload), or while this daemon, still running, was slow to answer: its note goes. One of an
  // earlier daemon run was cut off by a graceful stop or a crash (cutTurn).
  async function reviewTurns(currentConfig: Config) {
    const run = daemon();
    for (const entry of await turns.read()) {
      if (stopped) return;
      try {
        if (!sameDaemonRun(entry.daemon, run)) { await cutTurn(entry, currentConfig, run); continue; }
        const agent = await fetchAgent(await acquire(), entry.agentId);
        if (agent?.activeTurn?.turnId !== entry.turnId) await turns.end(entry);
        else if (agent.lastUserMessageAt && agent.lastUserMessageAt !== entry.lastUserMessageAt) await turns.restamp(entry, agent.lastUserMessageAt);
      } catch (error) {
        failed(`turn-review-failed agentId=${entry.agentId} turnId=${entry.turnId}`, error);
      }
    }
  }

  // A turn of an earlier daemon run that the plugin never saw end, or saw end while that daemon no longer answered: a
  // graceful stop or a crash cut it off. It is resumed like any failed turn, once:
  // - The plugin's own send (a retry, a usage resume or a prompt-timeout resend): its record is parked again
  //   (resumeInterrupted) with the agent's latest user message time from the note, unless the turn's end already marked
  //   it (markInterrupted).
  // - Any other turn: a failed-turn record of its own, a pure continue sent no sooner than RESTART_SETTLE_MS after this
  //   start, so the daemon's own restart recovery goes first. Only while the agent is idle, its latest user message is
  //   still the one noted for the turn (a newer message, the daemon's recovery prompt included, moves it), and the
  //   newest input on its timeline is readable. An older record of the agent ends, since this turn is newer work.
  // The note goes once decided. A failed read keeps it for the next sweep.
  async function cutTurn(entry: RunningTurn, currentConfig: Config, run: string) {
    const done = async (reason?: string) => {
      await turns.end(entry);
      if (reason) log(`turn-not-resumed agentId=${entry.agentId} turnId=${entry.turnId} reason=${reason}`);
    };
    const records = (await store.read()).filter((record) => record.agentId === entry.agentId);
    // Decided already: its end marked its record, or a record was made for it.
    if (records.some((record) => record.interrupted?.turnId === entry.turnId || record.sourceTurnId === entry.turnId)) return done();
    const active = records.find((record) => isActive(record)) ?? null;
    const own = !!active && active.attempts.length > 0 && (active.resumeTurnId === entry.turnId ||
      (!active.resumeTurnId && (active.state === "resuming" || active.state === "verifying") && !!active.sentAt && Date.parse(entry.startedAt) >= Date.parse(active.sentAt)));
    if (active && own) {
      if (!entry.lastUserMessageAt) return done("user-message-time-unknown");
      const interrupted = { turnId: entry.turnId, at: entry.startedAt, lastUserMessageAt: entry.lastUserMessageAt, daemon: entry.daemon };
      let resumed = false;
      const next = await store.update(active.recordId, (value) => value.state !== active.state || value.updatedAt !== active.updatedAt ? value
        : (resumed = true, resumeInterrupted({ ...value, interrupted }, currentConfig, run)));
      // Changed meanwhile: the next sweep decides.
      if (!resumed || !next) return;
      log(`retry-scheduled agentId=${entry.agentId} recordId=${next.recordId} attempts=${attemptCount(next)} notBefore=${next.notBefore} reason=turn-cut-off`);
      return done();
    }
    if (closes.has(entry.agentId)) return done("agent-closed");
    const api = await acquire();
    const agent = await fetchAgent(api, entry.agentId);
    if (!agent) return done("agent-missing");
    if (agent.archivedAt) return done("agent-archived");
    if (agent.status === "running" || agent.activeTurn) return done("newer-turn");
    if ((agent.lastUserMessageAt ?? null) !== entry.lastUserMessageAt) return done("newer-user-message");
    const read = await ends.read(entry.agentId, "cut-turn", agentPort(api, entry.agentId), agent,
      () => walkTimeline(api, entry.agentId, (rows) => !!lastInput(rows.map((row) => row.item)), () => !closes.has(entry.agentId)));
    // The agent ended while it was read: it is put back, and its close or archive decides.
    if (read.ended) return done();
    const items = read.value.map((row) => row.item);
    const fresh = await fetchAgent(api, entry.agentId);
    if (!fresh || fresh.activeTurn || fresh.status === "running" || (fresh.lastUserMessageAt ?? null) !== entry.lastUserMessageAt) return;
    const built = buildFailedTransientRecord(fresh, items, { message: CUT_OFF }, currentConfig, Date.now(), entry.turnId);
    if (!built) return done("not-resumable");
    const record: ResumeRecord = { ...built, settleRun: run, notBefore: new Date(Math.max(Date.parse(built.notBefore), Date.now() + RESTART_SETTLE_MS)).toISOString() };
    if (await store.hasTurn(record)) return done("duplicate-turn");
    if (active) {
      const ended = supersedeForNewUserTurn(active, fresh, entry.turnId, items);
      if (ended === active) return done("active-record");
      if (!(await store.handoff(active.recordId, (value) => value.state === active.state && value.updatedAt === active.updatedAt, () => ended, record))) return;
      log(`record-superseded agentId=${entry.agentId} recordId=${active.recordId} reason=newer-user-message`);
    } else {
      if (await store.activeForAgent(entry.agentId)) return;
      await store.upsert(record);
    }
    log(`detected kind=transient agentId=${record.agentId} recordId=${record.recordId} sourceTurnId=${record.sourceTurnId} notBefore=${record.notBefore} reason=turn-cut-off`);
    await done();
  }

  // All ambiguous transient sends take this path, including persisted records from older plugin versions. Never
  // infer delivery from prompt text alone: the latest user must be the original checked row or our stable send ID.
  async function reverifyTransient(input: ResumeRecord, currentConfig: Config): Promise<ResumeRecord | null> {
    // A prompt-timeout record never re-arms: it sends its original message once, or nothing.
    if (input.rpcTimeout || !currentConfig.armed || inFlight.has(input.agentId)) return null;
    if (!(await closeGate(input, currentConfig))) return null;
    const record = input;
    const api = await acquire();
    const agent = await fetchAgent(api, record.agentId);
    const settle = async (state: ResumeState, reason: string) => store.update(record.recordId, (value) =>
      value.state === record.state && value.updatedAt === record.updatedAt
        ? { ...value, state, terminalReason: reason, updatedAt: new Date().toISOString() } : value);
    // A deleted agent is gone for good: the daemon knows no live or stored agent by this ID. The record ends rather than
    // being re-verified forever. (A send-time miss parks it here as uncertain first, so this is the second miss.)
    if (!agent) {
      const ended = await settle("superseded", "agent-missing");
      if (ended?.terminalReason === "agent-missing" && ended.state === "superseded") log(`record-superseded agentId=${record.agentId} recordId=${record.recordId} reason=agent-missing`);
      return null;
    }
    if (record.terminalReason === "retry-turn-canceled") { await settle("superseded", "retry-turn-canceled"); return null; }
    if (agent.archivedAt) { await settle("superseded", "agent-archived"); return null; }
    if (!isSameAgentAndSession(record, agent)) {
      if (await profileRaced(record)) { deferRaced(record); return null; }
      await settle("superseded", "identity-changed");
      return null;
    }
    if (agent.status === "running" || agent.activeTurn) return null;
    // "closed" is an agent whose runtime is not loaded, as every agent is after a daemon restart: the timeline read below
    // loads it, and the next sweep sees it live.
    if (agent.status !== "idle" && agent.status !== "error" && agent.status !== "closed") return null;
    if (agent.pendingPermissions?.length || (agent.requiresAttention && !["error", "finished"].includes(agent.attentionReason ?? ""))) return null;
    // A closed agent (parked by the idle collector, or not loaded since a restart) is read only once the record is due,
    // and again only once the record or the agent changed, or the verification window closed: the read loads it.
    const closedRead = agent.status === "closed" ? JSON.stringify([record.updatedAt, agent.updatedAt ?? null, agent.lastUserMessageAt ?? null,
      !!record.verificationDeadlineAt && Date.parse(record.verificationDeadlineAt) > Date.now()]) : null;
    if (closedRead && (Date.parse(record.notBefore) > Date.now() || closedReads.get(record.recordId) === closedRead)) return null;
    let entries: FetchAgentTimelineResponseMessage["payload"]["entries"];
    try {
      const read = await transientTimeline(api, record, agent);
      if (!read) return null;
      if (closedRead) closedReads.set(record.recordId, closedRead);
      entries = read;
    } catch (error) {
      log(`retry-verification-deferred agentId=${record.agentId} reason=${JSON.stringify(errorMessage(error))}`);
      return null;
    }
    const fresh = await fetchAgent(api, record.agentId);
    if (!fresh || JSON.stringify(turnMark(fresh)) !== JSON.stringify(turnMark(agent)) || fresh.activeTurn || fresh.status === "running") return null;
    const user = lastInput(entries.map((entry) => entry.item));
    if (!user) return null;
    const expected = (fresh.lastUserMessageAt ?? null) === record.lastUserMessageAt && isExpectedUser(record, user, fresh.lastUserMessageAt);
    const ownLatest = isOwnLatestMessage(record, user);
    if (!expected && !ownLatest) { await settle("superseded", "newer-user-message"); return null; }
    // A send receipt can precede its timeline row. Keep the existing verification window before retrying an
    // uncertain delivery whose newest user row is still the pre-send prompt.
    if (record.sentAt && !ownLatest && record.verificationDeadlineAt && Date.parse(record.verificationDeadlineAt) > Date.now()) return null;
    // Pi's failed outcome is rendered as a System Error assistant row. Ignore plugin decorations, not model output.
    const final = entries.findLast((entry) => entry.item.type !== "plugin");
    const item = final?.item;
    const failure = fresh.status === "error" && fresh.lastError ? fresh.lastError
      : item?.type === "error" ? item.message
      : item?.type === "assistant_message" && /^\[System Error\]/.test(item.text) ? item.text.replace(/^\[System Error\]\s*/, "") : null;
    if (!failure) {
      if (fresh.status === "idle" && item?.type === "assistant_message" && !isTransientAssistantText(item.text)) { lastSuccess.set(record.agentId, Date.now()); await settle("done", "retry-succeeded-on-reverify"); }
      return null;
    }
    if (isUsageLimitError(failure)) {
      const usage = buildRecord(fresh, failure, undefined, currentConfig, Date.now(), final?.turnId ?? record.resumeTurnId ?? record.sourceTurnId, true);
      // One write settles this record and adds the usage record, only while this record is as it was read.
      if (usage) await store.handoff(record.recordId, (value) => value.state === record.state && value.updatedAt === record.updatedAt,
        (value) => ({ ...value, state: "superseded", terminalReason: "retry-to-usage", updatedAt: new Date().toISOString() }),
        await scheduled({ ...usage, originUserMessageAt: record.originUserMessageAt ?? null }, currentConfig));
      return null;
    }
    // An agent message does not move lastUserMessageAt, so a worker only other agents prompted has none.
    if (!fresh.lastUserMessageAt && !user.source) return null;
    // A parked failure already has its backoff. A lost end event anchors the next delay to the live error row, not
    // to each poll, so re-verification can never keep pushing the retry into the future.
    const endedAt = final?.timestamp && Number.isFinite(Date.parse(final.timestamp)) ? Date.parse(final.timestamp) : Date.now();
    // The live state keeps only the error text and no turn, so this recognizes no new quota evidence; the record's own
    // evidence for the same failure is carried over as it is.
    const next = afterTransientFailure({ ...record, failedOutcome: true, retryPrompt: "continue" }, `failed: ${failure}`,
      user.text, user.messageId ?? user.clientMessageId ?? "", fresh.lastUserMessageAt ?? null, currentConfig, endedAt, { message: failure, textOnly: true });
    if (!record.sentAt) next.notBefore = record.notBefore;
    const unchanged = (value: ResumeRecord) => value.state === record.state && value.updatedAt === record.updatedAt;
    const gate = shouldResume({ ...next, notBefore: new Date(0).toISOString() }, fresh, currentConfig);
    if (!gate.ok) {
      if (gate.reason === "identity-changed" && await profileRaced(record)) { deferRaced(record); return null; }
      if (["opted-out", "identity-changed", "archived", "newer-user-message"].includes(gate.reason)) await settle(gate.reason === "opted-out" ? "exhausted" : "superseded", gate.reason);
      return null;
    }
    const stored = await store.update(record.recordId, (value) => unchanged(value) ? next : value);
    return stored?.state === "parked" && stored.updatedAt === next.updatedAt ? stored : null;
  }

  async function processRecord(record: ResumeRecord, currentConfig: Config) {
    if (!currentConfig.armed) {
      logOnce(record, "unarmed", `would-resume agentId=${record.agentId} reason=${record.failureSignature} recordId=${record.recordId}`);
      return;
    }
    // A PM whose fallback swap or due restore is not verified yet gets no send: never another turn on the profile
    // it is leaving. The record waits and follows the agent once the profile is in place.
    if (weeklyTurns.has(record.agentId) || fallback.isBusy(record.agentId) || await fallback.blocksSend(record.agentId)) {
      logOnce(record, "pm-profile-change-pending", `send-deferred agentId=${record.agentId} recordId=${record.recordId} reason=pm-profile-change-pending`);
      return;
    }
    const api = await acquire();
    const { agent, held } = await fallback.inspectResume(api, record);
    if (held) return;
    if (!agent) {
      await store.update(record.recordId, (value) => ({ ...value, state: record.kind === "transient" ? "uncertain" : "superseded", terminalReason: "agent-missing", updatedAt: new Date().toISOString() }));
      log(`send-skipped agentId=${record.agentId} recordId=${record.recordId} reason=agent-missing`);
      return;
    }
    if (record.rpcTimeout && record.state === "parked") {
      let entries: Awaited<ReturnType<typeof transientTimeline>> = null;
      if (heldByClose(record)) return;
      try {
        entries = await transientTimeline(api, record, agent);
        // The agent ended while it was read: it is put back, and nothing is decided for it.
        if (!entries) return;
      } catch { entries = null; }
      const decision = rpcTimeoutDecision(record, agent, entries);
      const unchanged = (value: ResumeRecord) => value.state === record.state && value.updatedAt === record.updatedAt;
      if (decision.act === "stop") {
        await store.update(record.recordId, (value) => unchanged(value)
          ? { ...value, state: decision.state, terminalReason: decision.reason, updatedAt: new Date().toISOString() } : value);
        log(`rpc-timeout-${decision.state === "exhausted" ? "gave-up" : "no-resend"} agentId=${record.agentId} recordId=${record.recordId} reason=${decision.reason}`);
        return;
      }
      if (decision.act === "wait") {
        // Stored and logged once per reason, not on every poll.
        if (record.rpcTimeout.waiting !== decision.reason) {
          await store.update(record.recordId, (value) => unchanged(value) && value.rpcTimeout
            ? { ...value, rpcTimeout: { ...value.rpcTimeout, waiting: decision.reason }, updatedAt: new Date().toISOString() } : value);
          log(`rpc-timeout-waiting agentId=${record.agentId} recordId=${record.recordId} reason=${decision.reason} giveUpAt=${record.rpcTimeout.giveUpAt}`);
        }
        return;
      }
    }
    const gate = shouldResume(record, agent, currentConfig);
    if (!gate.ok) {
      if (gate.reason === "identity-changed" && await profileRaced(record)) return deferRaced(record);
      logOnce(record, gate.reason, `send-skipped agentId=${record.agentId} recordId=${record.recordId} reason=${gate.reason}${gate.reason === "not-due" ? ` notBefore=${record.notBefore}` : ""}`);
      // An immediate retry can race the agent settling after its turn ends; keep the record and retry on the next sweep.
      const settling = gate.reason === "active-turn" || gate.reason === "agent-status=running";
      if (record.kind === "transient" && gate.reason !== "not-due" && !settling) {
        await store.update(record.recordId, (value) => sameBinding(record)(value) ? { ...value, state: transientRejectionState(gate.reason), terminalReason: gate.reason, updatedAt: new Date().toISOString() } : value);
      } else if (USAGE_ENDING_GATES.includes(gate.reason)) {
        // These end a usage record. Anything else, such as an attention request or a pending permission, only holds it
        // until a later sweep.
        await store.update(record.recordId, (value) => !sameBinding(record)(value) ? value : { ...value, state: gate.reason === "newer-user-message" ? "superseded" : "exhausted", terminalReason: gate.reason, updatedAt: new Date().toISOString() });
      }
      return;
    }
    skipLogged.delete(record.recordId);
    // Before any send, the pool's quota: while every account is out, hold until the earliest reset instead of burning
    // an attempt. The hold is stored and logged once per change; an available or unknown quota sends as before.
    // A PM's resend after the first CPA 503 of a run, or its one resend after a CPA move, goes out without reading pq.
    const unheld = await fallback.sendUnheld(record, agent, currentConfig);
    if (unheld) logOnce(record, `unheld-${unheld}`, `quota-skipped agentId=${record.agentId} recordId=${record.recordId} reason=${unheld}`);
    const decision = unheld ? { hold: null, changed: false } : quotaDecision(record, await poolQuotaFor(record, currentConfig), quotaSettings(currentConfig));
    if (decision.hold) {
      if (decision.changed) {
        const hold = decision.hold;
        await store.update(record.recordId, (value) => value.state === record.state && value.updatedAt === record.updatedAt
          ? { ...value, quotaHold: hold, updatedAt: new Date().toISOString() } : value);
        log(`quota-hold agentId=${record.agentId} recordId=${record.recordId} reason=${JSON.stringify(hold.reason)}`);
      }
      return;
    }
    if (record.quotaHold) log(`quota-released agentId=${record.agentId} recordId=${record.recordId} reason=${JSON.stringify(record.quotaHold.reason)}`);
    // The agent snapshot the last send check passed on; the claim is taken on its latest user message and turn.
    let gated = agent;
    let prompt = resumePrompt(record);
    if (record.kind === "transient") {
      if (heldByClose(record)) return;
      try {
        const entries = await transientTimeline(api, record, agent);
        // The agent ended while it was read: it is put back, and nothing is sent or decided for it.
        if (!entries) return;
        const items = entries.map((entry) => entry.item);
        const timelineGate = verifyTransientTimeline(record, items, agent.lastUserMessageAt);
        if (!timelineGate.ok) throw new Error(timelineGate.reason);
        if (record.provider === "pi" && record.failedOutcome && weeklyStopPool(record.failedAssistantText ?? "")) {
          prompt = !record.weeklyResumeOnly && !attemptCount(record) ? weeklyUserPrompt(items) ?? "continue" : "continue";
        }
        const freshAgent = await fetchAgent(api, record.agentId);
        const freshGate = freshAgent ? shouldResume(record, freshAgent, currentConfig) : { ok: false as const, reason: "agent-missing" };
        if (!freshGate.ok) throw new Error(freshGate.reason);
        gated = freshAgent!;
      } catch (error) {
        const reason = errorMessage(error);
        if (reason === "identity-changed" && await profileRaced(record)) return deferRaced(record);
        await store.update(record.recordId, (value) => sameBinding(record)(value) ? { ...value, state: transientRejectionState(reason), terminalReason: reason, updatedAt: new Date().toISOString() } : value);
        log(`retry-uncertain agentId=${record.agentId} recordId=${record.recordId} reason=${JSON.stringify(reason)}`);
        return;
      }
    } else if (record.expectedUserText !== undefined) {
      // A usage record names its input. An agent message since then does not move
      // lastUserMessageAt, so the newest input is read: it must still be that one, or this record's own last send.
      // An unreadable timeline holds the send until a later sweep; a newer input ends the record.
      if (heldByClose(record)) return;
      let entries: Awaited<ReturnType<typeof transientTimeline>>;
      try {
        entries = await transientTimeline(api, record, agent, "usage-input");
      } catch (error) {
        logOnce(record, "input-unverified", `send-held agentId=${record.agentId} recordId=${record.recordId} reason=input-unverified detail=${JSON.stringify(errorMessage(error))}`);
        return;
      }
      // The agent ended while it was read: it is put back, and nothing is sent or decided for it.
      if (!entries) return;
      const inputGate = verifyUsageInput(record, entries.map((entry) => entry.item), agent.lastUserMessageAt);
      if (!inputGate.ok) {
        const reason = inputGate.reason;
        await store.update(record.recordId, (value) => value.state === record.state && value.updatedAt === record.updatedAt
          ? { ...value, state: "superseded", terminalReason: reason, updatedAt: new Date().toISOString() } : value);
        log(`send-skipped agentId=${record.agentId} recordId=${record.recordId} reason=${reason}`);
        return;
      }
      // The read loads an unloaded agent: the claim is taken on the agent as it is now.
      const freshAgent = await fetchAgent(api, record.agentId);
      const freshGate = freshAgent ? shouldResume(record, freshAgent, currentConfig) : { ok: false as const, reason: "agent-missing" };
      if (!freshGate.ok) {
        logOnce(record, freshGate.reason, `send-skipped agentId=${record.agentId} recordId=${record.recordId} reason=${freshGate.reason}`);
        return;
      }
      gated = freshAgent!;
    }
    const stableMessageId = messageId(record);
    const taken = turnMark(gated);
    const sentAt = new Date().toISOString();
    // Until send() is invoked the claim is unsent: the permission, archive and turn handlers set cancelled before any
    // await of their own, and no turn is attached to it. From then on the turn_started handler fills in the turn before
    // any await, so the outcome below sees a turn that started during the send even when the handler's store write
    // lands after it.
    let markSettled!: () => void;
    const claim: InFlightClaim = {
      recordId: record.recordId,
      attempt: { at: sentAt, messageId: stableMessageId, result: "unknown" },
      sentAt,
      verificationDeadlineAt: new Date(Date.now() + currentConfig.verificationTimeoutSeconds * 1000).toISOString(),
      released: false,
      cancelled: null,
      sendStarted: false,
      settled: new Promise<void>((resolve) => { markSettled = resolve; }),
      turnId: null,
      startedAt: null,
    };
    // The checks above awaited: an agent.closed seen meanwhile holds the send. From here on the close handler cancels
    // the claim itself.
    if (heldByClose(record)) {
      logOnce(record, "agent-closed", `send-held agentId=${record.agentId} recordId=${record.recordId} reason=agent-closed`);
      return;
    }
    // A send claim and a fallback profile change exclude each other. The runner takes its lock only while no send is in
    // flight (sending), and this check runs in the same synchronous step that marks the send in flight, so from here on
    // no swap or restore can start. One that started during the awaits above, or that left its change unverified, defers
    // the send and leaves the record as it is; the change's own settlement rebinds the record, and the claim below
    // takes only a record still on the model the checks saw.
    if (weeklyTurns.has(record.agentId) || fallback.isBusy(record.agentId)) {
      logOnce(record, "pm-profile-change-pending", `send-deferred agentId=${record.agentId} recordId=${record.recordId} reason=pm-profile-change-pending`);
      return;
    }
    inFlight.set(record.agentId, claim);
    try {
      if (await fallback.blocksSend(record.agentId)) {
        logOnce(record, "pm-profile-change-pending", `send-deferred agentId=${record.agentId} recordId=${record.recordId} reason=pm-profile-change-pending`);
        return;
      }
      // Claim only the record the gates checked: still in that state, unwritten since, at the same attempt generation.
      // A decision another handler stored stands; one seen but not stored yet is stored here instead of the claim.
      const claimed = await store.update(record.recordId, (value) => {
        if (value.state !== record.state || value.updatedAt !== record.updatedAt || value.model !== record.model || attemptCount(value) !== attemptCount(record)) return value;
        if (claim.cancelled) return claim.cancelled.hold ? value : { ...value, state: claim.cancelled.state, terminalReason: claim.cancelled.reason, updatedAt: new Date().toISOString() };
        return {
          ...value,
          state: "resuming",
          ...(value.kind === "transient" ? { retryPrompt: prompt } : {}),
          quotaHold: null,
          sentAt,
          verificationDeadlineAt: claim.verificationDeadlineAt,
          attempts: [...value.attempts, claim.attempt],
          updatedAt: sentAt,
        };
      });
      if (!claimed || !holdsClaim(claimed, claim)) {
        log(`send-skipped agentId=${record.agentId} recordId=${record.recordId} reason=${claim.cancelled?.reason ?? "record-changed"}`);
        return;
      }
      // Re-read the agent right before the send: an event seen while the claim was written, or one the daemon has
      // processed but not delivered yet, stops it. Nothing was sent, so the claim is undone either way.
      let fresh: AgentSnapshot | null = null;
      let profileHeld = false;
      const inspectBeforeSend = async () => {
        try {
          ({ agent: fresh, held: profileHeld } = await fallback.inspectResume(api, record));
        } catch (error) {
          await store.update(record.recordId, (value) => holdsClaim(value, claim) ? releaseClaim(value, record, claimed) : value);
          throw error;
        }
      };
      if (!claim.cancelled) await inspectBeforeSend();
      // A prompt-timeout record decides again on the final timeline read: compaction and execution rows do not move the
      // agent's updatedAt, so the agent re-read above cannot see them.
      let timeoutCancel: ClaimCancel | null = null;
      // The agent ended while that read was in flight: it is put back, and the claim goes back to waiting, held by the
      // close or ended by the archive.
      let endedCancel: ClaimCancel | null = null;
      if (record.rpcTimeout && fresh && !profileHeld && !claim.cancelled && !presendCancel(record, taken, fresh, currentConfig)) {
        let entries: Awaited<ReturnType<typeof transientTimeline>> = null;
        try {
          entries = await transientTimeline(api, record, fresh);
          if (!entries) endedCancel = { state: record.state, reason: "agent-ended-during-read", hold: true };
        } catch { entries = null; }
        const decision = endedCancel ? null : rpcTimeoutDecision(record, fresh, entries);
        if (decision?.act === "stop") timeoutCancel = { state: decision.state, reason: decision.reason };
        else if (decision?.act === "wait") timeoutCancel = { state: record.state, reason: decision.reason };
        if (!claim.cancelled && !endedCancel) await inspectBeforeSend();
      }
      const profileCancel = profileHeld ? { state: record.state, reason: "pm-profile-change-pending", hold: true } : null;
      const cancelled = claim.cancelled ?? endedCancel ?? profileCancel ?? presendCancel(record, taken, fresh, currentConfig) ?? timeoutCancel;
      if (cancelled) {
        await store.update(record.recordId, (value) => {
          const next = cancelClaim(value, record, claim, cancelled);
          // A wait goes back to the record's state as it was, noting what it waits for.
          return cancelled === timeoutCancel && next !== value && next.state === record.state && next.rpcTimeout
            ? { ...next, terminalReason: record.terminalReason, rpcTimeout: { ...next.rpcTimeout, waiting: cancelled.reason } } : next;
        });
        log(`send-skipped agentId=${record.agentId} recordId=${record.recordId} reason=${cancelled.reason}`);
        return;
      }
      claim.sendStarted = true;
      try {
        await api.agents.ref(record.agentId).send(prompt, { messageId: stableMessageId });
        // Only the live claim moves on to verification. A permission request, an archive or a turn end stored while the
        // send was in flight keeps its state.
        await store.update(record.recordId, (value) => holdsClaim(value, claim) ? {
          ...value,
          state: "verifying",
          resumeTurnId: value.resumeTurnId ?? claim.turnId,
          resumeStartedAt: value.resumeStartedAt ?? claim.startedAt,
          settleRun: null,
          attempts: value.attempts.map((attempt) => attempt.messageId === stableMessageId ? { ...attempt, result: "sent" } : attempt),
          updatedAt: new Date().toISOString(),
        } : value);
        log(`${record.kind === "transient" ? "retry" : "resume"}-sent agentId=${record.agentId} messageId=${stableMessageId}`);
        if (unheld === "cpa-503-moved") await fallback.freeResendSent(record.agentId, currentConfig).catch((error) => failed("pm-fallback-resend-failed", error));
      } catch (error) {
        if (isTransportNotConnected(error)) {
          // Undo the claim and stay parked; the next sweep opens a fresh client. A turn that started meanwhile turns it uncertain instead.
          let settled = await store.update(record.recordId, (value) => {
            const next = releaseClaim(value, record, claimed, claim);
            if (value.state === "resuming" && next.state === record.state) claim.released = true;
            // A record another event moved on while the send was in flight keeps the attempt, known now as not delivered:
            // a CPA move's owed resend is not spent by it (fallback resendOwed).
            return next === value && value.state !== "resuming"
              ? { ...value, attempts: value.attempts.map((attempt) => attempt.messageId === stableMessageId && attempt.result === "unknown" ? { ...attempt, result: "send-failed" } : attempt) }
              : next;
          });
          // A turn that started while the rollback was being written was not visible to it; settle it before the claim ends.
          if (settled?.state === record.state && claim.turnId) settled = await store.update(record.recordId, (value) => applyClaimTurn(value, claim));
          if (settled?.state === "uncertain") log(`resume-uncertain agentId=${record.agentId} recordId=${record.recordId} reason=${settled.terminalReason}`);
          else log(`send-deferred agentId=${record.agentId} recordId=${record.recordId} reason=${JSON.stringify(errorMessage(error))}`);
          return;
        }
        await store.update(record.recordId, (value) => ({ ...value, state: "uncertain", terminalReason: `send:${errorMessage(error)}`, updatedAt: new Date().toISOString() }));
        log(`resume-uncertain agentId=${record.agentId} reason=${JSON.stringify(errorMessage(error))}`);
      }
    } finally {
      if (inFlight.get(record.agentId) === claim) inFlight.delete(record.agentId);
      markSettled();
    }
  }

  async function reconcile(record: ResumeRecord, currentConfig: Config) {
    if (!currentConfig.armed) return;
    if (!record.sentAt) {
      await store.update(record.recordId, (value) => ({ ...value, state: "uncertain", terminalReason: "send-receipt-missing", updatedAt: new Date().toISOString() }));
      return;
    }
    const api = await acquire();
    const agent = await fetchAgent(api, record.agentId);
    if (!agent) {
      await store.update(record.recordId, (value) => ({ ...value, state: "uncertain", terminalReason: "agent-missing-after-send", updatedAt: new Date().toISOString() }));
      return;
    }
    let current = record;
    // The send is itself a user message, so the agent's latest user time moves past the record's. Take that time only
    // when the newest user row is this attempt's own message; any other newer message still supersedes the record.
    const lastUserMessageAt = agent.lastUserMessageAt ?? null;
    if (heldByClose(record)) return;
    const ownLatest = lastUserMessageAt && lastUserMessageAt !== record.lastUserMessageAt ? await ownMessageIsLatest(api, record, agent) : false;
    // The agent ended while it was read: it is put back, and the close or archive decides the record.
    if (ownLatest === null) return;
    if (ownLatest) {
      const correlated = await store.update(record.recordId, (value) => value.state === record.state && value.updatedAt === record.updatedAt
        ? { ...value, lastUserMessageAt, updatedAt: new Date().toISOString() }
        : value);
      // Changed meanwhile; the next sweep decides on the stored record.
      if (correlated?.lastUserMessageAt !== lastUserMessageAt) return;
      current = correlated;
    }
    const decision = verificationDecision(current, agent);
    if (decision.state === "pending") return;
    if (decision.reason === "identity-changed" && await profileRaced(current)) return deferRaced(current);
    if (decision.state === "done" && !record.resumeTurnId) {
      await store.update(record.recordId, (value) => ({ ...value, state: "uncertain", terminalReason: "resume-turn-not-observed", updatedAt: new Date().toISOString() }));
      return;
    }
    const terminalState: ResumeState = decision.state;
    if (terminalState === "done") lastSuccess.set(record.agentId, Date.now());
    let written = false;
    await store.update(record.recordId, (value) => !sameBinding(current)(value) ? value : (written = true, {
      ...value,
      state: terminalState,
      terminalReason: decision.reason,
      updatedAt: new Date().toISOString(),
    }));
    if (written) log(`resume-${decision.state} agentId=${record.agentId} reason=${decision.reason}`);
  }

  // Re-arm from disk on startup and on the existing sweep. The bundled legacy client
  // cannot advertise agent steer support, so use the installed CLI for this control message.
  const wakeDir = join(homedir(), '.local/state/pi-wakes');
  let wakeTimer: NodeJS.Timeout | undefined;
  const lastWake = new Map<string, number>();
  function armWake() {
    clearTimeout(wakeTimer);
    if (stopped || orphaned()) return;
    try { scanWakes(); } catch (error) { if (!isAbsent(error)) failed('wake-read-failed', error); }
  }
  function scanWakes() {
    let next = Infinity, enabled = '';
    try { enabled = readFileSync(join(wakeDir, 'batchAgentId'), 'utf8').trim(); }
    catch (error) { if (!isAbsent(error)) throw error; }
    for (const name of readdirSync(wakeDir)) {
      if (!/^[\da-f-]{36}\.json$/i.test(name)) continue;
      const id = name.slice(0, -5);
      try {
        const { nonce, due, rows } = JSON.parse(readFileSync(join(wakeDir, name), 'utf8'));
        if (typeof nonce !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(nonce)) continue;
        const drain = enabled !== id && rows.some((row: {retry?: number}) => !row.retry);
        const delay = Math.max(drain ? 0 : due, (lastWake.get(id) ?? 0) + 30_000) - Date.now();
        if (delay > 0) { next = Math.min(next, delay); continue; }
        lastWake.set(id, Date.now());
        execFile('paseo', ['send', '--host', resolveDaemonTarget(), '--behavior', 'steer', '--no-wait', id, nonce], {
          env: { ...process.env, PASEO_AGENT_ID: 'pi-wake' }, timeout: 20_000,
        }, error => { if (error) failed('wake-send-failed', error); });
      } catch (error) { failed('wake-read-failed', error); }
    }
    if (next < Infinity) wakeTimer = setTimeout(armWake, next);
  }

  async function sweep() {
    if (running || stopped || orphaned()) return;
    armWake();
    let finish!: () => void;
    running = new Promise<void>((resolve) => { finish = resolve; });
    try {
      const currentConfig = await config();
      if (!currentConfig) return;
      // Closes whose park check got no answer yet are checked again.
      for (const close of unchecked.keys()) checkClose(close);
      // An alerted agent now idle without an error has recovered.
      await alerter.sweep(currentConfig).catch((error) => failed("failure-alert-sweep-failed", error));
      // PM fallback first, so a record acts on the profile its agent has after this pass.
      await fallback.sweep(currentConfig).catch((error) => failed("pm-fallback-sweep-failed", error));
      // Turns a stop or a crash cut off, before any record acts: such a turn may be a record's own send.
      await reviewTurns(currentConfig).catch((error) => failed("turn-review-failed", error));
      // One snapshot per sweep. A terminal record never acts again, so only an actionable one is read afresh: work on
      // an earlier record may have changed it.
      const snapshot = await store.read();
      // Records that could still act at the start of this pass: one that ends exhausted during it gave up (failure alert).
      const wasActive = new Set(snapshot.filter(isActive).map((record) => record.recordId));
      for (const record of snapshot) {
        if (!isActive(record)) closedReads.delete(record.recordId);
        if (!isActive(record) || weeklyTurns.has(record.agentId) || fallback.isBusy(record.agentId)) continue;
        if (record.state === "detected") {
          await store.update(record.recordId, (value) => value.state === "detected" ? { ...value, state: "parked", updatedAt: new Date().toISOString() } : value);
        }
        const latest = (await store.read()).find((value) => value.recordId === record.recordId);
        if (!latest || !(await closeGate(latest, currentConfig))) continue;
        if (latest.state === "resuming") {
          await store.update(latest.recordId, (value) => ({ ...value, state: "uncertain", terminalReason: "send-state-unreconciled", updatedAt: new Date().toISOString() }));
          continue;
        }
        // A prompt-timeout record never sends after any doubt: an uncertain one ends, a sent one is only verified.
        if (latest.rpcTimeout && latest.state === "uncertain") {
          await store.update(latest.recordId, (value) => value.state === "uncertain" && value.updatedAt === latest.updatedAt
            ? { ...value, state: "exhausted", terminalReason: `rpc-timeout-${value.terminalReason ?? "uncertain"}`, updatedAt: new Date().toISOString() } : value);
          log(`rpc-timeout-gave-up agentId=${latest.agentId} recordId=${latest.recordId} reason=${latest.terminalReason ?? "uncertain"}`);
          continue;
        }
        if (latest.rpcTimeout && latest.state === "verifying") {
          if (currentConfig.armed) await reconcile(latest, currentConfig);
          continue;
        }
        if (latest.kind === "transient" && (latest.state === "uncertain" || latest.state === "verifying")) {
          const rearmed = await reverifyTransient(latest, currentConfig);
          if (rearmed) await processRecord(await fallback.freeResendDue(rearmed, currentConfig), currentConfig);
          continue;
        }
        if (latest.state === "verifying") {
          await reconcile(latest, currentConfig);
          continue;
        }
        if (latest.state === "parked") await processRecord(latest, currentConfig);
      }
      // Tracked, not awaited: the alert's reads and send never hold this sweep (or the next one) up.
      if (currentConfig.failureAlerts && wasActive.size > 0) track(alertExhausted(wasActive, currentConfig).catch((error) => failed("failure-alert-failed", error)));
    } catch (error) {
      failed("sweep-failed", error);
    } finally {
      running = null;
      finish();
    }
  }

  // The start event has no persistence session. Snapshot before the first await, then match
  // the refreshed session on failure, even if a successful /compact has removed the latch.
  const checkpointTurns = new Map<string, string[]>();
  const removeTurnStarted = server.on("agent.turn_started", (event, context) => {
    if (event.agent.provider === 'pi' && event.turnId && /^[a-z0-9-]+$/i.test(event.agent.id)) {
      try {
        const latches = readdirSync(join(piRoot(), 'agents', event.agent.id)).filter(name => name.startsWith('checkpoint-'));
        if (latches.length) checkpointTurns.set(event.turnId, latches);
      } catch (error) {
        if (!isAbsent(error)) failed('checkpoint-start-read-failed', error);
      }
    }
    turnStarts.set(event.agent.id, (turnStarts.get(event.agent.id) ?? 0) + 1);
    if (event.turnId) noteRunning(event.agent.id, event.turnId, context?.paseo);
    // Synchronous, before any await. A turn before the send is invoked is another turn: the send must not go out, and
    // the turn is never its attempt's.
    const pending = inFlight.get(event.agent.id);
    if (pending && !pending.sendStarted) {
      pending.cancelled ??= { state: "superseded", reason: "turn-started-before-send" };
      return;
    }
    const turnId = event.turnId;
    if (!turnId) return;
    // A send in flight for this agent keeps the turn even if its rollback commits ahead of the store write below.
    if (pending && !pending.turnId) {
      pending.turnId = turnId;
      pending.startedAt = new Date().toISOString();
    }
    const claim = pending?.turnId === turnId ? pending : null;
    track((async () => {
      if (claim) {
        // Claim-aware: attach the turn while the claim stands, or bring the claim back if its rollback already landed.
        const next = await store.update(claim.recordId, (value) => applyClaimTurn(value, claim));
        if (next?.resumeTurnId === turnId) await store.markHandled({ agentId: event.agent.id, sourceTurnId: turnId, persistenceSessionId: next.persistenceSessionId, startedOnly: true });
        if (next?.resumeTurnId === turnId) log(`resume-turn-started agentId=${event.agent.id} turnId=${turnId}`);
        return;
      }
      // Without a claim of its own the turn joins only a delivered send; a resuming record is a claim in flight here.
      const active = await store.activeForAgent(event.agent.id);
      // Any other turn on an agent waiting out a prompt timeout means it resumed by itself (Pi ran the pending prompt).
      if (active?.rpcTimeout && isRpcTimeoutWaiting(active) && turnId !== active.sourceTurnId) {
        await settleResumedItself(active, event.agent.id);
        return;
      }
      if (!active || active.state !== "verifying" || active.resumeTurnId) return;
      // Check again inside the update: a rolled-back claim must not pick up a turn identity.
      const next = await store.update(active.recordId, (value) => value.state === "verifying" && !value.resumeTurnId
        ? { ...value, resumeTurnId: turnId, resumeStartedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        : value);
      if (next?.resumeTurnId !== turnId) return;
      await store.markHandled({ agentId: event.agent.id, sourceTurnId: turnId, persistenceSessionId: next.persistenceSessionId, startedOnly: true });
      log(`resume-turn-started agentId=${event.agent.id} turnId=${turnId}`);
    })().catch((error) => failed("turn-started-handler-failed", error)));
  });

  // The turn this record sent (a retry, a usage resume or a prompt-timeout resend) ended without completing and left
  // nothing to decide on: canceled, or failed with no readable timeline or agent. A graceful daemon stop ends a running
  // send so: Paseo stops answering the plugin, then closes every agent, and Pi's close fails the running turn. A user's
  // cancel, a newer message and an explicit close or kill end it so too, but while the daemon still answers
  // (daemonProbe, asked once per turn end through `probe`). Only a turn that ended while the daemon did not answer was cut
  // off by a stop: the record waits for the next daemon run (restartGate). After a restart only the agent's latest user
  // message time can show that the newest row of the rebuilt timeline is the plugin's own send, and the daemon no longer
  // answers, so that time is read from the agent's stored record. A daemon that answers, or a stored time that cannot be
  // read, leaves the turn to end as it always did. True when the record now waits.
  async function markInterrupted(active: ResumeRecord, turnId: string | null | undefined, at: string, reason: string, probe: () => Promise<string>): Promise<boolean> {
    if (active.state !== "verifying" || !turnId || active.resumeTurnId !== turnId || !active.attempts.length) return false;
    const answer = await probe();
    if (answer === "answered") return false;
    let stamp: string | null;
    try {
      stamp = await storedUserAt(active.agentId);
    } catch (error) {
      log(`retry-interruption-unread agentId=${active.agentId} recordId=${active.recordId} reason=${JSON.stringify(errorMessage(error))}`);
      return false;
    }
    if (!stamp) return false;
    const lastUserMessageAt = stamp;
    let marked = false;
    await store.update(active.recordId, (value) => {
      if (value.state !== "verifying" || value.resumeTurnId !== turnId) return value;
      marked = true;
      // A usage record stays verifying, since only a transient record is active while uncertain; restartGate acts first.
      return { ...value, state: value.kind === "transient" ? "uncertain" : value.state, terminalReason: reason, interrupted: { turnId, at, lastUserMessageAt, daemon: daemon() }, updatedAt: new Date().toISOString() };
    });
    if (marked) log(`retry-interrupted agentId=${active.agentId} recordId=${active.recordId} kind=${active.kind ?? "usage"} turnId=${turnId} reason=${reason} probe=${answer}`);
    return marked;
  }

  // Pi's request guard surfaces as an ordinary aborted turn. Only the guard's session-specific
  // latch authorizes a reload. A slash command acknowledgement is not compaction success:
  // Pi clears the latch after saving, or marks it failed in session_compact_failed.
  const checkpointStop = new AbortController();
  const checkpointAttempts = new Set<string>();
  async function repairCheckpoint(api: PaseoApi, agent: AgentSnapshot, cfg: Config, current: () => boolean, turn: string | null) {
    const id = agent.id, session = agent.persistence?.sessionId;
    if (agent.provider !== 'pi' || !session || ![id, session].every(key => /^[a-z0-9-]+$/i.test(key))) return false;
    const file = join(piRoot(), 'agents', id, 'checkpoint-' + session);
    const state = () => {
      try { return readFileSync(file, 'utf8'); }
      catch (error) { if (!isAbsent(error)) throw error; return null; }
    };
    const initial = state();
    if (initial === null) return false;
    if (!current()) return true;
    const active = await store.activeForAgent(id);
    if (active?.persistenceSessionId === session && current()) await store.update(active.recordId, value =>
      current() && isActive(value) ? { ...value, state: 'superseded', terminalReason: 'checkpoint-required', updatedAt: new Date().toISOString() } : value);
    if (turn) await store.markHandled({ agentId: id, sourceTurnId: turn, persistenceSessionId: session });
    if (checkpointAttempts.has(id)) return true;
    const unconfirmed = async () => {
      if (stopped || state() === null) return;
      if (state() === 'retrying') writeFileSync(file, 'failed');
      log('checkpoint-unconfirmed agentId=' + id);
      if (cfg.failureAlerts) await alerter.failed(id, 'Pi checkpoint retry failed or unconfirmed. History retained.',
        { kind: 'gave-up', reason: 'inspect /compact', cause: 'checkpoint-required' }, cfg);
    };
    if (initial === 'retrying' && state() === 'retrying') await unconfirmed();
    if (initial !== 'required' || !cfg.armed || isOptedOut(agent, cfg)) return true;
    const ready = (a?: AgentSnapshot | null) => current() && a?.provider === 'pi' && a.persistence?.sessionId === session &&
      a.model === agent.model && !a.archivedAt && !a.activeTurn && !a.pendingPermissions?.length && ['error', 'idle'].includes(a.status);
    const handle = api.agents.ref(id);
    if (!ready(await fetchAgent(api, id)) || state() !== 'required') return true;
    checkpointAttempts.add(id);
    try {
      writeFileSync(file, 'retrying', { flag: 'r+' });
      if (!ready((await handle.reload())?.agent) || state() !== 'retrying') throw Error('reload not confirmed');
      const cancel = new AbortController();
      const signal = AbortSignal.any([cancel.signal, checkpointStop.signal, AbortSignal.timeout(20 * 60_000)]);
      // Start observing before dispatch; a short summary can finish before send resolves.
      const saved = async () => {
        for await (const _ of watch(join(piRoot(), 'agents', id), { signal })) if (state() !== 'retrying') return;
      };
      try { await Promise.all([saved(), handle.send('/compact')]); }
      finally { cancel.abort(); }
      if (state() !== null) throw Error('checkpoint failed');
      log('checkpoint-recovered agentId=' + id);
    } catch {
      await unconfirmed();
    } finally {
      checkpointAttempts.delete(id);
    }
    return true;
  }

  const removeTurnEnded = server.on("agent.turn_ended", (event, context) => {
    const startedWith = event.turnId ? checkpointTurns.get(event.turnId) : undefined;
    if (event.turnId) checkpointTurns.delete(event.turnId);
    let checkpoint = false;
    const lifecycle = lifecycles.get(event.agent.id);
    const weekly = event.outcome.kind === "failed" && weeklyStopPool(event.outcome.error.message);
    const id = event.agent.id;
    if (weekly && (weeklyTurns.get(id) === event.turnId || event.turnId && lastEnded.get(id) === event.turnId)) return;
    if (weekly) weeklyTurns.set(id, event.turnId);
    let duplicate = false, weeklyMoved = false;
    // When the end arrived (markInterrupted).
    const endedAt = new Date().toISOString();
    // Whether the daemon still answers, asked at most once for this end: only a turn that did not complete can have been
    // cut off by a stop (markInterrupted, settleRunning).
    let answer: Promise<string> | null = null;
    const probe = () => answer ??= daemonProbe(event.agent.id);
    // The turn's timeline: the tail, read before any other await (endedTimeline).
    // A canceled turn is not read: a kill, delete, archive or daemon shutdown cancels the turn just before it unloads
    // the agent, and a read landing after that loads it again. Without its rows a canceled turn still ends as before;
    // only an older record's supersede by this turn's new user message waits for the send checks.
    // A turn of this agent that began after this one ended is newer work (endedTimeline, bindFailure).
    const startsSeen = turnStarts.get(event.agent.id) ?? 0;
    const newerTurn = () => (turnStarts.get(event.agent.id) ?? 0) !== startsSeen;
    const timeline: Promise<readonly AgentTimelineItem[] | null> = event.outcome.kind === "canceled" ? Promise.resolve([])
      : endedTimeline(context.paseo, event.agent.id, event.turnId, newerTurn);
    // The input the failed turn ran on (a user row, or an agent message), taken from that timeline. A record built after
    // the awaits binds to it, never to a later snapshot's user message (bindFailure).
    const eventUser = timeline.then((items) => lastInput(items ?? []));
    // A usage record names that input too, so each send first checks it is still the newest
    // (verifyUsageInput): an agent message does not move lastUserMessageAt.
    const named = (record: ResumeRecord, user: TurnInput | null): ResumeRecord => record.kind !== "transient" && user
      ? { ...record, expectedUserText: user.text, expectedUserMessageId: user.messageId ?? user.clientMessageId ?? null } : record;
    // The agent, and the close this process had seen before the read began. A close that lands while the read is in
    // flight may postdate a snapshot that still shows the agent open, so it differs from closeSeen and stops
    // bindFailure's timeline read: that snapshot counts as closed.
    const readAgent = async () => {
      const closeSeen = closes.get(event.agent.id);
      const agent = await fetchAgent(context.paseo, event.agent.id);
      return { agent, closeSeen };
    };
    // After the awaits: is a different, later input now the agent's latest (staleFailure), or did another
    // turn begin since this one ended? The timeline is read back to the bound row. Null when the agent ended while it was
    // read (ends): nothing more for this turn.
    const bindFailure = async (agent: AgentSnapshot, closeSeen: AgentClose | undefined, predecessor: ResumeRecord | null) => {
      const bound = boundUser(await eventUser, predecessor);
      const open = () => agent.status !== "closed" && closes.get(event.agent.id) === closeSeen;
      // Closed by the snapshot, or a close landed since the agent read began: the timeline is not read, since that would
      // load the agent again, and the snapshot may postdate the close. The failure is not stale and has no origin, so
      // the close holds and ends its record.
      const closed = { stale: false, at: null };
      if (!open()) return closed;
      const read = bound
        ? await ends.read(event.agent.id, "turn-end-bind", agentPort(context.paseo, event.agent.id), agent,
          () => walkTimeline(context.paseo, event.agent.id, (rows) => rows.some((entry) => { const input = turnInput(entry.item); return !!input && (input.messageId ?? input.clientMessageId) === bound.id; }), open)).catch(() => null)
        : null;
      if (read?.ended) return null;
      const entries = read?.value ?? null;
      // A walk a close cut short counts as closed too.
      if (!entries && !open()) return closed;
      if (newerTurn()) return { stale: true, at: null };
      return staleFailure(bound, entries, agent.lastUserMessageAt, predecessor);
    };
    // Synchronous, before any await: another turn ending before a send is invoked stops that send.
    const pending = inFlight.get(event.agent.id);
    const unsent = pending && !pending.sendStarted ? pending : null;
    if (unsent) unsent.cancelled ??= { state: "superseded", reason: "turn-ended-before-send" };
    // This turn is the send's own, and the send has not returned yet: a quick turn can end first.
    const sending = pending?.sendStarted && pending.turnId === event.turnId ? pending : null;
    const handled = (async () => {
      const items = await timeline;
      // The agent ended while its tail was read, and was put back (endedTimeline): nothing more for this turn. The close
      // or archive itself holds and ends the agent's records.
      if (!items) { checkpoint = !!startedWith; return; }
      // The claim stores its outcome first: a cancelled one its decision, so this turn is handled as the agent's newest,
      // and a sent one its verification, so this turn is still the send's own.
      const claim = unsent ?? sending;
      if (claim) await claim.settled;
      const currentConfig = await config();
      if (!currentConfig) return;
      if (event.outcome.kind === 'failed' && event.agent.provider === 'pi') {
        const agent = await fetchAgent(context.paseo, id);
        checkpoint = !!startedWith && (!agent || startedWith.includes('checkpoint-' + agent.persistence?.sessionId));
        if (agent) checkpoint = await repairCheckpoint(context.paseo, agent, currentConfig,
          () => !stopped && !newerTurn() && lifecycles.get(id) === lifecycle, event.turnId) || checkpoint;
        if (checkpoint) return;
      }
      // A PM's CPA 503 is counted before its record is handled, so that record's first send sees the run.
      if (event.turnId) await fallback.noteTurn(event.agent.id, event.outcome, endedAt, event.turnId).catch((error) => failed("pm-fallback-note-failed", error));
      let active = await store.activeForAgent(event.agent.id);
      if (weekly && event.turnId && active && active.resumeTurnId !== event.turnId && await store.hasTurn({ ...active, sourceTurnId: event.turnId })) {
        duplicate = true;
        return;
      }
      if (active && event.turnId && event.turnId !== active.sourceTurnId && event.turnId !== active.resumeTurnId) {
        const agent = await fetchAgent(context.paseo, event.agent.id);
        if (agent) {
          // Settle the old message before dispatching this turn. Re-verifying an old transient can supersede it,
          // but then returning used to swallow this new failure; a not-yet-due usage record blocked it too.
          // Decide inside the queued update so a sweep that settled the record meanwhile keeps its decision.
          await store.update(active.recordId, (value) => supersedeForNewUserTurn(value, agent, event.turnId, items));
          active = await store.activeForAgent(event.agent.id);
        }
      }
      if (active?.rpcTimeout && isRpcTimeoutWaiting(active)) {
        // The source turn's own repeated end changes nothing; any other turn means the agent resumed by itself.
        if (event.turnId !== active.sourceTurnId) await settleResumedItself(active, event.agent.id);
        return;
      }
      // A repeated end of a turn the plugin sent and a stop already cut off changes nothing.
      if (active?.interrupted && active.interrupted.turnId === event.turnId) return;
      if (active?.kind === "transient" && event.outcome.kind === "canceled") {
        if (await markInterrupted(active, event.turnId, endedAt, "retry-turn-canceled", probe)) return;
        await store.update(active.recordId, (value) => ({ ...value, state: "superseded", terminalReason: "retry-turn-canceled", updatedAt: new Date().toISOString() }));
        return;
      }
      if (active?.state === "verifying" && active.resumeTurnId === event.turnId) {
        // Every write below settles only the record still waiting on this turn: of two end events for the same turn,
        // the later one finds it settled and changes nothing.
        const owns = (value: ResumeRecord) => value.state === "verifying" && value.resumeTurnId === event.turnId;
        // A user message reached the agent after this turn ended, so this failure is stale: newer work took over, and
        // no successor may take that work's time. The record ends.
        const predecessor = active;
        const settleStale = async (agent: AgentSnapshot) => {
          let settled = false;
          await store.update(predecessor.recordId, (value) => !owns(value) ? value : (settled = true, { ...value, state: "superseded", terminalReason: "stale-failure", updatedAt: new Date().toISOString() }));
          // A duplicate end event for this turn finds it settled already and logs nothing.
          if (settled) log(`stale-failure agentId=${event.agent.id} turnId=${event.turnId} recordId=${predecessor.recordId} reason=newer-user-message lastUserMessageAt=${agent.lastUserMessageAt}`);
        };
        // A successor continues the same work: it keeps the user message that work began with, not the snapshot's.
        const inherit = (successor: ResumeRecord): ResumeRecord => ({ ...successor, originUserMessageAt: predecessor.originUserMessageAt ?? null });
        if (active.resumeTurnId) await store.markHandled({ agentId: event.agent.id, sourceTurnId: active.resumeTurnId, persistenceSessionId: active.persistenceSessionId });
        if (active.kind === "transient") {
          const failedTransient = event.outcome.kind === "failed" && !isUsageLimitError(event.outcome.error.message, event.outcome.error.code);
          const { assistant, user } = event.outcome.kind === "failed"
            ? { assistant: `failed: ${event.outcome.error.message}`, user: lastInput(items) }
            : turnText(items);
          const sentMessageId = active.attempts.at(-1)?.messageId;
          if (!user || (user.messageId ?? user.clientMessageId) !== sentMessageId || user.text !== active.retryPrompt || !assistant) {
            if (!user && event.outcome.kind === "failed" && await markInterrupted(active, event.turnId, endedAt, "retry-turn-ambiguous", probe)) return;
            await store.update(active.recordId, (value) => !owns(value) ? value : ({ ...value, state: "uncertain", terminalReason: "retry-turn-ambiguous", updatedAt: new Date().toISOString() }));
            log(`retry-uncertain agentId=${event.agent.id} reason=retry-turn-ambiguous`);
            return;
          }
          // The one resend of a prompt-timeout record: anything but a clean completion ends it without another send.
          if (active.rpcTimeout && !(event.outcome.kind === "completed" && !isTransientAssistantText(assistant) && !isUsageLimitAssistantText(assistant))) {
            await store.update(active.recordId, (value) => owns(value)
              ? { ...value, state: "exhausted", terminalReason: "rpc-timeout-resend-failed", updatedAt: new Date().toISOString() } : value);
            log(`rpc-timeout-gave-up agentId=${event.agent.id} recordId=${active.recordId} reason=rpc-timeout-resend-failed`);
            return;
          }
          if (failedTransient || (event.outcome.kind === "completed" && isTransientAssistantText(assistant))) {
            const { agent, closeSeen } = await readAgent();
            if (!agent || !agent.lastUserMessageAt || !isSameAgentAndSession(active, agent)) {
              await store.update(active.recordId, (value) => !owns(value) ? value : ({ ...value, state: "uncertain", terminalReason: "retry-identity-ambiguous", updatedAt: new Date().toISOString() }));
              log(`retry-uncertain agentId=${event.agent.id} reason=retry-identity-ambiguous`);
              return;
            }
            const binding = await bindFailure(agent, closeSeen, active);
            // The agent ended while its timeline was read: it is put back, and this turn changes nothing.
            if (!binding) return;
            if (binding.stale) { await settleStale(agent); return; }
            // Re-park only the attempt this turn ended; a decision another handler stored meanwhile stands. The failed
            // outcome's error, with its code, decides whether this was a quota refusal.
            let reparked = false;
            const next = await store.update(active.recordId, (value) => owns(value)
              ? (reparked = true, afterTransientFailure({ ...value, ...(failedTransient ? { failedOutcome: true, retryPrompt: "continue" } : {}) }, assistant, user.text, sentMessageId!, agent.lastUserMessageAt!, currentConfig, Date.now(), event.outcome.kind === "failed" ? event.outcome.error : null))
              : value);
            // A concurrent end event for the same turn gets the already re-parked record back; only this update logs it.
            if (reparked && next?.state === "parked") log(`retry-scheduled agentId=${event.agent.id} recordId=${next.recordId} attempts=${attemptCount(next)} notBefore=${next.notBefore}`);
            return;
          }
          if ((event.outcome.kind === "completed" && isUsageLimitAssistantText(assistant)) || (event.outcome.kind === "failed" && !failedTransient)) {
            const { agent, closeSeen } = await readAgent();
            const binding = agent ? await bindFailure(agent, closeSeen, active) : undefined;
            if (binding === null) return;
            if (binding?.stale) { await settleStale(agent!); return; }
            const usage = agent && buildRecord(agent, assistant, undefined, currentConfig, Date.now(), event.turnId, event.outcome.kind === "failed");
            if (!usage || !isSameAgentAndSession(active, agent!)) {
              await store.update(active.recordId, (value) => !owns(value) ? value : ({ ...value, state: "uncertain", terminalReason: "usage-handoff-ambiguous", updatedAt: new Date().toISOString() }));
              log(`retry-uncertain agentId=${event.agent.id} reason=usage-handoff-ambiguous`);
              return;
            }
            // One write replaces this retry with the usage record, only while the retry still waits on this turn: a
            // duplicate end event for the turn finds it gone and writes nothing.
            const next = await scheduled(inherit(named(usage, await eventUser)), currentConfig);
            if (await store.handoff(active.recordId, owns, null, next)) {
              log(`retry-to-usage agentId=${event.agent.id} recordId=${next.recordId} notBefore=${next.notBefore}`);
              if (!weekly) await sweep();
            }
            return;
          }
          if (event.outcome.kind === "completed") {
            await store.remove(active.recordId);
            lastSuccess.set(event.agent.id, Date.now());
            log(`retry-succeeded agentId=${event.agent.id} turnId=${event.turnId}`);
          } else {
            await store.update(active.recordId, (value) => !owns(value) ? value : ({ ...value, state: "uncertain", terminalReason: `retry-turn-${event.outcome.kind}`, updatedAt: new Date().toISOString() }));
            log(`retry-uncertain agentId=${event.agent.id} reason=retry-turn-${event.outcome.kind}`);
          }
          return;
        }
        if (event.outcome.kind === "completed") {
          lastSuccess.set(event.agent.id, Date.now());
          await store.update(active.recordId, (value) => !owns(value) ? value : ({ ...value, state: "done", resumeFinishedAt: new Date().toISOString(), terminalReason: "resumed-turn-completed", updatedAt: new Date().toISOString() }));
          log(`resume-completed agentId=${event.agent.id} turnId=${event.turnId}`);
        } else if (event.outcome.kind === "failed") {
          // A failed resume turn is a failed turn like any other: it hands the work to a new record for that turn (a
          // usage limit again waits for its reset, anything else retries on the backoff) instead of ending it. One a
          // graceful stop cut off waits for the next daemon run instead (markInterrupted).
          if (await markInterrupted(active, event.turnId, endedAt, "resumed-turn-failed", probe)) return;
          const error = event.outcome.error;
          const { agent, closeSeen } = await readAgent();
          const binding = agent ? await bindFailure(agent, closeSeen, active) : undefined;
          if (binding === null) return;
          if (binding?.stale) { await settleStale(agent!); return; }
          const built = agent && isSameAgentAndSession(active, agent)
            ? buildRecord(agent, error.message, error.code, currentConfig, Date.now(), event.turnId, true) ?? buildFailedTransientRecord(agent, items, error, currentConfig, Date.now(), event.turnId)
            : null;
          if (!built) {
            await store.update(active.recordId, (value) => !owns(value) ? value : ({ ...value, state: "uncertain", terminalReason: "resumed-turn-failed", updatedAt: new Date().toISOString() }));
            log(`resume-uncertain agentId=${event.agent.id} reason=resumed-turn-failed`);
            return;
          }
          // One write settles this record and adds its successor, only while this record still waits on this turn. A
          // duplicate end event for the same turn finds it settled and writes nothing, so it can never reset or reopen
          // a successor that has already sent or finished.
          const next = await scheduled(inherit(named(built, await eventUser)), currentConfig);
          const handed = await store.handoff(active.recordId, owns,
            (value) => ({ ...value, state: "superseded", terminalReason: "resumed-turn-failed", updatedAt: new Date().toISOString() }), next);
          if (!handed) return;
          log(`resume-failed-rescheduled agentId=${event.agent.id} recordId=${next.recordId} kind=${next.kind ?? "usage"} notBefore=${next.notBefore}`);
          if (!weekly) await sweep();
        } else {
          if (await markInterrupted(active, event.turnId, endedAt, "resumed-turn-canceled", probe)) return;
          await store.update(active.recordId, (value) => !owns(value) ? value : ({ ...value, state: "uncertain", terminalReason: `resumed-turn-${event.outcome.kind}`, updatedAt: new Date().toISOString() }));
        }
        return;
      }
      if (active?.kind === "transient" && (active.state === "uncertain" || active.state === "parked")) {
        // A missing/late start or end observation must not let the old record block a new failed turn indefinitely.
        // The live timeline, not this possibly truncated event snapshot, decides whether another send is safe.
        const rearmed = await reverifyTransient(active, currentConfig);
        if (rearmed && !weekly) await sweep();
        return;
      }
      if (active?.state === "verifying" || active?.state === "resuming") {
        await store.update(active.recordId, (value) => ({ ...value, state: "uncertain", terminalReason: "provider-failed-after-send", updatedAt: new Date().toISOString() }));
        log(`resume-uncertain agentId=${event.agent.id} reason=provider-failed-after-send`);
        return;
      }
      if (event.outcome.kind !== "failed" && event.outcome.kind !== "completed") {
        log(`not-resumable agentId=${event.agent.id} outcome=${event.outcome.kind}`);
        return;
      }
      const { agent, closeSeen } = await readAgent();
      if (!agent) return;
      const finalText = event.outcome.kind === "completed" ? turnText(items).assistant : null;
      const built = event.outcome.kind === "failed"
        ? buildRecord(agent, event.outcome.error.message, event.outcome.error.code, currentConfig, Date.now(), event.turnId, true)
          ?? buildFailedTransientRecord(agent, items, event.outcome.error, currentConfig, Date.now(), event.turnId)
        : finalText && isUsageLimitAssistantText(finalText)
          ? buildRecord(agent, finalText, undefined, currentConfig, Date.now(), event.turnId)
          : buildTransientRecord(agent, items, currentConfig, Date.now(), event.turnId);
      const scheduledRecord = built && await scheduled(built, currentConfig);
      if (!scheduledRecord) {
        if (event.outcome.kind === "completed") lastSuccess.set(event.agent.id, Date.now());
        log(`not-resumable agentId=${event.agent.id} outcome=${event.outcome.kind} reason=${event.outcome.kind === "failed" ? JSON.stringify(event.outcome.error) : "unrecognized-final"}`);
        return;
      }
      // A different, later user message is the agent's latest: newer work took over, and the record would take that
      // work's time for this old turn. The work's origin is the failed turn's own user row (staleFailure).
      const binding = await bindFailure(agent, closeSeen, null);
      if (!binding) return;
      if (binding.stale) {
        log(`stale-failure agentId=${event.agent.id} turnId=${event.turnId} reason=newer-user-message lastUserMessageAt=${agent.lastUserMessageAt}`);
        return;
      }
      const input = await eventUser;
      const fresh: ResumeRecord = { ...named(scheduledRecord, input), originUserMessageAt: binding.at };
      // The same failure still holds: keep the previous record's place on the backoff (carryBackoff).
      const previous = (await store.read()).filter((value) => value.agentId === fresh.agentId && value.recordId !== fresh.recordId)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null;
      const record = carryBackoff(fresh, previous, !!input?.source, lastSuccess.get(fresh.agentId) ?? null, currentConfig);
      if (record !== fresh) log(`backoff-carried agentId=${record.agentId} recordId=${record.recordId} from=${previous!.recordId} attempts=${attemptCount(record)} notBefore=${record.notBefore}`);
      // A record for this turn, or the guard a pruned one left, means the event was handled already.
      // A turn the plugin started is its record's to settle, never a new failure, however often its end is delivered.
      const sentBy = lastInput(items);
      const known = await store.hasTurn(record);
      if (known || await store.isOwnSend(record.agentId, sentBy?.messageId ?? sentBy?.clientMessageId)) {
        duplicate = known && (!weekly || await store.hasTurn(record, true));
        if (weekly && !duplicate) await store.markHandled(record);
        log(`${weekly && !duplicate ? "late-own-failure" : "duplicate-turn"} agentId=${record.agentId} sourceTurnId=${record.sourceTurnId}`);
        return;
      }
      const existing = await store.activeForAgent(record.agentId);
      if (existing) {
        log(`duplicate-detected agentId=${record.agentId} recordId=${existing.recordId}`);
        return;
      }
      await store.upsert(record);
      if (weekly) await store.markHandled(record);
      log(`detected kind=${record.kind ?? "usage"} agentId=${record.agentId} recordId=${record.recordId} sourceTurnId=${record.sourceTurnId}${input?.source ? ` input=${input.source}` : ""} notBefore=${record.notBefore}`);
      if (!weekly) await sweep();
    })().catch((error) => failed("turn-handler-failed", error));
    // The turn's start note, once the handler is done, so its own agent reads come first: a stop cuts the handler short.
    if (event.turnId) settleRunning(event.agent.id, event.turnId, event.outcome.kind === "completed" ? null : handled.then(probe));
    // After the resume decision for this turn is stored: a PM fallback swap or a due restore, then a sweep so a
    // waiting record resumes on the profile now in place.
    const fallbackDone = handled.then(async () => {
      if (stopped || checkpoint || weekly && duplicate) return;
      const currentConfig = await config();
      if (!currentConfig) return;
      // The runner decides from the outcome itself (turnSwapEvidence): only a failed turn refused for quota can swap.
      // A completed turn whose final reply is neither a provider error nor a usage-limit text is a normal reply: on a
      // Claude subscription model it proves Claude usable for a waiting PM return.
      const reply = event.outcome.kind === "completed" ? turnText((await timeline) ?? []).assistant : null;
      const normalReply = !!reply && !/^\s*(?:API Error:|\[System Error\])/.test(reply) && !isTransientAssistantText(reply) && !isUsageLimitAssistantText(reply);
      // A timer already inside the runner can own its profile lock. Let it finish first.
      if (weekly) await running;
      const changed = await fallback.afterTurnEnded(id, event.outcome, currentConfig, normalReply, endedAt, event.turnId ?? null);
      if (weekly) {
        const debt = await returns.get(id);
        weeklyMoved = !!debt?.weekly && debt.phase === "fallback" && agentPool("pi", debt.original.model) === weekly &&
          (await store.activeForAgent(id))?.model === debt.fallback.model;
        if (!weeklyMoved || weeklyTurns.get(id) !== event.turnId) return;
        weeklyTurns.delete(id);
        await running;
      }
      if (changed) await sweep();
      return normalReply;
    }).finally(() => {
      if (weekly && weeklyTurns.get(id) === event.turnId) weeklyTurns.delete(id);
    }).catch((error) => { failed("pm-fallback-turn-failed", error); return false; });
    track(fallbackDone);
    // Last, once the resume and fallback decisions for this turn are stored: the failure alert or the recovery line.
    track(fallbackDone.then(async (normalReply) => {
      if (stopped || checkpoint) return;
      const currentConfig = await config();
      if (!currentConfig) return;
      if (event.outcome.kind === "completed" && normalReply) await alerter.recovered(event.agent.id, currentConfig);
      // Off: no plan is worked out, so no weekly-stop read (on Windows a PowerShell readback) runs for it.
      if (event.outcome.kind === "failed" && currentConfig.failureAlerts && !(weekly && (duplicate || weeklyMoved))) {
        const error = event.outcome.error;
        await alerter.failed(event.agent.id, error.message, await alertPlan(event.agent.id, error.message, currentConfig), currentConfig);
      }
    }).catch((error) => failed("failure-alert-failed", error)));
  });

  // A record that could act when a sweep began and ended exhausted during it gave up: alert for it, once no other record
  // of the agent is active.
  async function alertExhausted(wasActive: Set<string>, currentConfig: Config) {
    for (const record of await store.read()) {
      if (!wasActive.has(record.recordId) || record.state !== "exhausted" || await store.activeForAgent(record.agentId)) continue;
      const message = record.failedAssistantText?.replace(/^failed: /, "") ?? record.terminalReason ?? "retries ended";
      // One record's failure never skips the rest.
      await alerter.failed(record.agentId, message, { kind: "gave-up", reason: record.terminalReason ?? "retries ended", cause: `gave-up:${errorCause(message)}` }, currentConfig)
        .catch((error) => failed("failure-alert-failed", error));
    }
  }

  // Whether the plugin resumes a failed turn soon: an active record due within ALERT_SOON_MS and not weekly-stopped
  // (blocked, or for a usage limit unproven, through the vendored reader). Otherwise it holds until the record's time, or
  // it gave up (no active record: not resumable, unarmed, or retries ended).
  async function alertPlan(agentId: string, message: string, currentConfig: Config): Promise<AlertPlan> {
    const cause = errorCause(message);
    if (!currentConfig.armed) return { kind: "gave-up", reason: "plugin not armed on this host", cause: `unarmed:${cause}` };
    const active = await store.activeForAgent(agentId);
    if (!active) {
      const last = (await store.read()).filter((record) => record.agentId === agentId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      return { kind: "gave-up", reason: last?.terminalReason ?? "not resumable", cause: `gave-up:${cause}` };
    }
    if (active.state === "resuming" || active.state === "verifying") return { kind: "soon" };
    const pool = agentPool(active.provider, active.model);
    const refused = weeklyStopPool(message);
    if (refused && active.provider === "pi") {
      return { kind: "gave-up", reason: "weekly stop swap not verified", cause: `weekly-stop:${refused}` };
    }
    const stop = pool ? await weeklyStop(pool) : "clear";
    if (pool && (stop === "blocked" || (stop === "unknown" && active.kind !== "transient"))) {
      return { kind: "hold", until: `${active.notBefore} (weekly stop ${pool} ${stop === "blocked" ? "published" : "unproven"})`, cause: `weekly-stop:${pool}` };
    }
    if (Date.parse(active.notBefore) > Date.now() + ALERT_SOON_MS) return { kind: "hold", until: active.notBefore, cause: `hold:${cause}` };
    return { kind: "soon" };
  }

  async function settleResumedItself(active: ResumeRecord, agentId: string) {
    const next = await store.update(active.recordId, (value) => isRpcTimeoutWaiting(value)
      ? { ...value, state: "superseded", terminalReason: "agent-resumed-itself", updatedAt: new Date().toISOString() } : value);
    if (next?.terminalReason === "agent-resumed-itself") log(`rpc-timeout-no-resend agentId=${agentId} recordId=${active.recordId} reason=agent-resumed-itself`);
  }

  // Synchronous, before any await: a send claimed for this agent but not started yet must not go out. The handler's own
  // store write follows.
  const cancelInFlight = (agentId: string, cancel: ClaimCancel) => {
    const pending = inFlight.get(agentId);
    if (pending && !pending.cancelled) pending.cancelled = cancel;
  };

  const removeArchived = server.on("agent.archived", (event) => {
    endLifecycle(event.agent.id);
    ends.note(event.agent.id, "archived");
    cancelInFlight(event.agent.id, { state: "superseded", reason: "agent-archived" });
    track((async () => {
      const records = await store.read();
      for (const record of records.filter((value) => value.agentId === event.agent.id &&
        (!["done", "superseded", "exhausted", "uncertain"].includes(value.state) || (value.kind === "transient" && value.state === "uncertain")))) {
        await store.update(record.recordId, (value) => ({ ...value, state: "superseded", terminalReason: "agent-archived", updatedAt: new Date().toISOString() }));
        log(`record-superseded agentId=${event.agent.id} recordId=${record.recordId} reason=agent-archived`);
      }
    })().catch((error) => failed("archive-handler-failed", error)));
  });

  const removePermission = server.on("agent.permission_requested", (event) => {
    // A send not started yet is held, not cancelled for good: its record goes back to waiting.
    const pending = inFlight.get(event.agent.id);
    cancelInFlight(event.agent.id, { state: "parked", reason: "permission-requested", hold: true });
    track((async () => {
      if (pending) await pending.settled;
      const active = await store.activeForAgent(event.agent.id);
      // Unsent work waits: the send gate holds it while the permission is pending, and it sends on its schedule once
      // the permission is answered. Only a send already made, whose delivery is now ambiguous, turns uncertain.
      if (!active || active.state === "detected" || active.state === "parked" || (active.kind === "transient" && active.state === "uncertain")) {
        if (active) log(`record-held agentId=${event.agent.id} recordId=${active.recordId} reason=permission-requested`);
        return;
      }
      await store.update(active.recordId, (value) => value.state === active.state && value.updatedAt === active.updatedAt
        ? { ...value, state: "uncertain", terminalReason: "permission-requested", updatedAt: new Date().toISOString() } : value);
      log(`record-uncertain agentId=${event.agent.id} recordId=${active.recordId} reason=permission-requested`);
    })().catch((error) => failed("permission-handler-failed", error)));
  });

  // The agent's updatedAt when this close is a park (isPark), idleSince null when it is not, and null when the check got
  // no answer within PARK_CHECK_TIMEOUT_MS. A fetch never loads an agent. `claimTurn`: a send in flight had its turn
  // start when the close was seen.
  async function parkOf(close: AgentClose, claimTurn: boolean): Promise<{ idleSince: string | null } | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PARK_CHECK_TIMEOUT_MS); });
    const checked = (async () => {
      const api = await acquire();
      const [{ config: daemonConfig }, agent, records] = await Promise.all([api.config.get(), fetchAgent(api, close.agentId), store.read()]);
      // Paseo resolves an absent persisted key to true, as its collector does.
      const cleanup = typeof daemonConfig?.idleRuntimeCleanup === "boolean" ? daemonConfig.idleRuntimeCleanup : daemonConfig ? true : null;
      if (cleanup === null) return null;
      const ownTurn = claimTurn || records.some((record) => record.agentId === close.agentId && runsOwnTurn(record));
      return { idleSince: isPark(close, cleanup, ownTurn, agent) ? agent!.updatedAt! : null };
    })().catch(() => null);
    try {
      return await Promise.race([checked, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Paseo sends agent.closed for an explicit close or kill, for every agent when the daemon shuts down, and for an idle
  // agent its collector parks (agents.idleRuntimeCleanup), with no field telling them apart. A park (parkOf) is no
  // one's close: the agent's records go on with their own schedule, and the send that falls due loads it again. Any
  // other close is stored for the agent, with this daemon run, whether or not it has a record yet, and closeGate decides
  // on every later sweep: work of this agent is held, and ended once this run outlives the close, while a new daemon run
  // clears it. The close holds the agent's work while it is checked, and while any earlier close of the agent is.
  function checkClose(close: AgentClose): void {
    const entry = unchecked.get(close);
    if (!entry || entry.checking || stopped) return;
    entry.checking = true;
    track((async () => {
      const verdict = await parkOf(close, entry.claimTurn);
      if (!verdict && Date.now() < Date.parse(entry.checkUntil)) {
        entry.checking = false;
        if (!entry.deferred) log(`park-check-deferred agentId=${close.agentId} closedAt=${close.at}`);
        entry.deferred = true;
        return;
      }
      // A park is released at once; its stored mark no longer holds anything this process took up (takenUp).
      if (verdict?.idleSince) {
        unchecked.delete(close);
        if (closes.get(close.agentId) === close) closes.delete(close.agentId);
        log(`agent-parked agentId=${close.agentId} closedAt=${close.at} idleSince=${verdict.idleSince}`);
        await store.clearClose(close);
        return;
      }
      // A close holds until it is stored again without its mark: the 60-second rule (closeDecision) then ends the
      // agent's records as before.
      try {
        await store.markClosed(close);
        log(`agent-closed agentId=${close.agentId} closedAt=${close.at}${verdict ? "" : " reason=park-check-unanswered"}`);
      } finally {
        unchecked.delete(close);
      }
    })().catch((error) => failed("close-handler-failed", error)));
  }

  const removeClosed = server.on("agent.closed", (event) => {
    // Any close, the swap's too, stops a turn-end read, since that read would load the agent again.
    endLifecycle(event.agent.id);
    // The plugin's own profile swap reloads the agent, and a failed reload closes it. That is no one's close.
    if (fallback.isBusy(event.agent.id)) return;
    ends.note(event.agent.id, "closed");
    const close: AgentClose = { agentId: event.agent.id, at: new Date().toISOString(), daemon: daemon() };
    closes.set(close.agentId, close);
    // A send not started yet goes back to waiting; one already started is delivered, since Paseo loads the agent for it.
    cancelInFlight(event.agent.id, { state: "parked", reason: "agent-closed", hold: true });
    const checkUntil = new Date(Date.parse(close.at) + PARK_CHECK_WINDOW_MS).toISOString();
    takenUp.add(closeKey(close));
    unchecked.set(close, { claimTurn: !!inFlight.get(event.agent.id)?.turnId, checking: false, deferred: false, checkUntil });
    // Stored before the check's own store write, which the store's queue keeps in order.
    track(store.markClosed({ ...close, checkUntil }).catch((error) => failed("close-store-failed", error)));
    checkClose(close);
  });

  async function inspectDaemonAtStartup(): Promise<void> {
    if (stopped) return;
    let connected = false;
    try {
      const api = await acquire();
      connected = true;
      if (stopped) { await release(); return; }
      // Read the effective setting, never patch it. Paseo resolves an absent persisted key to true.
      const { config: daemonConfig } = await api.config.get();
      if (!stopped) log(`daemon-config idleRuntimeCleanup=${daemonConfig.idleRuntimeCleanup !== false} note="idle runtime parking is supported: a parked agent keeps its records and the due send wakes it"`);
    } catch {
      if (!stopped && connected) log('daemon-config idleRuntimeCleanup=unknown note="daemon config could not be read at startup; each close is checked when it is seen"');
    } finally {
      // The supervisor publishes its listen address after plugins start. A missing endpoint is not a completed
      // inspection: retry until the first connection succeeds, then keep the read/warning one-time.
      if (!stopped && !connected) {
        startupInspectionTimer = setTimeout(() => {
          startupInspectionTimer = null;
          track(inspectDaemonAtStartup());
        }, 1_000);
        startupInspectionTimer.unref?.();
      }
    }
  }

  // Poll even when settings are invalid or unreadable at startup; every sweep reads them again. A cleanup that runs
  // before the first settings read resolves leaves no interval behind.
  // Closes this daemon run saw that an earlier start of the plugin had not yet told a park or a close: checked again.
  async function resumeCloseChecks(): Promise<void> {
    const run = daemon();
    for (const stored of await store.allCloses()) {
      if (!stored.checkUntil || !sameDaemonRun(stored.daemon, run)) continue;
      const close: AgentClose = { agentId: stored.agentId, at: stored.at, daemon: stored.daemon };
      const current = closes.get(close.agentId);
      if (!current || Date.parse(current.at) < Date.parse(close.at)) closes.set(close.agentId, close);
      if (takenUp.has(closeKey(close))) continue;
      takenUp.add(closeKey(close));
      unchecked.set(close, { claimTurn: false, checking: false, deferred: true, checkUntil: stored.checkUntil });
      checkClose(close);
    }
  }

  // closeGate holds a record on a stored marked close by itself, so these checks need not finish before the first sweep.
  track(resumeCloseChecks().catch((error) => failed("close-recheck-failed", error)));
  track(config().catch(() => null).then((currentConfig) => {
    if (stopped) return;
    log(`started version=0.9.15 armed=${currentConfig?.armed ?? "unknown"} pmFallback=${currentConfig?.pmFallback ?? "unknown"}`);
    track(inspectDaemonAtStartup());
    timer = setInterval(() => { if (!stopped) track(sweep()); }, (currentConfig ?? ConfigSchema.parse({})).pollIntervalSeconds * 1000);
    timer.unref?.();
    track(sweep());
  }));

  const cleanup = () => {
    stopped = true;
    checkpointStop.abort();
    clearTimeout(wakeTimer);
    removeTurnStarted();
    removeTurnEnded();
    removeArchived();
    removePermission();
    removeClosed();
    if (timer) clearInterval(timer);
    if (startupInspectionTimer) clearTimeout(startupInspectionTimer);
    void release();
  };
  // Cleanup stops new sweeps and hooks but returns at once, as before. idle() resolves once the startup chain, sweep
  // and hook handlers already running have finished, and with them their state writes; tests call it before removing
  // PASEO_HOME.
  return Object.assign(cleanup, {
    async idle() {
      while (tasks.size > 0) await Promise.all(tasks);
    },
  });
}
