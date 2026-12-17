#!/usr/bin/env node
// Single deterministic Worker/policy route resolver. A PM launch (managed or in-place) and `node scripts/route.mjs`
// share resolveWorkerRoute, binding every fresh launch to the exact lane, target, and the published route inputs
// (route-inputs.json, decision 443a), read the same way on every host.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import {
  reviewFamily, canonicalWorkerClass, CURSOR_OVERFLOW_SOURCE, overflowByModel, overflowByProvider,
  rejectRetiredClass, cursorEligibilityProblem, DEVIN_FIRST_RUNTIME, DEVIN_FIRST_SOURCE,
  devinFirstReason, isReplacementMode, isTargetId, isUiRoute, launcherChain, LEGACY_OFF_PACE_CLASSES,
  isOpnBrowserRoute, launchFastMode, legacySolReviewShape, localDaemonId, MAIN_PM_POLICY,
  CODEX_STOP_ROW_IDS, codexStopRoute, exactClaudeRow, OPN_BROWSER_STOP, RETIRED_REPLACEMENT, ordinaryCodeRoute, OFF_PACE_SOURCES, offPaceLaunchAllowed, OPN_BROWSER_EXCEPTION, OWNER_FAST_REASON,
  OPUS_REPLACEMENT_RUNTIME, OWNER_RULE_ROUTES, PACE_BACKUP_RUNTIME, paceBackupReason, PARITY_BACKUP_REASON, PARITY_OPUS_REASON,
  recordedLaneEntry, recordedRowId, REPLACEMENT_RUNTIME, requireCodeScope, requireCatalogId, requireWorkerModel, validateRecordedWorkerRoute,
  replacementRuntimeForModel, resolveOpnBrowserRow, routeReason, selectWorkerRoute, isClaudeModel, solReviewRoute, stampLiveResolution,
  staticInputs, trustedPaseo, UI_CLASSES, uiTaskLaneClass, validateLaneClass, validateRoleRoute, workerRouteUnresolved,
  agyPool, matchesModelId, liveResolutionMeta, deriveRowId, servesExactEffort,
} from './agent-routing.mjs';
import { managedWorkerNames } from './paseo-worker.mjs';
import {
  isMappedServer, remoteAgyProviderUnavailable, remoteCursorStep, remoteOverflowStep, remoteServesBackup, remoteServesModel, remoteServesNeon,
  remoteServesOpus, verifiedRemote,
} from './remote-target.mjs';
import {
  publishedDevinReady, publishedQuotaHolds, publishedRouting, readOwnerOnlyText, validPaceKeys,
  lastRouteInputsRead, publishedOpusOverflow, publishedQuotaPreference, publishedBurn, utcTime, publishedWeeklyStop, readRouteInputs, withRouteInputs,
} from './route-inputs.mjs';
import { ROUTE_BENCH } from './route-bench.mjs';
import { INPUTS, mainPmAliases, mainPmProviders, mainPmProjects, providerStopped, evaluateStatedInputs, projectPmRow, rowOutput, selectionStamp, selectRow, tableListing, TABLE_HASH } from './route-table.mjs';
import { readTask, updateTask, withFileLock } from './task-state.mjs';

const usage = 'usage: route.mjs --class <class|screen|pm|main-pm|opn-browser|call-coach|advisor> [--project NAME (route for pm, main-pm; label for all)] [--scope ordinary|preserved] [--catalog FILE] ' +
  '[--owner-model ID --owner-effort LEVEL [--owner-fast on|off]] [--head COMMIT_SHA] [--security FILE:LINE:BOUNDARY] [--fallback-of LANE --fallback-agent ID] [--named unstuck|opn-code|persistent] [--escalation] ' +
  '[--task TASK_JSON --lane SLUG] [--bench] [--host ssh://H] [--cwd DIR] [--title T] [--label K=V]... [--brief-file FILE | PROMPT (launches)] | --rows | --inputs FILE | --burn claude|codex|antigravity|off [--until ISO]';
const BOOLEAN_FLAGS = Object.freeze(['rows', 'escalation', 'bench']);

export { PARITY_OPUS_REASON };

const exactKeys = (value, keys) => value != null && typeof value === 'object' && !Array.isArray(value) &&
  isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());

function switchMode(doc, now) {
  const fallback = doc?.antigravityFallback;
  if (!exactKeys(fallback, ['enabled', 'state']) || typeof fallback.enabled !== 'boolean') return null;
  const { state } = fallback;
  if (!validPaceKeys(state) || state.off_pace !== fallback.enabled) return null;
  const asOf = utcTime(state.as_of), expiresAt = utcTime(state.expires_at);
  if (asOf == null || expiresAt == null || !(asOf < expiresAt && asOf <= now && now < expiresAt)) return null;
  return fallback.enabled ? 'forced' : 'parity';
}

const codexStopped = weekly => providerStopped(weekly, 'codex');
const ownerFastSeals = new WeakMap();
export function ownerFastSealed(route, { lane, taskId } = {}) {
  const seal = ownerFastSeals.get(route);
  return seal != null && seal.lane === lane && (taskId === undefined || seal.taskId === taskId);
}

const alternationPath = () => join(homedir(), '.config', 'opc', 'code-alternation.json');
const MAX_LAUNCHERS = 256;
const launcherId = id => typeof id === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(id);
// Decision 359 counters stay local on every host (never synced), keyed by the verified launcher id; the file passes the
// same owner-only gate as the route inputs (POSIX 0600 owner, Windows reparse and ACL readback).
function readAlternation(path = alternationPath()) {
  const read = readOwnerOnlyText(path);
  if (read == null) return null;
  if (read.missing || read.text === '') return { launchers: {} };
  const { text } = read;
  try {
    const doc = JSON.parse(text), launchers = doc?.launchers;
    if (!exactKeys(doc, ['launchers']) || launchers == null || typeof launchers !== 'object' || Array.isArray(launchers) ||
        Object.keys(launchers).length > MAX_LAUNCHERS || Object.entries(launchers).some(([id, entry]) => !launcherId(id) ||
          !exactKeys(entry, ['admitted', 'at']) || !Number.isSafeInteger(entry.admitted) || entry.admitted < 0 || utcTime(entry.at) == null)) {
      return null;
    }
    return doc;
  } catch { return null; } // probe-ok: fails closed, a malformed alternation state keeps every lane on Opus; expires 2027-05-22
}
function writeAlternation(path, doc) {
  const entries = Object.entries(doc.launchers).sort(([, a], [, b]) => utcTime(b.at) - utcTime(a.at)).slice(0, MAX_LAUNCHERS);
  writePolicy(path, { launchers: Object.fromEntries(entries) });
}
function writePolicy(path, doc) {
  const temporary = join(resolve(path, '..'), '.opc-' + randomUUID() + '.tmp');
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(doc, null, 2) + '\n'); fsyncSync(fd); }
  finally { closeSync(fd); }
  try { renameSync(temporary, path); } catch (error) { unlinkSync(temporary); throw error; }
  if (process.platform === 'win32') return; // Windows has no directory handle to flush, as in task-state.mjs.
  const dir = openSync(resolve(path, '..'), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

const REPLACEMENT_PROOF_MAX_AGE_MS = 60 * 60 * 1000;
const recent = (value, now) => { const at = utcTime(value); return at != null && at <= now && now - at <= REPLACEMENT_PROOF_MAX_AGE_MS; };

// A local target is this host as it is (decision 443a): its platform is this process's, and admission binds its daemon.
const validTarget = target => exactKeys(target, ['daemon', 'local', 'platform']) && isTargetId(target.daemon) &&
  target.local === true && target.platform === process.platform;

// Resolve/record only accepts resolve-time remote attestations (workspace === null), never launch-only attestations.
const admissibleTarget = (context, localSrv) => context?.target?.local === false
  ? verifiedRemote(context.remote, context.target) && context.remote.workspace === null && context.unavailable === undefined &&
    (remoteServesNeon(context.remote) || remoteServesOpus(context.remote) ||
      (remoteAgyProviderUnavailable(context.remote) && remoteServesBackup(context.remote)))
  : validTarget(context?.target) && context?.remote === undefined && !isMappedServer(context.target.daemon) &&
    (localSrv === undefined ? localDaemonId() : localSrv) === context.target.daemon;

const PROOF_KEYS = ['provider', 'model', 'thinking', 'mode', 'sandboxed', 'write', 'target', 'verified_at'];
function parseProofs(proof, target, now) {
  const byModel = new Map();
  if (proof === undefined) return { valid: true, byModel };
  const list = Array.isArray(proof) ? proof : [proof];
  if (list.length === 0 || list.length > 2) return { valid: false, byModel };
  const seen = new Set();
  for (const item of list) {
    if (!exactKeys(item, PROOF_KEYS)) return { valid: false, byModel };
    const runtime = replacementRuntimeForModel(item.model);
    if (!runtime || item.provider !== runtime.provider || item.thinking !== runtime.effort ||
        !isReplacementMode(item.mode) || item.sandboxed !== true ||
        item.write !== true || !isDeepStrictEqual(item.target, target) || seen.has(runtime.model)) {
      return { valid: false, byModel };
    }
    seen.add(runtime.model);
    const verifiedAt = utcTime(item.verified_at);
    if (verifiedAt == null) return { valid: false, byModel };
    if (verifiedAt <= now && now - verifiedAt <= REPLACEMENT_PROOF_MAX_AGE_MS) {
      byModel.set(runtime.model, { verifiedAt, mode: item.mode });
    }
  }
  return { valid: true, byModel };
}

const UNAVAILABLE_FINDINGS = ['missing', 'disabled', 'not-available', 'not-serving'];
const PROVIDER_UNAVAILABLE_KEYS = ['provider', 'target', 'checked_at', 'finding'];
const MODEL_UNAVAILABLE_KEYS = ['provider', 'target', 'checked_at', 'finding', 'model'];
function parseUnavailable(unavailable, target, now) {
  const byModel = new Map();
  if (unavailable === undefined) return { valid: true, byModel };
  if (!validTarget(target)) return { valid: false, byModel };
  const list = Array.isArray(unavailable) ? unavailable : [unavailable];
  if (list.length === 0 || list.length > 2) return { valid: false, byModel };
  const record = (modelId, at) => {
    const prev = byModel.get(modelId);
    if (prev == null || at > prev) byModel.set(modelId, at);
  };
  for (const item of list) {
    const isProviderWide = exactKeys(item, PROVIDER_UNAVAILABLE_KEYS);
    const isModelScoped = !isProviderWide && exactKeys(item, MODEL_UNAVAILABLE_KEYS);
    if (!isProviderWide && !isModelScoped) return { valid: false, byModel };
    if (item.provider !== REPLACEMENT_RUNTIME.provider || !isDeepStrictEqual(item.target, target)) {
      return { valid: false, byModel };
    }
    const checkedAt = utcTime(item.checked_at);
    if (checkedAt == null) return { valid: false, byModel };
    if (isProviderWide) {
      if (!UNAVAILABLE_FINDINGS.includes(item.finding)) return { valid: false, byModel };
      if (checkedAt <= now && now - checkedAt <= REPLACEMENT_PROOF_MAX_AGE_MS) {
        record(REPLACEMENT_RUNTIME.model, checkedAt);
        record(OPUS_REPLACEMENT_RUNTIME.model, checkedAt);
      }
    } else {
      const runtime = replacementRuntimeForModel(item.model);
      if (!runtime || item.finding !== 'not-serving') return { valid: false, byModel };
      if (checkedAt <= now && now - checkedAt <= REPLACEMENT_PROOF_MAX_AGE_MS) {
        record(runtime.model, checkedAt);
      }
    }
  }
  return { valid: true, byModel };
}

const FABLE_UNAVAILABLE_KEYS = ['provider', 'model', 'target', 'checked_at', 'finding'];
const FABLE_UNAVAILABLE_FINDINGS = ['not-serving', 'quota-exhausted', 'unavailable'];
function fableCannotServe(evidence, target, now) {
  if (evidence === undefined) return false;
  if (!exactKeys(evidence, FABLE_UNAVAILABLE_KEYS)) return false;
  return evidence.provider === 'pi' && typeof evidence.model === 'string' &&
    /(?:^|[/._-])fable(?:$|[/._[-])/i.test(evidence.model) &&
    isDeepStrictEqual(evidence.target, target) &&
    FABLE_UNAVAILABLE_FINDINGS.includes(evidence.finding) && recent(evidence.checked_at, now);
}

function servedPi(catalog, expected) {
  const rows = Array.isArray(catalog) ? catalog : catalog?.pi;
  const matches = rows?.filter(row => matchesModelId(row?.id, expected.model)) ?? [];
  const row = matches[0];
  return matches.length === 1 && row.isSelectable !== false && (!expected.label || row.label === expected.label) &&
    servesExactEffort(matches, 'pi', row.id, expected.effort) ? row : null;
}
const piServesRow = (catalog, expected) => servedPi(catalog, expected) != null;

// Legacy proof can contradict an unavailable finding, never authorize a Worker. Only positive exhaustion unlocks
// existing backups. A partial remote capability subset is not exhaustion.
function ladderEvidence({ isRemote, remote, proof, unavailable, target, catalog, projectionHolds, now,
  cursorEligible = false }) {
  const nhModel = REPLACEMENT_RUNTIME.model, ohModel = OPUS_REPLACEMENT_RUNTIME.model;
  const proofs = target ? parseProofs(proof, target, now) : { valid: true, byModel: new Map() };
  const unavails = target && !isRemote ? parseUnavailable(unavailable, target, now) : { valid: true, byModel: new Map() };
  if (!proofs.valid || !unavails.valid) return { inputs: { evidence: 'invalid' }, next: {}, modes: {} };
  const proofNH = proofs.byModel.get(nhModel) ?? null, proofOH = proofs.byModel.get(ohModel) ?? null;
  const solServed = isRemote ? remoteServesBackup(remote) : piServesRow(catalog, PACE_BACKUP_RUNTIME);
  const solProvider = solServed ? `pi/${PACE_BACKUP_RUNTIME.model}` : null;
  const sol = solServed ? 'served' : 'no';
  const modes = {};
  if (isRemote) {
    const providerDown = remoteAgyProviderUnavailable(remote);
    const servesNH = remoteServesModel(remote, nhModel), servesOH = remoteServesModel(remote, ohModel);
    const cursorStep = cursorEligible ? remoteCursorStep(remote) : { status: 'unavailable' };
    const cursor = cursorStep.status === 'available' ? 'available' : cursorStep.status === 'unavailable' ? 'no' : 'unknown';
    const grokStep = cursorEligible ? remoteOverflowStep(remote, rowOutput('CP-F-GRK').provider) : { status: 'unavailable' };
    const grok = grokStep.status === 'available' ? 'available' : 'no';
    modes.cursor = cursorStep.mode;
    modes.grok = grokStep.mode;
    const step = (serves, found) => providerDown || !serves ? 'blocked' : found ? 'ready' : 'unproven';
    const nh = step(servesNH, proofNH), oh = step(servesOH, proofOH);
    const agy = providerDown ? 'exhausted' : servesNH || servesOH ? 'open' : 'subset';
    return { inputs: { evidence: 'valid', nh, oh, agy, cursor, grok, sol }, modes, next: { cursor: solProvider, grok: solProvider } };
  }
  const unavailNH = unavails.byModel.has(nhModel) && (!proofNH || unavails.byModel.get(nhModel) > proofNH.verifiedAt);
  const unavailOH = unavails.byModel.has(ohModel) && (!proofOH || unavails.byModel.get(ohModel) > proofOH.verifiedAt);
  const blockedNH = projectionHolds[agyPool(nhModel)] || unavailNH;
  const blockedOH = projectionHolds[agyPool(ohModel)] || unavailOH;
  const nh = blockedNH ? 'blocked' : proofNH ? 'ready' : 'unproven';
  const oh = blockedOH ? 'blocked' : proofOH ? 'ready' : 'unproven';
  return { inputs: { evidence: 'valid', nh, oh, agy: blockedNH && blockedOH ? 'exhausted' : 'open', cursor: 'no', sol }, modes, next: {} };
}

const REPLACEMENT_CONTEXT_KEYS = ['task', 'lane', 'proof', 'target', 'unavailable', 'remote', 'fableUnavailable'];
const SPECIAL_SOURCES = Object.freeze([...OFF_PACE_SOURCES, DEVIN_FIRST_SOURCE]);  // OFF_PACE_SOURCES includes cursor-overflow
const ALTERNATION_SOURCES = Object.freeze(['task-default', ...OFF_PACE_SOURCES]);
const FABLE_CLASSES = Object.freeze(['plan', ...UI_CLASSES]);

function providerForRoute(route, taskClass) {
  if (route.source === 'replacement') throw Error(RETIRED_REPLACEMENT);
  if (route.source === CURSOR_OVERFLOW_SOURCE) return `${overflowByModel(route.model)?.runtime.provider}/${route.model}`;
  if (route.source === 'burn') return route.provider + '/' + route.model;
  if (['screen', 'sites'].includes(canonicalWorkerClass(taskClass ?? route.kind)) && !codexStopRoute(route)) return `codex/${route.model}`;
  return `pi/${route.model}`;
}

// The provider's catalog, not the label or another provider with the same model ID, must serve the exact effort.
const claudeStopped = now => ['claude', 'claude-other-unknown', 'both'].includes(publishedWeeklyStop(now));
function servesPm(catalog, provider, model, effort) {
  const rows = provider === 'pi' && Array.isArray(catalog) ? catalog : catalog?.[provider];
  return servesExactEffort(rows, provider, model, effort);
}
function nativePmUnavailable(catalog, { model, effort }, now) {
  if (!Array.isArray(catalog?.antigravity)) throw Error('native PM routing requires an explicit antigravity catalog for the target');
  if (!servesPm(catalog, 'antigravity', model, effort)) return 'exact native model and effort unavailable or ambiguous';
  if (publishedQuotaHolds(now)[agyPool(model)]) return 'published quota hold';
  return null;
}
const mainPmRefusal = 'unsupported main PM profile';
function routingClass(taskClass, project) {
  const kind = taskClass === 'mpm' ? 'main-pm' : canonicalWorkerClass(taskClass);
  if (project != null && (!['pm', 'main-pm'].includes(kind) || typeof project !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(project))) {
    throw Error('--project takes a Paseo project label (lowercase letters, digits, hyphens, underscores) and only for --class pm or main-pm');
  }
  return kind === 'pm' && mainPmProjects.has(project) ? 'main-pm' : kind;
}

// Every decision carries its table row (rowId), the table hash and the normalized inputs' hash, never the inputs.
function decisionEnvelope({ route, reason, provider, host = 'local', nextFallback = null, proofRequired = false,
  fallbackChain = null, taskClass = null, launchable = true, fast = route.fastMode, selection }) {
  const stamp = selectionStamp(selection);
  if (route?.role === 'worker' && launchable) stampLiveResolution(route, { rowId: stamp.rowId, launchFast: fast, taskClass });
  return Object.freeze({
    route,
    reason,
    provider,
    model: route.model,
    effort: route.effort,
    fast,
    host,
    nextFallback,
    proofRequired,
    ...(fallbackChain ? { fallbackChain } : {}),
    ...(reviewHeads.has(route) ? {head: reviewHeads.get(route)} : {}), ...stamp,
  });
}

// A replacement context admits an off-pace row only when it is well formed for a fresh lane of an off-pace class; any
// other key, a UI mismatch or a recorded lane makes it inert (the class row applies).
const activeContext = (context, kind) => context != null && typeof context === 'object' &&
  !Object.keys(context).some(key => !REPLACEMENT_CONTEXT_KEYS.includes(key)) && LEGACY_OFF_PACE_CLASSES.includes(kind) &&
  context.task != null && typeof context.task === 'object' && (UI_CLASSES.includes(kind) || context.task.ui !== true) &&
  typeof context.task.id === 'string' && typeof context.lane === 'string' &&
  !(context.task.routes && Object.hasOwn(context.task.routes, context.lane));

// Live inputs of a preserved code or Fable-class lane (Devin-first, decision 390a Fable ladder, 393a forced ladder,
// 359 parity), from the published bundle, the launcher chain, the local daemon and this launcher's own counter. context
// undefined is the bare preview (bound none). An input past the first one that settles every remaining row is left at
// its default, so nothing is read that cannot change the row.
function offPaceInputs({ kind, catalog, context, state, pre, now, localSrv }) {
  const bare = context === undefined;
  if (!bare && !activeContext(context, kind)) return { inputs: { bound: 'inert' }, ev: {} };
  const { task, lane, target, remote, proof, unavailable, fableUnavailable } = context ?? {};
  const ev = bare ? { host: localSrv ?? 'local' }
    : { task, lane, target, host: target?.daemon ?? 'local', branchName: managedWorkerNames({ taskId: task.id, lane }).branchName };
  const inputs = { devin: publishedDevinReady(now) ? 'ready' : 'no', opus: piServesRow(catalog, DEVIN_FIRST_RUNTIME) ? 'served' : 'no' };
  if (bare) inputs.bound = 'none';
  else {
    const admissible = admissibleTarget(context, localSrv);
    inputs.bound = !admissible ? 'bad' : target.local === false ? 'remote' : !pre || pre.localServer === target.daemon ? 'local' : 'bad';
  }
  if (inputs.devin === 'ready' && inputs.opus === 'served') return { inputs, ev };
  const doc = publishedRouting(now), mode = switchMode(doc, now);
  inputs.pace = mode ?? 'unknown';
  const isFable = FABLE_CLASSES.includes(kind);
  // Decision 390a: a Fable class enters the ladder only on a bound lane with positive fresh Fable cannot-serve evidence.
  if (isFable ? bare : mode == null) return { inputs, ev };
  inputs.launcher = offPaceLaunchAllowed(doc, pre ? pre.chain : undefined) ? 'allowed' : 'no';
  if (inputs.launcher === 'no') {
    if (isFable && ['local', 'remote'].includes(inputs.bound) && fableCannotServe(fableUnavailable, target, now)) {
      throw Error('Fable unavailable and launcher excluded from backups');
    }
    return { inputs, ev };
  }
  if (isFable) {
    if (inputs.bound !== 'local' && inputs.bound !== 'remote') return { inputs, ev };
    inputs.fable = fableCannotServe(fableUnavailable, target, now) ? 'down' : 'ok';
    if (inputs.fable === 'ok') return { inputs, ev };
  }
  if (mode === 'parity' && !isFable) {
    const launcher = process.env.PASEO_AGENT_ID, alternation = state === undefined ? readAlternation() : state;
    if (!launcherId(launcher) || alternation == null) return { inputs, ev };
    const admitted = Object.hasOwn(alternation.launchers, launcher) ? alternation.launchers[launcher].admitted : 0;
    ev.turn = Object.freeze({ launcher, admitted });
    inputs.turn = admitted % 2 === 1 ? 'agy' : 'opus';
  }
  if (inputs.bound === 'bad' || inputs.turn === 'opus') return { inputs, ev };
  // Decision 398a: Cursor is considered only for an eligible bounded code lane on the configured Cursor host.
  const cursorEligible = !isFable && inputs.bound === 'remote' &&
    cursorEligibilityProblem({ task, lane, kind, targetDaemon: target.daemon, doc }) === null;
  ev.ladder = ladderEvidence({
    isRemote: inputs.bound === 'remote',
    remote: bare ? null : remote, proof: bare ? undefined : proof, unavailable: bare ? undefined : unavailable,
    target: bare ? null : target, catalog, projectionHolds: publishedQuotaHolds(now), now, cursorEligible,
  });
  Object.assign(inputs, ev.ladder.inputs);
  return { inputs, ev };
}

// Decision 448: whether the task's recorded code lanes ran an Anthropic model, from the records alone (stored or derived
// rowId), with no author attestation. No task, no recorded code lane, or only owner-named lanes (which carry no class)
// is unknown, and unknown takes the class default.
function reviewInput(task) {
  const code = Object.values(task?.routes ?? {}).filter(entry => canonicalWorkerClass(entry?.route?.kind) === 'code');
  if (!code.length) return 'unknown';
  return code.some(entry => isClaudeModel(entry.route.model)) ? 'anthropic' : 'other';
}
// A route record identifies a selection, not a launch, candidate, brief, terminal failure or blocker verdict.
const securityInput = task => Object.values(task?.routes ?? {}).some(entry => entry?.route?.kind === 'review-security' &&
  entry.rowId === 'RSEC-SOL' && solReviewRoute(entry.route)) ? 'sol' : 'none';
// Only a successful SDK read can mint a fallback proof for recordLane to recheck under the task lock.
const reviewProofs = new WeakMap();
const roundReason = round => !round ? '' : '; ' + (round.agentId ? 'fallback of ' : 'fix check after fallback of ') + round.of;
const primaryRows = {review: ['REV', 'REV-SOL'], 'review-security': ['RSEC', 'RSEC-SOL']};
const reviewHeads = new WeakMap();
function reviewRound(task, lane, kind, fallback) {
  if (fallback == null) {
    if (!Object.hasOwn(primaryRows, kind) || !lane) return null;
    if (lane.endsWith('-fallback')) throw Error('new fallback lane requires --fallback-of and --fallback-agent');
    if (lane !== 'fix-check' && !lane.endsWith('-fix-check')) return null;
    const rounds = Object.values(task?.routes ?? {}).filter(r => r.fallback_of &&
      (lane === 'fix-check' || lane === r.fallback_of + '-fix-check'));
    if (rounds.length > 1) throw Error('ambiguous fix check: use <original-lane>-fix-check');
    if (rounds.length && rounds[0].route.kind !== kind) throw Error('fix check must keep the fallback review class');
    return rounds.length ? {family: reviewFamily(rounds[0].route.model), of: rounds[0].fallback_of} : null;
  }
  const { of, agentId } = fallback;
  const failed = reviewFamily(task.routes?.[of]?.route?.model);
  if (!failed || !agentId) throw Error('fallback requires a recorded review and agent ID');
  return { of, agentId,
    family: failed === 'claude' ? 'codex' : 'claude', unavailable: {family: failed, agentId}};
}
const reviewSecurity = new WeakMap();
const ESCALATION_LANE = /^security-escalation(?:-(?:[2-9]|[1-9][0-9]))?$/;

// Messages of the table's refusal codes; provider is the refusing row's runtime.
const PARITY_UNPLACED = 'parity agy turn cannot verify its target placement (authenticated local daemon or armed remote attestation); no Opus substitution, turn not consumed';
const PREVIEW_CLOSED = 'live off-pace code decision failed closed: both agy models held and Sol medium backup unavailable';
const SUBSET = 'remote agy capability subset does not prove agy unavailable for Sol backup; failing closed';
const missingProof = provider => `live policy selected ${provider}, but fresh verified proof is missing or stale; refusing to fall back or invent Sol`;
const REFUSALS = Object.freeze({
  'burn-unsupported': inputs => 'no approved ' + inputs.burn + ' burn route for ' + inputs.class + ' (' + inputs.scope + ')',
  'advisor-claude-stop': () => 'claude weekly stop; advisor refused',
  'opn-browser-owner': () => 'opn-browser takes no owner-named route; owner decisions 412a and 452 fix its model, thinking, and Fast',
  unresolved: () => workerRouteUnresolved().message,
  'forced-target': () => 'forced code off-pace route requires a verified local or armed remote target; refusing to silently substitute Opus or Sol',
  'parity-unplaced': () => PARITY_UNPLACED,
  'forced-proof': (inputs, provider) => missingProof(provider),
  'fable-down': () => 'Fable unavailable and no eligible backup; resolve again after service recovers',
  'parity-proof': (inputs, provider) => `parity agy turn selected ${provider}, but fresh verified proof is missing or stale; turn not consumed`,
  'forced-subset': () => SUBSET,
  'fable-subset': () => SUBSET,
  'parity-subset': () => 'parity agy turn failed closed: remote agy capability subset does not prove agy unavailable; turn not consumed',
  'forced-closed': inputs => inputs.bound === 'none' ? PREVIEW_CLOSED : 'forced off-pace code route failed closed: invalid evidence or Sol backup unavailable',
  'parity-closed': inputs => inputs.bound === 'none' ? PREVIEW_CLOSED : 'parity agy turn failed closed: invalid evidence or Sol backup unavailable; turn not consumed',
  'fable-closed': () => 'fable-unavailable agy ladder failed closed: invalid evidence or Sol backup unavailable',
  'weekly-stop-both': () => 'weekly stop: both claude and codex are stopped; review refused',
  'weekly-stop-escalation': () => 'claude weekly stop; Opus security escalation refused',
  'codex-weekly-stop': () => 'published Codex weekly stop: this fresh default would run Codex, and the catalog serves no Claude row for it or Claude is weekly-stopped too; refusing, no Codex fallback',
  'browser-codex-stop': () => 'browser worker (screen, opn-browser, or sites): Codex is weekly-stopped, and the Pi catalog serves no exact Sonnet high row or Claude is weekly-stopped too; no native Codex browser worker can run and there is no other fallback; report the refusal',
  'call-coach-stopped': () => 'call-coach worker: Codex is weekly-stopped for Terra, and Sonnet high is not served or Claude is weekly-stopped too; no coach can launch; report the refusal',
  'escalation-sol-first': () => 'a review-security escalation needs a recorded Sol-first review-security lane in this task (decision 332); without one escalation is refused',
  'security-review-status-unverified': () => 'existing Sol-first selection has no verified terminal status; refuse a second security reviewer',
  'escalation-outcome-unverified': () => 'recorded Sol-first route has no verified terminal failure or blocker verdict for this head and brief; escalation refused',
});
const rowProvider = row => row.output?.provider ? `${row.output.provider}/${row.output.model}` : null;
function refuse(selection, note = '') {
  const { inputsHash, rowId } = selectionStamp(selection);
  throw Error(REFUSALS[selection.refusal](selection.inputs, rowProvider(selection.row)) + note + ' inputsHash=' + inputsHash + ' row=' + rowId);
}
// A bare catalog array for opn-browser holds native Codex rows only, so its Codex-stop row can never be served.
const OPNB_ARRAY_NOTE = '; opn-browser needs the catalog {codex, pi} (native Codex and Pi rows), not a bare array of native Codex rows';

// The off-pace route a ladder or Devin row selects for a bound lane (with its receipt) or, bare, as a preview (none).
function offPaceRoute(selection, ev, kind) {
  const { rowId, row, inputs } = selection, family = rowId.split('-').slice(0, -1).join('-');
  const parity = family === 'CP-P', bound = inputs.bound !== 'none';
  const overflow = row.source === CURSOR_OVERFLOW_SOURCE ? overflowByProvider(row.output.provider) : null;
  const step = overflow ? overflow.step : 'sol', runtime = row.output;
  let reason;
  if (rowId === 'DEVIN') reason = devinFirstReason(kind);
  else if (overflow) reason = overflow.reason;

  else reason = parity ? PARITY_BACKUP_REASON : paceBackupReason(kind);
  const receipt = !bound ? null : rowId === 'DEVIN' ? { task: ev.task.id, lane: ev.lane, placement: ev.branchName }
    : row.source === 'pace-backup' ? { target: ev.target.daemon, task: ev.task.id, lane: ev.lane, placement: ev.branchName }
      : { provider: runtime.provider, mode: ev.ladder.modes[step], target: ev.target.daemon, task: ev.task.id, lane: ev.lane, placement: ev.branchName };
  const route = Object.freeze({
    role: 'worker', source: row.source, kind: row.source === CURSOR_OVERFLOW_SOURCE ? 'code' : kind, model: runtime.model,
    effort: runtime.effort, fastMode: runtime.fastMode, reason, ...(receipt ? { receipt: Object.freeze(receipt) } : {}),
  });
  return { route, nextFallback: rowId === 'DEVIN' ? null : ev.ladder.next[step] ?? null,
    parity: parity && bound ? Object.freeze({ ...ev.turn, consumes: true }) : null };
}

// The route, provider and placement flags of a selected row. Selection is the table's; this only materializes it.
function materialize(selection, ev, { kind, catalog, ownerRoute, scope }) {
  const { rowId, row } = selection;
  if (rowId === 'OWNER' || rowId === 'OWNER-PM') {
    let provider;
    if (kind === 'main-pm') {
      if ([...mainPmProviders.values()].filter(m => m === ownerRoute.model).length > 1) throw Error('ambiguous Neon; name a provider-qualified model');
      provider = mainPmAliases.get(ownerRoute.model) ?? ownerRoute.model;
      const model = mainPmProviders.get(provider);
      if (!model) throw Error(mainPmRefusal);
      if (model === MAIN_PM_POLICY.fallbackChain[0].model) {
        if (ownerRoute.source !== 'owner-explicit' || ownerRoute.effort !== 'medium' || ownerRoute.fastMode !== false ||
            claudeStopped(ev.now) || !servesPm(catalog, 'pi', model, 'medium')) throw Error(mainPmRefusal);
        // This PM-only exception must not relax the Worker Fable rule.
        validateRecordedWorkerRoute(ownerRoute);
        return { route: Object.freeze({ ...ownerRoute, role: 'pm', model }), provider };
      }
      if (provider.startsWith('antigravity/')) {
        const unavailable = nativePmUnavailable(catalog, { model, effort: ownerRoute.effort }, ev.now);
        if (unavailable || ownerRoute.fastMode) throw Error(unavailable ?? mainPmRefusal);
      }
      ownerRoute = { ...ownerRoute, model };
    }
    const owner = selectWorkerRoute({ ownerRoute, taskKind: kind, catalog });
    return { route: rowId === 'OWNER-PM' ? Object.freeze({ ...owner, role: 'pm' }) : owner, provider, inPlaceAllowed: rowId === 'OWNER' };
  }
  if (rowId === 'PM-MAIN') {
    const def = MAIN_PM_POLICY.defaultRoute;
    const burn = selection.inputs.burn;
    const unavailable = burn === 'claude' ? 'published Claude burn' : nativePmUnavailable(catalog, def, ev.now);
    const stopped = claudeStopped(ev.now) || burn === 'antigravity';
    const chain = MAIN_PM_POLICY.fallbackChain.map(step => Object.freeze({ ...step,
      skipped: stopped || !servesPm(catalog, 'pi', step.model, step.effort) }));
    const eligible = chain.filter(step => !step.skipped);
    const selected = unavailable ? eligible.shift() : null;
    if (unavailable && !selected) throw Error('main-pm: ' + unavailable + '; no eligible fallback');
    const reason = selected ? 'main-pm: ' + unavailable + '; using ' + selected.provider : def.reason;
    const route = selected ? Object.freeze({ ...def, model: selected.model, reason }) : def;
    return { route, reason, provider: selected?.provider ?? `antigravity/${def.model}`,
      nextFallback: eligible[0]?.provider ?? null, fallbackChain: Object.freeze(chain) };
  }
  if (row.source === 'burn') {
    const { provider, model, effort } = row.output;
    if (!servesPm(catalog, provider, model, effort)) throw Error(`${rowId}: the ${provider} catalog does not serve exactly ${model} ${effort}`);
    const reason = selection.burn === 'off' ? 'Claude weekly overflow: ' + provider : 'published burn: ' + provider;
    const route = Object.freeze({ role: kind === 'pm' ? 'pm' : 'worker', source: 'burn', kind, provider, model, effort, fastMode: false, reason });
    return { route, reason, provider: provider + '/' + model };
  }
  if (row.source === 'policy-default') {
    const { effort, fastMode } = row.output;
    const model = servedPi(catalog, row.output)?.id;
    if (!model && selection.inputs.named !== 'project') throw Error(rowId + ': unavailable or ambiguous ' + row.output.model + ' ' + effort);
    const reason = kind + ' ' + rowId + ': ' + model + ' ' + effort + ', Fast off';
    const route = Object.freeze({ role: kind === 'pm' ? 'pm' : 'worker', source: row.source, model, effort, fastMode, reason });
    return { route, reason, provider: 'pi/' + model };
  }
  if (rowId === 'OPNB-STOP') {
    const { effort, fastMode, reason } = OPN_BROWSER_STOP;
    const model = exactClaudeRow(catalog?.pi, OPN_BROWSER_STOP)?.id;
    if (!model) throw Error('opn-browser: unavailable Pi fallback');
    const route = Object.freeze({ role: 'worker', source: 'owner-explicit', model, effort, fastMode, policy: 'opn-browser' });
    return { route, reason, provider: `pi/${model}`, inPlaceAllowed: true };
  }
  if (rowId === 'OPNB') {
    // Owner decision 412a: the native Codex catalog (`paseo provider models codex`) must serve it; a Pi row never does.
    resolveOpnBrowserRow(Array.isArray(catalog) ? catalog : catalog?.codex);
    const { provider, model, effort, fastMode, reason } = OPN_BROWSER_EXCEPTION;
    const route = Object.freeze({ role: 'worker', source: 'owner-explicit', model, effort, fastMode, policy: 'opn-browser' });
    return { route, reason, provider: `${provider}/${model}`, inPlaceAllowed: true };
  }
  if (rowId === 'DEVIN' || ['pace-backup', CURSOR_OVERFLOW_SOURCE].includes(row.source)) {
    const built = offPaceRoute(selection, ev, kind);
    return { ...built, reason: built.route.reason, provider: providerForRoute(built.route, kind) };
  }
  const { weekly, rev } = selection.inputs;
  if (rowId === 'CP' && ev.ladder?.inputs.agy === 'open' &&
      (claudeStopped(ev.now) || !exactClaudeRow(piRows(catalog, kind), DEVIN_FIRST_RUNTIME))) {
    throw Error('preserved code needs eligible Pi Opus high; native Worker replacements are retired');
  }
  const weeklySwitch = (weekly === 'claude' && rev !== 'anthropic' || weekly === 'codex' && rev === 'anthropic') &&
    ['REV', 'REV-SOL', 'RSEC', 'RSEC-SOL'].includes(rowId);
  const route = selectWorkerRoute({ taskKind: kind, catalog, scope, rowId, burn: selection.burn, weeklySwitch, pinnedReview: rev.startsWith('pinned-'),
  });
  return { route, reason: rowId === 'UI' ? OWNER_RULE_ROUTES[kind].reason : routeReason(route), inPlaceAllowed: row.inPlace !== false,
    nextFallback: null,
    parity: selection.consumes ? Object.freeze({ ...ev.turn, consumes: true }) : null };
}

// One route decision: the normalized inputs this resolution reads, the table's row for them, and its refusal.
// Classes a Claude row can serve under a 'codex short, claude lasts' forecast (fresh, unnamed, no owner route).
const QUOTA_ROWS = { research: 'RESEARCH-QUOTA', code: 'CODE-QUOTA-OPUS', smoke: 'SMOKE-QUOTA', watcher: 'WATCHER-QUOTA' };
const STOP_ALT_ROWS = { code: 'CODE-STOP-OPUS', pm: 'PM-STOP-OPUS', 'opn-browser': 'OPNB-STOP', ...CODEX_STOP_ROW_IDS };
// The Pi rows a stop alternative is checked against; opn-browser's bare catalog is native Codex, so it needs {codex, pi}.
const piRows = (catalog, kind) => Array.isArray(catalog) ? (kind === 'opn-browser' ? null : catalog) : catalog?.pi;
const overflowEligible = (kind, now) => ['pm', 'review', 'review-security'].includes(kind) && publishedOpusOverflow(now);
function decide({ kind, scope, ownerRoute, catalog, task, context, state = undefined, pre = null, localSrv, now, named = null,
  escalation = false, round = null, quotaEligible = false, projectOverride = false }) {
  const burn = ownerRoute || named || projectOverride || round || escalation ? 'off' : publishedBurn(now);
  const inputs = { ...staticInputs(kind, scope), owner: ownerRoute ? 'named' : 'none', named: named ?? 'none',
    opusOverflow: overflowEligible(kind, now) ? 'on' : 'off',
    burn, weekly: publishedWeeklyStop(now), esc: escalation ? 'yes' : 'no' };
  let ev = { now };
  if (!ownerRoute) {
    if (kind === 'pm') {
      // Only an owner-named project row retains the legacy pace-based backup.
      if (projectOverride && !named) {
        inputs.named = 'project';
        inputs.pace = switchMode(publishedRouting(now), now) ?? 'unknown';
      }
      inputs.sol = piServesRow(catalog, rowOutput('PM-SOL')) ? 'served' : 'no';
      inputs.opus = piServesRow(catalog, DEVIN_FIRST_RUNTIME) ? 'served' : 'no';
    } else if (kind === 'review' || kind === 'review-security') {
      inputs.rev = reviewInput(task);
      if (round) {
        if (inputs.weekly === 'both' || inputs.weekly === round.family || inputs.weekly === round.family + '-other-unknown') throw Error(round.family + ' weekly stop; fallback family unavailable');
        inputs.rev = round.family === 'claude' ? 'pinned-opus' : 'pinned-sol';
      } else if (kind === 'review-security') inputs.sec = securityInput(task);
    } else if (burn === 'off' && (FABLE_CLASSES.includes(kind) || (kind === 'code' && scope === 'preserved'))) {
      const gathered = offPaceInputs({ kind, catalog, context, state, pre, now, localSrv });
      Object.assign(inputs, gathered.inputs);
      ev = { ...ev, ...gathered.ev };
      // The OPN code named fallback reads whether Opus high is served even when the context is inert.
      if (named === 'opn-code' && inputs.opus == null) inputs.opus = piServesRow(catalog, DEVIN_FIRST_RUNTIME) ? 'served' : 'no';
    }
    if (codexStopped(inputs.weekly) && Object.hasOwn(STOP_ALT_ROWS, kind)) {
      inputs[kind === 'call-coach' ? 'sonnet' : 'codexAlt'] = exactClaudeRow(piRows(catalog, kind), rowOutput(STOP_ALT_ROWS[kind])) ? 'served' : 'no';
    }
  }
  const quotaRow = kind === 'code' && inputs.scope !== 'ordinary' ? null : QUOTA_ROWS[kind];
  if (burn === 'off' && inputs.weekly === 'default' && (quotaEligible || !ownerRoute && !named && quotaRow)) {
    const preferred = publishedQuotaPreference(now);
    const alt = kind === 'pm' ? servedPi(catalog, rowOutput('PM-QUOTA-OPUS')) : exactClaudeRow(piRows(catalog, kind), rowOutput(quotaRow));
    if (preferred === 'claude' && alt) Object.assign(inputs, { quotaPreference: preferred, codexAlt: 'served' });
    else if (quotaEligible && preferred === 'codex') inputs.quotaPreference = preferred;
  }
  if (quotaEligible && !codexStopped(inputs.weekly) && servedPi(catalog, rowOutput('PM-ASTRA'))) inputs.astra = 'served';
  return { selection: selectRow(inputs), ev };
}

// The off-pace admission of a fresh bound lane, as recording checks it again under the lock: the admitted route, the
// decision 359 turn it consumes, its host and shown fallback; null when the table selects a class row for it.
function offPaceAdmission(context, { taskClass, catalog }, state, pre = null) {
  const kind = canonicalWorkerClass(taskClass), now = Date.now();
  if (!LEGACY_OFF_PACE_CLASSES.includes(kind)) return null;
  const { selection, ev } = decide({ kind, scope: kind === 'code' ? 'preserved' : null, catalog, task: context?.task,
    lane: context?.lane, context: context ?? {}, state, pre, now });
  if (selection.refusal) refuse(selection);
  if (selection.rowId === 'CP-P-OPUS' && selection.consumes) {
    return Object.freeze({ route: null, host: ev.host, nextFallback: null, parity: Object.freeze({ ...ev.turn, consumes: true }),
      rowId: selection.rowId });
  }
  if (selection.rowId !== 'DEVIN' && !['pace-backup', CURSOR_OVERFLOW_SOURCE].includes(selection.row.source)) return null;
  const built = offPaceRoute(selection, ev, kind);
  return Object.freeze({ route: built.route, parity: built.parity, host: ev.host, nextFallback: built.nextFallback, rowId: selection.rowId });
}

// Single live resolver. Owner routes always win unadjusted. Never accepts a caller Devin override (always reads the
// published Devin decision). Stamps every launchable route with exact task/lane/target/live-policy verification.
// scope (code only): ordinary (the default) or preserved, the caller's explicit choice for a UI build or OPN work.
// named: unstuck for pm, opn-code for preserved code, persistent for a single code request. escalation: the explicit decision 332 intent.
// Each resolution is one route decision: it reads one validated bundle snapshot (withRouteInputs).
export async function resolveWorkerRoute(options = {}) {
  rejectRetiredClass(options.taskClass, options.ownerRoute);
  return withRouteInputs(() => resolveInScope(options));
}
export const NAMED_STARTS = Object.freeze({ unstuck: 'pm', 'opn-code': 'code', persistent: 'code' });

function persistentRequest(catalog, now) {
  const pi = rowOutput('CODE-PERSISTENT-PI');
  const rowsPi = Array.isArray(catalog) ? catalog : catalog?.pi;
  const served = Array.isArray(rowsPi) && servesExactEffort(catalogRows(rowsPi.filter(row => row?.isSelectable !== false)), pi.provider, pi.model, pi.effort);
  const selection = selectRow({ class: 'code', named: 'persistent', weekly: publishedWeeklyStop(now), astra: served ? 'served' : 'no' });
  if (selection.refusal) throw Error('Codex weekly stop; persistent refused, no fallback');
  const stop = readRouteInputs(now)?.weekly_stop?.providers.codex;
  if (stop?.blocked !== false || !(Date.parse(stop.as_of) <= now && now < Date.parse(stop.hold_until))) {
    throw Error('persistent requires a fresh explicit Codex weekly clearance');
  }
  const { output, note } = selection.row;
  const { provider, model, effort } = output;
  const route = Object.freeze({ role: 'worker', source: selection.row.source, policy: 'persistent', ...output });
  const decision = decisionEnvelope({ route, selection, reason: note, provider: provider + '/' + model, launchable: false, proofRequired: !served });
  if (served) return decision;
  const rows = catalog?.native?.models;
  const matches = Array.isArray(rows) ? rows.filter(row => row?.slug === model) : [];
  if (!Array.isArray(catalog?.codex) || catalog.codex.filter(row => row?.id === model && row.isSelectable !== false).length !== 1 ||
      catalog.native?.client_version !== '0.177.4' || matches.length !== 1 || matches[0].visibility !== 'list' ||
      !Array.isArray(matches[0].supported_reasoning_levels) || !matches[0].supported_reasoning_levels.some(level => level?.effort === effort)) {
    throw Error('persistent requires exact native Codex 0.177.4 Astra catalog support; no fallback');
  }
  return Object.freeze({ ...decision, nativeExec: Object.freeze(['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check',
    '--json', '-s', 'workspace-write', '-m', model, '-c', 'model_reasoning_effort="' + effort + '"', '-']) });
}
async function resolveInScope({ taskClass = null, ownerRoute = null, catalog, task = null, lane = null, replacement = null,
  scope = null, named = null, escalation = false, security = null, fallback = null, head = null, project = null } = {}) {
  const now = Date.now();
  const kind = routingClass(taskClass, project);
  requireCodeScope(scope, taskClass);
  if (named != null && (!Object.hasOwn(NAMED_STARTS, named) || NAMED_STARTS[named] !== kind ||
      (named === 'opn-code' && scope !== 'preserved'))) {
    throw Error('named start must be unstuck (class pm), opn-code (class code, scope preserved) or persistent (class code)');
  }
  if (named === 'persistent') {
    if (taskClass !== 'code' || escalation !== false || [scope, ownerRoute, task, lane, replacement, security, fallback, head].some(x => x != null)) {
      throw Error('persistent takes only --class code --named persistent and optional catalog or bench');
    }
    return persistentRequest(catalog, now);
  }
  if (escalation !== false && (escalation !== true || kind !== 'review-security' || ownerRoute)) {
    throw Error('escalation is the explicit decision 332 intent of a review-security lane (true) and nothing else');
  }
  if (replacement != null && ['main-pm', 'pm', 'opn-browser'].includes(kind)) {
    throw Error(`${taskClass} is a resolver-only policy and takes no managed replacement context`);
  }
  const explicitFirst = ownerRoute || (kind === 'code' && scope !== 'preserved');
  const placementTask = explicitFirst ? task ?? replacement?.task : replacement?.task ?? task;
  const taskId = placementTask?.id ?? (explicitFirst ? replacement?.task?.id : task?.id) ?? null;
  const boundLane = (explicitFirst ? lane ?? replacement?.lane : replacement?.lane ?? lane) ?? null;
  if (fallback != null && (ownerRoute || escalation || !Object.hasOwn(primaryRows, kind) || !placementTask || (task && replacement?.task && task !== replacement.task))) throw Error('fallback requires one primary review task and no owner override or escalation');
  if (fallback != null && placementTask?.routes?.[boundLane]) throw Error('fallback round already recorded');
  if (boundLane != null && placementTask?.routes && Object.hasOwn(placementTask.routes, boundLane)) {
    return replayLane(placementTask.routes[boundLane], boundLane, { class: kind === 'main-pm' ? kind : taskClass, scope, named, escalation, head }, ownerRoute, catalog);
  }
  const boundTask = task ?? replacement?.task ?? null;
  const round = reviewRound(placementTask, boundLane, kind, fallback);
  if (round?.agentId) security = placementTask.routes[round.of].security;
  const localSrv = kind === 'code' && scope !== 'preserved' && !ownerRoute ? undefined : localDaemonId();
  const freshDefault = !ownerRoute && !named && !boundTask && !replacement && !head && !round;
  const quotaEligible = freshDefault && kind === 'pm' && !projectPmRow(kind, project);
  const decisionArgs = { kind, scope, ownerRoute, catalog, task: boundTask, lane: boundLane,
    context: replacement ?? undefined, named, escalation, round, quotaEligible, projectOverride: !!projectPmRow(kind, project) };
  const { selection, ev } = decide({ ...decisionArgs, localSrv, now });
  if (selection.rowId === 'RSEC-ESC' && !ESCALATION_LANE.test(boundLane ?? '')) {
    throw Error('a review-security escalation lane is named security-escalation, then security-escalation-2 and on (decision 332)');
  }
  // Owner 618f: a per-project PM row replaces the class default, even when that default refuses (then it has no fallback).
  const override = project != null && named == null && ['PM', 'PM-SOL', 'PM-MAIN', 'PM-STOP', 'PM-STOP-OPUS'].includes(selection.rowId)
    ? projectPmRow(kind, project) : null;
  if (selection.refusal && !override) {
    refuse(selection, kind === 'opn-browser' && Array.isArray(catalog) && selection.refusal === 'browser-codex-stop' && selection.inputs.weekly !== 'both' ? OPNB_ARRAY_NOTE : '');
  }
  if (kind === 'advisor') {
    if (selection.rowId !== 'ADVISOR') throw Error('advisor requires its approved executor and advisor');
    return { ...selection.row.output, ...selectionStamp(selection) };
  }
  const built = selection.refusal ? {} : materialize(selection, ev, { kind, catalog, ownerRoute, scope });
  const { route } = built;
  if (round) {
    if (reviewFamily(route.model) !== round.family) throw Error('catalog review row is not in the required fallback family');
    reviewProofs.set(route, round);
  }
  if (head) reviewHeads.set(route, head);
  if (security) reviewSecurity.set(route, security);
  // host is transport, not policy: ordinary code reports local everywhere (decision 443a).
  const host = ordinaryCodeRoute(route) ? 'local' : ownerRoute ? localSrv ?? 'local'
    : ev.host ?? (replacement != null ? replacement.target?.daemon ?? 'local' : localSrv ?? 'local');
  if (selection.rowId === 'OWNER' || selection.rowId === 'OWNER-PM') {
    const fast = launchFastMode(route, catalog);
    const decision = decisionEnvelope({
      route, reason: routeReason(route), fast, provider: built.provider ?? providerForRoute(route, kind), host,
      taskClass: kind, taskId, lane: boundLane, launchable: selection.launchable, selection,
    });
    // Only this resolver seals a retired-Sol-shape Fast-on route for its exact lane and task, if any (decision 452).
    if (selection.launchable && fast && legacySolReviewShape(route) && boundLane != null) {
      ownerFastSeals.set(route, Object.freeze({ taskId, lane: boundLane }));
    }
    return decision;
  }
  if (override) {
    // Host and the class's fallback chain stay; the fallback is the stop-aware class default, none when it refuses.
    const { provider, model, effort, fastMode } = override.output;
    const unavailable = provider === 'antigravity' && nativePmUnavailable(catalog, override.output, now);
    const backup = built.route && servesPm(catalog, 'pi', built.route.model, built.route.effort) &&
      !(claudeStopped(now) && isClaudeModel(built.route.model)) ? built.provider : null;
    if (unavailable) {
      if (!backup) throw Error(override.id + ': ' + unavailable + '; no eligible project PM fallback');
      const reason = override.id + ': ' + unavailable + '; ' + built.reason;
      const fallback = Object.freeze({ ...built.route, reason });
      return decisionEnvelope({ route: fallback, reason, provider: backup, host, taskClass: kind, launchable: false, selection });
    }
    const pmRoute = Object.freeze({ role: kind === 'main-pm' ? 'main-pm' : 'pm', source: 'project-override', model, effort, fastMode,
      reason: `${kind} ${project}: ${provider}/${model} ${effort}, Fast ${fastMode ? 'on' : 'off'} (project row ${override.id}, ${override.source})` });
    const env = decisionEnvelope({ route: pmRoute, reason: pmRoute.reason, provider: `${provider}/${model}`, host,
      nextFallback: override.next ?? backup, fallbackChain: built.fallbackChain ?? null, taskClass: kind,
      launchable: selection.launchable, selection });
    return Object.freeze({ ...env, rowId: override.id, project });
  }
  const opnBrowser = ['OPNB', 'OPNB-STOP'].includes(selection.rowId);
  return decisionEnvelope({
    route, reason: (selection.burn === 'off' ? built.reason : 'published burn: ' + selection.burn) + roundReason(round), provider: built.provider ?? providerForRoute(route, kind), host,
    nextFallback: built.nextFallback ?? null, proofRequired: selection.proofRequired && !selection.launchable,
    fallbackChain: built.fallbackChain ?? null, taskClass: opnBrowser ? 'opn-browser' : kind,
    taskId: opnBrowser ? null : taskId, lane: boundLane, launchable: selection.launchable,
    selection,
  });
}

function recordLane(task, { lane, route, reason, head = null, taskClass = null, catalog = null, replacement = null },
  state, pre = null, counting = false) {
  if (task.ui) {
    taskClass = uiTaskLaneClass(task, taskClass);
    if (!isUiRoute(route) && route?.source !== 'burn' && !((OFF_PACE_SOURCES.includes(route?.source) || route?.source === DEVIN_FIRST_SOURCE) && route.kind === taskClass)) {
      throw Error(`UI task: a ${taskClass} lane records only Fable high, Fast off (owner rule); the build goes to a code task`);
    }
  }
  requireWorkerModel(route?.model, catalog);
  const recorded = recordedLaneEntry(task, lane, route);
  if (recorded) return { entry: recorded, admission: null };
  const specialSource = SPECIAL_SOURCES.includes(route?.source);
  // The ordinary code default takes no admission and consumes no decision 359 turn (decision 443a).
  const needsAdmission = !ordinaryCodeRoute(route) && (replacement != null || route?.source === DEVIN_FIRST_SOURCE) &&
    (ALTERNATION_SOURCES.includes(route?.source) || route?.source === DEVIN_FIRST_SOURCE);
  if (route.source === 'replacement') throw Error(RETIRED_REPLACEMENT);
  const admission = needsAdmission
    ? offPaceAdmission({ ...(replacement ?? {}), task, lane }, { taskClass, catalog }, state, pre) : null;
  if (specialSource && (reason !== route.reason || !isDeepStrictEqual(admission?.route, route))) {
    throw Error(`a ${route.source} route records only through its admitted resolution for this task and lane`);
  }
  if ((admission?.parity && route.source === 'task-default' && admission.route != null) ||
      (admission?.parity?.consumes && !counting)) {
    throw Error(`lane ${lane}: the launcher's alternation turn changed since this route was resolved; resolve the lane again`);
  }
  validateRoleRoute('worker', route);
  const laneClass = taskClass ?? (route.source === 'task-default' ? route.kind : null);
  if (laneClass != null) validateLaneClass(route, laneClass, catalog);
  const round = reviewProofs.get(route);
  if (legacySolReviewShape(route)) {
    if (ownerFastSealed(route, { lane, taskId: task.id })) reason = OWNER_FAST_REASON;
    else if (reason === OWNER_FAST_REASON) {
      throw Error(`lane ${lane}: ${OWNER_FAST_REASON} records only from a fresh resolveWorkerRoute for this task and lane; resolve again`);
    }
  }
  // Decision 451a: the record stores the table row that selected it: the admission's, the live resolution's, or for an
  // owner-named route with no live stamp the row its shape derives to; never a caller's value.
  const rowId = admission?.rowId ?? liveResolutionMeta(route)?.rowId ?? deriveRowId(route, reason);
  task.routes = { ...(task.routes ?? {}), [lane]: { route: structuredClone(route), reason, recorded_at: new Date().toISOString(),
    ...(head ? {head_sha: head} : {}), ...(round?.agentId ? {fallback_of: round.of, unavailable: round.unavailable} : {}),
    ...(reviewSecurity.has(route) ? { security: reviewSecurity.get(route) } : {}), ...(rowId ? { rowId } : {}) } };
  return { entry: task.routes[lane], admission };
}

const ALTERNATION_LOCK_WAIT_MS = 10000;
// Recording is one route decision too, on one validated bundle snapshot.
export function recordWorkerRoute(taskPath, options) {
  rejectRetiredClass(options.taskClass, options.route);
  return withRouteInputs(() => recordInScope(taskPath, options));
}
function recordInScope(taskPath, { lane, route, reason, head = null, taskClass = null, catalog = null, replacement = null }) {
  if (taskClass === 'opn-browser' || isOpnBrowserRoute(route)) {
    throw Error('opn-browser is a resolver-only policy and cannot be recorded as a managed Worker lane');
  }
  if (taskClass === 'main-pm' || taskClass === 'pm') {
    throw Error(`${taskClass} is a resolver-only policy and cannot be recorded as a managed Worker lane`);
  }
  const options = { lane, route, reason, head, taskClass, catalog, replacement };
  const write = (state, pre, counting) => {
    let result;
    updateTask(taskPath, task => { result = recordLane(task, options, state, pre, counting); });
    return result;
  };
  const candidate = replacement != null && !ordinaryCodeRoute(route) && !publishedDevinReady(Date.now()) &&
    ALTERNATION_SOURCES.includes(route?.source) &&
    canonicalWorkerClass(taskClass ?? route.kind) === 'code' && admissibleTarget(replacement) &&
    !Object.hasOwn(readTask(taskPath).routes ?? {}, lane ?? '') && switchMode(publishedRouting(), Date.now()) === 'parity';
  if (!candidate) return write(undefined, null, false).entry;
  const pre = { chain: launcherChain(), localServer: localDaemonId() };
  const dry = offPaceAdmission({ ...replacement, task: readTask(taskPath), lane }, { taskClass, catalog }, undefined, pre);
  if (!dry?.parity?.consumes) return write(undefined, pre, false).entry;
  const path = alternationPath();
  mkdirSync(join(homedir(), '.config', 'opc'), { recursive: true, mode: 0o700 });
  try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return withFileLock(path, held => {
    const current = readAlternation(path);
    const { entry, admission } = write(current, pre, true);
    if (admission?.parity?.consumes) {
      if (!held()) throw Error(`lane ${lane} recorded, but the alternation lock was lost; its turn was not counted`);
      const { launcher, admitted } = admission.parity;
      writeAlternation(path, { launchers: { ...current.launchers, [launcher]: { admitted: admitted + 1, at: new Date().toISOString() } } });
    }
    return entry;
  }, 'alternation lock', ALTERNATION_LOCK_WAIT_MS);
}

function replayLane(recorded, lane, flags, ownerRoute, catalog) {
  rejectRetiredClass(flags.class, recorded.route);
  if (recorded.route.source === 'replacement') throw Error(RETIRED_REPLACEMENT);
  if (flags.catalog) catalog = catalogRows(readJson(flags.catalog, 'catalog'));
  requireWorkerModel(recorded.route?.model, catalog);
  if (ownerRoute) requireWorkerModel(ownerRoute.model, catalog);
  if (['main-pm', 'pm', 'opn-browser'].includes(canonicalWorkerClass(flags.class))) {
    throw Error(`${flags.class} is a resolver-only policy and cannot replay a managed Worker lane`);
  }
  const differ = differingLaneFlags(recorded.route, flags, ownerRoute);
  if (flags.head != null && recorded.head_sha !== flags.head) differ.push('head');
  if (flags.escalation && recordedRowId(recorded) !== 'RSEC-ESC') differ.push('escalation');
  if (flags.named) differ.push('named');
  if (differ.length) {
    throw Error(`lane ${lane} already has a recorded route that --${differ.join(', --')} would not select; resume it ` +
      'without route flags, or resolve a new lane');
  }
  const provider = providerForRoute(recorded.route, recorded.route.kind);
  // The record replays unchanged; fast is the Fast it launches with (launchFastMode, decision 452), read against an
  // explicitly supplied --catalog (never fetched here). A reason recorded with another Fast is labelled historical.
  const fast = launchFastMode(recorded.route, catalog, recorded);
  const historical = fast !== recorded.route.fastMode;
  return {
    route: recorded.route, reason: recorded.reason, provider, model: recorded.route.model,
    effort: recorded.route.effort, fast,
    host: recorded.route.receipt?.target ?? 'local', nextFallback: null, proofRequired: false,
    ...(recorded.head_sha ? {head: recorded.head_sha} : {}), ...(historical ? { reasonHistorical: true } : {}),
    ...selectionStamp(selectRow({ recorded: 'yes' })), recordedRowId: recordedRowId(recorded),
  };
}

function differingLaneFlags(stored, flags, ownerRoute) {
  const differ = [];
  if (ownerRoute) {
    if (stored.source !== 'owner-explicit' || ownerRoute.model !== stored.model) differ.push('owner-model');
    if (ownerRoute.effort !== stored.effort) differ.push('owner-effort');
    if (ownerRoute.fastMode !== stored.fastMode) differ.push('owner-fast');
  }
  if (flags.class != null) {
    let fits = stored.source === 'task-default' ? canonicalWorkerClass(stored.kind) === canonicalWorkerClass(flags.class)
      : SPECIAL_SOURCES.includes(stored.source)
        ? canonicalWorkerClass(stored.kind) === canonicalWorkerClass(flags.class)
        : ownerRoute != null || Object.hasOwn(OWNER_RULE_ROUTES, canonicalWorkerClass(flags.class));
    if (fits && stored.source !== 'task-default') {
      try { validateLaneClass(stored, flags.class, null, { recorded: true }); } catch { fits = false; }
    }
    if (!fits) differ.push('class');
  }
  // Scope preserved never selects either ordinary code default.
  if (flags.scope === 'preserved' && ordinaryCodeRoute(stored)) differ.push('scope');
  return differ;
}

export function catalogRows(rows) {
  if (!Array.isArray(rows)) throw Error('Pi catalog must be a JSON array of model rows');
  return rows.filter(row => row.isSelectable !== false).map(row => ({ id: row.id, ...(row.provider != null ? { provider: row.provider } : {}), label: row.label ?? row.model,
    thinkingOptions: Array.isArray(row.thinkingOptions) ? row.thinkingOptions : (row.thinkingOptionIds ?? []).map(id => ({ id })) }));
}

const readJson = (path, what) => {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw Error(`${what} ${path} unreadable (${error.message})`); }
};

async function readPersistentCatalog(path) {
  if (path) return readJson(path, 'catalog');
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const readNative = async () => ({ native: readJson(join(home, 'models_cache.json'), 'native catalog'),
    codex: await readCatalog(null, 'codex') });
  const [pi, native] = await Promise.allSettled([readCatalog(null, 'pi'), readNative()]);
  if (pi.status === 'rejected' && native.status === 'rejected') throw native.reason;
  return { pi: pi.value, ...native.value };
}

// In-place opn-browser needs the native Codex catalog for its default and Pi for its stop alternate.
async function readBrowserCatalog(path) {
  if (!path) return { codex: await readCatalog(null, 'codex'), pi: await readCatalog(null, 'pi') };
  const doc = readJson(path, 'catalog');
  return Array.isArray(doc) ? catalogRows(doc) : { codex: catalogRows(doc?.codex), pi: catalogRows(doc?.pi) };
}
async function readPmCatalog(path, piOnly = false) {
  if (path) {
    const doc = readJson(path, 'catalog');
    if (piOnly) return catalogRows(Array.isArray(doc) ? doc : doc?.pi);
    if (!Array.isArray(doc?.antigravity) || !Array.isArray(doc?.pi)) throw Error('PM catalog must contain target pi and antigravity arrays');
    return { pi: catalogRows(doc.pi), antigravity: catalogRows(doc.antigravity) };
  }
  if (piOnly) return readCatalog(null, 'pi');
  // A failed read is not a successful listing with a missing model.
  const [pi, antigravity] = await Promise.all(['pi', 'antigravity'].map(async id => {
    try { return await readCatalog(null, id); }
    catch { throw Error('cannot verify ' + id + ' catalog for the PM target; retry the listing'); }
  }));
  return { pi, antigravity };
}
async function readCatalog(path, provider = 'pi') {
  if (path) return catalogRows(readJson(path, 'catalog'));
  // The trusted installed Paseo CLI by absolute path (agent-routing trustedPaseo), never a bare or checkout command.
  const cli = trustedPaseo(), args = ['provider', 'models', provider, '--json'];
  const { stdout } = await promisify(execFile)(cli.node ? process.execPath : cli.bin, cli.node ? [cli.bin, ...args] : args,
    { timeout: 60000, maxBuffer: 16 << 20, encoding: 'utf8', windowsHide: true });
  return catalogRows(JSON.parse(stdout));
}

function humanSummaryLine(label, resolved, recorded = false) {
  const suffix = resolved.proofRequired ? ' (proof required)' : '';
  const tag = recorded ? ' (recorded)' : '';
  return `route ${label}${tag}: ${resolved.provider} effort=${resolved.effort ?? 'model-fixed'} fast=${resolved.fast ? 'on' : 'off'} host=${resolved.host} next=${resolved.nextFallback ?? 'none'}${suffix} inputsHash=${resolved.inputsHash} row=${resolved.rowId}`;
}

// `--bench`: the selected row's bench link (route-bench.mjs) and, per role, the top 3 rows and the row marked
// `(cheapest within 1 SE)` of that role's `## <role>` table, verbatim, from <root>/<evidence>. The root comes from
// ~/.config/opc/bench.json {"root": "<abs dir>"}; a missing file or table is reported, never an error.
function benchReport(rowId) {
  const entry = rowId ? ROUTE_BENCH[rowId] : null;
  if (!entry) return { lines: [`bench: no entry for row ${rowId ?? '(none)'}`], bench: { row: rowId ?? null, entry: null } };
  if (entry.bench) return { lines: [`bench: ${entry.bench}`], bench: { row: rowId, ...entry } };
  const roles = Array.isArray(entry.role) ? entry.role : [entry.role], configPath = join(homedir(), '.config', 'opc', 'bench.json');
  const result = { row: rowId, role: entry.role, evidence: entry.evidence, roles: {} };
  let root = null, text = null;
  try { root = JSON.parse(readFileSync(configPath, 'utf8')).root; } catch { /* reported below */ }
  if (typeof root !== 'string' || !root) return { lines: [`bench: ${roles.join(', ')} (${entry.evidence}); no bench root: ${configPath} missing or has no "root"`], bench: { ...result, problem: 'no bench root' } };
  const file = join(root, entry.evidence);
  try { text = readFileSync(file, 'utf8'); } catch { return { lines: [`bench: ${roles.join(', ')}; table not found: ${file}`], bench: { ...result, problem: 'table not found' } }; }
  const lines = [`bench: ${roles.join(', ')} from ${file}`], sectionLines = text.split(/\r?\n/);
  for (const role of roles) {
    const start = sectionLines.findIndex(line => line.trim() === `## ${role}`);
    const section = [];
    for (let i = start + 1; start >= 0 && i < sectionLines.length && !sectionLines[i].startsWith('## '); i++) section.push(sectionLines[i]);
    const table = section.filter(line => line.trim().startsWith('|'));
    const body = table.slice(2), top = body.slice(0, 3), cheapest = body.find(line => line.includes('(cheapest within 1 SE)')) ?? null;
    if (!body.length) { lines.push(`bench ${role}: no table section`); result.roles[role] = null; continue; }
    lines.push(`bench ${role}:`, ...table.slice(0, 1), ...top, ...(cheapest && !top.includes(cheapest) ? [cheapest] : []));
    result.roles[role] = { header: table[0], top, cheapest };
  }
  return { lines, bench: result };
}

async function main(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--') && BOOLEAN_FLAGS.includes(argv[i].slice(2))) { flags[argv[i].slice(2)] = true; continue; }
    if (!argv[i].startsWith('--') || argv[i + 1] == null || argv[i + 1].startsWith('--')) throw Error(usage);
    const key = argv[i].slice(2), value = argv[++i];
    if (key === 'class') rejectRetiredClass(value);
    if (key === 'named' && flags.named != null && [flags.named, value].includes('persistent')) throw Error('persistent requires a single named start');
    if (key === 'security') {
      const [,file,line,boundary] = /^(.*):(\d+):([^:]+)$/.exec(value) ?? [];
      (flags.security ??= []).push({ file, line: Number(line), boundary });
    } else flags[key] = value;
  }
  if (flags.burn != null || flags.until != null) {
    if (!INPUTS.burn.includes(flags.burn) || Object.keys(flags).some(key => !['burn', 'until'].includes(key)) ||
        (flags.until != null && utcTime(flags.until) == null)) throw Error(usage);
    const dir = join(homedir(), '.config', 'opc');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const out = { provider: flags.burn, until: flags.until };
    writePolicy(join(dir, 'burn.json'), out);
    return { out, summary: 'manual burn input saved; effective after Config publication' };
  }
  const known = ['class', 'project', 'scope', 'catalog', 'owner-model', 'owner-effort', 'owner-fast', 'task', 'lane', 'named', 'escalation',
    'rows', 'inputs', 'head', 'security', 'fallback-of', 'fallback-agent', 'bench'];
  const unknown = Object.keys(flags).find(key => !known.includes(key));
  if (unknown) throw Error(`unknown option --${unknown}; ${usage}`);
  // The table itself, and stated normalized inputs, read nothing from the host and never mint a launchable route.
  if (flags.rows || flags.inputs) {
    if (Object.keys(flags).length !== 1) throw Error(`--rows and --inputs take no other option; ${usage}`);
    if (flags.rows) {
      const listing = tableListing();
      return { out: listing, summary: `route table: ${listing.rows.length} rows, ${listing.roles.length} roles, ${listing.retired.length} retired; tableHash=${TABLE_HASH}` };
    }
    const out = evaluateStatedInputs(readJson(resolve(flags.inputs), 'inputs'));
    const summary = Array.isArray(out.results) ? `route inputs: ${out.results.length} vectors; tableHash=${TABLE_HASH} resultsHash=${out.resultsHash}`
      : `route inputs: row=${out.rowId}${out.refusal ? ` refusal=${out.refusal}` : ''} (preview only, never launchable)`;
    return { out, summary };
  }
  if (flags.class === 'advisor') {
    if (Object.keys(flags).length !== 1) throw Error('advisor takes only --class advisor');
    const out = await resolveWorkerRoute({ taskClass: 'advisor' });
    return { out, summary: 'advisor: ' + out.model + ' -> ' + out.advisor };
  }
  if (!!flags['owner-model'] !== !!flags['owner-effort'] || !!flags.task !== !!flags.lane ||
      (flags['owner-fast'] && !['on', 'off'].includes(flags['owner-fast']))) throw Error(usage);
  const ownerRoute = flags['owner-model'] ? { role: 'worker', source: 'owner-explicit', model: flags['owner-model'],
    effort: flags['owner-effort'], fastMode: flags['owner-fast'] === 'on' } : null;
  if (flags.class === 'opn-browser' && ['owner-model', 'owner-effort', 'owner-fast'].some(key => flags[key] != null)) {
    throw Error('opn-browser takes no --owner-model, --owner-effort, or --owner-fast; owner decisions 412a and 452 fix its route');
  }
  if (flags.named === 'persistent' && (flags.class !== 'code' || Object.keys(flags).some(key => !['class', 'named', 'catalog', 'bench'].includes(key)))) {
    throw Error('persistent takes only --class code --named persistent and optional catalog or bench');
  }
  requireCodeScope(flags.scope, flags.class);
  const kind = routingClass(flags.class, flags.project);
  const task = flags.task && flags.lane ? readTask(resolve(flags.task)) : null;
  const fallback = flags['fallback-of'] || flags['fallback-agent'] ? {of: flags['fallback-of'], agentId: flags['fallback-agent']} : null;
  if (fallback && (!task || !flags['fallback-of'] || !flags['fallback-agent'] || task.routes?.[flags.lane])) throw Error('fallback requires a task, a new lane, --fallback-of and --fallback-agent');
  if (task?.routes && Object.hasOwn(task.routes, flags.lane)) {
    const out = replayLane(task.routes[flags.lane], flags.lane, kind === 'main-pm' ? { ...flags, class: kind } : flags, ownerRoute, null);
    const note = out.reasonHistorical ? ' (recorded reason; launches Fast off, decision 452)' : '';
    return withBench(flags, { out, summary: humanSummaryLine(flags.lane, out, true) + note });
  }
  if (!ownerRoute && !flags.class) throw Error(usage);
  if (flags.task && ['main-pm', 'pm', 'opn-browser'].includes(kind)) {
    throw Error(`${flags.class} is a resolver-only policy and cannot be recorded as a managed Worker lane`);
  }
  const nativePm = kind === 'main-pm' && (!ownerRoute || ownerRoute.model.startsWith('antigravity/')) ||
    !ownerRoute && !flags.named && (projectPmRow(kind, flags.project)?.output.provider === 'antigravity' || publishedBurn() === 'antigravity' || overflowEligible(kind));
  const fable = MAIN_PM_POLICY.fallbackChain[0];
  const namedFable = kind === 'main-pm' && [fable.model, fable.provider].includes(ownerRoute?.model);
  const catalog = nativePm || namedFable ? await readPmCatalog(flags.catalog, namedFable) : ownerRoute && !flags.catalog ? null
    : flags.named === 'persistent' ? await readPersistentCatalog(flags.catalog)
    : flags.class === 'opn-browser' ? await readBrowserCatalog(flags.catalog) : await readCatalog(flags.catalog, 'pi');
  const resolved = await resolveWorkerRoute({ taskClass: flags.class ?? null, ownerRoute, catalog, task, lane: flags.lane ?? null,
    fallback, head: flags.head, security: flags.security, scope: flags.scope ?? null, named: flags.named ?? null, escalation: flags.escalation === true,
    project: flags.project ?? null });
  if (ownerRoute && kind !== 'main-pm') {
    const [provider, ...id] = resolved.provider.split('/');
    requireCatalogId(provider, id.join('/'), catalog ?? await readCatalog(null, provider));
  }
  if (flags.task) {
    if (resolved.proofRequired || SPECIAL_SOURCES.includes(resolved.route?.source) || liveResolutionMeta(resolved.route) == null) {
      throw Error(`live policy selected ${resolved.provider}, which requires exact bound target/workspace admission via resolveWorkerRoute before recording`);
    }
    recordWorkerRoute(resolve(flags.task), { lane: flags.lane, ...resolved, taskClass: flags.class ?? null, catalog });
  }
  const label = flags.class ?? 'owner';
  return withBench(flags, { out: resolved, summary: humanSummaryLine(label, resolved, false) + (flags.named === 'persistent' ? ' ' + resolved.reason : '') });
}

function withBench(flags, result) {
  if (!flags.bench) return result;
  const { lines, bench } = benchReport(result.out.recordedRowId ?? result.out.rowId ?? null);
  return { out: { ...result.out, bench }, summary: [result.summary, ...lines].join('\n') };
}

// Launch: a prompt (or --brief-file) after the route flags runs `paseo run` on the resolved route and prints the new id.
// --host, --cwd, --title and repeated --label go to paseo run; role and project labels follow the class.
const LAUNCH_MODE = { codex: 'full-access', claude: 'bypassPermissions' };
function splitLaunch(argv) {
  const launch = { labels: [] }, rest = [];
  const pmClass = ['pm', 'main-pm'].includes(argv[argv.indexOf('--class') + 1]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].slice(2);
    // A worker's --project is only its label; PM classes also route on it.
    if (key === 'project' && !pmClass && argv[i + 1] != null) launch.labels.push(`project=${argv[++i]}`);
    else if (['host', 'cwd', 'title', 'label', 'brief-file'].includes(key) && argv[i + 1] != null) {
      if (key === 'label') launch.labels.push(argv[++i]); else launch[key] = argv[++i];
    } else if (!argv[i].startsWith('--') && (i === 0 || !argv[i - 1].startsWith('--') || BOOLEAN_FLAGS.includes(argv[i - 1].slice(2)))) {
      launch.prompt = argv[i];
    } else rest.push(argv[i]);
  }
  if (launch['brief-file']) launch.prompt = readFileSync(launch['brief-file'], 'utf8');
  return { launch: launch.prompt ? launch : null, rest };
}
async function launchAgent(out, launch, flags) {
  if (out.launchable === false || out.proofRequired) throw Error(`route not launchable: ${out.reason}`);
  const family = out.provider.split('/')[0], cls = flags[flags.indexOf('--class') + 1];
  const project = flags.includes('--project') ? flags[flags.indexOf('--project') + 1] : null;
  const role = cls === 'main-pm' ? 'mpm' : cls === 'pm' ? 'pm' : 'worker';
  const labels = [`role=${role}`, ...(project ? [`project=${project}`] : []), ...launch.labels,
    ...(family === 'pi' && out.fast ? ['opc.service-tier=fast'] : [])];
  const env = { ...process.env };
  if (launch.host && process.env.PASEO_AGENT_ID) { delete env.PASEO_WORKSPACE_ID; labels.push(`paseo.parent-agent-id=${process.env.PASEO_AGENT_ID}`); }
  const args = ['run', '--no-wait', '--json', '--provider', out.provider, ...(out.effort ? ['--thinking', out.effort] : []),
    ...(LAUNCH_MODE[family] ? ['--mode', LAUNCH_MODE[family]] : []), ...(launch.host ? ['--host', launch.host] : []),
    ...(launch.cwd ? ['--new-workspace', 'local', '--cwd', launch.cwd] : []), ...(launch.title ? ['--title', launch.title] : []),
    ...labels.flatMap(label => ['--label', label]), launch.prompt];
  // Windows: cmd.exe cannot carry a multi-line brief, so run the node command line that paseo.cmd wraps.
  let cmd = 'paseo';
  if (process.platform === 'win32') {
    const shim = readFileSync(join(process.env.APPDATA, 'npm', 'paseo.cmd'), 'utf8');
    const [, script] = /node\.exe"\s+"([^"]+)"/i.exec(shim) ?? [];
    if (!script) throw Error('paseo.cmd: node command line not found');
    cmd = process.execPath; args.unshift(script); env.PATH = join(process.env.ProgramFiles, 'Git', 'usr', 'bin') + ';' + env.PATH;
  }
  const { stdout } = await promisify(execFile)(cmd, args, { env, maxBuffer: 1 << 24 });
  const made = JSON.parse(stdout), agent = Array.isArray(made) ? made[0] : made;
  return agent.id ?? agent.agentId;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { launch, rest } = splitLaunch(process.argv.slice(2));
    const { out, summary } = await main(rest);
    if (launch) { console.error(summary); console.log(await launchAgent(out, launch, rest)); }
    else {
      // Say when the published inputs could not be used, instead of showing class defaults silently.
      const inputs = lastRouteInputsRead();
      const unusable = inputs && inputs !== 'ok' && inputs !== 'missing' ? inputs : null;
      console.error(summary + (unusable ? ` inputs=${unusable}` : ''));
      console.log(JSON.stringify(unusable ? { ...out, routeInputs: unusable } : out, null, 2));
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
