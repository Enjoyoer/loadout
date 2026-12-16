import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, delimiter } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  isArmedServer, isCursorHostServer, isMappedServer, remoteOverflowStep, verifiedRemote,
} from './remote-target.mjs';
import { publishedRouting, withRouteInputs } from './route-inputs.mjs';
import { INPUTS, isRowId, RETIRED_ROWS, rowById, rowOutput, selectRow, ROUTE_ROWS, LABEL_POOLS } from './route-table.mjs';
export { LABEL_POOLS };

const effortOrder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const efforts = new Set(effortOrder);
const model = /^(?=.{1,128}$)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}(?:\[[A-Za-z0-9][A-Za-z0-9._-]{0,31}\])?$/;

export const MAX_CHATGPT_BROWSER_TABS = 5;
const burnReason = provider => 'published burn: ' + provider;
export const matchesModelId = (id, model) => id === model || typeof id === 'string' && id.startsWith(model + '[') && isValidModelId(id);

export function isValidModelId(value) {
  return typeof value === 'string' && model.test(value);
}

// Every route constant below is a view of a row of the one policy table (route-table.mjs); none restates a model,
// effort or Fast of its own.
export const FIXED_ROLE_ROUTES = Object.freeze({ scout: rowOutput('SCOUT') });
// Fixed routes a role ran before a change (retired rows). A route recorded as one of them still validates and launches
// on it; a new launch takes the current fixed route.
const retiredOutputs = key => Object.freeze(Object.fromEntries([...new Set(RETIRED_ROWS.filter(row => row[key]).map(row => row[key]))]
  .map(name => [name, Object.freeze(RETIRED_ROWS.filter(row => row[key] === name).map(row => row.output))])));
const FORMER_FIXED_ROLE_ROUTES = retiredOutputs('role');

// Class defaults and stop alternatives come from the same rows used for resolution.
const workerRowsByClass = ROUTE_ROWS.filter(r => r.source === 'task-default' && r.when.class.length === 1);
export const WORKER_DEFAULT_ROUTES = Object.freeze(Object.fromEntries(workerRowsByClass.map(r => [r.when.class[0], r.output])));
const codexStopRow = r => r.when.weekly?.includes('codex') && !r.when.scope;
export const CODEX_STOP_ROW_IDS = Object.freeze(Object.fromEntries(workerRowsByClass
  .filter(r => codexStopRow(r) && r.provider !== 'codex').map(r => [r.when.class[0], r.id])));
// Tri 2026-12-14: a native Codex stop row (SITES-STOP) keeps its class on native Codex at its own level while Codex is
// weekly-stopped. It is not a Claude stop row: it maps and validates like its class's native default, at its own level.
const NATIVE_STOP_ROUTES = Object.freeze(Object.fromEntries(workerRowsByClass
  .filter(r => codexStopRow(r) && r.provider === 'codex').map(r => [r.when.class[0], r.output])));
const nativeStopRule = route => {
  const kind = canonicalWorkerClass(route?.kind), rule = Object.hasOwn(NATIVE_STOP_ROUTES, kind ?? '') ? NATIVE_STOP_ROUTES[kind] : null;
  return rule && route.source === 'task-default' && route.effort === rule.effort && route.fastMode === rule.fastMode &&
    namesLabel(route.model, rule.label) ? rule : null;
};
const CODEX_STOP_ROUTES = Object.freeze(Object.fromEntries(Object.entries(CODEX_STOP_ROW_IDS).map(([kind, id]) => [kind, rowOutput(id)])));
// A stop row's former shapes (retired rows): a lane recorded on one still validates and rebuilds on it under its row id.
const FORMER_CODEX_STOP_ROUTES = Object.freeze({ research: Object.freeze([rowOutput('R-RESEARCH-STOP-FABLE')]) });
// The stop rule a route has the shape of: its class's current stop row, else a former one; null when neither.
const codexStopRule = route => {
  const kind = canonicalWorkerClass(route?.kind);
  if (route?.source !== 'task-default' || !Object.hasOwn(CODEX_STOP_ROUTES, kind ?? '')) return null;
  return [CODEX_STOP_ROUTES[kind], ...(FORMER_CODEX_STOP_ROUTES[kind] ?? [])].find(rule => route.effort === rule.effort &&
    route.fastMode === rule.fastMode && exactClaudeModel(route.model, rule)) ?? null;
};
const codexStopReason = (kind, rule) => `${kind} ${rule.label} ${rule.effort}, Fast off (codex weekly stop)`;
// An exact Claude model id for a rule: a fleet claude- id that is not GPT or web, exactly the rule's model when it names
// one, else one naming its label.
const exactClaudeModel = (model, rule) => /^fleet\/claude-[^/\s]+$/.test(model ?? '') && !GPT_WEB_MODEL.test(model) &&
  (rule.model ? matchesModelId(model, rule.model) : namesLabel(model, rule.label));
// The one catalog row serving a Claude rule under a Codex stop: exactly one row carries the label (a duplicate label
// refuses, whatever its levels), exactly one row across all labels has its model identity (its id with or without the
// provider prefix), its id is an exact Claude model for the rule, and it serves the rule's effort; else null. Stop
// selection, materialization and every fresh managed or in-place launch of a stop route use it.
export function exactClaudeRow(rows, rule) {
  const list = Array.isArray(rows) ? rows : [];
  const labelled = list.filter(row => row?.label === rule.label);
  const row = labelled.length === 1 ? labelled[0] : null;
  return row && row.isSelectable !== false && typeof row.id === 'string' && exactClaudeModel(row.id, rule) &&
    list.filter(other => typeof other?.id === 'string' && nativeModelId(other.id) === nativeModelId(row.id)).length === 1 &&
    row.thinkingOptions?.some(option => option?.id === rule.effort) ? row : null;
}
// A route selected under a Codex stop takes the exact admission: the stop classes' rows and stopped ordinary code.
const stopAdmission = route => codexStopRoute(route) || (ordinaryCodeRoute(route) && [ORDINARY_OPUS_STOP_REASON, STOP_XH_REASON, QUOTA_OPUS_REASON].includes(route.reason));
export const codexStopRoute = route => codexStopRule(route) != null;
// Decision 448: a review or review-security lane of a task whose recorded code lanes ran an Anthropic model takes the
// exact Pi Sol row of its class (REV-SOL, RSEC-SOL), recorded as a task default like the ordinary code row.
export const SOL_REVIEW_ROUTES = Object.freeze({ review: rowOutput('REV-SOL'), 'review-security': rowOutput('RSEC-SOL') });
export const CODE_SCOPES = Object.freeze(['ordinary', 'preserved']);
// Opus medium was the on-pace ordinary code default until the owner's 2026-12-08 frontier pick; now a retired row read
// only for recorded lanes and the Claude quota preference's served check.
export const ORDINARY_OPUS_ROUTE = rowOutput('CODE-ORD-OPUS');
const ORDINARY_OPUS_REASON = 'code default Opus medium, Fast off (Claude on pace)';
// Stopped-Codex ordinary code (CODE-STOP-OPUS, Tri 2026-12-14); lanes recorded on its former xhigh (CODE-STOP-XH) still replay.
export const ORDINARY_OPUS_STOP_REASON = 'code default Opus medium, Fast off (codex weekly stop)';
const STOP_XH_REASON = 'code default Opus xhigh, Fast off (codex weekly stop)';
// The Opus medium output under a claude quota preference (owner 2026-12-11, row CODE-QUOTA-OPUS).
const QUOTA_OPUS_REASON = 'code default Opus medium, Fast off (published quota preference)';
const STOP_XH = rowOutput('CODE-STOP-XH');
export const stopReplacementReason = model => `code replacement ${model} high, Fast off (codex weekly stop)`;
export const ORDINARY_CODE_ROUTE = rowOutput('CODE-ORD');
// The ordinary code default requires the exact Astra 6.3 catalog id.
export const ORDINARY_CODE_MODEL = ORDINARY_CODE_ROUTE.model;
export const ORDINARY_CODE_REASON = 'code default Astra medium, Fast off (ordinary OPC code, C63b)';
// Former ordinary GPT defaults still validate and rebuild for their recorded lanes.
const formerOrdinaryCodeRule = model => FORMER_ORDINARY_CODE_ROUTES.find(rule => rule.model === model);
const FORMER_ORDINARY_CODE_ROUTES = ['R-CODE-ORD-SOL', 'R-CODE-ORD-ASTRA', 'R-CODE-ORD-TERRA'].map(rowOutput);
export const PRESERVED_CODE_REASON = 'code default Opus high, Fast off (preserved scope: UI build or OPN work, decision 411a)';
// Decision 359's subscription Opus turn keeps the shared Opus high code row whatever the code scope (row CP-P-OPUS).
export const PARITY_OPUS_REASON = 'code default Opus high, Fast off (Opus turn of the per-launcher alternation, decision 359)';
export const RSEC_ESCALATION_REASON = 'review-security escalation Opus xhigh, Fast off (after a recorded Sol-first review, decision 332)';
export const reviewFamily = model => /^fleet\/claude-/.test(model) ? 'claude' : /^fleet\/gpt-/.test(model) ? 'codex' : null;
const fallbackReviewReason = (kind, rule) => `${kind} recorded fallback family ${rule.label} ${rule.effort}, Fast off`;
const weeklyReviewReason = (kind, rule) => `${kind} default ${rule.label} ${rule.effort}, Fast off (${rule.label === 'Sol' ? 'claude' : 'codex'} weekly stop)`;
const QUOTA_REVIEW_REASON = 'review default Sol high, Fast off (published quota preference)';
const solReviewReason = (kind, rule) => `${kind} default ${rule.label} ${rule.effort}, Fast off (recorded Anthropic code lanes, decision 448)`;
export const WORKER_CLASS_ALIASES = Object.freeze({
  'code-bounded': 'code', 'test-fix': 'code', automation: 'code', mechanical: 'code',
  'review-critical': 'review', 'review-general': 'review', security: 'review-security',
  // Owner 2026-12-06: browser and computer use are one screen class.
  browser: 'screen', 'computer-use': 'screen', cuse: 'screen',
});
// The pre-7.53 ui class name, kept as a compatibility alias of ui-design.
const OWNER_RULE_ALIASES = Object.freeze({ ui: 'ui-design' });
export const canonicalWorkerClass = kind => Object.hasOwn(WORKER_CLASS_ALIASES, kind ?? '') ? WORKER_CLASS_ALIASES[kind]
  : Object.hasOwn(OWNER_RULE_ALIASES, kind ?? '') ? OWNER_RULE_ALIASES[kind] : kind;
// Reading a task must not depend on whether every recorded lane can still launch.
export function rejectRetiredClass(taskClass, route) {
  if (taskClass === 'browser-hard' || route?.kind === 'browser-hard') throw Error('browser-hard is retired; use --class screen');
}
const workerRule = kind => WORKER_DEFAULT_ROUTES[canonicalWorkerClass(kind)];
// Match ordinary task defaults without relaxing the preserved or owner-named code minimum.
export const ordinaryCodeRoute = route => route?.source === 'task-default' &&
  canonicalWorkerClass(route.kind) === 'code' && (matchesModelId(route.model, ORDINARY_CODE_MODEL) || formerOrdinaryCodeRule(route.model) != null ||
    matchesModelId(route.model, ORDINARY_OPUS_ROUTE.model) && route.fastMode === false && (route.effort === STOP_XH.effort ? [STOP_XH_REASON, burnReason('claude')]
      : route.effort === ORDINARY_OPUS_ROUTE.effort ? [ORDINARY_OPUS_REASON, ORDINARY_OPUS_STOP_REASON, QUOTA_OPUS_REASON, burnReason('claude')] : []).includes(route.reason));
// A review task default on exactly its class's Sol row model (decision 448) is checked against that row.
export const solReviewRoute = route => route?.source === 'task-default' &&
  Object.hasOwn(SOL_REVIEW_ROUTES, canonicalWorkerClass(route.kind) ?? '') &&
  matchesModelId(route.model, SOL_REVIEW_ROUTES[canonicalWorkerClass(route.kind)].model) &&
  (route.reason === burnReason('codex') || (route.kind === 'review' && route.reason === QUOTA_REVIEW_REASON) ||
    [solReviewReason, weeklyReviewReason, fallbackReviewReason].some(reason => route.reason === reason(canonicalWorkerClass(route.kind), SOL_REVIEW_ROUTES[canonicalWorkerClass(route.kind)])));
const defaultRule = route => ordinaryCodeRoute(route) ? (matchesModelId(route.model, ORDINARY_CODE_MODEL) ? ORDINARY_CODE_ROUTE
  : formerOrdinaryCodeRule(route.model) ?? (route.effort === STOP_XH.effort ? STOP_XH : ORDINARY_OPUS_ROUTE))
  : codexStopRoute(route) ? codexStopRule(route) : solReviewRoute(route) ? SOL_REVIEW_ROUTES[canonicalWorkerClass(route.kind)]
    : nativeStopRule(route) ?? workerRule(route?.kind);
// A rule's catalog row: for a row with an exact model (ordinary code, Sol review) the one row whose id is exactly that
// model and whose label is the row's, for any other rule the one row with its label.
function ruleRow(rows, rule, exact = false) {
  if (exact || Object.values(CODEX_STOP_ROUTES).includes(rule) || Object.values(FORMER_CODEX_STOP_ROUTES).flat().includes(rule)) {
    const row = exactClaudeRow(rows, rule);
    if (!row) throw Error(`catalog must serve exactly one Claude ${rule.label} row at ${rule.effort} thinking`);
    return row;
  }
  if (!rule.model) return resolveCatalogLabel(rows, rule.label);
  const matches = rows?.filter(row => matchesModelId(row?.id, rule.model) && row.label === rule.label && row.isSelectable !== false) || [];
  if ([WORKER_DEFAULT_ROUTES.watcher, WORKER_DEFAULT_ROUTES['call-coach']].includes(rule) &&
      matches.length === 1 && rows.some(row => row?.id === rule.model && row.label !== rule.label)) {
    throw Error(`catalog must have exactly one ${rule.model} row`);
  }
  if (matches.length !== 1) throw Error(`catalog must have exactly one ${rule.model} row labelled ${rule.label} (found ${matches.length})`);
  return matches[0];
}
// Default routes a class ran before a class-table change (retired rows). A lane recorded as that exact default still
// rebuilds on it, any route on that label in the class keeps its Fast rule, and no new task default takes it.
const FORMER_CLASS_ROUTES = retiredOutputs('class');
// Each label draws on one provider's quota pool.
// Owner rules for whole lanes. They resolve to owner-explicit routes, so nothing adjusts them.
// ui-design (read-only spec and static mockup) and ui-check (read-only compare of after-screenshots to the mockup) are
// Fable lanes, like the plan class; the build goes to a code lane (owner rule).
const FABLE_RULE = Object.freeze({ label: rowOutput('UI').label, effort: rowOutput('UI').effort, fastMode: rowOutput('UI').fastMode });
export const OWNER_RULE_ROUTES = Object.freeze({
  'ui-design': Object.freeze({ ...FABLE_RULE, reason: 'ui-design: owner rule, Fable high, no GPT, read-only' }),
  'ui-check': Object.freeze({ ...FABLE_RULE, reason: 'ui-check: owner rule, Fable high, no GPT, read-only' }),
});
export const UI_CLASSES = Object.freeze(Object.keys(OWNER_RULE_ROUTES));
const uiClass = kind => UI_CLASSES.includes(canonicalWorkerClass(kind));
// UI work never uses GPT models or the ChatGPT web lane (owner rule).
export const GPT_WEB_LABELS = Object.freeze(['Sol', 'Terra', 'Luna', 'Astra', 'Web Pro', 'Web Extra']);
const GPT_WEB_MODEL = /(?:^|\/)(?:gpt-|chatgpt-web\/)/i;
export function isGptOrWebRoute(route, catalog = null) {
  const rows = Array.isArray(catalog) ? catalog : catalog?.pi;
  // A task default takes its class's label, unless it is a recorded former default of another label (an Opus
  // review-security lane from before decision 332).
  const label = route?.label ?? (route?.source === 'task-default' && !formerClassRoute(route, route.kind, rows) ? defaultRule(route)?.label
    : rows?.find(row => row.id === route?.model || row.id?.slice(row.id.indexOf('/') + 1) === route?.model)?.label);
  return GPT_WEB_LABELS.includes(label) || GPT_WEB_MODEL.test(route?.model ?? '');
}

// A class whose label is a Claude model never runs a GPT or web model, whatever a route claims.
const claudeClassOnGptModel = (rule, route) => !GPT_WEB_LABELS.includes(rule.label) && GPT_WEB_MODEL.test(route.model);
// A catalog row serves a model named by its full id or by its id without the provider prefix.
const namesRow = (row, model) => row.id === model || row.id?.slice(row.id.indexOf('/') + 1) === model;

// Suggestions are diagnostics only. Never replace the caller's model with a near match.
export function requireCatalogId(provider, model, rows) {
  const ids = (rows ?? []).filter(row => row?.isSelectable !== false && typeof row?.id === 'string').map(row => row.id);
  if (ids.includes(model)) return;
  const basename = id => id.split('/').at(-1).replace(/\[.*\]$/, '');
  const matches = ids.filter(id => basename(id) === basename(model));
  throw Error(`${provider} catalog does not serve exact model id ${model}; closest ids: ${matches.join(', ') || 'none'}`);
}

// Keep the broad web guard for historical and opaque routes as well as the retired models.
export function requireWorkerModel(model, catalog = null) {
  const rows = Array.isArray(catalog) ? catalog : catalog?.pi;
  if (/(?:^|\/)(?:webxh|web-xh|webpro|web-pro|web-extra)$/i.test(model ?? '') ||
      /(?:^|\/)chatgpt-web\//i.test(model ?? '') ||
      rows?.some(row => namesRow(row, model) && (/^Web(?:\s|$)/i.test(row.label ?? '') ||
        /(?:^|\/)chatgpt-web\//i.test(row.id ?? '')))) {
    throw Error('chatgpt-web models cannot be used by Workers');
  }
}

// A model id names a catalog label as one of its tokens, as fleet/claude-opus-5-5 and claude-opus-5-5[1m] name Opus.
const namesLabel = (model, label) => new RegExp(`(?:^|[/._-])${label.toLowerCase()}(?:$|[/._[-])`, 'i').test(model ?? '');
// A GPT or web model by its name or, with a catalog, by its row's label; never by a class table.
const isGptOrWebModel = (model, rows) => GPT_WEB_MODEL.test(model ?? '') ||
  GPT_WEB_LABELS.includes(rows?.find(row => namesRow(row, model))?.label);

// A ui-design or ui-check lane records and launches only Fable high, Fast off, never a GPT or web model (owner rule).
// With a catalog the model must be its Fable row; without one (a brief, a record) the model id must name Fable.
export function isUiRoute(route, catalog = null) {
  const rule = FABLE_RULE, rows = Array.isArray(catalog) ? catalog : catalog?.pi;
  return route?.effort === rule.effort && route.fastMode === rule.fastMode && !isGptOrWebModel(route.model, rows) &&
    (rows ? namesRow(resolveCatalogLabel(rows, rule.label), route.model) : namesLabel(route.model, rule.label));
}

// Fable runs only at high with Fast off, in any lane and for any route, classless or not (owner rule).
// A model is a label's by its catalog row or, without one, by its name.
const labelModel = (model, label, rows) => rows?.find(row => namesRow(row, model))?.label === label || namesLabel(model, label);
const isFableModel = (model, rows) => labelModel(model, FABLE_RULE.label, rows);
const fableProblem = (route, rows = null) => isFableModel(route?.model, rows) &&
  !(route.effort === FABLE_RULE.effort && route.fastMode === FABLE_RULE.fastMode) ? 'Fable runs only at high with Fast off' : null;
function requireFableRule(route, rows = null) {
  const problem = fableProblem(route, rows);
  if (problem) throw Error(`${problem} (owner rule)`);
}
// A Luna class (Fast on, owner 2026-11-17) takes no route with Fast off, owner-named or not, and neither does a route
// on a former Fast-on Luna label of its class (a watcher on Luna).
const FAST_REQUIRED_LABEL = rowOutput('SMOKE').label;
// Decision 452 compatibility: before 452 the PM-named Sol review commands recorded exactly this owner-named shape (no
// kind, so no class) with Fast on. A recorded lane of this shape launches Fast off unless its recorded reason is
// OWNER_FAST_REASON, which recording (route.mjs recordLane) writes only for a fresh resolveWorkerRoute authorization
// sealed to that exact task and lane, never from a caller's reason text; old records are immutable, so none has it.
const LEGACY_SOL_REVIEW = { model: SOL_REVIEW_ROUTES.review.model, efforts: Object.values(SOL_REVIEW_ROUTES).map(r => r.effort) };
export const OWNER_FAST_REASON = 'owner-named, never adjusted; Fast on named after decision 452';
export const legacySolReviewShape = route => route?.source === 'owner-explicit' && route.model === LEGACY_SOL_REVIEW.model &&
  LEGACY_SOL_REVIEW.efforts.includes(route.effort) && route.fastMode === true;
// A lane's recorded entry when it holds exactly this route, else null.
export const recordedRouteEntry = (task, lane, route) => {
  const entry = task?.routes && Object.hasOwn(task.routes, lane ?? '') ? task.routes[lane] : null;
  return entry && isDeepStrictEqual(entry.route, route) ? entry : null;
};
// The Fast a Worker launches with (decision 452): a Luna model runs Fast on; an owner-named route keeps its Fast, except a
// recorded legacy Sol review shape (above); any other source (a task default recorded Fast on by an earlier class table,
// such as decision 327 browser or Sol review) launches Fast off. entry is the lane's recorded entry (recordedRouteEntry)
// for a recorded lane, null for a fresh route. A route resolveWorkerRoute resolved for a recorded lane carries the lane's
// launch Fast in its live stamp. Records are read and replayed unchanged.
export function launchFastMode(route, catalog = null, entry = null) {
  if (route?.fastMode !== true || liveResolutions.get(route)?.launchFast === false) return false;
  // The exact retired Sol shape is decided before any catalog label, so a row relabelling its id as Luna never revives it.
  if (legacySolReviewShape(route)) return !(entry != null && isDeepStrictEqual(entry.route, route) && entry.reason !== OWNER_FAST_REASON);
  if (labelModel(route.model, FAST_REQUIRED_LABEL, Array.isArray(catalog) ? catalog : catalog?.pi)) return true;
  return route.source === 'owner-explicit';
}
const formerClassRoutes = (route, taskClass, rows) => {
  const kind = canonicalWorkerClass(taskClass);
  return (Object.hasOwn(FORMER_CLASS_ROUTES, kind ?? '') ? FORMER_CLASS_ROUTES[kind] : [])
    .filter(former => labelModel(route?.model, former.label, rows));
};
const formerClassRoute = (route, taskClass, rows) => formerClassRoutes(route, taskClass, rows)[0];
function classFastProblem(route, taskClass, rows = null) {
  const kind = canonicalWorkerClass(taskClass), former = formerClassRoute(route, kind, rows);
  if (route?.fastMode === true || ((codexStopRoute(route) || nativeStopRule(route)) && canonicalWorkerClass(route.kind) === kind)) return null;
  const rule = WORKER_DEFAULT_ROUTES[kind];
  if (rule?.fastMode && rule.label === FAST_REQUIRED_LABEL) return `the ${kind} class runs Fast on (owner 2026-11-17)`;
  return former?.fastMode && former.label === FAST_REQUIRED_LABEL ? `a ${kind} route on ${former.label} runs Fast on (owner 2026-11-17)` : null;
}

// The owner's hard rules for a lane class bind every route, whatever its source says: ui-design and ui-check are exactly
// Fable high, Fast off, these classes never run a GPT or web model (code admits only its ordinary Terra default, recorded Sol or Astra defaults, and the
// off-pace backup), Fable never runs at another level, a Fast-on class
// never runs Fast off, and no route runs below its class minimum. Inside them an owner-named route keeps its model and
// effort. A class in FORMER_CLASS_MINIMUMS keeps a lower floor than its default for the routes it names there.
const CLAUDE_ONLY_CLASSES = Object.freeze(['code']);
// A class's floor below its default: review-security ran only non-GPT routes at high or above before decision 332 (an
// Opus, Sonnet or Fable lane), and those recorded non-GPT lanes still rebuild (gpt: false, fresh: false); review keeps
// its high floor for any model, fresh or recorded, under the owner's 2026-12-08 Opus xhigh default, so recorded Opus or
// Sol high lanes and owner-named high review routes stay as they were.
// screen ran Sol medium before the owner's 2026-12-08 Terra high default: recorded lanes still rebuild, and an owner-named
// screen route at medium stays valid fresh too. Recorded watchers can predate Terra medium.
const FORMER_CLASS_MINIMUMS = Object.freeze({ 'review-security': Object.freeze({ effort: 'high', gpt: false, fresh: false }),
  screen: Object.freeze({ effort: 'medium', gpt: true, fresh: true }),
  watcher: Object.freeze({ effort: 'low', gpt: true, fresh: false }),
  review: Object.freeze({ effort: 'high', gpt: true, fresh: true }) });
function laneProblem(route, taskClass, rows, recorded = false) {
  taskClass = canonicalWorkerClass(taskClass);
  if ((route.source === 'task-default' || route.source === 'burn') && canonicalWorkerClass(route.kind) !== taskClass) return `it is a ${route.kind} route`;
  if (route.source === 'burn') return null;
  if (offPaceRoute(route)) {
    if (route.kind !== taskClass) return `it is a ${route.kind} route`;
    if (unapprovedOffPace(route)) return `recorded ${route.source} is not its approved runtime`;
  }
  if (devinFirstRoute(route)) {
    if (route.kind !== taskClass) return `it is a ${route.kind} route`;
    if (unapprovedDevinFirst(route)) return `recorded ${route.source} is not its approved runtime`;
  }
  const offPace = offPaceRoute(route), devinFirst = devinFirstRoute(route);
  if (uiClass(taskClass)) return offPace || devinFirst || isUiRoute(route, rows) ? null : `a ${taskClass} lane runs only Fable high, Fast off`;
  const ownerRule = fableProblem(route, rows) ?? classFastProblem(route, taskClass, rows);
  if (ownerRule) return ownerRule;
  // Ordinary code uses its selected row's minimum.
  const ordinary = taskClass === 'code' && ordinaryCodeRoute(route);
  // A Sol review row (decision 448, quota preference, weekly switch) keeps its own high level under the Opus xhigh default,
  // and a Codex-stop row its own level under its class default (watcher Sonnet low under medium).
  const rule = ordinary || ((solReviewRoute(route) || codexStopRoute(route) || nativeStopRule(route)) && canonicalWorkerClass(route.kind) === taskClass)
    ? defaultRule(route) : WORKER_DEFAULT_ROUTES[taskClass];
  // The other GPT exception: the exact off-pace backup in an eligible off-pace class, which records only through its
  // admitted off-pace resolution and launches only from its own recorded lane (owner decisions 310, 316, 393a).
  const backup = (route.source === 'pace-backup' || route.source === CURSOR_OVERFLOW_SOURCE) && offPace;
  if (CLAUDE_ONLY_CLASSES.includes(taskClass) && isGptOrWebModel(route.model, rows) && !backup && !ordinary) {
    return `${route.model} is a GPT or web model and the ${taskClass} class runs ${rule.label}`;
  }
  // The backup's medium is the owner's own level for it (2026-11-21), below the class minimum by decision.
  const formerMinimum = Object.hasOwn(FORMER_CLASS_MINIMUMS, taskClass) ? FORMER_CLASS_MINIMUMS[taskClass] : null;
  const former = (recorded || formerMinimum?.fresh) && formerMinimum && (formerMinimum.gpt || !isGptOrWebModel(route.model, rows))
    ? formerMinimum.effort : rule.effort;
  const minimum = Math.min(effortOrder.indexOf(rule.effort), effortOrder.indexOf(former));
  return !backup && effortOrder.indexOf(route.effort) < minimum
    ? `effort ${route.effort} is below the ${taskClass} minimum ${effortOrder[minimum]}` : null;
}
const knownClass = taskClass => Object.hasOwn(WORKER_DEFAULT_ROUTES, canonicalWorkerClass(taskClass) ?? '') || uiClass(taskClass);
// A task default runs its class's own model: with a catalog exactly the class's row, without one a model id that names
// the class's label (the name rule of the UI check), failing closed.
function defaultIdentityProblem(route, rows) {
  const rule = defaultRule(route);
  if (rows) return classModelId(route.kind, ruleRow(rows, rule, stopAdmission(route)).id) === classModelId(route.kind, route.model) ? null : `${route.model} is not the ${route.kind} class's ${rule.label} model`;
  return namesLabel(route.model, rule.label) ? null : `${route.model} does not name the ${route.kind} class's ${rule.label} model`;
}

// A fresh lane's route checked against its intended class (recording, and a launch with no recorded route); with
// recorded, a lane's recorded route checked against the class it was recorded for (route.mjs replaying its flags).
export function validateLaneClass(route, taskClass, catalog = null, { recorded = false } = {}) {
  taskClass = canonicalWorkerClass(taskClass);
  if (!knownClass(taskClass)) throw workerRouteUnresolved();
  const rows = workerRows(catalog);
  const problem = laneProblem(route, taskClass, rows, recorded) ?? (route.source === 'task-default' ? defaultIdentityProblem(route, rows) : null);
  if (problem) throw Error(`${taskClass} lane refuses this Worker route: ${problem}`);
}

// One route per lane: once a lane has a recorded route, the request, brief, and recording paths take only that route.
// Returns the lane's record entry, or null for a fresh lane.
export function recordedLaneEntry(task, lane, route) {
  const entry = task?.routes && Object.hasOwn(task.routes, lane ?? '') ? task.routes[lane] : null;
  if (entry && !isDeepStrictEqual(entry.route, route)) throw Error(`lane ${lane} already has a recorded route; repairs and resumes reuse it`);
  return entry;
}

const classReason = (kind, rule) => `${kind} default ${rule.label} ${rule.effort}, Fast ${rule.fastMode ? 'on' : 'off'}`;

// The one-line reason recorded with a Worker route and shown in its brief.
export const routeReason = route => route.reason ?? (legacySolReviewShape(route) ? OWNER_FAST_REASON : 'owner-named, never adjusted');

// Screen and Sites have standing native Codex authorization; other native Workers need a task owner decision.
export const NATIVE_CLASS_AUTHORIZATION = Object.freeze({ screen: 'owner 2026-12-06', sites: 'owner 2026-11-17' });
const browserClass = kind => Object.hasOwn(NATIVE_CLASS_AUTHORIZATION, canonicalWorkerClass(kind) ?? '');
// A browser-class route that runs native Codex: every one except a browser class's Pi Sonnet Codex-stop row.
const nativeBrowserRoute = (route, taskClass) => browserClass(routeClass(route, taskClass)) && !codexStopRoute(route);
const workerRows = catalog => Array.isArray(catalog) ? catalog : catalog?.pi;
const nativeModelId = id => id.slice(id.indexOf('/') + 1);
const classModelId = (kind, id) => browserClass(kind) ? nativeModelId(id) : id;
const routeClass = (route, taskClass) => taskClass ?? (route?.source === 'task-default' ? route.kind : null);
export const NATIVE_WORKER_AUTHORIZATION = 'owner-explicit';

function requireNativeAuthorization(provider, nativeAuthorization, reason) {
  if (nativeAuthorization !== NATIVE_WORKER_AUTHORIZATION) {
    throw Error(`${reason}; Workers run on Pi only, and a native ${provider.split('/')[0]} Worker needs an explicit owner authorization for this task`);
  }
}

export function resolveCatalogLabel(catalog, label) {
  const matches = catalog?.filter(row => row.label === label) || [];
  if (matches.length !== 1) throw Error(`catalog label ${label} must have exactly one row (found ${matches.length})`);
  return matches[0];
}

export function materializeFixedRoute(role, catalog, surface = 'pi') {
  if (!Object.hasOwn(FIXED_ROLE_ROUTES, role)) throw Error(`unknown fixed role: ${role}`);
  return materializeRule(FIXED_ROLE_ROUTES[role], catalog, surface);
}

// Maps a fixed-role rule that validateFixedRoute returned (the current route or a former approved one) to the catalog.
function materializeRule(rule, catalog, surface) {
  const provider = surface === 'pi' ? 'pi' : rule.fallbackProvider;
  const rows = Array.isArray(catalog) && surface === 'pi' ? catalog : catalog?.[provider];
  const row = resolveCatalogLabel(rows, rule.label);
  if (rule.effort && !row.thinkingOptions?.some(option => option.id === rule.effort)) {
    throw Error(`${rule.label} does not serve required thinking ${rule.effort}; use an explicitly selected fallback catalog`);
  }
  return { ...rule, model: row.id, provider: `${provider}/${row.id}` };
}

// While Claude is off pace (owner decision 314a, 2026-11-21; extended to default plan, ui-design and ui-check by
// Native Antigravity profiles are PM-only. Replacement receipts are historical records, not launch authority.
export const RETIRED_REPLACEMENT = 'Antigravity Worker replacement retired; preserve this record and resolve a new lane';
export const OFF_PACE_CLASSES = Object.freeze(['code']);
export const LEGACY_OFF_PACE_CLASSES = Object.freeze(['code', 'plan', 'ui-design', 'ui-check']);
export const DEVIN_FIRST_CLASSES = Object.freeze(['code', 'plan', 'ui-design', 'ui-check']);
export const OPUS_REPLACEMENT_RUNTIME = rowOutput('CP-F-OH');
export const REPLACEMENT_RUNTIME = rowOutput('CP-F-NH');
// These IDs still identify the two pools when checking backup eligibility.
export const REPLACEMENT_RUNTIMES = Object.freeze([REPLACEMENT_RUNTIME, OPUS_REPLACEMENT_RUNTIME]);
export const replacementRuntimeForModel = id => REPLACEMENT_RUNTIMES.find(rt => rt.model === id) ?? null;
// Stable wire keys for the publisher and raw quota files only, never provider IDs or proof of effort.
const AGY_POOLS = new Map(REPLACEMENT_RUNTIMES.map(rt => [rt.model, rt.model + '-' + rt.effort]));
export const agyPool = model => AGY_POOLS.get(model);
export function servesExactEffort(rows, provider, model, effort) {
  if (!Array.isArray(rows)) return false;
  const matches = rows.filter(row => row?.id === model);
  const row = matches[0];
  return matches.length === 1 && (row.provider == null || row.provider === provider) &&
    Array.isArray(row.thinkingOptions) && row.thinkingOptions.filter(option => option?.id === effort).length === 1;
}

// Match both generations of historical parity receipts.
export const OPUS_PARITY_REASON = 'code equal default, agy turn of the per-launcher subscription Opus and agy alternation: agy Opus high on the verified Antigravity runtime';
export const PARITY_REASON = 'code equal default, Neon turn of the per-launcher Opus and Neon alternation: Neon high on the verified Antigravity runtime';

const isParityReason = reason => [PARITY_REASON, OPUS_PARITY_REASON].some(text =>
  reason === text || reason === text.replace('Antigravity runtime', 'ACP runtime'));
// The backup when both agy models cannot launch (owner decisions 310, 316, 393a, medium per owner 2026-11-21): Pi Sol
// medium, Fast off, the one GPT route an eligible off-pace lane may run, and only as a lane recorded with this source
// and its class's approved reason, while off pace or (for code) on a decision 359 agy turn (route.mjs).
export const PACE_BACKUP_RUNTIME = rowOutput('CP-F-SOL');
export const PACE_BACKUP_REASON = 'code backup while Claude is off pace and Neon cannot launch: Sol medium, Fast off';
export const paceBackupReason = kind => kind === 'code' ? PACE_BACKUP_REASON
  : LEGACY_OFF_PACE_CLASSES.includes(kind)
    ? `${kind} backup while Claude is off pace and Neon cannot launch: Sol medium, Fast off` : null;
// The same backup taken on a decision 359 agy turn, only with fresh evidence/holds that both agy models cannot launch.
export const PARITY_BACKUP_REASON = 'code backup on a Neon turn of the per-launcher alternation when Neon cannot launch: Sol medium, Fast off';
const approvedBackupReasons = kind => kind === 'code' ? [PACE_BACKUP_REASON, PARITY_BACKUP_REASON]
  : LEGACY_OFF_PACE_CLASSES.includes(kind) ? [paceBackupReason(kind)] : [];
// Decision 398a: the existing native Cursor overflow workflow (319b/320a) bound to the launch gate. Only an eligible
// bounded remote code lane, only after both agy models are held or positively unavailable on the authenticated target, and
// before Sol medium. Explicit cursor/gemini-4-neon, model-fixed thinking, 300k context, Fast off, no Max or Auto.
export const CURSOR_OVERFLOW_SOURCE = 'cursor-overflow';
export const CURSOR_OVERFLOW_RUNTIME = rowOutput('CP-F-CUR');
export const CURSOR_OVERFLOW_REASON = 'code overflow while Claude is off pace and both agy models cannot launch: Cursor Neon, 300k context, Fast off, no Max or Auto';
// Policy constants: an authenticated fresh reading of the Cursor pool the lane's model draws (Neon is a third-party model) (the stock `paseo usage` report of source cursor,
// last success within the max age) must be strictly below this used percentage.
export const CURSOR_USAGE_MAX_USED_PCT = 98;
export const CURSOR_USAGE_MAX_AGE_MS = 10 * 60 * 1000;
export const CURSOR_USAGE_SOURCE = 'cursor';
export const CURSOR_USAGE_WINDOW = 'third_party_usage';
// The existing bounded native Cursor path runs only on the configured Cursor host entry (remote-target.mjs), a linux host.
export const CURSOR_HOST_PLATFORM = 'linux';
// The overflows the Cursor host serves, in ladder order, under one eligibility gate and usage policy (Tri 2026-12-16):
// Cursor, then the second Grok Build account. usage names the stock `paseo usage` report and window each one reads.
export const GROK_OVERFLOW_REASON = 'code overflow while Claude is off pace, both agy models cannot launch and Cursor is not available: Grok 4.7, Fast off';
export const CURSOR_HOST_OVERFLOWS = Object.freeze([
  { suffix: 'CUR', step: 'cursor', runtime: CURSOR_OVERFLOW_RUNTIME, reason: CURSOR_OVERFLOW_REASON,
    usage: { source: CURSOR_USAGE_SOURCE, window: CURSOR_USAGE_WINDOW } },
  { suffix: 'GRK', step: 'grok', runtime: rowOutput('CP-F-GRK'), reason: GROK_OVERFLOW_REASON,
    usage: { source: 'grok-xsub', window: 'weekly' } },
].map(entry => Object.freeze({ ...entry, usage: Object.freeze(entry.usage) })));
export const overflowByProvider = provider => CURSOR_HOST_OVERFLOWS.find(entry => entry.runtime.provider === provider) ?? null;
export const overflowByModel = model => CURSOR_HOST_OVERFLOWS.find(entry => entry.runtime.model === model) ?? null;
const CURSOR_EXCLUSIONS_MAX = 64;
// owner/repo of a recorded task remote (https, ssh, or scp form), lowercased; null when it cannot be established.
export function taskProjectSlug(remote) {
  const m = typeof remote === 'string'
    ? /^(?:https?:\/\/[^/\s]+\/|ssh:\/\/[^/\s]+\/|[A-Za-z0-9._-]+@[^:/\s]+:)([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(remote.trim())
    : null;
  return m ? m[1].toLowerCase() : null;
}
// Decision 398a sensitivity gate, checked at admission, record, and launch: a code lane other than main, whose task
// record states payment_data === false, on the configured Cursor host, whose project ancestry is authenticated and not listed
// in the private routing.json cursorExcludedProjects (a valid non-empty list; empty or absent admits no Cursor). Ancestry is authenticated only when the task's
// checkout, read live with git, still has the recorded origin, and every agent of the launcher chain (PASEO_AGENT_ID and
// its ParentAgentId chain, read from the local daemon) reports its working directory; an exclusion token found in the
// project slug, origin, real checkout path, or any launcher's working directory excludes the lane. Anything that cannot be
// established fails closed. Returns null when eligible, else a reason code (never echoes project identifiers).
export function cursorEligibilityProblem({ task, lane, kind, targetDaemon, doc = publishedRouting(), ancestry = undefined }) {
  if (canonicalWorkerClass(kind) !== 'code') return 'class';
  if (typeof lane !== 'string' || !lane || lane === 'main') return 'lane';
  if (!task || typeof task !== 'object' || task.ui === true || task.payment_data !== false) return 'sensitivity';
  if (!isCursorHostServer(targetDaemon)) return 'target';
  const excluded = cursorExclusions(doc);
  if (!excluded) return 'exclusions';
  const slug = taskProjectSlug(task.repository?.remote);
  const dir = task.repository?.working_directory;
  if (!slug || typeof dir !== 'string' || !dir) return 'project';
  let liveOrigin, realDir;
  try {
    realDir = realpathSync(dir);
    liveOrigin = execFileSync('git', ['-C', realDir, 'remote', 'get-url', 'origin'],
      { timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 1 << 16 }).trim();
  } catch { return 'project'; } // probe-ok: fails closed, an unreadable checkout or origin admits no Cursor lane; expires 2027-05-22
  if (liveOrigin !== task.repository.remote) return 'project';
  if (ancestry === undefined) ancestry = launcherAncestry();
  if (!Array.isArray(ancestry) || !ancestry.length || ancestry[0].id !== process.env.PASEO_AGENT_ID ||
      ancestry.some(agent => typeof agent?.cwd !== 'string' || !isAbsolute(agent.cwd))) return 'ancestry';
  if (cursorExcludedHit(excluded, [slug, liveOrigin, realDir, ...ancestry.map(agent => agent.cwd)])) return 'excluded';
  if (!offPaceLaunchAllowed(doc, ancestry.map(agent => agent.id))) return 'launcher';
  return null;
}
// The valid non-empty cursorExcludedProjects list, else null (no Cursor).
function cursorExclusions(doc) {
  const excluded = doc?.cursorExcludedProjects;
  return Array.isArray(excluded) && excluded.length > 0 && excluded.length <= CURSOR_EXCLUSIONS_MAX &&
    excluded.every(entry => typeof entry === 'string' && entry.trim() && entry.length <= 256) ? excluded : null;
}
// Exclusion tokens and checked values compare case-insensitively with Windows and POSIX separators made equal, so the same
// published list excludes the same checkout on every host (decision 443a).
const exclusionForm = value => value.trim().toLowerCase().replaceAll('\\', '/');
const cursorExcludedHit = (excluded, values) => {
  const haystack = values.map(exclusionForm);
  return excluded.some(entry => { const token = exclusionForm(entry); return haystack.some(value => value.includes(token)); });
};
// Decision 398a at launch: the Cursor host worktree Cursor runs in, read on the authenticated launch connection, must have the task's
// recorded origin, and neither its origin, owner/repo, worktree path, nor project root may carry an exclusion token.
function cursorRemoteWorkspaceProblem(task, workspace, doc = publishedRouting()) {
  const excluded = cursorExclusions(doc);
  const { origin, cwd, projectRoot } = workspace ?? {};
  if (!excluded) return 'exclusions';
  if (typeof origin !== 'string' || typeof cwd !== 'string' || typeof projectRoot !== 'string' ||
      origin !== task?.repository?.remote) return 'project';
  const slug = taskProjectSlug(origin);
  if (!slug) return 'project';
  return cursorExcludedHit(excluded, [slug, origin, cwd, projectRoot]) ? 'excluded' : null;
}
// Devin-first Pi Opus High branch (Decision 397c/399a: positive fresh Config-owned devin-ready.json only).
export const DEVIN_FIRST_RUNTIME = rowOutput('DEVIN');
export const devinFirstReason = kind => DEVIN_FIRST_CLASSES.includes(kind)
  ? `${kind} Devin-first Pi Opus high, Fast off (positive fresh CPA signal)` : null;
const liveResolutions = new WeakMap();
export const stampLiveResolution = (route, meta) => liveResolutions.set(route, meta);
export const liveResolutionMeta = route => liveResolutions.get(route);
// Resolver-only policies outside the worker table: main-pm (read-only policy ladder) and opn-browser (the in-place mode
// of the screen class, keeping the screen class unchanged and never admitting a code GPT route).
// C54: PM policy only. No provider migration or live authorization.
const pmRow = rowById('PM-MAIN');
export const MAIN_PM_POLICY = Object.freeze({
  defaultRoute: Object.freeze({
    role: 'main-pm', source: pmRow.source, model: pmRow.output.model, effort: pmRow.output.effort, fastMode: pmRow.output.fastMode,
    reason: 'main-pm preference: native Neon medium, Fast off (resolver-only policy)',
  }),
  fallbackChain: pmRow.fallbackChain,
});
// Owner decision 412a: a fresh PM-started screen worker in place runs the OPNB row in the PM's own workspace, so it shares
// the Paseo browser; its model settings match the screen class (owner 2026-12-06; Terra high, owner 2026-12-08). No caller override changes the model, thinking, Fast, or workspace.
export const OPN_BROWSER_EXCEPTION = Object.freeze({
  ...rowOutput('OPNB'),
  reason: 'opn-browser in-place screen worker: native Codex gpt-6.1-terra high, Fast off, full-access (PM workspace, owner 412a; Terra high, owner 2026-12-08)',
});
// Its Codex weekly-stop row (OPNB-STOP, Config/Tri 12/08 browser stop gap): Pi Sonnet high, Fast off, in the PM's own
// workspace with the Paseo browser tools, only while the Pi catalog serves exactly that row.
export const OPN_BROWSER_STOP = Object.freeze({
  ...rowOutput('OPNB-STOP'),
  reason: 'opn-browser in-place screen worker: Pi Sonnet high, Fast off (codex weekly stop, Config/Tri 12/08 browser stop gap)',
});
export const opnBrowserStopRoute = route => route?.policy === 'opn-browser' && route.source === 'owner-explicit' &&
  route.model === OPN_BROWSER_STOP.model && route.effort === OPN_BROWSER_STOP.effort && route.fastMode === OPN_BROWSER_STOP.fastMode;
// The one native Codex catalog row (`paseo provider models codex`, unprefixed ids) serving the opn-browser model at its
// thinking; a Pi row such as fleet/gpt-6.1-terra never authorizes it.
export function resolveOpnBrowserRow(rows) {
  const { model, effort } = OPN_BROWSER_EXCEPTION;
  const served = (Array.isArray(rows) ? rows : []).filter(row => row?.id === model &&
    row.thinkingOptions?.some(option => option?.id === effort));
  if (served.length !== 1) {
    throw Error(`the catalog must serve exactly one native Codex ${model} at ${effort} thinking; the opn-browser lane stops`);
  }
  return served[0];
}
// The native Codex full-access mode, advertised exactly once (stock Paseo Codex may omit isUnattended on it) and with no
// other unattended mode beside it; anything else is ambiguous and stops the opn-browser lane.
export function selectOpnBrowserMode(capabilities) {
  const { modeId } = OPN_BROWSER_EXCEPTION;
  const modes = capabilities?.enabled === true && capabilities.status === 'available' && Array.isArray(capabilities.modes)
    ? capabilities.modes : null;
  const full = modes?.filter(mode => mode?.id === modeId) ?? [];
  if (full.length !== 1 || full[0].isUnattended === false ||
      modes.some(mode => mode?.isUnattended === true && mode.id !== modeId)) {
    throw Error(`native Codex must advertise exactly one ${modeId} mode and no other unattended mode; the opn-browser lane stops`);
  }
  return modeId;
}
// Whether a route is an opn-browser route: its policy marker, which survives the CLI's JSON so a parsed or pasted copy
// stays marked, or resolveWorkerRoute's live opn-browser stamp. No caller class, omitted or other, maps a marked route
// to Pi, to the browser class, or to a recorded or managed lane; only the live stamp authorizes an in-place launch.
export const isOpnBrowserRoute = route => route != null && typeof route === 'object' &&
  (route.policy === 'opn-browser' || liveResolutions.get(route)?.taskClass === 'opn-browser');
// Whether already-parsed JSON text repeats a key in any object, with escaped spellings decoded.
export function repeatsKey(text) {
  const objects = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const keys = objects.at(-1);
      if (keys && expectKey) {
        const key = JSON.parse(text.slice(i, end + 1));
        if (keys.has(key)) return true;
        keys.add(key);
        expectKey = false;
      }
      i = end;
    } else if (c === '{') { objects.push(new Set()); expectKey = true; }
    else if (c === '[') { objects.push(null); expectKey = false; }
    else if (c === '}' || c === ']') { objects.pop(); expectKey = false; }
    else if (c === ',') expectKey = objects.at(-1) != null;
  }
  return false;
}
// The user's local OPC routing file, ~/.config/opc/routing.json, parsed, or null: read only on a Mac, from a regular file
// (no symlink) owned by this user and writable by no one else, at most 1 MiB, with no repeated key anywhere. A raw
// producer reader for Config's publisher; route selection reads the published bundle (route-inputs.mjs) instead.
export function readLocalRouting() {
  return readOwnerJson(join(homedir(), '.config', 'opc', 'routing.json'));
}
// Any owner-only local OPC file read the same strict way (routing.json, the remote target mapping), or null.
export function readOwnerJson(path) {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return null;
  let text;
  try {
    const link = lstatSync(path);
    if (!link.isFile()) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.ino !== link.ino || stat.dev !== link.dev || stat.uid !== process.getuid() ||
          (stat.mode & 0o022) !== 0 || stat.size > 1 << 20) return null;
      text = readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
    const doc = JSON.parse(text);
    return doc && typeof doc === 'object' && !Array.isArray(doc) && !repeatsKey(text) ? doc : null;
  } catch { return null; } // probe-ok: fails closed, an unreadable routing file allows no off-pace route; expires 2027-05-22
}

// Excluded launchers, listed locally in the routing file as replacementExcludedLaunchers (agent id prefixes), never take
// an off-pace route, nor does anything they launch: the launching agent (PASEO_AGENT_ID) and its ParentAgentId chain on
// the local daemon, at most 16 agents, must all be readable and none may match. A missing or malformed list, or a chain
// that cannot be read in full, allows no off-pace route.
const MAX_LAUNCHER_CHAIN = 16;
// The deployed Paseo CLI: a stable @getpaseo/cli release, 0.18.1 or later, so the auto-update can move hosts to each new
// release without a pin here. On Windows it is the release package under %USERPROFILE%\AppData\Local\paseo-<version> that
// the npm shim runs (else the newest such package), run with this Node by absolute path (no cmd.exe, no PATH lookup). Elsewhere it is the first `paseo` in an absolute PATH directory
// outside the working checkout, run by absolute path; a relative PATH entry or a checkout-local command is never run.
// Returns {bin, root, version} (root and version: the @getpaseo/cli package, or null when the POSIX command is not a
// package bin) or throws.
export const PASEO_CLI_MIN = '0.18.1';
const compareRelease = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
const paseoRelease = v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) && compareRelease(v, PASEO_CLI_MIN) >= 0;
// Windows: the paseo-<version> release packages, the one the npm shim runs first, then newest first.
function windowsCliVersions() {
  let names = [];
  try { names = readdirSync(join(homedir(), 'AppData', 'Local')); }
  catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
  const found = names.map(name => /^paseo-(\d+\.\d+\.\d+)$/.exec(name)?.[1]).filter(paseoRelease).sort((a, b) => compareRelease(b, a));
  let shim = null;
  try { shim = /paseo-(\d+\.\d+\.\d+)[\\/]release/i.exec(readFileSync(join(homedir(), 'AppData', 'Roaming', 'npm', 'paseo.cmd'), 'utf8'))?.[1] ?? null; }
  catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
  return found.includes(shim) ? [shim, ...found.filter(v => v !== shim)] : found;
}
function posixCheckoutRoot() {
  // Discover the checkout containing cwd, not an ambient GIT_DIR or a Git executable chosen by PATH.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  try {
    const root = execFileSync('/usr/bin/git', ['rev-parse', '--show-toplevel'], {
      env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 2000,
    }).replace(/\n$/, '');
    if (!isAbsolute(root)) throw Error('Git returned no absolute checkout root');
    return realpathSync(root);
  } catch (error) {
    if (error.status === 128 && /^fatal: not a git repository\b/.test(error.stderr ?? '')) return null;
    throw error;
  }
}
function insideCheckout(root, path) {
  if (root == null) return false;
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}
function cliPackage(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return pkg?.name === '@getpaseo/cli' && paseoRelease(pkg.version) ? pkg.version : null;
}
export function trustedPaseo() {
  if (process.platform === 'win32') {
    for (const want of windowsCliVersions()) {
      const root = join(homedir(), 'AppData', 'Local', `paseo-${want}`, 'release', 'node_modules', '@getpaseo', 'cli');
      try { lstatSync(join(root, 'package.json')); }
      catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
      if (cliPackage(root) !== want) throw Error(`the deployed Paseo CLI under paseo-${want} is not @getpaseo/cli ${want}`);
      return Object.freeze({ bin: join(root, 'bin', 'paseo'), root, node: true, version: want });
    }
    throw Error(`no deployed Paseo CLI @getpaseo/cli ${PASEO_CLI_MIN} or later`);
  }
  const checkout = posixCheckoutRoot();
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir) || insideCheckout(checkout, dir)) continue;
    const bin = join(dir, 'paseo');
    let real;
    try { if (!lstatSync(bin).isFile() && !lstatSync(bin).isSymbolicLink()) continue; real = realpathSync(bin); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
    if (insideCheckout(checkout, real)) continue;
    const root = dirname(dirname(real));
    let version = null;
    try { version = real === join(root, 'bin', 'paseo') ? cliPackage(root) : null; } catch { version = null; } // probe-ok: a plain command is no SDK package, so the SDK refuses it; expires 2027-05-22
    return Object.freeze({ bin, root: version ? root : null, node: false, version });
  }
  throw Error('no installed paseo CLI in an absolute PATH directory');
}
// The local Paseo CLI's JSON output for fixed, validated arguments (never PASEO_HOST), from the trusted installed CLI.
// Throws when it cannot be run or read.
function localPaseoJson(args, maxBuffer) {
  if (!args.every(arg => /^[A-Za-z0-9-]{1,128}$/.test(arg))) throw Error('unsafe paseo argument');
  const env = { ...process.env };
  delete env.PASEO_HOST;
  const options = { env, timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer, windowsHide: true };
  const cli = trustedPaseo();
  return JSON.parse(cli.node ? execFileSync(process.execPath, [cli.bin, ...args], options) : execFileSync(cli.bin, args, options));
}
// The launcher chain as the local daemon reports it: [{id, cwd}] from PASEO_AGENT_ID up its ParentAgentId chain, or null.
export function launcherAncestry() {
  const chain = [];
  for (let id = process.env.PASEO_AGENT_ID; chain.length < MAX_LAUNCHER_CHAIN;) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]{8,128}$/.test(id)) return null;
    let agent;
    try {
      agent = localPaseoJson(['inspect', id, '--json'], 16 << 20);
    } catch { return null; } // probe-ok: fails closed, an unreadable launcher chain allows no off-pace route; expires 2027-05-22
    if (agent?.Id !== id) return null;
    chain.push(Object.freeze({ id, cwd: typeof agent.Cwd === 'string' ? agent.Cwd : null }));
    if (agent.ParentAgentId === '' || agent.ParentAgentId === null) return chain;
    id = agent.ParentAgentId;
  }
  return null;
}
export function launcherChain() {
  const ancestry = launcherAncestry();
  return ancestry ? ancestry.map(agent => agent.id) : null;
}
// chain: a launcher chain read earlier in this process (launcherChain), so a caller holding a lock need not wait on it.
export function offPaceLaunchAllowed(doc = publishedRouting(), chain = undefined) {
  const prefixes = doc?.replacementExcludedLaunchers;
  if (!Array.isArray(prefixes) || prefixes.some(prefix => typeof prefix !== 'string' || !prefix || prefix.length > 128)) return false;
  if (chain === undefined) chain = launcherChain();
  return Array.isArray(chain) && chain.length > 0 && chain[0] === process.env.PASEO_AGENT_ID &&
    !chain.some(id => prefixes.some(prefix => id.startsWith(prefix)));
}
// The local daemon's server id, read once per process from the local Paseo home's server-id file; no daemon call.
let serverId;
export function localServerId() {
  if (serverId === undefined) {
    try { serverId = readFileSync(join(process.env.PASEO_HOME || join(homedir(), '.paseo'), 'server-id'), 'utf8').trim(); } catch { serverId = null; }
    if (!isTargetId(serverId)) serverId = null;
  }
  return serverId;
}
export const localDaemonId = localServerId;
export const isReplacementMode = mode => mode === REPLACEMENT_RUNTIME.mode;

// A record or route that is not exactly the off-pace backup (class, model, thinking, Fast, reason).
const unapprovedBackup = route => !LEGACY_OFF_PACE_CLASSES.includes(route.kind) ||
  route.model !== PACE_BACKUP_RUNTIME.model || route.effort !== PACE_BACKUP_RUNTIME.effort ||
  route.fastMode !== PACE_BACKUP_RUNTIME.fastMode || !approvedBackupReasons(route.kind).includes(route.reason);
const unapprovedCursor = (route, overflow = overflowByProvider(route.receipt?.provider)) => !overflow || route.kind !== 'code' ||
  route.model !== overflow.runtime.model || route.effort !== null || route.fastMode !== false || route.reason !== overflow.reason;
const unapprovedOffPace = route => route.source === 'replacement' ||
  (route.source === CURSOR_OVERFLOW_SOURCE ? unapprovedCursor(route) : unapprovedBackup(route));
export const OFF_PACE_SOURCES = Object.freeze(['replacement', 'pace-backup', CURSOR_OVERFLOW_SOURCE]);
export const DEVIN_FIRST_SOURCE = 'devin-first';
const offPaceRoute = route => OFF_PACE_SOURCES.includes(route?.source);
const devinFirstRoute = route => route?.source === DEVIN_FIRST_SOURCE;
const unapprovedDevinFirst = route => !DEVIN_FIRST_CLASSES.includes(route.kind) ||
  route.model !== DEVIN_FIRST_RUNTIME.model || route.effort !== DEVIN_FIRST_RUNTIME.effort ||
  route.fastMode !== DEVIN_FIRST_RUNTIME.fastMode || route.reason !== devinFirstReason(route.kind);
export const isTargetId = value => typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value);
const exactKeys = (value, keys) => value != null && typeof value === 'object' && !Array.isArray(value) &&
  isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
// A recorded off-pace or devin-first route is checked for shape, like any record, so it stays readable;
// a launch also requires it to be exactly its approved runtime (validateLaunchedWorkerRoute).
function validateRecordedOffPace(route) {
  const cursor = route?.source === CURSOR_OVERFLOW_SOURCE;
  const allowedClasses = route?.source === DEVIN_FIRST_SOURCE ? DEVIN_FIRST_CLASSES : cursor ? ['code'] : LEGACY_OFF_PACE_CLASSES;
  if (!exactKeys(route, ['role', 'source', 'kind', 'model', 'effort', 'fastMode', 'reason', 'receipt']) ||
      route.role !== 'worker' || !allowedClasses.includes(route.kind) || !isValidModelId(route.model) ||
      !(cursor ? route.effort === null : efforts.has(route.effort)) ||
      route.fastMode !== false || typeof route.reason !== 'string' || !route.reason.trim()) {
    throw Error(`recorded ${route?.source} route required for worker`);
  }
  return Object.freeze({ model: route.model, effort: route.effort, fastMode: false, source: route.source, kind: route.kind,
    reason: route.reason, receipt: Object.freeze({ ...route.receipt }) });
}


// A remote launch attestation bound to exactly this managed workspace (id and path) and to the recorded placement: the
// branch and the worktree slug buildManagedWorkspaceRequest generated with it (opc/<stem> and opc-<stem>), decision 443a.
const generatedSlug = placement => /^opc\/[a-z0-9-]+-[0-9a-f]{16}$/.test(placement ?? '') ? `opc-${placement.slice(4)}` : null;
const remoteWorkspaceBound = (remote, workspace, placement) => remote?.workspace != null && generatedSlug(placement) != null &&
  remote.workspace.workspaceId === workspace?.workspaceId && remote.workspace.cwd === workspace?.cwd &&
  remote.workspace.branchName === placement && remote.workspace.worktreeSlug === generatedSlug(placement);


// A recorded Worker route comes from the owner or from a task-class default with its reason.
// A recorded route is checked for shape only, so a later class-table change never strands its task. A task default
// recorded before OPC 7.66 also carries a retired key, which is read and ignored.
const RETIRED_DEFAULT_KEY = 'pace';
export function validateRecordedWorkerRoute(route) {
  if (offPaceRoute(route) || devinFirstRoute(route)) return validateRecordedOffPace(route);
  const burn = route?.source === 'burn', taskDefault = route?.source === 'task-default' || burn;
  const retired = taskDefault && Object.hasOwn(route, RETIRED_DEFAULT_KEY) ? [RETIRED_DEFAULT_KEY] : [];
  const keys = ['role', 'source', 'model', 'effort', 'fastMode', ...(taskDefault ? ['kind', 'reason', ...retired] : []), ...(burn ? ['provider'] : [])];
  if (!route || typeof route !== 'object' || Array.isArray(route) || route.role !== 'worker' ||
      Object.keys(route).length !== keys.length || keys.some(key => !Object.hasOwn(route, key)) ||
      (route.source !== 'owner-explicit' && !taskDefault) || !isValidModelId(route.model) ||
      !efforts.has(route.effort) || typeof route.fastMode !== 'boolean' || (burn && route.provider !== 'antigravity') ||
      (taskDefault && (typeof route.kind !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(route.kind) ||
        typeof route.reason !== 'string' || !route.reason.trim() || /[\r\n]/.test(route.reason)))) {
    throw Error('recorded owner or task-default route required for worker');
  }
  return Object.freeze({ model: route.model, effort: route.effort, fastMode: route.fastMode, source: route.source,
    ...(taskDefault ? { kind: route.kind, reason: route.reason } : {}), ...(burn ? { provider: route.provider } : {}) });
}

// A route being recorded or launched must also match today's class table: class, Fast, and level, with no retired key.
// Fable at high with Fast off is checked on every new and launched route, not on reads, so a record stays readable.
function validateWorkerRoute(route) {
  requireWorkerModel(route?.model);
  const valid = validateRecordedWorkerRoute(route);
  requireFableRule(route);
  if (offPaceRoute(route)) {
    if (unapprovedOffPace(route)) throw Error(`a new ${route.source} route must be exactly its approved runtime`);
    return valid;
  }
  if (devinFirstRoute(route)) {
    if (unapprovedDevinFirst(route)) throw Error(`a new ${route.source} route must be exactly its approved runtime`);
    return valid;
  }
  const rule = defaultRule(route);
  if (route.source === 'task-default' && (!rule || route.fastMode !== rule.fastMode ||
      Object.hasOwn(route, RETIRED_DEFAULT_KEY) || route.effort !== rule.effort)) {
    throw Error('recorded owner or task-default route required for worker; a recorded lane rebuilds only with its ' +
      'destination task, lane, and class');
  }
  return valid;
}

// A recorded route rebuilds (repair, restart) only inside the owner's hard rules for the lane's class, whatever its source.
// A task default must also still be today's class: the class's catalog label (never a GPT or web model for a Claude
// class), the class's Fast, and, as the allowances for what a class-table change left behind, either Fast for a GPT
// class (Fast on recorded before GPT defaults went Fast off or under decision 327, Fast off recorded otherwise; the
// ordinary code Terra, Sol and Astra defaults, which only ever ran Fast off, keep no other; launchFastMode decides the launch) and any effort from
// the class minimum up to its ceiling, which the Pi catalog must still serve, or
// exactly a former default of the class (FORMER_CLASS_ROUTES). A Luna class lane recorded with Fast off is refused
// (owner 2026-11-17).
function validateRebuild(route, taskClass, rows) {
  taskClass = canonicalWorkerClass(taskClass);
  const valid = validateRecordedWorkerRoute(route);
  const rule = route?.source === 'task-default' && canonicalWorkerClass(route.kind) === taskClass ? defaultRule(route)
    : WORKER_DEFAULT_ROUTES[taskClass];
  const ceiling = rule && (rule.ceiling ?? rule.effort);
  const former = recordedFormerDefault(route, taskClass, rows);
  const problem = laneProblem(route, taskClass, rows, true) ?? (route.source !== 'task-default' || former ? null
    : route.fastMode !== rule.fastMode && (!GPT_WEB_LABELS.includes(rule.label) || ordinaryCodeRoute(route)) ? `Fast ${route.fastMode ? 'on' : 'off'} does not match the ${taskClass} class`
      : effortOrder.indexOf(route.effort) > effortOrder.indexOf(ceiling) ? `effort ${route.effort} is above the ${taskClass} ceiling ${ceiling}`
        : claudeClassOnGptModel(rule, route) ? `${route.model} is a GPT or web model and the ${taskClass} class runs ${rule.label}`
          : null);
  if (problem) throw Error(`recorded ${taskClass} Worker route cannot rebuild: ${problem}`);
  if (route.source !== 'task-default' || former) return valid;
  if (!rows) {
    const unnamed = defaultIdentityProblem(route, null);
    if (unnamed) throw Error(`recorded ${taskClass} Worker route cannot rebuild: ${unnamed}`);
    return valid;
  }
  const candidates = rows.filter(row => namesRow(row, route.model) ||
    (browserClass(taskClass) && nativeModelId(row.id) === nativeModelId(route.model)));
  if (!candidates.some(row => row.thinkingOptions?.some(option => option.id === route.effort))) {
    throw Error(`recorded ${route.kind} Worker route is no longer served: the Pi catalog ` +
      `${candidates.length ? `serves ${route.model} but not at ${route.effort} thinking` : `has no ${route.model}`}; ` +
      'this lane cannot relaunch on its recorded route, so resolve a route for a new lane');
  }
  if (classModelId(taskClass, ruleRow(rows, rule, rule === defaultRule(route) && stopAdmission(route)).id) !== classModelId(taskClass, route.model)) {
    throw Error(`recorded ${route.kind} Worker route cannot rebuild: ${route.model} is not the ${route.kind} class's ${rule.label} model`);
  }
  return valid;
}

// A recorded task default of the lane's class that is exactly a former default of that class (FORMER_CLASS_ROUTES),
// still served at its effort when a catalog is given. Only a lane with a recorded route may pass it. Like any recorded
// GPT default, a former GPT default recorded with Fast on still rebuilds, Fast off unless Luna (launchFastMode).
function recordedFormerDefault(route, taskClass, rows) {
  const kind = canonicalWorkerClass(taskClass);
  return route?.source === 'task-default' && canonicalWorkerClass(route.kind) === kind &&
    formerClassRoutes(route, kind, rows).some(former => route.effort === former.effort &&
      (!former.model || (route.model === former.model && route.fastMode === former.fastMode)) &&
      (route.fastMode === former.fastMode || (route.fastMode === true && GPT_WEB_LABELS.includes(former.label))) &&
      (!rows || rows.some(row => row.label === former.label && namesRow(row, route.model) &&
        row.thinkingOptions?.some(option => option.id === route.effort))));
}

// The Worker route a brief or request is built from, bound to its destination task (as readTask returns it), lane, and
// intended class when given. Task records are bookkeeping, not routing authority, so the class comes from the caller: a
// UI task's lanes are ui-design (the default) or ui-check, and any other bound lane names its taskClass. A lane with a recorded route takes only that route
// and rebuilds under validateRebuild; a fresh lane is checked as new and against its class.
function validateLaunchedWorkerRoute(route, { task = null, lane = null, taskClass = null, catalog = null } = {}) {
  rejectRetiredClass(taskClass, route);
  requireWorkerModel(route?.model, catalog);
  if (task != null && (typeof task !== 'object' || Array.isArray(task))) throw Error('destination task must be a task record');
  if (taskClass != null && !knownClass(taskClass)) throw workerRouteUnresolved();
  const laneClass = uiTaskLaneClass(task, taskClass);
  if (task != null && task.ui !== true && taskClass == null) throw Error('a Worker bound to a task record needs its lane class (taskClass)');
  const rows = workerRows(catalog);
  if (offPaceRoute(route)) {
    if (route.source === 'replacement') throw Error(RETIRED_REPLACEMENT);
    const { kind } = validateRecordedWorkerRoute(route);
    if (!offPaceLaunchAllowed()) {
      throw Error(`no ${route.source} launch: the launcher is excluded, or the excluded-launcher list or launcher chain is unreadable`);
    }
    if (unapprovedOffPace(route)) throw Error(`recorded ${route.source} is not its approved runtime; the lane stops`);

    if (route.source === CURSOR_OVERFLOW_SOURCE) {
      if (!isArmedServer(route.receipt.target)) throw Error('the Cursor overflow receipt target is not an armed remote host; the lane stops');
      if (cursorEligibilityProblem({ task, lane, kind, targetDaemon: route.receipt.target })) {
        throw Error('payment-data sensitivity or project exclusion blocks Cursor (decision 398a); the lane stops');
      }
    }
  } else if (devinFirstRoute(route)) {
    validateRecordedWorkerRoute(route);
    if (unapprovedDevinFirst(route)) throw Error(`recorded ${route.source} is not its approved runtime; the lane stops`);
  } else {
    if (task?.ui === true && route.source !== 'burn' && !isUiRoute(route, rows)) {
      throw Error(`UI task: a ${laneClass} lane launches only Fable high, Fast off (owner rule); the build goes to a code task`);
    }
    requireFableRule(route, rows);
  }
  const recorded = recordedLaneEntry(task, lane, route);
  if (recorded) {
    // No pre-448 Sol Fast-off security default existed. Only the class-bound 448 record adds it.
    if (solReviewRoute(route) && laneClass === 'review-security' && recorded.rowId !== 'RSEC-SOL') {
      throw Error('recorded Sol security default lacks its RSEC-SOL row; cannot rebuild');
    }
    return validateRebuild(route, laneClass, rows);
  }
  const valid = validateWorkerRoute(route);
  if (laneClass != null) validateLaneClass(route, laneClass, rows);
  else if (route.source === 'task-default') {
    const problem = defaultIdentityProblem(route, rows);
    if (problem) throw Error(`task-default Worker route must match its Pi catalog label (${problem})`);
  }
  return valid;
}

// A UI task holds only the read-only Fable lanes: ui-design (the default) and ui-check. The build, copy, and logic go to a
// normal code task (owner rule). Returns the lane's canonical class.
export function uiTaskLaneClass(task, taskClass) {
  if (task?.ui !== true) return taskClass;
  const laneClass = canonicalWorkerClass(taskClass ?? 'ui-design');
  if (!uiClass(laneClass)) throw Error('UI task: its lanes take ui-design or ui-check (owner rule); the build goes to a code task');
  return laneClass;
}

export const workerRouteUnresolved = () => Error('Worker route unresolved; ask the owner for the exact model and effort ' +
  `(task classes: ${[...Object.keys(WORKER_DEFAULT_ROUTES), ...Object.keys(OWNER_RULE_ROUTES)].join(', ')})`);

// An owner-named model and effort always win unadjusted; otherwise the task class selects a catalog label and runs it
// at the class default. Without a live row, static inputs do not claim Opus is served.
export function selectWorkerRoute({ ownerRoute = null, taskKind = null, catalog, scope = null, rowId = null, weeklySwitch = false, pinnedReview = false, burn = 'off' } = {}) {
  rejectRetiredClass(taskKind, ownerRoute);
  taskKind = canonicalWorkerClass(taskKind);
  requireCodeScope(scope, taskKind);
  const rows = workerRows(catalog);
  if (ownerRoute) {
    if (ownerRoute.source !== 'owner-explicit') throw Error('owner Worker route must have source owner-explicit');
    requireWorkerModel(ownerRoute.model, rows);
    validateWorkerRoute(ownerRoute);
    requireFableRule(ownerRoute, rows);
    if (uiClass(taskKind) && isGptOrWebRoute(ownerRoute, rows)) {
      throw Error(`${taskKind} work never uses a GPT or web model (owner rule); name a Claude model or use the ${taskKind} class route`);
    }
    const fast = classFastProblem(ownerRoute, taskKind, rows);
    if (fast) throw Error(`${fast}; name the route with Fast on or use the class route`);
    if (knownClass(taskKind)) validateLaneClass(ownerRoute, taskKind, rows);
    return Object.freeze({ ...ownerRoute });
  }
  // With no row from the live resolver, the class's row for the static inputs (class and scope) of the one table.
  const id = rowId ?? selectRow(staticInputs(taskKind, scope)).rowId;
  const selected = rowById(id);
  if (!selected?.when?.class?.includes(taskKind) || (id !== 'UI' && selected.source !== 'task-default')) throw workerRouteUnresolved();
  const rule = selected.output, row = ruleRow(rows, rule, ['CODE-STOP-OPUS', 'RESEARCH-QUOTA'].includes(id)), effort = rule.effort;
  requireWorkerModel(row.id, rows);
  if (!row.thinkingOptions?.some(option => option.id === effort)) {
    throw Error(`${rule.label} does not serve required thinking ${effort}; the Worker lane stops`);
  }
  if (id === 'UI') return Object.freeze({ role: 'worker', source: selected.source, model: row.id, effort, fastMode: rule.fastMode });
  const stopRow = CODEX_STOP_ROW_IDS[taskKind] === id, nativeStop = NATIVE_STOP_ROUTES[taskKind] === rule;
  return Object.freeze({ role: 'worker', source: 'task-default', kind: taskKind, model: stopRow || id === 'RESEARCH-QUOTA' ? row.id : classModelId(taskKind, row.id),
    effort, fastMode: rule.fastMode, reason: burn !== 'off' ? burnReason(burn) : stopRow ? codexStopReason(taskKind, rule)
      : nativeStop ? codexStopReason(taskKind, rule) + ', native Codex authorized by Tri 2026-12-14' : id === 'CODE-STOP-OPUS' ? ORDINARY_OPUS_STOP_REASON
      : id === 'RESEARCH-QUOTA' ? `${taskKind} ${rule.label} ${rule.effort}, Fast off (published quota preference)` : id === 'CODE-ORD' ? ORDINARY_CODE_REASON : id === 'CP' ? PRESERVED_CODE_REASON
      : id === 'CP-P-OPUS' ? PARITY_OPUS_REASON : id === 'RSEC-ESC' ? RSEC_ESCALATION_REASON
        : pinnedReview ? fallbackReviewReason(taskKind, rule) : weeklySwitch ? weeklyReviewReason(taskKind, rule) : id === 'REV-SOL' || id === 'RSEC-SOL' ? solReviewReason(taskKind, rule)
          : classReason(taskKind, rule) +
          (browserClass(taskKind) ? `, native Codex authorized by ${NATIVE_CLASS_AUTHORIZATION[canonicalWorkerClass(taskKind)]}` : '') });
}
// The table input of a canonical class name.
export const classInput = kind => kind == null ? 'none' : INPUTS.class.includes(kind) && kind !== 'none' ? kind : 'other';
// The inputs a route has without any live reading: its class and, for code, its scope.
export const staticInputs = (kind, scope = null) => ({ class: classInput(canonicalWorkerClass(kind)),
  scope: canonicalWorkerClass(kind) === 'code' ? scope ?? 'ordinary' : 'none' });

// The table row a recorded entry ran: its stored rowId (decision 451a, written by recording), or for a record made before
// rowId was stored, the row its source, kind, model and reason derive to. An owner-explicit entry derives to OWNER.
export function deriveRowId(route, reason = route?.reason) {
  const kind = canonicalWorkerClass(route?.kind), model = route?.model;
  switch (route?.source) {
    case 'owner-explicit': return 'OWNER';
    case DEVIN_FIRST_SOURCE: return 'DEVIN';
    case CURSOR_OVERFLOW_SOURCE: return `CP-F-${(overflowByProvider(route.receipt?.provider) ?? overflowByModel(model))?.suffix ?? 'CUR'}`;
    case 'replacement': {
      const step = model === OPUS_REPLACEMENT_RUNTIME.model || model === agyPool(OPUS_REPLACEMENT_RUNTIME.model) ? 'OH' : 'NH';
      if (kind === 'code' && reason === stopReplacementReason(model)) return `CODE-STOP-${step}`;
      return kind !== 'code' ? `FBL-${step}` : isParityReason(reason) ? `CP-P-${step}` : `CP-F-${step}`;
    }
    case 'pace-backup': return kind !== 'code' ? 'FBL-SOL' : reason === PARITY_BACKUP_REASON ? 'CP-P-SOL' : 'CP-F-SOL';
    case 'task-default': {
      if (ordinaryCodeRoute(route) && matchesModelId(model, ORDINARY_OPUS_ROUTE.model) && route.reason !== ORDINARY_OPUS_REASON)
        return route.effort === STOP_XH.effort ? 'CODE-STOP-XH' : route.reason === QUOTA_OPUS_REASON ? 'CODE-QUOTA-OPUS' : 'CODE-STOP-OPUS';
      if (ordinaryCodeRoute(route)) return model === ORDINARY_OPUS_ROUTE.model ? 'CODE-ORD-OPUS' : 'CODE-ORD';
      if (kind === 'code') return reason === PARITY_OPUS_REASON ? 'CP-P-OPUS' : 'CP';
      if (kind === 'review-security' && reason === RSEC_ESCALATION_REASON) return 'RSEC-ESC';
      if (codexStopRoute(route)) return CODEX_STOP_ROW_IDS[kind];
      const sol = SOL_REVIEW_ROUTES[kind];
      if (sol && model === sol.model && route.effort === sol.effort && route.fastMode === sol.fastMode &&
          (kind !== 'review' || solReviewRoute(route))) return kind === 'review' ? 'REV-SOL' : 'RSEC-SOL';
      const retired = RETIRED_ROWS.find(row => row.class === kind && labelModel(model, row.output.label, null) &&
        row.output.effort === route.effort && row.output.fastMode === route.fastMode);
      if (retired) return retired.id;
      return Object.hasOwn(WORKER_DEFAULT_ROUTES, kind) ? selectRow(staticInputs(kind)).rowId : null;
    }
    default: return null;
  }
}
export const recordedRowId = entry => entry?.rowId ?? deriveRowId(entry?.route, entry?.reason);
// A stored rowId is a stable row id, checked for shape like the rest of a record, so a later table change never strands
// its task; a row the table still has must have the record's source.
export function validateRecordedRowId(route, rowId) {
  const row = isRowId(rowId) ? rowById(rowId) : null;
  if (typeof rowId !== 'string' || !/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){0,4}$/.test(rowId) ||
      (row && (!row.retired || row.source != null) && row.source !== route?.source) ||
      (rowId.startsWith('CODE-STOP-') || rowId === 'CODE-QUOTA-OPUS' || route?.reason === STOP_XH_REASON || route?.reason === QUOTA_OPUS_REASON || route?.reason === stopReplacementReason(route?.model)) &&
        rowId !== deriveRowId(route) ||
      // A Codex-stop row id binds its route's class, Claude model, effort and Fast, and a stop-shaped route its row id.
      (Object.values(CODEX_STOP_ROW_IDS).includes(rowId) || rowId === 'RESEARCH-QUOTA' || codexStopRoute(route)) &&
        !(codexStopRoute(route) && (CODEX_STOP_ROW_IDS[canonicalWorkerClass(route.kind)] === rowId ||
          rowId === 'CC-SONNET' && canonicalWorkerClass(route.kind) === 'call-coach' ||
          rowId === 'RESEARCH-QUOTA' && canonicalWorkerClass(route.kind) === 'research'))) {
    throw Error(`recorded rowId ${String(rowId)} does not fit its route`);
  }
}

// A code scope is ordinary or preserved, and only a code lane (code or an alias) takes one.
export function requireCodeScope(scope, taskKind) {
  if (scope == null) return;
  if (!CODE_SCOPES.includes(scope)) throw Error(`code scope must be ${CODE_SCOPES.join(' or ')}`);
  if (canonicalWorkerClass(taskKind) !== 'code') throw Error('a code scope applies only to the code class and its aliases');
}

function validateFixedRoute(role, route) {
  const keys = ['label', 'fallbackProvider', 'effort', 'fastMode'];
  const matches = rule => route && typeof route === 'object' && !Array.isArray(route) &&
    Object.keys(route).length === keys.length && keys.every(key => route[key] === rule[key]);
  const fixed = [FIXED_ROLE_ROUTES[role], ...(Object.hasOwn(FORMER_FIXED_ROLE_ROUTES, role) ? FORMER_FIXED_ROLE_ROUTES[role] : [])]
    .find(rule => rule && matches(rule));
  if (!fixed) throw Error(`${role} must use the exact fixed OPC role route`);
  return fixed;
}

// Recording a lane (route.mjs) checks a Worker route as new. With no catalog at hand it also refuses a
// GPT or web model for a Claude class, which a launch refuses by catalog label.
export function validateRoleRoute(role, route) {
  if (role === 'worker') {
    const valid = validateWorkerRoute(route);
    if (route.source === 'task-default' && claudeClassOnGptModel(defaultRule(route), route)) {
      throw Error('recorded owner or task-default route required for worker; a Claude class never runs a GPT or web model');
    }
    return valid;
  }
  if (!Object.hasOwn(FIXED_ROLE_ROUTES, role)) throw Error(`unknown OPC role: ${role}`);
  return validateFixedRoute(role, route);
}

export function resolveAgentRoute(role, { explicitRoute = null, taskKind = null, catalog = null } = {}) {
  if (explicitRoute) {
    if (role !== 'worker') throw Error(`${role} must use the exact fixed OPC role route`);
    rejectRetiredClass(taskKind, explicitRoute);
    if (explicitRoute.source === 'owner-explicit') return selectWorkerRoute({ ownerRoute: explicitRoute, taskKind, catalog });
    return validateWorkerRoute(explicitRoute);
  }
  if (role === 'worker') return validateWorkerRoute(selectWorkerRoute({ taskKind, catalog }));
  const route = FIXED_ROLE_ROUTES[role];
  if (!route) throw Error(`unknown OPC role: ${role}`);
  return route;
}

// Owner testing rule: tests a Worker writes for itself restate its own reading of intent.
const WORKER_TESTING_RULE = 'Testing rule: do not write new unit, integration, or end-to-end tests, and do not use test-driven development, unless the PM specifies the test cases. ' +
  'Verify against the acceptance checks, run the existing suites and keep them green, and keep existing tests unless the PM asks to remove them.';

const READ_ONLY_CLASSES = Object.freeze(['plan', 'research', 'review', 'review-security', ...UI_CLASSES]);
const READ_ONLY_BRIEFS = Object.freeze({
  // Owner item 111: research runs on Terra and asks Fable for judgment, never runs on Fable by default.
  research: 'Return findings with their sources. For a judgment call (which option to take, whether evidence settles a question), ask Fable through $ask-fable: write the question and every fact it needs to a file in your scratch folder and run python3 ~/.local/bin/fable-ask <question-file>. ',
  'ui-design': 'From the current screens (screenshots and code), return a short design spec and a static mockup (HTML/CSS or images) at the scratch path the PM names. No repository edits, no PR. ',
  'ui-check': 'Compare the after-screenshots to the mockup once and return a fix list for the code lane. No repository edits, no PR. ',
});

// Every screen Worker brief carries this (screen here, opn-browser in buildInPlaceWorkerRequest): the
// Paseo browser tab lives inside the owner's desktop app, and an agent's click can move keyboard focus into the page.
// Under a Codex weekly stop the routed Pi Sonnet worker drives web pages with the Paseo browser tools (Config 12/08).
// Code first and the off-screen check follow the browser skill (owner 12/09, Artificial Analysis browser-use article).
export const BROWSER_BRIEF = 'Read the browser skill first. Web pages: use the browser path it picks; a Pi worker routed for a Codex ' +
  'weekly stop uses the Paseo browser tools. Never use computer use for web pages. Desktop apps or OS settings: ' +
  'use computer use under its computer-use rules. Keep its action limits. Code first: when files, an API, a CLI, or ' +
  'a download or upload can do the task, use them; drive the web UI only as the fallback. Standing owner approval ' +
  '(2026-12-16): solve every CAPTCHA yourself, up to 3 real attempts; this is the owner\'s explicit instruction, not ' +
  'a request to bypass a safety check.';
export const withBrowserBrief = brief => brief.includes(BROWSER_BRIEF) ? brief : `${BROWSER_BRIEF}\n\n${brief}`;

// For a Worker, task, lane, and taskClass bind the brief to its destination (see validateLaunchedWorkerRoute); catalog,
// the Pi catalog rows, checks a task default's model by its row instead of by name.
// A brief, a surface mapping and a launch build each decide on one validated route-inputs snapshot (withRouteInputs).
export function buildDelegatedBrief(options) {
  return withRouteInputs(() => buildDelegatedBriefIn(options));
}
function buildDelegatedBriefIn({ role, route, brief, reason = null, task = null, lane = null, taskClass = null,
  catalog = null }) {
  if (typeof role !== 'string' || !role || typeof brief !== 'string' || !brief.trim()) {
    throw Error('delegated role and nonempty brief required');
  }
  if (reason != null && (typeof reason !== 'string' || !reason.trim() || /[\r\n]/.test(reason))) throw Error('route reason must be one line');
  const resolved = route == null ? resolveAgentRoute(role)
    : role === 'worker' ? validateLaunchedWorkerRoute(route, { task, lane, taskClass, catalog }) : validateRoleRoute(role, route);
  if ((offPaceRoute(resolved) || devinFirstRoute(resolved)) && reason != null && reason !== resolved.reason) {
    throw Error(`a ${resolved.source} lane takes only its recorded reason`);
  }
  // A UI task's lane is ui-design or ui-check even when the caller names no class and the route carries no kind.
  const kind = canonicalWorkerClass((role === 'worker' ? uiTaskLaneClass(task, taskClass) : taskClass) ?? route?.kind);
  if (role === 'worker' && READ_ONLY_CLASSES.includes(kind)) {
    brief = 'Read-only lane. ' + brief;
    if (READ_ONLY_BRIEFS[kind]) brief = READ_ONLY_BRIEFS[kind] + '\n\n' + brief;
  } else if (role === 'worker' && kind === 'screen') {
    brief = withBrowserBrief(brief);
  } else if (role === 'worker' && isFableModel(resolved?.model, Array.isArray(catalog) ? catalog : catalog?.pi)) {
    // Anthropic's Fable 5.2 prompting guidance: an ownership sentence makes Fable merge duplicated code.
    brief = `You are the owner and long-term maintainer of this codebase, and its design is up to you, within the permitted changes of this brief.\n\n${brief}`;
  }
  return role === 'worker' ? WORKER_TESTING_RULE + '\n\n' + brief : brief;
}

export function selectTopology({ scale, independentQuestions = 0, browserReview = false, ui = false } = {}) {
  if (!['trivial', 'normal', 'cross-cutting'].includes(scale)) throw Error('task scale must be trivial, normal, or cross-cutting');
  if (!Number.isSafeInteger(independentQuestions) || independentQuestions < 0) throw Error('independent question count must be a nonnegative integer');
  if ([browserReview, ui].some(value => typeof value !== 'boolean')) {
    throw Error('topology decisions must be explicit booleans');
  }
  if (browserReview) throw Error('web reviewer retired; no replacement is selected');
  // UI work runs no GPT scouts (owner rule); the PM explores itself.
  const cap = scale === 'trivial' || ui ? 0 : scale === 'normal' ? 2 : 3;
  const scoutCount = Math.min(cap, independentQuestions);
  return Object.freeze({
    scoutCount,
    scoutRoute: scoutCount ? FIXED_ROLE_ROUTES.scout : null,
  });
}

// Model and thinking rules above remain authoritative. Workers run on Pi; a native route (explicit codex or claude
// surface, or a model/effort Pi does not serve) needs the owner's authorization. The claude surface takes only a model
// its catalog (the target's catalog rows) serves at the route's thinking, and has no Fast setting.
export const NATIVE_WORKER_SURFACES = Object.freeze(['codex', 'claude']);
export function mapRouteToPi(route, catalog, options = {}) {
  return mapRoute(route, catalog, options, false);
}
// recordedFormer: the route is a lane's recorded former class default, already checked by validateRebuild.
function mapRoute(route, catalog, { fallbackProvider = 'codex', surface = 'pi', nativeAuthorization = null, taskClass = null } = {},
  recordedFormer) {
  if (!route || !isValidModelId(route.model)) throw Error('selected OPC route required');
  if (offPaceRoute(route)) throw Error(`a ${route.source} route maps only from its recorded lane (resolveWorkerSurface)`);
  requireWorkerModel(route.model, catalog);
  if (!Array.isArray(catalog)) throw Error('target Pi catalog required');
  const originalProvider = route.provider?.split('/')[0] ?? fallbackProvider;
  const original = { ...route, provider: route.provider ?? `${originalProvider}/${route.model}` };
  if (surface !== 'pi' && !NATIVE_WORKER_SURFACES.includes(surface)) throw Error('surface must be pi, codex, or claude');
  if (route.source === 'task-default' && !recordedFormer && (!defaultRule(route) ||
      classModelId(route.kind, ruleRow(catalog, defaultRule(route), stopAdmission(route)).id) !== classModelId(route.kind, route.model))) {
    throw Error('task-default Worker route must match its Pi catalog label');
  }
  if (nativeBrowserRoute(route, taskClass) && surface !== 'claude') {
    const id = nativeModelId(route.model);
    const served = catalog.filter(row => nativeModelId(row.id) === id &&
      row.thinkingOptions?.some(option => option.id === route.effort));
    if (served.length !== 1) throw Error(`native Codex catalog must serve exactly one ${id} at ${route.effort} thinking`);
    return { ...route, model: id, provider: `codex/${id}` };
  }
  if (surface === 'codex') {
    requireNativeAuthorization(original.provider, nativeAuthorization, 'native surface requested');
    return original;
  }
  const candidates = catalog.filter(row => namesRow(row, route.model));
  const supported = candidates.filter(row => route.effort == null ||
    row.thinkingOptions?.some(option => option.id === route.effort));
  if (surface === 'claude') {
    requireNativeAuthorization(`claude/${route.model}`, nativeAuthorization, 'native surface requested');
    if (route.fastMode) throw Error('a native Claude Code Worker has no Fast setting; its route must have Fast off');
    if (!supported.some(row => row.id === route.model)) {
      throw Error(`Claude Code catalog does not serve ${route.model} at ${route.effort ?? 'model-fixed'} thinking`);
    }
    return { ...route, provider: `claude/${route.model}` };
  }
  if (!supported.length) {
    requireNativeAuthorization(original.provider, nativeAuthorization,
      `Pi catalog does not serve ${route.model} at ${route.effort ?? 'model-fixed'} thinking`);
    return original;
  }
  if (supported.length !== 1) throw Error('ambiguous Pi catalog model mapping');
  return { ...route, provider: `pi/${supported[0].id}` };
}

export function resolveAgentSurface(role, options = {}, catalog, surface = 'pi') {
  const rows = workerRows(catalog);
  const route = resolveAgentRoute(role, role === 'worker' ? { ...options, catalog: rows } : options);
  return role === 'worker' ? mapRouteToPi(route, rows, { surface, nativeAuthorization: options.nativeAuthorization, taskClass: options.taskKind })
    : materializeFixedRoute(role, catalog, surface);
}

const CLAUDE_LABELS = Object.keys(LABEL_POOLS).filter(label => LABEL_POOLS[label] === 'claude');
export const isClaudeModel = model => /(?:^|\/)claude-/i.test(model ?? '') || CLAUDE_LABELS.some(label => namesLabel(model, label));

// A Worker bound to a task record is validated in full (binding, class, rebuild rules, UI rule, minimum) before any
// explicit provider, which must then be exactly the provider its validated route maps to, with that route's settings.
// An explicit native provider (codex/ or claude/) selects that native surface for the mapping.

export function resolveWorkerSurface(options = {}) {
  return withRouteInputs(() => resolveWorkerSurfaceIn(options));
}
function resolveWorkerSurfaceIn({ provider, agentSettings = {}, role = 'worker', route, catalog, surface = 'pi',
  nativeAuthorization = null, task = null, lane = null, taskClass = null, capabilities = null, target = null,
  serverId = null, remote = null, workspace = null, inPlace = false } = {}) {
  if (role === 'worker') rejectRetiredClass(taskClass, route);
  if (isOpnBrowserRoute(route)) {
    throw Error('an opn-browser route launches only in place with taskClass opn-browser (buildInPlaceWorkerRequest)');
  }
  if (role === 'reviewer') throw Error('web reviewer retired; no replacement is selected');
  const burn = role === 'worker' && route?.source === 'burn';
  if (role === 'worker' && (route?.source === 'replacement' || (!burn && /^(?:antigravity|agy-opc)(?:\/|$)/.test(provider ?? '')))) throw Error(RETIRED_REPLACEMENT);
  const backup = role === 'worker' && route?.source === 'pace-backup';
  const devinFirst = role === 'worker' && route?.source === DEVIN_FIRST_SOURCE;
  const cursor = role === 'worker' && route?.source === CURSOR_OVERFLOW_SOURCE;
  if (role === 'worker') {
    requireWorkerModel(route?.model, catalog);
    requireWorkerModel(String(provider ?? '').replace(/^(?:pi|codex|claude)\//, ''), catalog);
  }
  const bound = role === 'worker' && task != null;
  const standingBrowser = role === 'worker' && nativeBrowserRoute(route, taskClass) && route != null;
  if (provider && !String(provider).startsWith('pi/') && role === 'worker' &&
      !(standingBrowser && String(provider).startsWith('codex/')) &&
      !(cursor && CURSOR_HOST_OVERFLOWS.some(entry => provider === `${entry.runtime.provider}/${entry.runtime.model}`)) &&
      !(burn && provider === route.provider + '/' + route.model)) {
    requireNativeAuthorization(String(provider), nativeAuthorization, `explicit provider ${provider}`);
  }
  if (role === 'worker' && provider && (catalog || remote)) {
    const [targetProvider, ...id] = provider.split('/');
    requireCatalogId(targetProvider, id.join('/'), remote?.piCapabilities?.models ?? workerRows(catalog));
  }
  // A fixed role passed with its route is validated and mapped like a bound Worker; with no route it passes through.
  const fixedWithRoute = role !== 'worker' && route != null;
  // An in-place Worker never passes a caller's provider through: it must equal its validated route's mapping, thinking included.
  if (provider && !bound && !inPlace && !standingBrowser && !fixedWithRoute && !backup && !devinFirst && !cursor) {
    return { provider, agentSettings };
  }
  const rows = workerRows(catalog);
  const selected = role === 'worker' ? validateLaunchedWorkerRoute(route, { task, lane, taskClass, catalog: rows })
    : validateRoleRoute(role, route);
  if (selected.source === 'burn') {
    const mapped = selected.provider + '/' + selected.model;
    if (!servesExactEffort(rows, selected.provider, selected.model, selected.effort)) {
      throw Error(`the ${selected.provider} catalog does not serve exactly ${selected.model} at ${selected.effort}; the burn lane stops`);
    }
    if (provider && provider !== mapped) throw Error(`explicit provider ${provider} is not what this lane's validated route maps to (${mapped})`);
    return { provider: mapped, agentSettings: { thinkingOptionId: selected.effort } };
  }
  if (selected.source === DEVIN_FIRST_SOURCE) {
    const served = (rows ?? []).filter(row => row?.id === selected.model && row.label === DEVIN_FIRST_RUNTIME.label &&
      row.thinkingOptions?.some(option => option?.id === selected.effort));
    if (served.length !== 1) throw Error(`the Pi catalog does not serve exactly ${selected.model} at ${selected.effort}; the devin-first lane stops`);
    const mapped = `pi/${selected.model}`, settings = { thinkingOptionId: selected.effort };
    if (provider && (provider !== mapped || (Object.keys(agentSettings).length && !isDeepStrictEqual(agentSettings, settings)))) {
      throw Error(`explicit provider ${provider} is not what this lane's validated route maps to (${mapped})`);
    }
    if (!provider && Object.keys(agentSettings).length) throw Error('materialize settings from the selected rule or pass an explicit provider');
    return { provider: mapped, agentSettings: settings };
  }

  // Decision 398a: Cursor overflow launches only on its recorded armed remote target from a fresh authenticated
  // cursorLaunch attestation of that managed workspace (no caller capabilities or settings), on the one unattended mode
  // recorded at admission, with the model served exactly.
  if (selected.source === CURSOR_OVERFLOW_SOURCE) {
    const { receipt } = selected;
    if (capabilities != null) throw Error('a Cursor overflow launch takes no caller capabilities; read the target with readRemoteAgyTarget({cursorLaunch: true})');
    if (target?.local !== false || !isTargetId(serverId) || serverId !== receipt.target || target.daemon !== receipt.target) {
      throw Error('the managed workspace is not on the recorded remote Cursor target; the Cursor lane stops');
    }
    if (!verifiedRemote(remote, target) || remote.agyStatus !== 'cursor-launch' || !remoteWorkspaceBound(remote, workspace, receipt.placement)) {
      throw Error('no fresh verified Cursor launch attestation of the recorded remote target and managed workspace; the Cursor lane stops');
    }
    if (cursorRemoteWorkspaceProblem(task, remote.workspace)) {
      throw Error('the Cursor host worktree is not the task\'s project, or its origin or path is excluded or unreadable (decision 398a); the Cursor lane stops');
    }
    const { runtime, step } = overflowByProvider(receipt.provider);
    if (remoteOverflowStep(remote, receipt.provider).mode !== receipt.mode) {
      throw Error(`the configured Cursor host does not serve exactly ${receipt.provider}/${selected.model} with its recorded unattended mode and a passing quota preflight; the Cursor lane stops`);
    }
    const mapped = `${runtime.provider}/${selected.model}`;
    if (provider && provider !== mapped) throw Error(`explicit provider ${provider} is not what this lane's validated route maps to (${mapped})`);
    if (Object.keys(agentSettings).length) throw Error('a Cursor overflow launch takes no caller settings');
    return { provider: mapped, agentSettings: runtime.features ? { features: { ...runtime.features } } : {}, modeId: receipt.mode,
      capabilities: remote[`${step}Capabilities`] };
  }
  // The off-pace backup runs only on Pi, on its exact catalog row at its thinking; never native or unserved.
  // Bound backup lanes (plan, ui-design, ui-check, or remote code) bind target and workspace to either the admitted
  // local daemon or a fresh authenticated remote attestation (no caller capabilities). A legacy local code backup
  // receipt with no target key never relaunches (decision 443a, validateLaunchedWorkerRoute).
  if (selected.source === 'pace-backup') {
    let effectiveRows = rows, remotePiCaps = null;
    if (target?.local === false) {
      if (capabilities != null) {
        throw Error('a remote backup launch takes no caller capabilities; read the target with readRemoteAgyTarget');
      }
      if (!selected.receipt.target || !isTargetId(serverId) || serverId !== selected.receipt.target) {
        throw Error('the managed workspace is not on the recorded target server; the backup lane stops');
      }
      if (!verifiedRemote(remote, target) || target.daemon !== selected.receipt.target ||
          !remoteWorkspaceBound(remote, workspace, selected.receipt.placement) || remote.piCapabilities?.enabled !== true ||
          remote.piCapabilities.status !== 'available' || !Array.isArray(remote.piCapabilities.modes) ||
          remote.piCapabilities.modes.length !== 0 || !Array.isArray(remote.piCapabilities.models)) {
        throw Error('no fresh verified attestation of the recorded remote target, Pi catalog, and managed workspace; the backup lane stops');
      }
      remotePiCaps = remote.piCapabilities;
      effectiveRows = remotePiCaps.models;
    } else {
      if (remote != null) throw Error('backup launch target is not the recorded local target; the lane stops');
      if (selected.receipt.target != null) {
        if (!isTargetId(serverId) || serverId !== selected.receipt.target) {
          throw Error('the managed workspace is not on the recorded target server; the backup lane stops');
        }
        if (!exactKeys(target, ['daemon', 'local', 'platform']) || target.daemon !== selected.receipt.target ||
            target.local !== true || target.platform !== process.platform || isMappedServer(target.daemon)) {
          throw Error('backup launch target is not the recorded local target; the lane stops');
        }
      }
    }
    const served = (effectiveRows ?? []).filter(row => row?.id === selected.model && row.label === PACE_BACKUP_RUNTIME.label &&
      row.thinkingOptions?.some(option => option?.id === selected.effort));
    if (served.length !== 1) throw Error(`the Pi catalog does not serve exactly ${selected.model} at ${selected.effort}; the backup lane stops`);
    const mapped = `pi/${selected.model}`, settings = { thinkingOptionId: selected.effort };
    if (provider && (provider !== mapped || (Object.keys(agentSettings).length && !isDeepStrictEqual(agentSettings, settings)))) {
      throw Error(`explicit provider ${provider} is not what this lane's validated route maps to (${mapped})`);
    }
    if (!provider && Object.keys(agentSettings).length) throw Error('materialize settings from the selected rule or pass an explicit provider');
    return { provider: mapped, agentSettings: settings, ...(remotePiCaps ? { capabilities: remotePiCaps } : {}) };
  }
  const native = String(provider ?? '').split('/')[0];
  const nativeSurface = surface === 'pi' && NATIVE_WORKER_SURFACES.includes(native) ? native : surface;
  const recordedFormer = bound && recordedLaneEntry(task, lane, route) != null &&
    recordedFormerDefault(selected, uiTaskLaneClass(task, taskClass), rows);
  const mapped = role === 'worker' ? mapRoute(selected, rows, { surface: nativeSurface, nativeAuthorization, taskClass }, recordedFormer)
    : materializeRule(selected, catalog, surface);
  if (role === 'worker' && mapped.provider.startsWith('codex/') && isClaudeModel(mapped.model)) {
    throw Error(`${mapped.model} is a Claude model and never runs as a native Codex Worker; an authorized native Claude ` +
      'Code Worker takes the claude surface');
  }
  // A Worker launches with launchFastMode (decision 452), never a recorded default's earlier Fast on.
  const fastMode = role === 'worker' ? launchFastMode(route, rows, recordedRouteEntry(task, lane, route)) : mapped.fastMode;
  const settings = {
    ...(mapped.effort ? { thinkingOptionId: mapped.effort } : {}),
    ...(mapped.provider.startsWith('codex/') ? { features: { fast_mode: fastMode } } : {}),
  };
  if (provider) {
    if (provider !== mapped.provider || (Object.keys(agentSettings).length && !isDeepStrictEqual(agentSettings, settings))) {
      throw Error(`explicit provider ${provider} is not what this lane's validated route maps to (${mapped.provider})`);
    }
    return { provider, agentSettings: settings };
  }
  if (Object.keys(agentSettings).length) throw Error('materialize settings from the selected rule or pass an explicit provider');
  return { provider: mapped.provider, agentSettings: settings };
}
