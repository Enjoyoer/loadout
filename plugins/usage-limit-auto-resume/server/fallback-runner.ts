// Drives PM quota fallback (since 0.7.0 for every live Pi agent on a Claude model; the pm- names stay) from the plugin's existing triggers: a turn ending, and the poll sweep as a backstop. It
// has no timer or retry queue of its own; a failed or unverified change is simply tried again on the next trigger.
import type { PaseoApi } from "@getpaseo/client";
import type { Config } from "./config.ts";
import type { AgentSettingsPort } from "./daemon.ts";
import { chainDecision, CPA_STREAK, cpaSwapEvidence, cpaUnavailable, turnModel, enrollmentKey, fallbackIneligible, fallbackSinceMs, isMainPm, pqProbeOpensAt, PQ_PROBE_INTERVAL_MS, isSubscriptionClaude, isSwapEvidence, onOriginal, profileChanged, sameModel, sameProfile, recordSwapEvidence, scopedCapacity, scopedWindow, stageOf, turnSwapEvidence, writeBlocked, type SwapEvidence, hasCapacity, PACE_FLAP_MS, paceIneligible, matchesProfile, newObligation, profileOf, restoreDue, SERVICE_TIER_LABEL, storedMatches, swapDecision, type CpaStreak, type Profile, type ReturnObligation, type ReturnStore } from "./fallback.ts";
import { agentPool, poolOut, type PoolQuota, type QuotaPool } from "./quota.ts";
import { isActive, weeklyRefused, messageId, rebindRecord, transientDelaySeconds, type AgentSnapshot, type ResumeRecord } from "./model.ts";
import type { ResumeStore } from "./store.ts";
import { enrolledReturn, publishedReturnPass } from "./vendor/route-inputs.mjs";
import { routeArgs, weeklyStopPool, type WeeklyStop } from "./weekly-stop.ts";

export type FallbackApi = PaseoApi & { agentSettings?: AgentSettingsPort };

export type FallbackDeps = {
  returns: ReturnStore;
  records: ResumeStore;
  acquire: () => Promise<FallbackApi>;
  /** One pool's quota; `fresh` skips the shared cached reading and asks pq now. */
  quota: (pool: QuotaPool, config: Config, options?: { fresh?: boolean }) => Promise<PoolQuota>;
  /** Every stored copy of the agent's profile: what a daemon reload or restart would load. */
  stored: (agentId: string) => Promise<Profile[]>;
  /** How long a settled change may take to reach the stored record before the next trigger tries again. */
  persistWaitMs?: number;
  /** The provider's published weekly stop now (weekly-stop.ts). */
  weeklyStop: (pool: QuotaPool) => Promise<WeeklyStop>;
  /** The route.mjs row for the agent's class as a Pi profile, or why there is none (weekly-stop.ts routeProfile). */
  route: (agent: AgentSnapshot) => Promise<Profile | string>;
  /** A resume send is in flight for the agent: its settings are not changed under it. */
  sending: (agentId: string) => Promise<void> | undefined;
  weeklyPending: (agentId: string) => boolean;
  reopenPark: (api: FallbackApi, agent: AgentSnapshot) => Promise<void>;
  log: (line: string) => void;
  failed: (action: string, error: unknown) => void;
};

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const show = (profile: Profile) => JSON.stringify(profile);
// The field pace mode adds to the shared pm-swap-* and pm-restore-* lines.
const paced = (obligation: Pick<ReturnObligation, "pace">) => obligation.pace ? " trigger=pace" : "";

export function createFallbackRunner(deps: FallbackDeps) {
  const { returns, records, log } = deps;
  // Agents whose settings this runner is changing right now; the resume engine leaves them alone meanwhile.
  const busy = new Map<string, Promise<void>>();
  const quiet = new Map<string, string>();
  const once = (agentId: string, line: string) => { if (quiet.get(agentId) !== line) { quiet.set(agentId, line); log(line); } };
  // Per Claude subscription model, the latest turn this daemon saw a Pi agent finish with a normal reply, stamped with
  // the turn's end. Real traffic succeeding proves that model usable when pq cannot (stale or unproven accounts), so it
  // makes the return of a PM whose original is that same model due. Limits can be per model (a Fable weekly window),
  // so another Claude model proves nothing for it.
  const claudeSuccess = new Map<string, { agentId: string; at: number }>();
  // PMs whose return was dropped because their profile was changed by hand, with that profile: no new swap while they
  // stay on it.
  const dropped = new Map<string, Profile>();
  const nowIso = () => new Date().toISOString();
  // The published weekly stop of the profile's provider. A move away from the original (a swap, a pace swap, a step on to
  // the chain's last stage) needs its target's stop proven clear: blocked, or unknown, expired or malformed, makes no
  // move (fail closed). A move back toward the original (a restore, a step back) waits only while its target is blocked.
  // A model outside the published providers has no weekly stop.
  async function stopOf(profile: Profile): Promise<WeeklyStop> {
    const pool = agentPool("pi", profile.model);
    return pool ? deps.weeklyStop(pool) : "clear";
  }
  const awayStopped = async (profile: Profile) => await stopOf(profile) !== "clear";
  const backStopped = async (profile: Profile) => await stopOf(profile) === "blocked";
  const backStoppedForMain = async (profile: Profile) => await stopOf(profile) !== "clear";
  const stopText = async (profile: Profile) => `reason=target-weekly-stop provider=${agentPool("pi", profile.model)} stop=${await stopOf(profile)}`;

  async function fetchAgent(api: FallbackApi, agentId: string): Promise<AgentSnapshot | null> {
    const result = await api.agents.ref(agentId).refresh();
    return result?.agent ? result.agent as AgentSnapshot : null;
  }

  const sameSession = (a: AgentSnapshot, b: AgentSnapshot) => a.provider === b.provider &&
    a.persistence?.sessionId === b.persistence?.sessionId;

  // Exact catalog ids only: the profile with its thinking option made explicit (an unset one is the model's catalog
  // default, which is what the agent runs on), or null when the model or option is not listed verbatim. An unreadable
  // catalog throws, so the caller's trigger fails visibly and the next trigger tries again.
  async function inCatalog(api: FallbackApi, profile: Profile): Promise<Profile | null> {
    const listed = await api.providers.listModels("pi");
    if (listed.error || !listed.models) throw new Error(`pi catalog unavailable: ${listed.error ?? "no models"}`);
    const model = listed.models.find((entry) => entry.id === profile.model);
    const thinkingOptionId = profile.thinkingOptionId ?? model?.defaultThinkingOptionId ?? null;
    if (!model || !thinkingOptionId || !model.thinkingOptions?.some((option) => option.id === thinkingOptionId)) return null;
    return { ...profile, thinkingOptionId };
  }

  // A change counts only once every stored copy of the agent holds it: Paseo acknowledges settings in memory and
  // writes the record in the background, and a failed write would bring the old profile back on reload or restart.
  async function persisted(agentId: string, target: Profile): Promise<boolean> {
    for (let waited = 0; ; waited += 250) {
      if (storedMatches(await deps.stored(agentId), target)) return true;
      if (waited >= (deps.persistWaitMs ?? 5_000)) return false;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async function locked(agentId: string, task: () => Promise<void>, wait = false): Promise<void> {
    // Timer passes can skip a busy agent. A weekly failure needs the decision before it can alert.
    const pending = busy.get(agentId) ?? deps.sending(agentId);
    if (pending) {
      if (wait) {
        log(`pm-fallback-waiting agentId=${agentId} reason=busy`);
        await pending;
        return locked(agentId, task, true);
      }
      return;
    }
    const done = Promise.resolve().then(task).catch(error => deps.failed(`pm-fallback-failed agentId=${agentId}`, error))
      .finally(() => busy.delete(agentId));
    busy.set(agentId, done);
    await done;
  }

  // The verified profile is in place: the active resume record follows it, and a restore ends the obligation.
  async function settle(obligation: ReturnObligation, agent: AgentSnapshot, goal: "swap" | "restore", api: FallbackApi, config: Config, fleet = false) {
    const target = goal === "swap" ? obligation.fallback : obligation.original;
    const active = await records.activeForAgent(agent.id);
    const canSettle = async () => {
      // The stop lookup must precede the final lifecycle read at each boundary, including after a rebind.
      const stopped = goal === "restore" && await backStoppedForMain(target);
      const fresh = await fetchAgent(api, agent.id);
      if (!fresh || !sameSession(agent, fresh) || !sameRoute(agent, fresh)) return null;
      const blocked = writeBlocked(obligation, fresh, config);
      if (blocked) {
        if (goal === "restore" && blocked === "closed") await rememberRestoreReadback(obligation, fresh);
        await gate(obligation, fresh, config);
        return null;
      }
      if (!matchesProfile(fresh, target)) return null;
      if (isMainPm(fresh) && stopped) {
        await rememberRestoreReadback(obligation, fresh);
        return null;
      }
      return fresh;
    };
    const fresh = await canSettle();
    if (!fresh) return;
    if (active) {
      // A weekly-stop move resends the failed turn at once, whatever its backoff.
      const rebound = await records.update(active.recordId, (value) => {
        const next = rebindRecord(value, fresh);
        if (next === value || !obligation.weekly || goal !== "swap") return next;
        next.notBefore = nowIso();
        return next;
      });
      if (rebound && rebound.model !== active.model) log(`pm-record-rebound agentId=${agent.id} recordId=${active.recordId} model=${rebound.model}`);
      if (!await canSettle()) return;
    }
    if (goal === "swap") {
      await returns.update(obligation.obligationId, (o) => ({ ...o, phase: "fallback", fallbackSince: o.fallbackSince ?? nowIso(), lastError: null, ...landedStep(o, o.stage === "first"), updatedAt: nowIso() }));
      log(`pm-swap-verified agentId=${agent.id} obligationId=${obligation.obligationId}${paced(obligation)}${obligation.stage ? ` stage=${obligation.stage}` : ""} profile=${show(obligation.fallback)}`);
      // A CPA move whose marked resend was parked again before the move was verified: due now (dueFreeResend).
      if (obligation.cpa503) await dueFreeResend(agent.id, config);
    } else {
      // The publisher reads this verified receipt before rotating the fleet grant.
      await returns.remove(obligation.obligationId, fleet ? nowIso() : undefined);
      log(`pm-restore-verified agentId=${agent.id} obligationId=${obligation.obligationId}${paced(obligation)} profile=${show(obligation.original)}`);
    }
  }

  // A step back's 60-minute window (steppedBackAt) counts from when the PM is in place on the first stage, not from the
  // intent (stepBackPending): a rejected write applied later must not shorten it. A move that ends elsewhere only drops
  // the intent. The first stage's proof clock (fallbackSince) starts at the landing too: until then the PM is still on
  // the last stage, whose start the pending step keeps. A success of the original seen since then (while the step's
  // settings write was in flight) keeps that start, so the usual proof check finds it and makes the restore due.
  const originalSeen = (o: ReturnObligation) => (claudeSuccess.get(o.original.model)?.at ?? 0) > fallbackSinceMs(o);
  const landedStep = (o: ReturnObligation, onFirst: boolean) => o.stepBackPending ? { stepBackPending: false, ...(onFirst ? { steppedBackAt: nowIso(), fallbackSince: originalSeen(o) ? o.fallbackSince ?? o.createdAt : nowIso() } : {}) } : {};

  const quotaText = (quota: PoolQuota) => JSON.stringify(quota.status === "known" ? { available: quota.available, capacity: quota.capacity, exhausted: quota.exhausted, weekly: quota.weekly, ...(quota.scoped && Object.keys(quota.scoped).length ? { scoped: quota.scoped } : {}) } : quota.reason);

  // A stage move that cannot go ahead leaves the PM where it is: the obligation goes back to the stage it is on, and
  // the return to the original stands.
  async function stayOnStage(obligation: ReturnObligation, stage: "first" | "last", reason: string) {
    const kept = await returns.update(obligation.obligationId, (o) => ({ ...o, phase: "fallback", stage, fallback: o.stages![stage], fallbackSince: o.fallbackSince ?? nowIso(), restoreDueAt: null, cpaResend: false, cpaResendMessageId: null, ...landedStep(o, stage === "first"), updatedAt: nowIso() }));
    if (kept) log(`pm-stage-dropped agentId=${obligation.agentId} obligationId=${obligation.obligationId} reason=${JSON.stringify(reason)} stays=${stage} profile=${show(kept.fallback)}`);
    return kept;
  }

  // Starts a move to another stage of the chain; the next pass applies it as a swap. The stage's proof clock restarts
  // when the move is verified.
  // A move on CPA evidence (`cpa`, the run it rests on) owes one pq-free resend on the new stage (cpaResend). A step back
  // from the last stage to the first owes none; it is noted when it lands (stepBackPending, landedStep).
  async function startStage(obligation: ReturnObligation, stage: "first" | "last", detail: string, cpa: CpaStreak | null = null) {
    const from = obligation.stage;
    const back = from === "last" && stage === "first";
    const moved = await returns.update(obligation.obligationId, (o) => o.phase === "fallback" && o.stage === from
      ? { ...o, phase: "switching", stage, fallback: o.stages![stage], fallbackSince: back ? o.fallbackSince : null, restoreDueAt: null, restoreReadback: null, ...(cpa ? { cpa503: true, cpaResend: true, cpaResendMessageId: null } : {}), ...(back ? { stepBackPending: true, cpaResend: false } : {}), updatedAt: nowIso() } : o);
    if (cpa && moved?.stage === stage) await returns.clearCpa(obligation.agentId, cpa.run ?? null);
    if (moved?.stage === stage && moved.phase === "switching") log(`pm-stage-start agentId=${obligation.agentId} obligationId=${obligation.obligationId} from=${from} to=${stage} ${detail} profile=${show(moved.fallback)}`);
    return moved;
  }

  // A CPA move's owed resend (cpaResend) belongs to the obligation, not to a record: whichever record of the PM waits on
  // the fallback profile, one that stood at the move or one written since (a newer user turn that superseded it), is due
  // now, and its send skips the pq hold (sendUnheld). Called when the move is verified, when a turn's end was handled
  // and when the engine re-arms a record. The record when it changed.
  async function mayHandleResend(obligation: ReturnObligation, config: Config) {
    const agent = await fetchAgent(await deps.acquire(), obligation.agentId);
    return !!agent && !writeBlocked(obligation, agent, config);
  }

  async function dueFreeResend(agentId: string, config: Config): Promise<ResumeRecord | null> {
    const obligation = await resendOwed(agentId, config);
    if (!obligation) return null;
    const due = (value: ResumeRecord) => (value.state === "parked" || value.state === "detected") &&
      sameModel(value.model, obligation.fallback.model) && Date.parse(value.notBefore) > Date.now();
    const active = await records.activeForAgent(agentId);
    if (!active || !due(active) || !await mayHandleResend(obligation, config)) return null;
    const next = await records.update(active.recordId, (value) => due(value) ? { ...value, notBefore: nowIso(), updatedAt: nowIso() } : value);
    return next && Date.parse(next.notBefore) <= Date.now() ? next : null;
  }

  // The obligation while its CPA move still owes the resend. The send that takes it is named on the obligation before
  // it is claimed (cpaResendMessageId); once a record of the PM holds that attempt as sent, or left unknown by a send no
  // longer in flight, the resend has gone out, even if a restart lost the flag's clearing: no second pq-free send.
  async function resendOwed(agentId: string, config: Config): Promise<ReturnObligation | null> {
    const obligation = await returns.get(agentId);
    if (!obligation?.cpa503 || !obligation.cpaResend || obligation.phase !== "fallback") return null;
    const taken = obligation.cpaResendMessageId;
    // An unknown attempt whose send is still in flight in this process is not finished: an older turn's event may have
    // turned its record uncertain before the RPC resolved. After a restart nothing is in flight, and an unknown claim
    // counts as spent (no second pq-free send).
    const inFlight = deps.sending(agentId);
    const spent = !!taken && (await records.read()).some((record) => record.agentId === agentId && record.attempts.some((attempt) =>
      attempt.messageId === taken && (attempt.result === "sent" || attempt.result === "recovered" || (attempt.result === "unknown" && record.state !== "resuming" && !inFlight))));
    if (!spent) return await mayHandleResend(obligation, config) ? obligation : null;
    await clearResend(agentId, "sent", config);
    return null;
  }

  async function answeredLatest(agentId: string): Promise<boolean> {
    if (!(await returns.get(agentId))?.cpaResend || await records.activeForAgent(agentId)) return false;
    const agent = await fetchAgent(await deps.acquire(), agentId).catch(() => null);
    return agent?.status === "idle";
  }

  // The owed resend is spent: it went out (`sent`), or the PM answered its latest input itself (`answered`).
  async function clearResend(agentId: string, why: "sent" | "answered", config: Config) {
    const obligation = await returns.get(agentId);
    if (!obligation?.cpaResend || !await mayHandleResend(obligation, config)) return;
    const cleared = await returns.update(obligation.obligationId, (o) => o.cpaResend ? { ...o, cpaResend: false, updatedAt: nowIso() } : o);
    if (cleared && !cleared.cpaResend) log(`pm-cpa-resend-done agentId=${agentId} obligationId=${obligation.obligationId} reason=${why}`);
  }

  // A move on CPA evidence needs the run still standing on the profile the agent is on now; a run counted on another
  // model or profile is dropped and moves nothing. The run is read first (or given, as the sweep read it) and the agent
  // after it, and the drop deletes only that run (its `run` identity): a run started since stands. The run, when it holds.
  async function cpaHolds(agentId: string, read?: CpaStreak, count = CPA_STREAK): Promise<CpaStreak | null> {
    const streak = read ?? (await returns.read()).cpaStreaks?.[agentId];
    if (!streak || streak.count < count) return null;
    const agent = await fetchAgent(await deps.acquire(), agentId);
    const live = agent ? profileOf(agent) : null;
    if (!live) return null;
    if (streak.profile && sameProfile(live, streak.profile)) return streak;
    if (await returns.clearCpa(agentId, streak.run ?? null)) log(`pm-cpa-count-dropped agentId=${agentId} reason=profile-changed counted=${streak.profile ? show(streak.profile) : JSON.stringify(streak.model)} live=${show(live)}`);
    return null;
  }

  async function firstDelay(agentId: string, endedAt: string, config: Config): Promise<boolean> {
    const active = await records.activeForAgent(agentId);
    if (!active || (active.state !== "parked" && active.state !== "detected")) return false;
    const due = Date.parse(endedAt) + transientDelaySeconds(config, 0) * 1000;
    if (Date.parse(active.notBefore) <= due) return false;
    const next = await records.update(active.recordId, (value) => (value.state === "parked" || value.state === "detected") && Date.parse(value.notBefore) > due
      ? { ...value, notBefore: new Date(due).toISOString(), updatedAt: nowIso() } : value);
    return !!next && Date.parse(next.notBefore) <= due;
  }

  // A live Pi PM's Claude turn refused by CPA's 503 is counted in a run; a completed turn or a failure of any other kind
  // ends the run. Any other agent is only read, never counted. The same turn counts once however often it is noted.
  async function noteCpa(agentId: string, outcome: Parameters<typeof turnSwapEvidence>[0], endedAt: string, turnId: string | null) {
    if (cpaUnavailable(outcome)) {
      const message = outcome.error!.message!;
      const agent = await deps.acquire().then((api) => fetchAgent(api, agentId)).catch(() => null);
      const live = agent ? profileOf(agent) : null;
      const ran = turnModel(message);
      // Counted on the live profile, only when the refused turn ran on the model the agent is on now.
      if (agent && live && !fallbackIneligible(agent) && (!ran || sameModel(ran, live.model))) return { count: await returns.addCpa(agentId, live, endedAt, turnId), message };
      if (live && ran && !sameModel(ran, live.model)) await returns.clearCpa(agentId);
    } else if (outcome.kind === "completed" || outcome.kind === "failed") await returns.clearCpa(agentId);
    return null;
  }

  async function cancel(obligationId: string) {
    const removed = await returns.remove(obligationId);
    if (removed) log(`pm-return-cancelled agentId=${removed.agentId} obligationId=${obligationId} by=owner-setting profile=${show(removed.original)}`);
  }

  // The write gate, ahead of every settings change, repair or completion. A cancel is carried out here, so no trigger
  // can act on a cancelled obligation before the sweep reads the cancel list. An archived agent is left
  // exactly as it is: an unapplied swap intent is dropped, a landed one becomes a plain return that waits, and nothing
  // holds its resume sends.
  async function gate(obligation: ReturnObligation, agent: AgentSnapshot, config: Config): Promise<boolean> {
    const blocked = writeBlocked(obligation, agent, config);
    if (!blocked) return true;
    if (blocked === "cancelled") { await cancel(obligation.obligationId); return false; }
    // A closed runtime can reopen. Keep the intent and any due return intact until then, unlike an archive.
    if (blocked === "closed") {
      once(agent.id, `pm-return-waiting agentId=${agent.id} obligationId=${obligation.obligationId} reason=closed`);
      return false;
    }
    const onStage = stageOf(obligation, profileOf(agent));
    if (obligation.phase === "switching" && agent.model !== obligation.fallback.model && onStage) await stayOnStage(obligation, onStage, blocked);
    else if (obligation.phase === "switching" && agent.model !== obligation.fallback.model) {
      await returns.remove(obligation.obligationId);
      log(`pm-swap-dropped agentId=${agent.id} obligationId=${obligation.obligationId} reason=${blocked} profile=${show(profileOf(agent) ?? obligation.original)}`);
      return false;
    }
    if (obligation.phase === "switching" || obligation.restoreDueAt !== null) {
      await returns.update(obligation.obligationId, (o) => ({ ...o, phase: "fallback", fallbackSince: o.fallbackSince ?? nowIso(), restoreDueAt: null, ...landedStep(o, o.stage === "first" && agent.model === o.fallback.model), updatedAt: nowIso() }));
    }
    once(agent.id, `pm-return-waiting agentId=${agent.id} obligationId=${obligation.obligationId} reason=${blocked}`);
    return false;
  }

  // A decision that awaited quota, persistence or another read may not mutate a stale debt snapshot.
  async function currentForDebt(api: FallbackApi, obligation: ReturnObligation, before: AgentSnapshot, config: Config) {
    const expected = profileOf(before);
    const fresh = await fetchAgent(api, before.id);
    if (!fresh || !await gate(obligation, fresh, config) || !sameSession(fresh, before) || !expected || !matchesProfile(fresh, expected) ||
        !sameRoute(before, fresh)) return false;
    return true;
  }

  // In `fallback`, the live profile. An explicit model change (owner or another agent) ends the return: nothing is
  // written over it, and null is returned, as for an unknown profile. A PM already back on its original profile settles
  // as a restore.
  async function liveOrDropped(obligation: ReturnObligation, agent: AgentSnapshot): Promise<Profile | null> {
    const live = profileOf(agent);
    if (!live) { once(agent.id, `pm-return-waiting agentId=${agent.id} obligationId=${obligation.obligationId} reason=profile-unknown`); return null; }
    if (!profileChanged(obligation, live)) return live;
    if (!await returns.remove(obligation.obligationId)) return null;
    dropped.set(agent.id, live);
    log(`pm-return-dropped agentId=${agent.id} obligationId=${obligation.obligationId}${paced(obligation)} reason=profile-changed live=${show(live)} original=${show(obligation.original)}`);
    return null;
  }

  // No createdAt fallback: an intent is not proof that a fallback landed.
  const mature = (o: ReturnObligation, at = Date.now()) => !!o.fallbackSince && Date.parse(o.fallbackSince) + PACE_FLAP_MS <= at;
  const atBoundary = (agent: AgentSnapshot) => !agent.activeTurn && (agent.status === "idle" || agent.status === "error");

  // Only obligations created after this change can skip the cutover check. A missing
  // pin, inaccessible identity or malformed enrollment must not release an old debt.
  async function returnGate(api: FallbackApi, o: ReturnObligation, config: Config, agent: AgentSnapshot): Promise<Grant | null | undefined> {
    if (o.postCutover && !o.pace) return undefined;
    const serverId = (await api.hosts?.list().catch(() => null))?.self.serverId;
    const pin = config.enrollmentSha256;
    if (!serverId || !pin) return null;
    const enrolled = enrolledReturn(serverId, o.obligationId, pin);
    if (enrolled === null) return null;
    if (!o.pace && !enrolled) return undefined;
    if (!atBoundary(agent) || o.pace && paceIneligible(agent, config, o.original.model)) return null;
    const pass = publishedReturnPass(serverId, o.obligationId, pin);
    if (!pass || !mature(o, Date.parse(pass))) return null;
    if (o.pace && (o.stages || !config.quotaAware || agentPool("pi", o.original.model) !== "claude" ||
        await backStopped(o.original) || poolOut(await deps.quota("claude", config, { fresh: true })))) return null;
    return { serverId, pass, pin };
  }

  // A persisted swap intent is re-decided before it is applied (after a crash or restart the agent, its labels or the
  // quota may have changed): the agent must still be an eligible PM on its original model, and a fresh reading must
  // still confirm the original pool out, or the intent is dropped. Once the fallback model is in place the swap has
  // happened: for a PM it is finished as a swap (any partial setting repaired, the stored record confirmed, the resume
  // record rebound) whatever quota reads now; an agent that is no longer an eligible PM is not repaired, it only keeps
  // the return.
  async function recheckSwap(api: FallbackApi, obligation: ReturnObligation, agent: AgentSnapshot, config: Config, routedFor?: AgentSnapshot): Promise<ReturnObligation | null> {
    if (agent.model === obligation.fallback.model) {
      const ineligible = fallbackIneligible(agent, obligation.original.model, obligation.weekly);
      if (!ineligible) return obligation;
      if (!await currentForDebt(api, obligation, agent, config)) return null;
      log(`pm-swap-not-completed agentId=${agent.id} obligationId=${obligation.obligationId} reason=${ineligible} return=kept`);
      return returns.update(obligation.obligationId, (o) => ({ ...o, phase: "fallback", fallbackSince: o.fallbackSince ?? nowIso(), ...landedStep(o, o.stage === "first"), updatedAt: nowIso() }));
    }
    const fresh = async () => [await deps.quota(agentPool("pi", obligation.original.model) ?? "claude", config, { fresh: true }), await deps.quota(agentPool("pi", obligation.fallback.model) ?? "codex", config, { fresh: true })] as const;
    // A move between the chain's stages: back toward the original it needs no re-check; onward it is re-decided like a
    // swap, and if it may not go ahead the PM stays on the stage it is on.
    const onStage = stageOf(obligation, profileOf(agent));
    if (onStage) {
      if (onStage === "last" && obligation.stage === "first") {
        if (!await backStopped(obligation.fallback)) return obligation;
        if (await currentForDebt(api, obligation, agent, config)) await stayOnStage(obligation, onStage, "target-weekly-stop");
        return null;
      }
      let reason = fallbackIneligible(agent, obligation.original.model) ?? (config.pmFallback ? null : "pmFallback-off");
      if (!reason && await awayStopped(obligation.fallback)) reason = "target-weekly-stop";
      // A move made by CPA's 503 evidence is not re-read against pq.
      if (!reason && !obligation.cpa503) {
        const decision = swapDecision(...await fresh());
        if (!decision.swap) reason = decision.reason;
      }
      if (!reason) return obligation;
      if (await currentForDebt(api, obligation, agent, config)) await stayOnStage(obligation, onStage, reason);
      return null;
    }
    let reason = agent.model !== obligation.original.model ? "model-changed" : fallbackIneligible(agent, obligation.original.model, obligation.weekly);
    if (!reason && !config.pmFallback) reason = "pmFallback-off";
    // A fresh refusal wins over the bundle. A later pass can retire an unapplied intent at reset.
    if (!reason && !routedFor && obligation.weekly && matchesProfile(agent, obligation.original) && await stopOf(obligation.original) === "clear") reason = "weekly-stop-clear";
    // A chain's first stage was chosen by a refusal of the original model that cannot be read again; the last stage,
    // skipped to, by every Claude account out, which can.
    if (!reason && obligation.stage === "last") {
      const decision = chainDecision(...await fresh());
      // No longer every Claude account out: the refusal of the original still stands, so the swap goes to the first
      // stage instead of being dropped.
      // The first stage's provider must be proven clear of a weekly stop too, or the intent is dropped.
      if (decision.stage === "first") {
        if (await awayStopped(obligation.stages!.first)) reason = "target-weekly-stop";
        else {
          if (!await currentForDebt(api, obligation, agent, config)) return null;
          const restaged = await returns.update(obligation.obligationId, (o) => o.phase === "switching" && o.stage === "last"
            ? { ...o, stage: "first", fallback: o.stages!.first, updatedAt: nowIso() } : o);
          if (restaged?.stage === "first") log(`pm-swap-restaged agentId=${agent.id} obligationId=${obligation.obligationId} stage=first reason=claude-pool-not-exhausted profile=${show(restaged.fallback)}`);
          return restaged;
        }
      } else if (decision.stage !== "last") reason = decision.reason;
    } else if (!reason && !obligation.stages && !obligation.cpa503 && !obligation.weekly) {
      const decision = swapDecision(...await fresh());
      if (!decision.swap) reason = decision.reason;
    }
    // A restart or a relabel invalidates the class used to select an unapplied intent.
    if (!reason && !obligation.stages && (!routedFor || !sameRoute(routedFor, agent))) {
      const profile = await deps.route(agent);
      if (typeof profile === "string") reason = profile;
      else if (!sameProfile(profile, obligation.fallback)) reason = "route-changed";
      else if (obligation.cpa503 && agentPool("pi", profile.model) === agentPool("pi", obligation.original.model)) reason = "route-same-provider";
    }
    if (!reason && await awayStopped(obligation.fallback)) reason = "target-weekly-stop";
    if (!reason) return obligation;
    if (!await currentForDebt(api, obligation, agent, config)) return null;
    await returns.remove(obligation.obligationId);
    log(`pm-swap-dropped agentId=${agent.id} obligationId=${obligation.obligationId} reason=${JSON.stringify(reason)} profile=${show(profileOf(agent) ?? obligation.original)}`);
    return null;
  }


  // A main PM left by the plugin on a partial or unpersisted move (recheckSwap marked it mainPmPartial): its return to
  // the exact original is due now, whatever the Claude proof. A settled return of a main PM keeps its usual conditions.
  const mainPartial = (obligation: ReturnObligation, agent: AgentSnapshot) => isMainPm(agent) && obligation.mainPmPartial === true;

  // A restore interrupted after the model write is our own readback, not an owner change or an unapplied swap.
  async function rememberRestoreReadback(obligation: ReturnObligation, agent: AgentSnapshot) {
    const left = profileOf(agent);
    if (left?.model === obligation.original.model && (profileChanged(obligation, left) || obligation.phase === "switching") &&
        !sameProfile(obligation.restoreReadback ?? null, left)) {
      await returns.update(obligation.obligationId, (o) => ({ ...o, restoreReadback: left, updatedAt: nowIso() }));
    }
  }

  // Recheck lifecycle, session, target and lease immediately before each write.
  // Paseo cannot condition a write on labels or status remaining unchanged in flight.
  type Grant = { serverId: string; pass: string; pin: string };
  async function writable(api: FallbackApi, obligation: ReturnObligation, goal: "swap" | "restore", config: Config, before?: AgentSnapshot, grant?: Grant): Promise<boolean> {
    const stopped = goal === "restore" && await backStoppedForMain(obligation.original);
    const fresh = await fetchAgent(api, obligation.agentId).catch(() => null);
    const returning = goal === "restore" || obligation.stepBackPending;
    if (returning && !mature(obligation) && !(fresh && !grant && mainPartial(obligation, fresh))) return false;
    const was = before ? profileOf(before) : null;
    const reason = !fresh ? "agent-unreadable" : writeBlocked(obligation, fresh, config)
      ?? (before && !sameSession(fresh, before) ? "session-moved"
        : was && !matchesProfile(fresh, was) ? "profile-moved"
        : grant && (!atBoundary(fresh) || obligation.pace && paceIneligible(fresh, config, obligation.original.model) ||
            enrolledReturn(grant.serverId, obligation.obligationId, grant.pin) !== !obligation.pace ||
            publishedReturnPass(grant.serverId, obligation.obligationId, grant.pin) !== grant.pass) ? "grant-not-current"
        : before && !sameRoute(before, fresh) ? "role-changed"
        : stopped && isMainPm(fresh) ? "target-weekly-stop" : null);
    if (goal === "restore" && !before && fresh && (reason === "closed" || reason === "target-weekly-stop")) {
      await rememberRestoreReadback(obligation, fresh);
    }
    if (reason) once(obligation.agentId, `pm-${goal}-deferred agentId=${obligation.agentId} obligationId=${obligation.obligationId} reason=${reason} retry=next-trigger`);
    return !reason;
  }

  // One pass for one obligation: refresh whether the return is due, then move the agent to the profile it owes.
  // Fleet returns require a turn boundary; normal quota handling keeps its existing timing.
  async function reconcileLocked(agentId: string, config: Config, routedFor?: AgentSnapshot) {
    let obligation: ReturnObligation | null = await returns.get(agentId);
    if (!obligation) return;
    const api = await deps.acquire();
    const agent = await fetchAgent(api, agentId);
    if (!agent) return once(agentId, `pm-return-waiting agentId=${agentId} obligationId=${obligation.obligationId} reason=agent-missing`);
    // Never resume a retired swap intent or infer a landing from a partial/ambiguous profile.
    if (obligation.pace && obligation.phase === "switching") {
      if (matchesProfile(agent, obligation.fallback) && await persisted(agentId, obligation.fallback)) await settle(obligation, agent, "swap", api, config);
      return;
    }
    if (!await gate(obligation, agent, config)) return;
    if (obligation.stepBackPending && !mature(obligation)) return;
    const gateResult = await returnGate(api, obligation, config, agent);
    const grant = gateResult ?? undefined;
    if (obligation.stepBackPending && gateResult !== undefined) return;
    const recovering = obligation.phase === "switching" && obligation.restoreReadback != null;
    // A step back not landed yet leaves the PM on the last stage: a success of the original seen since that stage began
    // still returns it. The step back is dropped and the restore is due; the PM goes to the original, not the first stage.
    if (!recovering && obligation.phase === "switching" && obligation.stepBackPending) {
      const seen = claudeSuccess.get(obligation.original.model);
      if (seen && seen.at > fallbackSinceMs(obligation)) {
        const on = stageOf(obligation, profileOf(agent)) ?? "last", at = nowIso();
        const back = await returns.update(obligation.obligationId, (o) => o.phase === "switching" && o.stepBackPending
          ? { ...o, phase: "fallback", stage: on, fallback: o.stages![on], stepBackPending: false, restoreDueAt: at, updatedAt: at } : o);
        if (!back) return;
        if (back.phase === "fallback" && back.restoreDueAt === at) {
          log(`pm-stage-dropped agentId=${agentId} obligationId=${obligation.obligationId} reason=original-success stays=${on} profile=${show(back.fallback)}`);
          log(`pm-restore-due agentId=${agentId} obligationId=${obligation.obligationId} reason=claude-success agent=${seen.agentId.slice(0, 8)} model=${obligation.original.model} at=${new Date(seen.at).toISOString()}`);
        }
        obligation = back;
      }
    }
    if (!recovering && obligation.phase === "switching") {
      obligation = await recheckSwap(api, obligation, agent, config, routedFor);
      if (!obligation) return;
    }
    let goal: "swap" | "restore" | null = !recovering && obligation.phase === "switching" ? "swap" : null;
    if ((recovering || obligation.phase === "fallback") && obligation.pace) {
      const live = await liveOrDropped(obligation, agent);
      if (!live || !mature(obligation)) return;
      const due = !!grant;
      if (due !== (obligation.restoreDueAt !== null)) {
        if (!await currentForDebt(api, obligation, agent, config)) return;
        const at = nowIso();
        obligation = await returns.update(obligation.obligationId, (o) => ({ ...o, restoreDueAt: due ? at : null, updatedAt: at }));
        if (!obligation) return;
        log(`pm-restore-${due ? "due" : "deferred"} agentId=${agentId} obligationId=${obligation.obligationId} trigger=pace reason=${due ? "fleet-grant" : "pace-unproven"}`);
      }
      if (due) goal = "restore";
    } else if (recovering || obligation.phase === "fallback") {
      const live = await liveOrDropped(obligation, agent);
      if (!live) return;
      // Put on the chain's other stage by hand: that stage is the one the return now waits on.
      const onStage = stageOf(obligation, live);
      if (onStage && onStage !== obligation.stage) {
        obligation = await returns.update(obligation.obligationId, (o) => ({ ...o, stage: onStage, fallback: o.stages![onStage], fallbackSince: nowIso(), restoreDueAt: null, updatedAt: nowIso() }));
        if (!obligation) return;
        log(`pm-stage-adopted agentId=${agentId} obligationId=${obligation.obligationId} stage=${onStage} profile=${show(live)}`);
      }
      const pool = agentPool("pi", obligation.original.model) ?? "claude";
      // A chained original (Fable) needs its own model-scoped window proven too; any other original, both account windows.
      const window = obligation.stages ? scopedWindow(obligation.original.model) : null;
      // pq that showed the window left while the provider refused it proves nothing for this obligation.
      // It may still probe the original on pq proof once per PQ_PROBE_INTERVAL_MS; a restore already due by a probe
      // stays due until it lands.
      // An obligation made by CPA's 503 evidence distrusts pq the same way, on any original, and for a step back too.
      const distrusted = obligation.cpa503 === true || !!window && obligation.pqFableDistrusted === true;
      const probeOpensAt = pqProbeOpensAt(obligation);
      const probing = distrusted && (Date.now() >= probeOpensAt || obligation.restoreDueAt !== null && obligation.pqProbeAt === obligation.restoreDueAt);
      const proven = (quota: PoolQuota) => (!distrusted || probing) && (window ? scopedCapacity(quota, window) : restoreDue(quota));
      const stepping = !!obligation.stages && obligation.stage === "last";
      const stepOnPq = (quota: PoolQuota) => (!obligation!.cpa503 || probing) && hasCapacity(quota);
      // Due, which holds resume sends, follows the latest reading. Applying the restore needs capacity proven by a
      // reading taken now, or a Claude subscription turn of the original model this daemon saw succeed since the stage
      // began.
      let reading = await deps.quota(pool, config);
      if (proven(reading) || stepping && stepOnPq(reading)) reading = await deps.quota(pool, config, { fresh: true });
      const successOf = (model: string) => {
        const seen = claudeSuccess.get(model);
        return seen && seen.at > fallbackSinceMs(obligation!) ? seen : null;
      };
      const successText = (seen: { agentId: string; at: number }, model: string) => `claude-success agent=${seen.agentId.slice(0, 8)} model=${model} at=${new Date(seen.at).toISOString()}`;
      const success = successOf(obligation.original.model);
      // A weekly-stop move returns once the original's provider stop reads clear, and on nothing else.
      const reason = obligation.weekly ? (await stopOf(obligation.original) === "clear" ? "weekly-stop-clear" : null)
        : success && (distrusted || !proven(reading)) ? successText(success, obligation.original.model)
        : proven(reading) ? `${distrusted ? window ? "pq-fable-probe" : "pq-probe" : "pq-capacity"} quota=${quotaText(reading)}` : null;
      // Back on the original by hand: settled as a restore, which also writes the original's tier label.
      // A main PM left on a partial move of the plugin's own goes back to its exact original at once.
      const partial = mainPartial(obligation, agent);
      // Proof for the original does not return it while its provider's published weekly stop is blocked.
      const home = onOriginal(obligation, live) || partial;
      const main = isMainPm(agent);
      const proofDue = reason !== null && mature(obligation) && gateResult !== null;
      const originalStopped = (proofDue || main && home) && await (main ? backStoppedForMain : backStopped)(obligation.original);
      const due = !originalStopped && (proofDue || home && gateResult === undefined && (partial || mature(obligation)));
      // On the chain's last stage without proof for the original: proof for the first stage's model (the account windows
      // by pq, or a success of that model) steps the PM back to the first stage, from where the original's proof
      // finishes the return.
      // A return waiting on the original's weekly stop does not step back either.
      if (!due && stepping && gateResult === undefined && mature(obligation) && !originalStopped) {
        const first = obligation.stages!.first;
        const firstSuccess = successOf(first.model);
        const step = stepOnPq(reading) ? `pq-capacity quota=${quotaText(reading)}` : firstSuccess ? successText(firstSuccess, first.model) : null;
        // A CPA chain steps back at most once per PQ_PROBE_INTERVAL_MS, whatever the proof: a later step back waits for
        // that window, so the PM cannot bounce between the stages. Proof for the original returns it at once (above).
        const stepOpensAt = obligation.cpa503 && obligation.steppedBackAt ? Date.parse(obligation.steppedBackAt) + PQ_PROBE_INTERVAL_MS : 0;
        if (step && await backStopped(first)) once(agentId, `pm-stage-waiting agentId=${agentId} obligationId=${obligation.obligationId} ${await stopText(first)}`);
        else if (step && Date.now() < stepOpensAt) once(agentId, `pm-stage-waiting agentId=${agentId} obligationId=${obligation.obligationId} reason=stepped-back-within-interval next-step=${new Date(stepOpensAt).toISOString()}`);
        else if (step) {
          if (!await currentForDebt(api, obligation, agent, config) || !await startStage(obligation, "first", `reason=${step}`)) return;
          return reconcileLocked(agentId, config);
        }
      }
      if (due !== (obligation.restoreDueAt !== null)) {
        if (!await currentForDebt(api, obligation, agent, config)) return;
        const at = nowIso(), probe = due && /^pq-(?:fable-)?probe\b/.test(reason ?? "");
        obligation = await returns.update(obligation.obligationId, (o) => ({ ...o, restoreDueAt: due ? at : null, ...(probe ? { pqProbeAt: at } : {}), updatedAt: at }));
        if (!obligation) return;
        log(`pm-restore-${due ? "due" : "deferred"} agentId=${agentId} obligationId=${obligation.obligationId} ${due ? `reason=${reason ?? (partial && !onOriginal(obligation, live) ? "main-pm-partial" : "already-on-original")}` : `quota=${quotaText(reading)}`}`);
      }
      if (due) goal = "restore";
      else if (originalStopped) once(agentId, `pm-return-waiting agentId=${agentId} obligationId=${obligation.obligationId} ${await stopText(obligation.original)}${obligation.stage ? ` stage=${obligation.stage}` : ""}`);
      else once(agentId, `pm-return-waiting agentId=${agentId} obligationId=${obligation.obligationId} reason=${obligation.weekly ? "weekly-stop-not-clear" : distrusted && (window ? scopedCapacity(reading, window) : hasCapacity(reading)) ? `pq-${window ? "fable-" : ""}contradicted next-probe=${new Date(probeOpensAt).toISOString()}` : "no-claude-proof"}${obligation.stage ? ` stage=${obligation.stage}` : ""} pq=${quotaText(reading)}`);
    }
    if (!goal) return;
    const target = goal === "swap" ? obligation.fallback : obligation.original;
    // Already in place in memory: settle once the stored record holds it too, else write it again so it is persisted.
    if (matchesProfile(agent, target) && await persisted(agentId, target)) return settle(obligation, agent, goal, api, config, !!grant);
    if (!config.armed) return once(agentId, `pm-would-${goal} agentId=${agentId} obligationId=${obligation.obligationId} profile=${show(target)}`);
    if (!api.agentSettings) return once(agentId, `pm-${goal}-unsupported agentId=${agentId} reason=no-agent-settings-port`);
    if (grant && obligation.lastAttemptAt && Date.parse(obligation.lastAttemptAt) >= Date.parse(grant.pass)) return;
    if (!await writable(api, obligation, goal, config, agent, grant)) return;
    const attempt = await returns.update(obligation.obligationId, (o) => ({ ...o, attempts: o.attempts + 1, lastAttemptAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
    if (!attempt) return;
    // The decision above awaited pq and the stores: the agent is read again right before the write.
    if (!await writable(api, obligation, goal, config, agent, grant)) return;
    log(`pm-${goal}-apply agentId=${agentId} obligationId=${obligation.obligationId}${paced(obligation)} attempt=${attempt.attempts} status=${agent.status} profile=${show(target)}`);
    try {
      // Model and thinking travel in one request. The Fast label, the only label this feature writes, is always
      // written too, so the stored record is rewritten even when memory already held it.
      await api.agentSettings.apply(agentId, { modelId: target.model, thinkingOptionId: target.thinkingOptionId });
      // And again before the tier label. The model is written by now, so a stop here keeps the obligation: the next
      // trigger finds the partial move.
      if (!await writable(api, obligation, goal, config, undefined, grant)) return;
      await api.agentSettings.setLabels(agentId, { [SERVICE_TIER_LABEL]: target.serviceTier ?? "" });
    } catch (error) {
      // What a failed restore left in place is ours, not an owner change: kept so the next trigger retries over it.
      const fresh = await fetchAgent(api, agentId).catch(() => null);
      if (!fresh || !sameSession(fresh, agent)) return;
      const blocked = writeBlocked(obligation, fresh, config);
      if (blocked === "closed" && goal === "restore") await rememberRestoreReadback(obligation, fresh);
      if (blocked) return;
      const left = goal === "restore" ? profileOf(fresh) : null;
      await returns.update(obligation.obligationId, (o) => ({ ...o, ...(left ? { restoreReadback: left } : {}), lastError: errorText(error), updatedAt: new Date().toISOString() }));
      log(`pm-${goal}-failed agentId=${agentId} obligationId=${obligation.obligationId}${paced(obligation)} reason=${JSON.stringify(errorText(error))} retry=next-trigger`);
      return;
    }
    const after = await fetchAgent(api, agentId);
    if (after?.status === "closed") {
      if (goal === "restore" && writeBlocked(obligation, after, config) === "closed") await rememberRestoreReadback(obligation, after);
      // Even a fully persisted profile must not rebind records or advance the obligation while closed.
      await gate(obligation, after, config);
      return;
    }
    const inMemory = !!after && matchesProfile(after, target);
    if (inMemory && await persisted(agentId, target)) return settle(attempt, after!, goal, api, config, !!grant);
    const seen = inMemory ? { stored: await deps.stored(agentId) } : { live: after ? profileOf(after) : null };
    const kind = inMemory ? "unpersisted" : "mismatch";
    const readback = goal === "restore" && after ? profileOf(after) : null;
    if (!after || !await currentForDebt(api, obligation, after, config)) return;
    await returns.update(obligation.obligationId, (o) => ({ ...o, ...(readback ? { restoreReadback: readback } : {}), lastError: `readback-${kind} ${JSON.stringify(seen)}`, updatedAt: new Date().toISOString() }));
    log(`pm-${goal}-${kind} agentId=${agentId} obligationId=${obligation.obligationId}${paced(obligation)} readback=${JSON.stringify(seen)} retry=next-trigger`);
  }

  // A live Pi PM on Claude whose pool pq confirms out moves to the fallback profile. The obligation, with the exact
  // original profile, is stored before any setting changes.
  // A PM on the first stage of its chain whose turn there is refused for quota moves on to the last stage, by the same
  // rule as a swap (swapDecision). Its original stays the profile it returns to. Anything else is a plain pass.
  async function stepLocked(agentId: string, config: Config, why: string, evidence: SwapEvidence) {
    const obligation = await returns.get(agentId);
    if (!obligation) return;
    const first = obligation.stages?.first;
    // The refusal must be the first stage's own: an error naming another model (a turn still on the original) is not.
    if (!first || obligation.phase !== "fallback" || obligation.stage !== "first" || !isSwapEvidence(evidence) ||
      (evidence.named && !sameModel(evidence.named, first.model))) return reconcileLocked(agentId, config);
    const api = await deps.acquire();
    const agent = await fetchAgent(api, agentId);
    if (!agent || stageOf(obligation, profileOf(agent)) !== "first" || writeBlocked(obligation, agent, config)) return reconcileLocked(agentId, config);
    if (!config.pmFallback) {
      once(agentId, `pm-stage-held agentId=${agentId} reason=pmFallback-off trigger=${why}`);
      return reconcileLocked(agentId, config);
    }
    // CPA's 503 twice in a row on the first stage: on to the last without asking pq.
    const held = evidence.cpa ? await cpaHolds(agentId) : null;
    if (evidence.cpa && !held) return reconcileLocked(agentId, config);
    const lastStopped = async () => {
      if (!await awayStopped(obligation.stages!.last)) return false;
      once(agentId, `pm-stage-held agentId=${agentId} ${await stopText(obligation.stages!.last)} trigger=${why}`);
      return true;
    };
    if (held && await lastStopped()) { /* stays on the first stage */ }
    else if (held && await currentForDebt(api, obligation, agent, config)) await startStage(obligation, "last", `trigger=${why} evidence=cpa-503`, held);
    if (held) return reconcileLocked(agentId, config);
    const claude = await deps.quota("claude", config);
    const decision = swapDecision(claude, await deps.quota(agentPool("pi", obligation.stages!.last.model) ?? "codex", config));
    if (!decision.swap) {
      once(agentId, `pm-stage-held agentId=${agentId} reason=${JSON.stringify(decision.reason)} trigger=${why}`);
      return reconcileLocked(agentId, config);
    }
    if (await lastStopped()) return reconcileLocked(agentId, config);
    if (await currentForDebt(api, obligation, agent, config)) await startStage(obligation, "last", `trigger=${why}`);
    await reconcileLocked(agentId, config);
  }

  const sameRoute = (a: AgentSnapshot, b: AgentSnapshot) => JSON.stringify(routeArgs(a)) === JSON.stringify(routeArgs(b));

  async function swapLocked(agentId: string, config: Config, why: string, evidence: SwapEvidence, error = "") {
    if (await returns.get(agentId)) return stepLocked(agentId, config, why, evidence);
    if (!config.pmFallback) return;
    const api = await deps.acquire();
    const agent = await fetchAgent(api, agentId);
    if (!agent) return;
    const wasDropped = dropped.get(agentId);
    if (wasDropped && sameProfile(profileOf(agent), wasDropped)) return once(agentId, `pm-fallback-skipped agentId=${agentId} reason=return-dropped profile=${show(wasDropped)}`);
    dropped.delete(agentId);
    const live = profileOf(agent);
    if (!live || agent.status === "closed" || fallbackIneligible(agent, live.model, true)) return;
    const pool = agentPool("pi", live.model);
    const weekly = !!pool && (weeklyStopPool(error) === pool || await deps.weeklyStop(pool) === "blocked");
    if (!weekly && (!isSwapEvidence(evidence) || fallbackIneligible(agent))) return;
    const held = !weekly && evidence.cpa ? await cpaHolds(agentId) : null;
    if (!weekly && evidence.cpa && !held) return;
    const claude = !weekly && !held ? await deps.quota("claude", config) : null;
    if (claude && !poolOut(claude, true)) return once(agentId, `pm-fallback-held agentId=${agentId} reason=${claude.status === "known" ? "claude-pool-has-capacity" : "claude-quota-unknown"} trigger=${why}`);

    const skip = (reason: string) => once(agentId, `pm-fallback-skipped agentId=${agentId} ${reason}`);
    const routed = await deps.route(agent);
    if (typeof routed === "string") return skip(routed);
    const target = await inCatalog(api, routed);
    if (!target) return skip(`route-not-in-catalog profile=${show(routed)}`);
    const targetPool = agentPool("pi", target.model);
    if (sameModel(live.model, target.model) || targetPool === pool) return skip(`route-same-provider profile=${show(target)}`);
    if (claude && targetPool) {
      const decision = swapDecision(claude, await deps.quota(targetPool, config));
      if (!decision.swap) return once(agentId, `pm-fallback-held agentId=${agentId} reason=${JSON.stringify(decision.reason)} trigger=${why}`);
    }
    const original = await inCatalog(api, live);
    if (!original) return skip("original-not-in-catalog");
    if (await awayStopped(target)) return skip(`trigger=${why} ${await stopText(target)} profile=${show(target)}`);
    const fresh = await fetchAgent(api, agentId);
    if (!fresh || fresh.status === "closed" || fallbackIneligible(fresh, live.model, weekly) || !sameSession(fresh, agent) || !matchesProfile(fresh, live) || !sameRoute(agent, fresh)) return;
    const stored = await returns.add({ ...newObligation(agentId, original, target, "auto", "switching", Date.now(), null, !!held), weekly });
    if (!stored) return reconcileLocked(agentId, config);
    if (held) await returns.clearCpa(agentId, held.run ?? null);
    const note = weekly ? ` weekly-stop=${pool}` : held ? " evidence=cpa-503" : "";
    log(`pm-swap-start agentId=${agentId} obligationId=${stored.obligationId} trigger=${why}${note} original=${show(original)} fallback=${show(target)}`);
    await reconcileLocked(agentId, config, fresh);
  }

  // Owner settings: enroll a PM that is already on another profile, or cancel one obligation by its id.
  async function ingest(config: Config) {
    for (const obligationId of config.pmFallbackCancel) await cancel(obligationId);
    if (!config.pmFallbackEnroll.length) return;
    const consumed = new Set((await returns.read()).consumed);
    for (const entry of config.pmFallbackEnroll) {
      const key = enrollmentKey(entry);
      if (consumed.has(key)) continue;
      const reject = async (reason: string) => { await returns.consume(key); log(`pm-enroll-rejected agentId=${entry.agentId} key=${key} reason=${reason}`); };
      if (await returns.get(entry.agentId)) { await reject("obligation-exists"); continue; }
      const api = await deps.acquire();
      const agent = await fetchAgent(api, entry.agentId);
      if (!agent || agent.archivedAt) { await reject(agent ? "archived" : "agent-missing"); continue; }
      if (agent.status === "closed") continue;
      if (agent.provider !== "pi") { await reject("not-pi"); continue; }
      if (!agent.persistence?.sessionId) { await reject("no-session"); continue; }
      if (agentPool("pi", entry.model) !== "claude") { await reject("original-not-claude"); continue; }
      // An unset thinking option is stored as the catalog default, so the restore can be verified exactly.
      const original = await inCatalog(api, { model: entry.model, thinkingOptionId: entry.thinkingOptionId, serviceTier: entry.serviceTier });
      if (!original) { await reject("original-not-in-catalog"); continue; }
      if (matchesProfile(agent, original)) { await reject("already-on-original"); continue; }
      const current = profileOf(agent);
      if (!current) { await reject("current-profile-unknown"); continue; }
      const fresh = await fetchAgent(api, entry.agentId);
      if (!fresh || fresh.archivedAt || fresh.status === "closed" || !fresh.persistence?.sessionId ||
          !sameSession(fresh, agent) || !matchesProfile(fresh, current)) continue;
      const stored = await returns.add(newObligation(entry.agentId, original, current, "enrolled", "fallback"), key);
      if (stored) log(`pm-enrolled agentId=${entry.agentId} obligationId=${stored.obligationId} original=${show(original)} current=${show(current)}`);
    }
  }

  return {
    isBusy: (agentId: string) => busy.has(agentId),

    /** A record the engine just parked again, which carries a CPA move's marked resend: that resend, due now. */
    freeResendDue: (record: ResumeRecord, config: Config) => dueFreeResend(record.agentId, config).then((next) => next ?? record),

    /** Counts a turn's CPA 503 before its record is handled, so the record's first send already sees the run. */
    async noteTurn(agentId: string, outcome: Parameters<typeof turnSwapEvidence>[0], endedAt: string, turnId: string): Promise<void> {
      await noteCpa(agentId, outcome, endedAt, turnId);
    },

    /**
     * Why this send of a PM's record skips the pq hold, or null for today's hold rules: the resend after the first CPA
     * 503 of a run (pmFallback on), and the one resend on the profile a CPA move put in place.
     */
    async sendUnheld(record: ResumeRecord, agent: AgentSnapshot, config: Config): Promise<string | null> {
      if (record.provider !== "pi") return null;
      const obligation = await resendOwed(record.agentId, config);
      // Not while another send of the PM is in flight: it may be the one that takes the resend.
      if (obligation && sameModel(record.model, obligation.fallback.model) && !deps.sending(record.agentId)) {
        // Named before the send is claimed: the receipt resendOwed reads after a restart.
        const id = messageId(record);
        const named = obligation.cpaResendMessageId === id ? obligation
          : await returns.update(obligation.obligationId, (o) => o.cpaResend ? { ...o, cpaResendMessageId: id, updatedAt: nowIso() } : o);
        if (named?.cpaResend && named.cpaResendMessageId === id) return "cpa-503-moved";
      }
      if (!config.pmFallback || fallbackIneligible(agent)) return null;
      const streak = (await returns.read()).cpaStreaks?.[record.agentId];
      return streak?.count === 1 && sameModel(streak.model, record.model) && !!agent.model && sameModel(agent.model, record.model) ? "cpa-503-first" : null;
    },

    /** The owed resend of a CPA move has gone out (sendUnheld said cpa-503-moved): later sends follow the pq hold. */
    async freeResendSent(agentId: string, config: Config): Promise<void> {
      await clearResend(agentId, "sent", config);
    },

    // Read the debt first, then the current daemon identity. The final send check cannot trust a prior label read.
    async inspectResume(api: FallbackApi, record: ResumeRecord) {
      const obligation = await returns.get(record.agentId);
      // Check positive reset evidence both before claiming and immediately before sending.
      const waiting = weeklyRefused(record) && await deps.weeklyStop(agentPool(record.provider, record.model)!) !== "clear";
      const agent = await fetchAgent(api, record.agentId);
      if (waiting) return { agent, held: true };
      const held = !!agent && !!obligation && (agent.status === "closed" || obligation.phase === "switching" || obligation.restoreDueAt !== null);
      if (agent?.provider === "codex" && isMainPm(agent)) return { agent, held: true };
      if (held || !agent || !isMainPm(agent) || agent.archivedAt || !agent.persistence?.sessionId) return { agent, held };
      // Even if settlement just removed the debt, a new published stop still wins over the send claim.
      const live = profileOf(agent);
      if (!live) return { agent, held: true };
      const stopped = await (obligation ? backStoppedForMain : backStopped)(live);
      // The stop read is asynchronous: do not send on the identity sampled before it. This is a fresh read, not a
      // daemon CAS; changes after the read remain outside the plugin's control.
      const fresh = await fetchAgent(api, record.agentId);
      const profile = profileOf(agent);
      const changed = !fresh || !profile || !matchesProfile(fresh, profile) ||
        fresh.model !== agent.model || fresh.runtimeInfo?.model !== agent.runtimeInfo?.model ||
        fresh.provider !== agent.provider || fresh.persistence?.provider !== agent.persistence?.provider ||
        fresh.persistence?.sessionId !== agent.persistence?.sessionId || fresh.persistence?.nativeHandle !== agent.persistence?.nativeHandle ||
        fresh.labels?.role !== agent.labels?.role || fresh.labels?.project !== agent.labels?.project ||
        fresh.status !== agent.status || fresh.archivedAt !== agent.archivedAt;
      return { agent: fresh, held: stopped || changed };
    },

    /** A swap or a due restore is outstanding: the resume engine sends nothing until the profile is in place. */
    async blocksSend(agentId: string): Promise<boolean> {
      const obligation = await returns.get(agentId);
      return !!obligation && (obligation.phase === "switching" || obligation.restoreDueAt !== null);
    },

    /** Returns true when the agent has an obligation afterwards, so the caller sweeps its waiting record. */
    async afterTurnEnded(agentId: string, outcome: Parameters<typeof turnSwapEvidence>[0], config: Config, normalReply = false, endedAt = new Date().toISOString(), turnId: string | null = null): Promise<boolean> {
      let evidence = turnSwapEvidence(outcome);
      let why = "usage-limit-turn";
      // The second CPA 503 in a row of a live Pi PM's Claude turns moves it without asking pq (noteCpa).
      const cpa = await noteCpa(agentId, outcome, endedAt, turnId);
      if (cpa && cpa.count >= CPA_STREAK) { evidence = cpaSwapEvidence(cpa.message); why = "cpa-503-twice"; }
      // The first CPA 503 of a run: the waiting record's resend is due after the first transient delay, not a later
      // backoff step (its send also skips the pq hold, sendUnheld).
      // A CPA move a sweep made while this turn's end was still being handled: its marked resend is due now.
      // A completed turn answered the PM's latest input when no record of the PM waits and the PM is idle now: a CPA move
      // owes no resend after it. A late event for an older turn, while a newer input waits, failed or runs, answered
      // nothing the resend is for.
      if (outcome.kind === "completed" && await answeredLatest(agentId)) await clearResend(agentId, "answered", config);
      const freed = (cpa?.count === 1 && config.pmFallback ? await firstDelay(agentId, endedAt, config) : false) || !!await dueFreeResend(agentId, config);
      // A failed turn on the final fallback of a return CPA's 503 made: no swap and no return come of it; the resume
      // engine handles its record as usual.
      const held = outcome.kind === "failed" ? await returns.get(agentId) : null;
      if (held?.cpa503 && held.phase === "fallback" && (!held.stages || held.stage === "last")) {
        const ran = typeof outcome.error?.message === "string" ? turnModel(outcome.error.message) : null;
        if (!ran || sameModel(ran, held.fallback.model)) log(`pm-fallback-turn-failed agentId=${agentId} obligationId=${held.obligationId} profile=${show(held.fallback)} action=none`);
      }
      // A normal reply on a Claude subscription model, from an agent with no return of its own, while some PM waits on
      // the fallback profile: proof for the return. The agent is read only then.
      if (outcome.kind === "completed" && normalReply && !await returns.get(agentId)) {
        const waiting = (await returns.read()).obligations.some((o) =>
          o.phase === "fallback" || o.stepBackPending || o.restoreReadback);
        const agent = waiting ? await fetchAgent(await deps.acquire(), agentId).catch(() => null) : null;
        const model = agent?.model ?? agent?.runtimeInfo?.model;
        if (agent && model && isSubscriptionClaude(agent.provider, model)) {
          const at = Date.parse(endedAt);
          const previous = claudeSuccess.get(model);
          if (!previous || previous.at < at) claudeSuccess.set(model, { agentId, at });
        }
      }
      if (outcome.kind === "failed" && weeklyStopPool(outcome.error?.message ?? "")) {
        await locked(agentId, () => swapLocked(agentId, config, why, evidence, outcome.error?.message), true);
        return !!await returns.get(agentId);
      }
      if (await returns.get(agentId)) await locked(agentId, () => stepLocked(agentId, config, why, evidence));
      else if (config.pmFallback && (isSwapEvidence(evidence) || outcome.kind === "failed")) {
        await locked(agentId, () => swapLocked(agentId, config, why, evidence, outcome.error?.message ?? ""));
        // Any other failed turn sweeps only when a weekly-stop move left an obligation.
        if (!isSwapEvidence(evidence)) return freed || !!await returns.get(agentId);
      } else return freed;
      return true;
    },

    /** The sweep's backstop: owner settings, every obligation, and PMs whose failed-turn quota record is held on an out pool. */
    async sweep(config: Config) {
      // An enrollment that cannot be checked now (catalog or daemon unavailable) stays unconsumed for the next sweep and
      // never holds up the returns below.
      await ingest(config).catch((error) => deps.failed("pm-enroll-failed", error));
      for (const obligation of (await returns.read()).obligations) {
        const { agentId } = obligation;
        if (deps.weeklyPending(agentId)) continue;
        // A proven idle park may be loaded for a due weekly return. Do this outside the
        // settings lock so a concurrent explicit close still reaches the read watcher.
        if (obligation.weekly && config.armed && mature(obligation) && !busy.has(agentId) && !deps.sending(agentId)) {
          const api = await deps.acquire();
          const agent = await fetchAgent(api, agentId);
          if (agent?.status === "closed" && writeBlocked(obligation, agent, config) === "closed" && matchesProfile(agent, obligation.fallback) && await stopOf(obligation.original) === "clear") {
            await deps.reopenPark(api, agent);
          }
        }
        await locked(agentId, () => reconcileLocked(agentId, config));
      }
      // A run of CPA 503s that reached the count but has not moved its PM yet (a busy agent, a restart).
      // A run whose agent has left the profile it was counted on, even for a round trip, is dropped.
      for (const [agentId, streak] of Object.entries((await returns.read()).cpaStreaks ?? {})) {
        await locked(agentId, async () => {
          if (!await cpaHolds(agentId, streak, 1) || !config.pmFallback || streak.count < CPA_STREAK) return;
          await swapLocked(agentId, config, "cpa-503-held", { ...cpaSwapEvidence(""), named: streak.model });
        });
      }
      if (!config.pmFallback) return;
      for (const record of await records.read()) {
        const evidence = recordSwapEvidence(record);
        if (record.provider !== "pi" || deps.weeklyPending(record.agentId)) continue;
        const weekly = weeklyRefused(record) && (record.state === "detected" || record.state === "parked");
        if (!weekly && (!isSwapEvidence(evidence) || !record.quotaHold)) continue;
        const obligation = await returns.get(record.agentId);
        if (obligation) {
          // A held refusal on the first stage of a chain moves the PM on to the last.
          if (obligation.stages && obligation.phase === "fallback" && obligation.stage === "first" && sameModel(record.model, obligation.stages.first.model)) {
            await locked(record.agentId, () => stepLocked(record.agentId, config, "usage-record-held", evidence));
          }
          continue;
        }
        await locked(record.agentId, async () => {
          if (weekly) {
            if (await deps.weeklyStop(agentPool(record.provider, record.model)!) === "clear") return;
            const live = await fetchAgent(await deps.acquire(), record.agentId);
            if (!live || live.persistence?.sessionId !== record.persistenceSessionId || live.model !== record.model || !atBoundary(live)) return;
          }
          await swapLocked(record.agentId, config, "usage-record-held", evidence, record.failedAssistantText ?? "");
        });
      }
    },
  };
}
