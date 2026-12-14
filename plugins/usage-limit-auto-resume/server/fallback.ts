// PM quota fallback: the return obligation, its decisions, and its own durable store. Kept apart from resume records
// so that superseding, settling or pruning a failed-turn record can never drop the duty to switch a PM back.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { agentPool, poolOut, type PoolQuota } from "./quota.ts";
import { failureSignature, isActive, isQuotaError, namedModel, quotaRefused, type AgentSnapshot, type ResumeRecord } from "./model.ts";
import { StateUnreadableError } from "./store.ts";
import { writeJsonAtomically } from "./vendor/atomic-json.ts";
import { paseoHome } from "./vendor/daemon-target.ts";

/** The Pi Fast setting this feature owns; fleet routing reads it on every turn. Empty and absent both mean inherit. */
export const SERVICE_TIER_LABEL = "opc.service-tier";

export type Profile = { model: string; thinkingOptionId: string | null; serviceTier: string | null };

/**
 * One PM's duty to return. `switching` is the persisted intent to move to the fallback profile, written before the
 * settings change so a crash in between is finished, not forgotten. `fallback` holds until the original pool is shown
 * usable again (`restoreDueAt`): by pq, or by a Claude subscription turn this daemon saw succeed after `fallbackSince`.
 * A verified restore, an explicit owner cancel or an explicit model change of the PM removes the obligation.
 */
export type ReturnObligation = {
  version: 1;
  obligationId: string;
  agentId: string;
  source: "auto" | "enrolled";
  phase: "switching" | "fallback";
  original: Profile;
  fallback: Profile;
  restoreDueAt: string | null;
  /** When the PM was verified on the fallback profile; absent on obligations written before 0.4.2 (createdAt then). */
  fallbackSince?: string | null;
  /** The profile read back after our last restore attempt that did not verify (a clamp, a partial write). */
  restoreReadback?: Profile | null;
  /**
   * Since 0.6.0, a PM whose original model has a `pmFallbackFirst` entry: both profiles of its chain, fixed at the swap,
   * and the one `fallback` is (`stage`). Absent (an obligation written by 0.5.0 or earlier, an Opus PM, an enrollment):
   * a single-stage return to the original.
   */
  stages?: { first: Profile; last: Profile } | null;
  stage?: "first" | "last" | null;
  /**
   * Set when the original was refused while a fresh pq reading showed its model-scoped window (Fable) with quota left:
   * pq and the provider disagree, so pq proof no longer returns this PM; only a same-model success does. Absent: false.
   */
  pqFableDistrusted?: boolean;
  /** When a pq reading last made a distrusted obligation's return due (a probe), or absent. */
  pqProbeAt?: string | null;
  /**
   * Since 0.6.2: made, or moved on to its last stage, by CPA's 503 evidence (cpaUnavailable). pq is distrusted for its
   * return and stage steps back, as with pqFableDistrusted, whatever the original model. Absent: false.
   */
  cpa503?: boolean;
  /**
   * Set by a move on CPA's 503 evidence: one resend of the PM's latest unanswered input on the fallback skips the pq
   * hold and is due at once, whichever record of the PM carries that input. Cleared when that resend has gone out, or
   * when the PM answers on its own. Absent: false.
   */
  cpaResend?: boolean;
  /**
   * The message id of the send that takes the owed resend, written before that send is claimed (sendUnheld). The resend
   * counts as gone out once a record of the PM holds that attempt as sent (or left unknown by a send no longer in
   * flight), even if a restart lost the flag's clearing. Absent: none yet.
   */
  cpaResendMessageId?: string | null;
  /**
   * When a CPA obligation's PM last landed on the first stage on a step back from the last: at most one step back per
   * PQ_PROBE_INTERVAL_MS, counted from the landing, not from the intent (stepBackPending).
   */
  steppedBackAt?: string | null;
  /** A step back from the last stage to the first is under way; steppedBackAt is set when it lands. Absent: false. */
  stepBackPending?: boolean;
  /**
   * Legacy pace debt: only a fresh fleet return grant may move it. Absent: false.
   */
  pace?: boolean;
  /** Only set at creation, never inferred from a model, host, timestamp or absent enrollment. */
  postCutover?: true;
  /**
   * Since 0.9.0: a main PM's move that landed partly or did not persist, found by recheckSwap. Its return to the exact
   * original is due at once (decision 333a). Absent: false.
   */
  mainPmPartial?: boolean;
  /** A weekly-stop move to the route.mjs row: due back once the original's provider stop reads clear. Absent: false. */
  weekly?: boolean;
  attempts: number;
  lastAttemptAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

const tier = (value: string | null | undefined) => value == null || value.trim() === "" ? null : value.trim();

export function profileOf(agent: AgentSnapshot): Profile | null {
  const model = agent.model ?? agent.runtimeInfo?.model;
  if (typeof model !== "string" || !model) return null;
  return { model, thinkingOptionId: agent.thinkingOptionId ?? null, serviceTier: tier(agent.labels?.[SERVICE_TIER_LABEL]) };
}

export function sameProfile(actual: Profile | null, profile: Profile): boolean {
  return !!actual && actual.model === profile.model && actual.thinkingOptionId === profile.thinkingOptionId && tier(actual.serviceTier) === tier(profile.serviceTier);
}

/** Model, thinking and the Fast label all read back as the profile; an absent and an empty label are equal. */
export function matchesProfile(agent: AgentSnapshot, profile: Profile): boolean {
  return sameProfile(profileOf(agent), profile);
}

/** Every stored copy of the agent, which is what a reload or restart loads, holds the profile. None proves nothing. */
export function storedMatches(stored: readonly Profile[], profile: Profile): boolean {
  return stored.length > 0 && stored.every((copy) => sameProfile(copy, profile));
}

/** Minimum age from a fallback landing before any move back. */
export const PACE_FLAP_MS = 30 * 60_000;

/** The main PMs' projects (isMainPm), for which the plugin decides no automatic move. Built in; no setting removes one. */
export const MAIN_PM_PROJECTS: readonly string[] = ["config", "work", "personal"];

/**
 * A main PM: a `main-pm` or `mpm` role, or `role=pm` in `config`, `work` or `personal`.
 * Since 0.9.0 (owner decision 333a) the plugin decides no automatic move for one: no pace swap, no Claude-out swap,
 * no CPA move, no onward step and no step back. It stays on its profile and resumes there; the only profile written for
 * it is its exact non-Codex original, except for a relabel that lands during a write (Paseo has no conditional write). Read on the
 * agent at each decision and again right before each settings write.
 */
export function isMainPm(agent: Pick<AgentSnapshot, "labels">): boolean {
  const labels = agent.labels ?? {};
  return labels.role === "main-pm" || labels.role === "mpm" ||
    (labels.role === "pm" && typeof labels.project === "string" && MAIN_PM_PROJECTS.includes(labels.project));
}

/**
 * Why pace mode may not move this agent, or null: it must be fallback-eligible (a live Pi agent with a session on a
 * Claude subscription model, by default its current one), labelled `role=pm`, not of a main PM project or another
 * excluded project, not matching an excluded agent id prefix, and carry no excluded label (`noresume`).
 */
export function paceIneligible(agent: AgentSnapshot, config: { paceFallbackExcludedProjects: readonly string[]; paceFallbackExcludedAgents: readonly string[]; excludedLabels: readonly string[] }, originalModel = agent.model): string | null {
  if (agent.status === "closed") return "closed";
  const base = fallbackIneligible(agent, originalModel);
  if (base) return base;
  const labels = agent.labels ?? {};
  if (labels.role !== "pm") return "excluded-role";
  if (isMainPm(agent) || (labels.project && config.paceFallbackExcludedProjects.includes(labels.project))) return "excluded-project";
  if (config.paceFallbackExcludedAgents.some((prefix) => agent.id.startsWith(prefix))) return "excluded-agent";
  if (config.excludedLabels.some((label) => labels[label] === "true")) return "excluded-label";
  return null;
}

/**
 * Why an agent may not be moved to the fallback profile, or null when it may: a live Pi agent with a session whose
 * original model (by default its current one) is a Claude subscription model (API-billed `fleet/api/...` routes are
 * never moved). Any role counts since 0.7.0 (PMs only before); no opt-out label exists (since 0.3.0). A main PM
 * (isMainPm) is eligible here, so its resume timing is unchanged, but the runner never decides a move for it (0.9.0).
 */
export function fallbackIneligible(agent: AgentSnapshot, originalModel = agent.model, anyModel = false): string | null {
  if (agent.provider !== "pi") return "not-pi";
  if (agent.archivedAt) return "archived";
  if (!agent.persistence?.sessionId) return "no-session";
  if (!anyModel && !isSubscriptionClaude(agent.provider, originalModel)) return "not-claude-subscription";
  return null;
}

/**
 * The only evidence that can swap a PM: a failed turn the provider refused for quota, either an error the strict
 * usage-limit classifier accepts (the evidence a usage resume record is built from) or a quota error (a 429 rate limit,
 * a 402 credit balance). A completed reply never swaps, whatever its text says. Every swap path builds its evidence with
 * one of the two functions below and the swap itself checks it; swapDecision then needs pq to show the pool out.
 */
export type SwapEvidence = {
  failedOutcome: boolean; usageLimit: boolean;
  /** Account-level: a usage-limit hit, or Claude's "would exceed your account's rate limit" (never a per-minute 429). */
  accountLimit: boolean;
  /** The model the error names, when it names one. */
  named: string | null;
  /** Two Claude turns of a PM in a row refused with CPA's 503 (CPA_STREAK): a swap or step that skips pq. */
  cpa?: boolean;
};

// CPA's own 503 for a Claude request with no usable account: the error is that response, a 503 whose api_error message
// starts with the refusal for providers=claude exactly. Only fleet routing's account-limit lead ("Claude 5h limit; ...
// (account quota exceeded). ") may come before it; text that merely quotes the refusal does not match. The Pi extension
// (fleet-routing.mjs, CPA_CLAUDE_UNAVAILABLE) matches the same shape.
const CPA_UNAVAILABLE = /^\s*(?:Claude [\w ]*limit; [^\n]*?\(account quota exceeded[^)\n]*\)\.\s+)?503\s+\{\s*"type"\s*:\s*"error"\s*,\s*"error"\s*:\s*\{\s*"type"\s*:\s*"api_error"\s*,\s*"message"\s*:\s*"(?:auth_not_found: no auth candidates|auth_unavailable: no auth available) \(providers=claude[,;]/;
export const cpaUnavailable = (outcome: { kind: string; error?: { message?: string } }) =>
  outcome.kind === "failed" && typeof outcome.error?.message === "string" && CPA_UNAVAILABLE.test(outcome.error.message);
/** The model a Pi failed turn ran on, from its trailer "(stopReason=error, model=<id>)". */
export const turnModel = (message: string) => message.match(/\(stopReason=\w+, model=([^\s,)]+)\)\s*$/)?.[1] ?? null;
/** How many CPA 503s in a row move a PM. */
export const CPA_STREAK = 2;
export function cpaSwapEvidence(message: string): SwapEvidence {
  return { failedOutcome: true, usageLimit: true, accountLimit: true, named: turnModel(message), cpa: true };
}
/**
 * A PM's run of CPA 503 turns: the live profile they were counted on, how many in a row, the last one's end. A run on
 * another profile counts nothing: any model or profile change starts it again, and a move checks it against the live one.
 */
export type CpaStreak = { model: string; count: number; at: string; turnId?: string | null; profile?: Profile; run?: string };
export const isSwapEvidence = (evidence: SwapEvidence) => evidence.failedOutcome && evidence.usageLimit;

const ACCOUNT_LIMIT_TEXT = /would exceed your account(?:'|\u2019)s rate limit/i;

export function turnSwapEvidence(outcome: { kind: string; error?: { message?: string; code?: string } }): SwapEvidence {
  const failed = outcome.kind === "failed" && typeof outcome.error?.message === "string";
  const { message, code } = outcome.error ?? {};
  // A refusal whose error names a model outside the Claude pool (a turn that still ran on the fallback) is not Claude's.
  const named = failed ? namedModel(message!) : null;
  const claude = !named || agentPool("pi", named) === "claude";
  const usage = failed && claude && failureSignature(message!, code) !== null;
  const quota = failed && claude && isQuotaError(message!, code);
  return { failedOutcome: failed, usageLimit: usage || quota, accountLimit: usage || quota && ACCOUNT_LIMIT_TEXT.test(message!), named };
}

/**
 * A record counts only when it was built from a failed outcome (one built from a completed reply's text does not): a
 * usage record, or a transient record whose failure was a quota error from the pool its agent is on.
 */
export function recordSwapEvidence(record: ResumeRecord): SwapEvidence {
  const usage = record.kind !== "transient" && record.usageFailedOutcome === true && !!record.failureSignature;
  const quota = record.kind === "transient" && record.failedOutcome === true && quotaRefused(record);
  return { failedOutcome: isActive(record) && (record.usageFailedOutcome === true || record.failedOutcome === true), usageLimit: usage || quota, accountLimit: usage, named: null };
}

/** The same model, written with or without its provider prefix (`fleet/claude-opus-5-5` and `claude-opus-5-5`). */
export const sameModel = (a: string, b: string) => a === b || a.split("/").at(-1) === b.split("/").at(-1);

/** The pq window scoped to a chained original's model family (`seven_day_fable`), or null for a model with none. */
export function scopedWindow(model: string): string | null {
  const family = ["fable", "opus", "sonnet", "haiku"].find((name) => new RegExp(`(?:^|[/._-])${name}(?:$|[/._\\[-])`, "i").test(model));
  return family ? `seven_day_${family}` : null;
}

/** A fresh reading with an account whose five-hour, weekly and this model-scoped window all show quota left. */
export function scopedCapacity(claude: PoolQuota, window: string): boolean {
  return known(claude) && (claude.scoped?.[window]?.capacity ?? 0) > 0;
}

/** pq shows the model-scoped window out on some account and left on none. */
export function scopedOut(claude: PoolQuota, window: string): boolean {
  const entry = known(claude) ? claude.scoped?.[window] : undefined;
  return !!entry && entry.out > 0 && entry.capacity === 0;
}

/**
 * Whether a quota refusal of a chained original (Fable) moves its PM: an account-level refusal (a usage limit, or the
 * account rate-limit text), or any quota refusal while pq shows that model's own window out. A per-minute or other
 * transient 429 does not. The account windows need not read out: a model-scoped limit refuses while they have quota.
 */
export function chainRefusal(evidence: SwapEvidence, claude: PoolQuota, window: string | null): boolean {
  return isSwapEvidence(evidence) && (evidence.accountLimit || (!!window && scopedOut(claude, window)));
}

/**
 * Where a refused chained original goes: the first stage, unless pq proves every Claude account out (strict: no account
 * unknown or stale), which skips it for the last stage under the usual fallback-pool check. An unproven account never
 * skips the first stage.
 */
export function chainDecision(claude: PoolQuota, fallback: PoolQuota): { stage: "first" } | { stage: "last"; reason: string } | { stage: null; reason: string } {
  if (!(known(claude) && claude.exhausted)) return { stage: "first" };
  if (known(fallback) && fallback.exhausted) return { stage: null, reason: "claude-pool-exhausted fallback-pool-exhausted" };
  return { stage: "last", reason: "claude-pool-exhausted" };
}

/** Which stage of the obligation's chain this live profile is exactly, or null. */
export function stageOf(obligation: ReturnObligation, live: Profile | null): "first" | "last" | null {
  if (!obligation.stages || !live) return null;
  if (sameProfile(live, obligation.stages.first)) return "first";
  if (sameProfile(live, obligation.stages.last)) return "last";
  return null;
}

/**
 * Why the plugin must not change this agent's settings for this obligation now, or null. Checked before every write,
 * repair or completion, on every path: an owner cancel, an archived or closed agent, or an agent with no session.
 * Closure blocks profile mutation, not failed-turn resume eligibility.
 */
export function writeBlocked(obligation: ReturnObligation, agent: AgentSnapshot, config: { pmFallbackCancel: readonly string[] }): "cancelled" | "archived" | "closed" | "no-session" | null {
  if (config.pmFallbackCancel.includes(obligation.obligationId)) return "cancelled";
  if (agent.archivedAt) return "archived";
  if (agent.status === "closed") return "closed";
  if (!agent.persistence?.sessionId) return "no-session";
  return null;
}

const known = (quota: PoolQuota): quota is Extract<PoolQuota, { status: "known" }> => quota.status === "known";

/**
 * pq shows no Claude account with quota left, and does not show the fallback pool out too (no ping-pong). Only swap
 * evidence (a quota refusal) reaches this, so a stale or rolled-over Claude account counts as out (poolOut).
 */
export function swapDecision(claude: PoolQuota, fallback: PoolQuota): { swap: true } | { swap: false; reason: string } {
  if (!poolOut(claude, true)) return { swap: false, reason: known(claude) ? "claude-pool-has-capacity" : `claude-quota-unknown: ${claude.reason}` };
  if (known(fallback) && fallback.exhausted) return { swap: false, reason: "fallback-pool-exhausted" };
  return { swap: true };
}

/**
 * This reading proves the original pool usable: a fresh snapshot with an account whose five-hour and weekly windows
 * are both fresh and both show quota left. A missing window, a stale or unknown reading proves nothing.
 */
export function hasCapacity(claude: PoolQuota): boolean {
  return known(claude) && claude.capacity > 0;
}

/**
 * Whether the return is due on this reading: only proven capacity. A stale, unknown or partial reading is not, so an
 * earlier due reading never authorizes a restore on its own; the PM stays on the fallback profile and keeps working.
 */
export function restoreDue(claude: PoolQuota): boolean {
  return hasCapacity(claude);
}

/**
 * A model whose successful turn proves a Claude subscription account usable: a Pi model in the Claude pool that is not
 * billed to API credits (`fleet/api/...`).
 */
export function isSubscriptionClaude(provider: string, model: string | null | undefined): boolean {
  return provider === "pi" && typeof model === "string" && agentPool(provider, model) === "claude" && !/(?:^|\/)api\//i.test(model);
}

/** Since when a Claude success counts as proof for this obligation: the verified swap. */
export const fallbackSinceMs = (obligation: ReturnObligation) => Date.parse(obligation.fallbackSince ?? obligation.createdAt);

/**
 * A distrusted obligation (pq showed the original's window left while the provider refused it) may still return on pq
 * proof, at most once per this interval, counted from when its stage began or its last pq-driven return, whichever is
 * later: at most one refused turn of the original per interval while pq and the provider disagree. 60 minutes; the
 * environment variable only shortens it for a scratch proof.
 */
export const PQ_PROBE_INTERVAL_MS = (Number(process.env.LOADOUT_ULR_PQ_PROBE_SECONDS) > 0 ? Number(process.env.LOADOUT_ULR_PQ_PROBE_SECONDS) : 3600) * 1000;

/** When a distrusted obligation's next pq probe may run. */
export const pqProbeOpensAt = (obligation: ReturnObligation) => Math.max(fallbackSinceMs(obligation), obligation.pqProbeAt ? Date.parse(obligation.pqProbeAt) : 0) + PQ_PROBE_INTERVAL_MS;

/**
 * Already back on the original: its model and thinking, with the original's tier or the fallback's (a restore by hand
 * that left the plugin's own Fast label). The restore then settles and writes the original's tier.
 */
export function onOriginal(obligation: ReturnObligation, live: Profile): boolean {
  const tiers = [obligation.original, obligation.fallback, ...(obligation.stages ? [obligation.stages.first, obligation.stages.last] : [])].map((p) => tier(p.serviceTier));
  return live.model === obligation.original.model && live.thinkingOptionId === obligation.original.thinkingOptionId && tiers.includes(tier(live.serviceTier));
}

/**
 * In `fallback`, whether the live profile is an explicit change by someone else: it is not the fallback, not (back on)
 * the original, and not exactly what our own last unverified restore read back (that restore keeps being retried).
 */
export function profileChanged(obligation: ReturnObligation, live: Profile): boolean {
  if (onOriginal(obligation, live) || sameProfile(live, obligation.fallback) || stageOf(obligation, live)) return false;
  return !(obligation.restoreReadback && sameProfile(live, obligation.restoreReadback));
}

export function newObligation(agentId: string, original: Profile, fallback: Profile, source: ReturnObligation["source"], phase: ReturnObligation["phase"], now = Date.now(), chain: { stages: { first: Profile; last: Profile }; stage: "first" | "last"; pqFableDistrusted?: boolean } | null = null, cpa503 = false): ReturnObligation {
  const at = new Date(now).toISOString();
  return {
    version: 1, postCutover: true, obligationId: `pm-return:${createHash("sha256").update([agentId, at, randomUUID()].join("\u0000")).digest("hex").slice(0, 24)}`,
    agentId, source, phase, original, fallback, ...(chain ?? {}), ...(cpa503 ? { cpa503: true, cpaResend: true } : {}), restoreDueAt: null, fallbackSince: phase === "fallback" ? at : null, attempts: 0, lastAttemptAt: null, lastError: null, createdAt: at, updatedAt: at,
  };
}

/** One owner enrollment entry from settings, applied once: its key is its content. */
export type Enrollment = { agentId: string; model: string; thinkingOptionId: string | null; serviceTier: string | null };
export const enrollmentKey = (entry: Enrollment) => `enroll:${createHash("sha256").update(JSON.stringify([entry.agentId, entry.model, entry.thinkingOptionId, tier(entry.serviceTier)])).digest("hex").slice(0, 24)}`;

/** Verified pace landings for Config's fleet rotation readback. */
type State = { version: 1; obligations: ReturnObligation[]; consumed: string[]; cpaStreaks?: Record<string, CpaStreak>; paceReturns?: Record<string, string> };
const MAX_CONSUMED = 500;

const isTime = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const isNullableString = (value: unknown) => value === null || typeof value === "string";
const isProfile = (value: unknown) => typeof value === "object" && value !== null &&
  typeof (value as Profile).model === "string" && (value as Profile).model !== "" &&
  isNullableString((value as Profile).thinkingOptionId) && isNullableString((value as Profile).serviceTier);

const isStreak = (value: unknown) => typeof value === "object" && value !== null && typeof (value as CpaStreak).model === "string" &&
  Number.isSafeInteger((value as CpaStreak).count) && isTime((value as CpaStreak).at) &&
  ((value as CpaStreak).turnId === undefined || (value as CpaStreak).turnId === null || typeof (value as CpaStreak).turnId === "string") &&
  ((value as CpaStreak).profile === undefined || isProfile((value as CpaStreak).profile)) &&
  ((value as CpaStreak).run === undefined || typeof (value as CpaStreak).run === "string");

function isObligation(value: unknown): value is ReturnObligation {
  if (typeof value !== "object" || value === null) return false;
  const o = value as Record<string, unknown>;
  return o.version === 1 && typeof o.obligationId === "string" && o.obligationId !== "" && typeof o.agentId === "string" && o.agentId !== "" &&
    (o.source === "auto" || o.source === "enrolled") && (o.phase === "switching" || o.phase === "fallback") &&
    isProfile(o.original) && isProfile(o.fallback) && (o.restoreDueAt === null || isTime(o.restoreDueAt)) &&
    (o.fallbackSince === undefined || o.fallbackSince === null || isTime(o.fallbackSince)) &&
    (o.restoreReadback === undefined || o.restoreReadback === null || isProfile(o.restoreReadback)) &&
    (o.stages === undefined || o.stages === null || typeof o.stages === "object" && isProfile((o.stages as Record<string, unknown>).first) && isProfile((o.stages as Record<string, unknown>).last)) &&
    (o.stage === undefined || o.stage === null || ((o.stage === "first" || o.stage === "last") && !!o.stages)) &&
    (o.pqFableDistrusted === undefined || typeof o.pqFableDistrusted === "boolean") &&
    (o.pqProbeAt === undefined || o.pqProbeAt === null || (typeof o.pqProbeAt === "string" && Number.isFinite(Date.parse(o.pqProbeAt)))) &&
    (o.cpa503 === undefined || typeof o.cpa503 === "boolean") &&
    (o.cpaResend === undefined || typeof o.cpaResend === "boolean") &&
    (o.steppedBackAt === undefined || o.steppedBackAt === null || isTime(o.steppedBackAt)) &&
    (o.stepBackPending === undefined || typeof o.stepBackPending === "boolean") &&
    (o.cpaResendMessageId === undefined || isNullableString(o.cpaResendMessageId)) &&
    (o.pace === undefined || typeof o.pace === "boolean") && (o.postCutover === undefined || o.postCutover === true) &&
    (o.mainPmPartial === undefined || typeof o.mainPmPartial === "boolean") && (o.weekly === undefined || typeof o.weekly === "boolean") &&
    Number.isSafeInteger(o.attempts) && (o.lastAttemptAt === null || isTime(o.lastAttemptAt)) && isNullableString(o.lastError) &&
    isTime(o.createdAt) && isTime(o.updatedAt);
}

/** The obligation file. Missing reads as none; anything unreadable throws and nothing is changed or acted on. */
export class ReturnStore {
  readonly filePath: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(filePath = path.join(paseoHome(), "plugin-state", "usage-limit-auto-resume", "pm-return.json")) {
    this.filePath = filePath;
  }

  private async load(): Promise<State> {
    try {
      const state = JSON.parse(await readFile(this.filePath, "utf8")) as State;
      if (state.version !== 1 || !Array.isArray(state.obligations) || !Array.isArray(state.consumed)) throw new Error("invalid state");
      if (!state.obligations.every(isObligation)) throw new Error("invalid obligation");
      if (new Set(state.obligations.map((o) => o.obligationId)).size !== state.obligations.length) throw new Error("duplicate obligation id");
      if (!state.consumed.every((key) => typeof key === "string")) throw new Error("invalid consumed keys");
      if (new Set(state.obligations.map((o) => o.agentId)).size !== state.obligations.length) throw new Error("two obligations for one agent");
      if (state.cpaStreaks !== undefined && (typeof state.cpaStreaks !== "object" || state.cpaStreaks === null || !Object.values(state.cpaStreaks).every(isStreak))) throw new Error("invalid cpa streaks");
      if (state.paceReturns !== undefined && (typeof state.paceReturns !== "object" || state.paceReturns === null || !Object.values(state.paceReturns).every(isTime))) throw new Error("invalid pace returns");
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, obligations: [], consumed: [] };
      throw new StateUnreadableError(`cannot read ${this.filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async read(): Promise<State> {
    return this.load();
  }

  async get(agentId: string): Promise<ReturnObligation | null> {
    return (await this.load()).obligations.find((o) => o.agentId === agentId) ?? null;
  }

  /** Read-modify-write inside one queue. The callback returns the next state, or null to write nothing. */
  change<T>(apply: (state: State) => { state: State; result: T } | null): Promise<T | null> {
    const run = this.queue.then(async () => {
      const next = apply(await this.load());
      if (!next) return null;
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await writeJsonAtomically(this.filePath, { ...next.state, consumed: next.state.consumed.slice(-MAX_CONSUMED) }, { mode: 0o600 });
      return next.result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Adds an obligation unless the agent already has one; returns the one that stands. */
  add(obligation: ReturnObligation, consumedKey?: string): Promise<ReturnObligation | null> {
    return this.change((state) => {
      const existing = state.obligations.find((o) => o.agentId === obligation.agentId);
      if (existing) return null;
      return { state: { ...state, obligations: [...state.obligations, obligation], consumed: consumedKey ? [...state.consumed, consumedKey] : state.consumed }, result: obligation };
    });
  }

  /** Updates the obligation with this id; a removed or replaced obligation is left alone. */
  update(obligationId: string, apply: (o: ReturnObligation) => ReturnObligation): Promise<ReturnObligation | null> {
    return this.change((state) => {
      const index = state.obligations.findIndex((o) => o.obligationId === obligationId);
      if (index < 0) return null;
      const next = apply(state.obligations[index]!);
      const obligations = [...state.obligations];
      obligations[index] = next;
      return { state: { ...state, obligations }, result: next };
    });
  }

  /**
   * Store the verified receipt atomically with removal, including across a publisher outage.
   */
  remove(obligationId: string, paceReturnedAt?: string): Promise<ReturnObligation | null> {
    return this.change((state) => {
      const found = state.obligations.find((o) => o.obligationId === obligationId);
      if (!found) return null;
      const next = { ...state, obligations: state.obligations.filter((o) => o !== found) };
      if (paceReturnedAt) {
        next.paceReturns = { ...state.paceReturns, [found.agentId]: paceReturnedAt };
      }
      return { state: next, result: found };
    });
  }

  /**
   * Counts one more CPA 503 turn of this agent on this model (a run on another model starts again at 1); returns the
   * count. A repeated end event of the turn last counted adds nothing. Kept with the obligations so it survives the
   * resend path and a daemon restart.
   */
  async addCpa(agentId: string, profile: Profile, at: string, turnId: string | null = null): Promise<number> {
    let seen = 0;
    const next = await this.change((state) => {
      const prior = state.cpaStreaks?.[agentId];
      if (prior && turnId && prior.turnId === turnId) { seen = prior.count; return null; }
      const same = !!prior?.profile && sameProfile(prior.profile, profile);
      // The run's identity: when its first failure was counted, made unique; a sweep drops only the run it read.
      const run = same && prior!.run ? prior!.run : `${at}#${randomUUID().slice(0, 8)}`;
      const streak = { model: profile.model, count: same ? prior!.count + 1 : 1, at, turnId, profile, run };
      return { state: { ...state, cpaStreaks: { ...state.cpaStreaks, [agentId]: streak } }, result: streak.count };
    });
    return next ?? seen;
  }

  /**
   * A successful turn, a failure of another kind, or the move it led to, ends the run. Writes only when one exists.
   * With `run`, only that run (compare-and-delete): a run started since it was read stands.
   */
  clearCpa(agentId: string, run?: string | null): Promise<true | null> {
    return this.change((state) => {
      const current = state.cpaStreaks?.[agentId];
      if (!current || run !== undefined && current.run !== (run ?? undefined)) return null;
      const { [agentId]: _gone, ...rest } = state.cpaStreaks!;
      return { state: { ...state, cpaStreaks: rest }, result: true as const };
    });
  }

  consume(key: string): Promise<true | null> {
    return this.change((state) => state.consumed.includes(key) ? null : { state: { ...state, consumed: [...state.consumed, key] }, result: true as const });
  }
}
