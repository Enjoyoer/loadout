import {
  CURSOR_OVERFLOW_SOURCE, exactClaudeRow, OFF_PACE_SOURCES,
  OPN_BROWSER_EXCEPTION, OPN_BROWSER_STOP, opnBrowserStopRoute,
  isOpnBrowserRoute, ladderRule, servesExactEffort, launchFastMode, legacySolReviewShape, recordedRouteEntry, resolveOpnBrowserRow,
  resolveWorkerSurface, selectOpnBrowserMode, withBrowserBrief,
} from './agent-routing.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withRouteInputs } from './route-inputs.mjs';
// route.mjs imports this module too; ownerFastSealed is only called at launch time, after both have loaded.
import { ownerFastSealed } from './route.mjs';

const lanePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const idPattern = /^[A-Za-z0-9-]{8,128}$/;

function workerTitle(title) {
  const task = required(title, 'Worker title');
  return task.startsWith('Worker: ') ? task : 'Worker: ' + task;
}

function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw Error(`${name} required`);
  return value.trim();
}

// Labels the builder derives from the validated route: the Pi Fast toggle tier, its legacy form, and the route source.
// Caller labels are descriptive only, so a reused label set can never turn Fast on for a Fast-off route.
const ROUTE_LABELS = Object.freeze(['opc.service-tier', 'opc.fast-requested', 'opc.route-source', 'opc.row', 'opc.rung']);

function routeLabels(route) {
  if (!route?.rungId) return {};
  return { 'opc.class': route.kind, 'opc.row': route.rungId.slice(0, -2), 'opc.rung': route.rungId };
}

function labels(value) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value) ||
      Object.values(value).some(item => typeof item !== 'string')) {
    throw Error('Worker labels must be string values');
  }
  const reserved = ROUTE_LABELS.find(key => Object.hasOwn(value, key));
  if (reserved) throw Error(`Worker labels cannot set ${reserved}; the Worker's validated route decides it`);
  return { ...value };
}

function settings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['thinkingOptionId', 'features'].includes(key)) ||
      (value.thinkingOptionId != null && (typeof value.thinkingOptionId !== 'string' || !value.thinkingOptionId)) ||
      (value.features != null && (typeof value.features !== 'object' || Array.isArray(value.features) ||
        Object.keys(value.features).some(key => key !== 'fast_mode') ||
        Object.values(value.features).some(item => typeof item !== 'boolean')))) {
    throw Error('Worker settings may contain only thinkingOptionId and boolean fast_mode');
  }
  return structuredClone(value);
}
// The Fast a Worker launches with (decision 452). For the retired Sol review shape it is the lane's verified recorded
// decision, or with no record the resolver's private seal for this lane and task (route.mjs ownerFastSealed); public
// live-stamp metadata never raises it. models: the catalog rows the builder maps with.
function workerLaunchFast(route, models, { task = null, lane }) {
  const entry = recordedRouteEntry(task, lane, route);
  if (!legacySolReviewShape(route) || entry) return launchFastMode(route, models, entry);
  return ownerFastSealed(route, { lane, ...(task ? { taskId: task.id } : {}) });
}
// A native request's fast_mode is the same launch Fast as the Pi label.
function withLaunchFast(requested, route, fast) {
  if (legacySolReviewShape(route) && requested.features) requested.features.fast_mode = fast;
  return requested;
}

export function managedWorkerNames({ taskId, lane }) {
  const id = required(taskId, 'task id');
  const laneSlug = required(lane, 'Worker lane');
  if (!idPattern.test(id)) throw Error('task id must provide a stable unique token');
  if (!lanePattern.test(laneSlug) || laneSlug.length > 40) {
    throw Error('Worker lane must be a lowercase hyphenated slug');
  }
  if (id.replaceAll('-', '').length < 8) throw Error('task id must provide a stable unique token');
  const unique = createHash('sha256').update(id).digest('hex').slice(0, 16);
  const stem = `${laneSlug}-${unique}`;
  return Object.freeze({ branchName: `opc/${stem}`, worktreeSlug: `opc-${stem}` });
}

export function selectUnattendedMode(capabilities) {
  if (!capabilities || capabilities.enabled !== true || capabilities.status !== 'available' ||
      !Array.isArray(capabilities.modes)) {
    throw Error('available Paseo provider capabilities required');
  }
  const unattended = capabilities.modes.filter(mode => mode?.isUnattended === true &&
    typeof mode.id === 'string' && mode.id);
  if (unattended.length !== 1) {
    throw Error('provider must advertise exactly one unattended full-permission mode');
  }
  return unattended[0].id;
}

export function selectPiMode(capabilities) {
  if (capabilities?.enabled !== true || capabilities.status !== 'available' ||
      !Array.isArray(capabilities.modes) || capabilities.modes.length !== 0) {
    throw Error('available Pi with no selectable modes required');
  }
  return null;
}

function managedPrompt(initialPrompt, { workspaceId, worktreePath, branchName }) {
  const prompt = required(initialPrompt, 'initial prompt');
  return `${prompt}\n\nManaged Worker placement:\n` +
    `- Workspace ID: ${workspaceId}\n- Worktree path: ${worktreePath}\n- Branch: ${branchName}`;
}

export function buildManagedWorkspaceRequest({ taskId, lane, sourcePath, baseBranch, title }) {
  const names = managedWorkerNames({ taskId, lane });
  const source = required(sourcePath, 'source checkout path');
  const base = required(baseBranch, 'committed base ref');
  const agentTitle = required(title, 'Worker title');
  return Object.freeze({
    ...names,
    request: Object.freeze({
      isolation: 'worktree', mode: 'branch-off', path: source, baseBranch: base,
      branchName: names.branchName, worktreeSlug: names.worktreeSlug, title: agentTitle,
    }),
  });
}

// A launch build decides on one validated route-inputs snapshot (withRouteInputs).
export function buildManagedWorkerRequest(options) {
  return withRouteInputs(() => buildManagedIn(options));
}
function buildManagedIn({ taskId, lane, title, provider, initialPrompt,
  agentSettings = {}, workerLabels = {}, workspace, capabilities, role = 'worker', route, surface = 'pi',
  nativeAuthorization = null, task = null, taskClass = null, target = null, remote = null }) {
  if (role !== 'worker') throw Error(`buildManagedWorkerRequest builds only Workers (role worker), not ${String(role)}`);
  if (taskClass === 'opn-browser' || isOpnBrowserRoute(route)) {
    throw Error('an opn-browser Worker runs in the PM\'s own workspace (buildInPlaceWorkerRequest), never a managed worktree');
  }
  const remoteLaunch = target?.local === false;
  if ((remote != null || remoteLaunch) && !OFF_PACE_SOURCES.includes(route?.source)) {
    throw Error('only a recorded off-pace lane launches on a remote target');
  }
  const names = managedWorkerNames({ taskId, lane });
  const agentTitle = workerTitle(title);
  const mappedRoute = resolveWorkerSurface({ provider, agentSettings, role, route, surface, nativeAuthorization,
    catalog: capabilities?.models, task, lane, taskClass, capabilities, target, serverId: workspace?.serverId, remote, workspace });

  const cursorOverflow = route?.source === CURSOR_OVERFLOW_SOURCE;
  const agentProvider = mappedRoute.provider;
  const effectiveCapabilities = mappedRoute.capabilities ?? capabilities;
  const launchFast = workerLaunchFast(route, effectiveCapabilities?.models, { task, lane });
  // A Cursor-host overflow's settings are its table row's own (Grok: ACP auto_accept), never a caller's.
  const requestedSettings = cursorOverflow ? structuredClone(mappedRoute.agentSettings)
    : withLaunchFast(settings(mappedRoute.agentSettings), route, launchFast);
  const pi = agentProvider.split('/')[0] === 'pi';
  const modeId = cursorOverflow ? mappedRoute.modeId : pi ? selectPiMode(effectiveCapabilities) : selectUnattendedMode(effectiveCapabilities);
  const prompt = managedPrompt(initialPrompt, { workspaceId: workspace.workspaceId, worktreePath: workspace.cwd, branchName: names.branchName });
  return Object.freeze({
    workspaceId: workspace.workspaceId,
    worktreePath: workspace.cwd,
    branchName: names.branchName,
    worktreeSlug: names.worktreeSlug,
    modeId,
    request: Object.freeze({
      title: agentTitle,
      provider: agentProvider,
      workspaceId: workspace.workspaceId,
      initialPrompt: prompt,
      notifyOnFinish: true,
      ...(remoteLaunch ? { serverId: remote.serverId } : {}),
      settings: { ...requestedSettings, ...(modeId ? { modeId } : {}) },
      // Fast is the Pi Fast toggle label, from the launch Fast (launchFastMode, decision 452). No label is Standard, the
      // fleet default, so only Fast gets one.
      labels: { ...labels(workerLabels), ...routeLabels(route), role: 'worker', ...(pi && launchFast ? { 'opc.service-tier': 'fast' } : {}) },
    }),
  });
}

export function buildInPlaceWorkerRequest(options) {
  return withRouteInputs(() => buildInPlaceIn(options));
}
function buildInPlaceIn({ title, initialPrompt, route, taskClass, capabilities, lane,
  workerLabels = {}, target = null, provider, agentSettings = {}, surface = 'pi', nativeAuthorization = null, ...extra }) {
  const agentTitle = workerTitle(title);
  const prompt = required(initialPrompt, 'initial prompt');
  const laneSlug = required(lane, 'Worker lane');
  if (!lanePattern.test(laneSlug) || laneSlug.length > 40) throw Error('Worker lane must be a lowercase hyphenated slug');
  // An in-place Worker runs its validated route's own mapping: no caller surface or native authorization moves it off Pi.
  if (surface !== 'pi' || nativeAuthorization != null) {
    throw Error('an in-place Worker takes no surface or nativeAuthorization; it runs its validated route\'s own mapping');
  }
  // An opn-browser route keeps its own class: an omitted or other taskClass never maps it to Pi or to browser.
  if (isOpnBrowserRoute(route) && taskClass !== 'opn-browser') {
    throw Error('an opn-browser route launches only with taskClass opn-browser, never as Pi or the browser class');
  }
  if (taskClass === 'opn-browser') {
    const unknown = Object.keys(extra);
    if (unknown.length) throw Error(`an opn-browser Worker takes no ${unknown.join(', ')}; it runs in the PM's own workspace`);
    const stop = opnBrowserStopRoute(route);
    const step = ladderRule(route);
    if (step && route.kind !== 'opn-browser') throw Error('opn-browser rung required');
    const rule = step ?? (stop ? OPN_BROWSER_STOP : OPN_BROWSER_EXCEPTION);
    const { model, effort, fastMode } = rule;
    if (route.source !== 'owner-explicit' || route.model !== model || route.effort !== effort || route.fastMode !== fastMode) {
      throw Error(`opn-browser route must match ${model} ${effort}, Fast ${fastMode ? 'on' : 'off'}`);
    }
    const runtime = stop ? 'pi' : rule.provider;
    const row = step ? (servesExactEffort(capabilities?.models, runtime, model, effort) ? step : null) : stop ? exactClaudeRow(capabilities?.models, rule) : resolveOpnBrowserRow(capabilities?.models);
    if (!row) throw Error(`the ${runtime} catalog must serve exactly one ${model} at ${effort} thinking; the opn-browser lane stops`);
    const mapped = `${runtime}/${model}`;
    const requested = { thinkingOptionId: effort, ...(runtime === 'codex' ? { features: { fast_mode: fastMode } } : {}) };
    if (provider != null && provider !== mapped) {
      throw Error(`explicit provider ${provider} is not what this lane's validated route maps to (${mapped})`);
    }
    if (Object.keys(agentSettings ?? {}).length && !isDeepStrictEqual(agentSettings, requested)) {
      throw Error(`opn-browser settings must be exactly ${effort} thinking with Fast ${fastMode ? 'on' : 'off'}; no caller override changes them`);
    }
    const modeId = runtime === 'pi' ? selectPiMode(capabilities) : runtime === 'codex' ? selectOpnBrowserMode(capabilities) : selectUnattendedMode(capabilities);
    return Object.freeze({
      modeId,
      request: Object.freeze({
        title: agentTitle, provider: mapped, initialPrompt: withBrowserBrief(prompt), notifyOnFinish: true,
        settings: { ...requested, ...(modeId ? { modeId } : {}) },
        labels: { ...labels(workerLabels), ...routeLabels(route), role: 'worker' },
      }),
    });
  }
  const mappedRoute = resolveWorkerSurface({ provider, agentSettings, role: 'worker', route, surface, nativeAuthorization,
    catalog: capabilities?.models, lane: laneSlug, taskClass, capabilities, target, inPlace: true });
  const agentProvider = mappedRoute.provider;
  // Decision 452: an in-place launch has no task record; its retired-Sol Fast comes only from the resolver's private seal.
  const launchFast = workerLaunchFast(route, capabilities?.models, { lane: laneSlug });
  const requestedSettings = withLaunchFast(settings(mappedRoute.agentSettings), route, launchFast);
  const pi = agentProvider.split('/')[0] === 'pi';
  const modeId = pi ? selectPiMode(capabilities) : selectUnattendedMode(capabilities);
  return Object.freeze({
    modeId,
    request: Object.freeze({
      title: agentTitle,
      provider: agentProvider,
      initialPrompt: prompt,
      notifyOnFinish: true,
      settings: { ...requestedSettings, ...(modeId ? { modeId } : {}) },
      labels: { ...labels(workerLabels), ...routeLabels(route), role: 'worker', ...(pi && launchFast ? { 'opc.service-tier': 'fast' } : {}) },
    }),
  });
}

export function validateManagedWorkerLaunch(prepared, created) {
  return Object.freeze({
    agentId: created.agentId,
    workspaceId: prepared.workspaceId,
    worktreePath: prepared.worktreePath,
    branchName: prepared.branchName,
    worktreeSlug: prepared.worktreeSlug,
    modeId: prepared.modeId,
  });
}

// The arguments a follow-up may send, read from send_agent_prompt's advertised input schema (MCP tools/list
// inputSchema). Paseo 0.11 lists background (async for agent callers); 0.13 removed it and queues every agent send.
// A strict schema refuses unknown arguments (the Pi MCP bridge does), so background goes only where it is advertised.
function followupArguments(inputSchema) {
  const properties = inputSchema?.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    throw Error('advertised send_agent_prompt inputSchema required: its tools/list inputSchema, ' +
      'or {properties} keyed by the argument names its declaration lists');
  }
  const missing = ['agentId', 'prompt', 'notifyOnFinish'].find(name => !Object.hasOwn(properties, name));
  if (missing) throw Error(`send_agent_prompt advertises no ${missing}; a notified follow-up cannot be sent`);
  const background = Object.hasOwn(properties, 'background');
  const supplied = ['agentId', 'prompt', 'notifyOnFinish', ...(background ? ['background'] : [])];
  const requiredNames = inputSchema.required ?? [];
  if (!Array.isArray(requiredNames)) throw Error('send_agent_prompt inputSchema required must be a list');
  const unsupplied = requiredNames.filter(name => !supplied.includes(name));
  if (unsupplied.length) throw Error(`send_agent_prompt requires unsupported argument(s): ${unsupplied.join(', ')}`);
  return { background };
}

export function buildManagedWorkerFollowupRequest({ agentId, prompt, inputSchema,
  fireAndForget = false, fireAndForgetAuthorization = null }) {
  const id = required(agentId, 'Worker agent id');
  const message = required(prompt, 'Worker follow-up prompt');
  if (typeof fireAndForget !== 'boolean') throw Error('fireAndForget must be boolean');
  if (fireAndForget && fireAndForgetAuthorization !== 'owner-explicit') {
    throw Error('fire-and-forget requires an explicit owner request');
  }
  const { background } = followupArguments(inputSchema);
  return Object.freeze({
    agentId: id,
    prompt: message,
    ...(background ? { background: true } : {}),
    notifyOnFinish: !fireAndForget,
  });
}

// Accepted means Paseo took the follow-up for delivery: 0.13 answers an agent caller with deliveryStatus queued before
// any dispatch, 0.11 once the turn is sent. Neither proves the Worker started or finished; the finish callback does.
export function validateManagedWorkerFollowup(prepared, sent) {
  if (!prepared?.agentId || typeof prepared.notifyOnFinish !== 'boolean') {
    throw Error('prepared MCP send_agent_prompt request required');
  }
  if (sent?.isError === true) throw Error('Paseo send_agent_prompt refused the follow-up');
  const result = sent?.structuredContent ?? sent;
  if (result?.success !== true) throw Error('Paseo send_agent_prompt did not accept the follow-up');
  if (result.deliveryStatus != null && result.deliveryStatus !== 'queued') {
    throw Error(`Paseo send_agent_prompt returned unknown deliveryStatus ${String(result.deliveryStatus)}`);
  }
  return Object.freeze({
    agentId: prepared.agentId,
    delivery: result.deliveryStatus === 'queued' ? 'queued' : 'sent',
    messageId: typeof result.messageId === 'string' ? result.messageId : null,
    notifyOnFinish: prepared.notifyOnFinish,
  });
}
