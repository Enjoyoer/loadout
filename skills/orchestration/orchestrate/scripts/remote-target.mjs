// Read provider catalogs and workspace placement through the installed Paseo SDK.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  CURSOR_HOST_OVERFLOWS, CURSOR_USAGE_MAX_AGE_MS, CURSOR_USAGE_MAX_USED_PCT, overflowByProvider,
  CURSOR_HOST_PLATFORM, OPUS_REPLACEMENT_RUNTIME, PACE_BACKUP_RUNTIME,
  PASEO_CLI_MIN, readOwnerJson, trustedPaseo, REPLACEMENT_RUNTIME, replacementRuntimeForModel, servesExactEffort,
} from './agent-routing.mjs';
import { publishedRemoteTargets } from './route-inputs.mjs';

// The raw producer registry, ~/.config/opc/neon-remote-targets.json on the Mac, for Config's publisher and the hold writer.
export function readRemoteTargets() {
  return readOwnerJson(join(homedir(), '.config', 'opc', 'neon-remote-targets.json'));
}
// Decision 443a: route policy, admission and launch read the registry published in route-inputs.json, the same on every
// host; the raw registry above serves only the publisher and the hold writer (rawArmedEntry, isRawMappedServer).
const policyTargets = () => publishedRemoteTargets()?.targets;
const mappedIn = (targets, serverId) => typeof serverId === 'string' && targets != null && Object.hasOwn(targets, serverId);
const armedIn = (targets, serverId) => mappedIn(targets, serverId) && targets[serverId].state === 'armed' ? targets[serverId] : null;
export const isMappedServer = serverId => mappedIn(policyTargets(), serverId);
const armedEntry = serverId => armedIn(policyTargets(), serverId);
export const isArmedServer = serverId => armedEntry(serverId) != null;
export const isRawMappedServer = serverId => mappedIn(readRemoteTargets()?.targets, serverId);
const rawArmedEntry = serverId => armedIn(readRemoteTargets()?.targets, serverId);
// Decision 398a: Cursor overflow is pinned to the existing bounded native Cursor host (319b/320a), named only in the private
// mapping: the single entry with "cursorOverflow": true, which must also be armed and linux. Zero or several such entries,
// or one that is not armed linux, mean no Cursor host (fails closed); every other remote, including win32, is refused.
const cursorHostIn = targets => {
  const flagged = targets ? Object.entries(targets).filter(([, entry]) => entry.cursorOverflow === true) : [];
  if (flagged.length !== 1) return null;
  const [id, entry] = flagged[0];
  return entry.state === 'armed' && entry.platform === CURSOR_HOST_PLATFORM ? id : null;
};
export const cursorHostServerId = () => cursorHostIn(policyTargets());
// The raw registry's Cursor host, for raw-registry reads only (the Mac writer never consults the published flag).
const rawCursorHostServerId = () => cursorHostIn(readRemoteTargets()?.targets);
export const isCursorHostServer = serverId => typeof serverId === 'string' && serverId === cursorHostServerId();

// The SDK of the trusted installed Paseo CLI (agent-routing trustedPaseo: @getpaseo/cli 0.18.1 or later, by absolute path).
async function loadSdk() {
  const { root } = trustedPaseo();
  if (!root) throw Error(`the installed paseo CLI is not @getpaseo/cli ${PASEO_CLI_MIN} or later; no remote Neon target`);
  const connectToDaemon = await findConnectToDaemon(root);
  if (typeof connectToDaemon !== 'function') throw Error('the installed paseo CLI has no connectToDaemon; no remote Neon target');
  return { connectToDaemon };
}
// 0.18.1 ships connectToDaemon as dist/utils/client.js. Later releases bundle it into a content-hashed chunk under a minified
// name, so it is found by its shape instead of a per-release pin: in the one chunk that builds the CLI client (clientType
// "cli", reconnect off), the async wrapper that awaits the connect and rethrows its error, by its export name there.
// Anything but exactly one such export finds nothing.
async function findConnectToDaemon(root) {
  const absent = read => { try { return read(); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; } };
  const utils = join(root, 'dist', 'utils', 'client.js');
  if (absent(() => statSync(utils))) return (await import(pathToFileURL(utils).href)).connectToDaemon;
  const dir = join(root, 'dist', 'chunks'), found = [];
  const esc = name => name.replace(/\$/g, '\\$');
  for (const file of (absent(() => readdirSync(dir)) ?? []).filter(name => name.endsWith('.js'))) {
    const text = readFileSync(join(dir, file), 'utf8');
    if (!text.includes('clientType:"cli"') || !text.includes('reconnect:{enabled:!1}')) continue;
    for (const [, wrapper] of text.matchAll(/async function ([\w$]+)\(([\w$]+)\)\{try\{return await [\w$]+\(\2\)\}catch\(([\w$]+)\)\{throw [\w$]+\(\{\.\.\.\2,error:\3\}\)\}\}/g)) {
      const name = new RegExp(`export\\{[^}]*(?:^|[{,])${esc(wrapper)} as ([\\w$]+)`).exec(text)?.[1];
      if (name) found.push([file, name]);
    }
  }
  return found.length === 1 ? (await import(pathToFileURL(join(dir, found[0][0])).href))[found[0][1]] : null;
}

const deepFreeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};
// Raw registry reads are for the publisher, not launch permission.
const attestationSources = new WeakMap();
const attest = (value, registry) => {
  attestationSources.set(value, registry);
  return value;
};

const answered = (payload, what) => {
  if (payload == null || typeof payload !== 'object' || (payload.error != null && payload.error !== '')) {
    throw Error(`the remote daemon refused ${what}; no remote Neon target`);
  }
  return payload;
};

// Decision 398a quota preflight, read on the same authenticated connection (the stock `paseo usage` report, cached, no
// prompt or refresh): exactly one available `cursor` report whose last success is fresh, with exactly one numeric
// `third_party_usage` window. 'ok' below the policy maximum, 'spent' at or above it (positive unavailability), else 'unknown'.
// Only this code and the report's last-success time (`at`, re-checked for age wherever the reading is used) leave here;
// no figure, reset, or account label does.
const UNKNOWN_USAGE = Object.freeze({ state: 'unknown', at: null });
async function cursorUsageState(client, { source, window: windowId }) {
  if (client.getLastServerInfoMessage?.()?.features?.usageSources !== true || typeof client.listUsageReports !== 'function') return UNKNOWN_USAGE;
  let reports;
  try { reports = (await client.listUsageReports())?.reports; } catch { return UNKNOWN_USAGE; } // probe-ok: fails closed, an unreadable usage report admits no Cursor lane; expires 2027-05-22
  if (!Array.isArray(reports)) return UNKNOWN_USAGE;
  const rows = reports.filter(entry => entry?.sourceId === source);
  if (rows.length !== 1 || rows[0].report?.status !== 'available' || !Array.isArray(rows[0].report.windows)) return UNKNOWN_USAGE;
  const at = Date.parse(rows[0].successfulAt ?? '');
  if (!cursorUsageFresh(at)) return UNKNOWN_USAGE;
  const windows = rows[0].report.windows.filter(window => window?.id === windowId);
  if (windows.length !== 1 || typeof windows[0].usedPct !== 'number' || !Number.isFinite(windows[0].usedPct) || windows[0].usedPct < 0) {
    return UNKNOWN_USAGE;
  }
  return { state: windows[0].usedPct < CURSOR_USAGE_MAX_USED_PCT ? 'ok' : 'spent', at };
}
// A usage reading counts only while its last success is within the max age, at read, resolve, and launch time alike.
function cursorUsageFresh(at, now = Date.now()) {
  return Number.isFinite(at) && at <= now + 60_000 && now - at <= CURSOR_USAGE_MAX_AGE_MS;
}

async function remoteWorkspace(client, workspaceId) {
  let cursor;
  for (let page = 0; page < 20; page++) {
    const result = answered(await client.fetchWorkspaces({ filter: { includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) } }), 'the workspace list');
    const found = (result.entries ?? []).filter(entry => entry?.id === workspaceId);
    if (found.length) return found.length === 1 ? found[0] : null;
    if (!result.pageInfo?.hasMore || !result.pageInfo.nextCursor) return null;
    cursor = result.pageInfo.nextCursor;
  }
  return null;
}

// Published registry for route policy and launch; raw reads do not authorize either.
// A workspace read is only for a recorded Pi backup or Cursor overflow.
// On the configured Cursor host a resolve read also carries its Cursor capabilities and a boolean quota preflight.
export async function readRemoteAgyTarget({ serverId, workspace = null, model = null, allowBackup = false, cursorLaunch = false,
  registry = 'published' } = {}) {
  if (registry !== 'published' && registry !== 'raw') throw Error('registry must be published or raw');
  // Every registry decision of this read (armed entry, Cursor host) comes from the one registry it names (decision 443a).
  const entry = registry === 'raw' ? rawArmedEntry(serverId) : armedEntry(serverId);
  if (!entry) throw Error('the serverId is not an armed entry of the private remote target mapping; no remote Neon target');
  const isCursorHost = typeof serverId === 'string' && serverId === (registry === 'raw' ? rawCursorHostServerId() : cursorHostServerId());
  if (typeof cursorLaunch !== 'boolean') throw Error('cursorLaunch must be boolean');
  if (cursorLaunch && (!workspace || allowBackup || model != null)) {
    throw Error('a Cursor launch attestation reads one managed workspace and takes no agy model or backup');
  }
  if (cursorLaunch && !isCursorHost) {
    throw Error('Cursor overflow runs only on the configured Cursor host entry (armed linux); the Cursor lane stops');
  }
  if (workspace != null && (typeof workspace !== 'object' || !isDeepStrictEqual(Object.keys(workspace).sort(), ['branchName', 'workspaceId', 'worktreeSlug']) ||
      Object.values(workspace).some(value => typeof value !== 'string' || !value))) {
    throw Error('a remote workspace is {workspaceId, worktreeSlug, branchName}');
  }
  if (typeof allowBackup !== 'boolean') throw Error('allowBackup must be boolean');
  if (model != null || workspace && !allowBackup && !cursorLaunch) throw Error('Antigravity Worker replacement retired');
  const sdk = await loadSdk();
  const client = await sdk.connectToDaemon({ target: { kind: 'endpoint', host: entry.endpoint }, timeout: 20000 });
  try {
    const version = client.getLastServerInfoMessage?.()?.version;
    let bound = null;
    if (workspace) {
      const found = await remoteWorkspace(client, workspace.workspaceId);
      if (!found) throw Error('remote workspace not found');
      bound = { workspaceId: found.id, cwd: found.workspaceDirectory, worktreeSlug: found.worktreeSlug, branchName: workspace.branchName };
      // Decision 398a: a Cursor launch also carries the Cursor host worktree's own origin and project root, read on this
      // authenticated connection, so its project exclusion is checked on the checkout Cursor runs in (fails closed).
      if (cursorLaunch) {
        const origin = found.gitRuntime?.remoteUrl, projectRoot = found.projectRootPath;
        if (typeof origin !== 'string' || !origin.trim() || typeof projectRoot !== 'string' || !projectRoot.startsWith('/') ||
            !found.workspaceDirectory.startsWith('/')) {
          throw Error('the remote daemon reports no origin or project path for this worktree; the Cursor lane stops');
        }
        bound = { ...bound, origin, projectRoot };
      }
    }
    const { provider } = REPLACEMENT_RUNTIME;
    const options = bound ? { cwd: bound.cwd } : {};
    const snapshot = answered(await client.getProvidersSnapshot(options), 'the provider snapshot');
    const entries = snapshot.entries ?? [];
    const readPi = async () => {
      const piRows = entries.filter(row => row?.provider === 'pi');
      if (piRows.length !== 1 || piRows[0].enabled !== true || piRows[0].status !== 'ready') return null;
      const piModels = answered(await client.listProviderModels('pi', options), 'the Pi model list').models;
      const piModes = answered(await client.listProviderModes('pi', options), 'the Pi mode list').modes;
      if (!Array.isArray(piModels) || !Array.isArray(piModes)) return null;
      return { provider: 'pi', enabled: true, status: 'available', models: structuredClone(piModels), modes: structuredClone(piModes) };
    };
    // Each Cursor-host overflow provider (CURSOR_HOST_OVERFLOWS) as `<step>Status`, `<step>Capabilities`, `<step>Usage(At)`.
    // Positive unavailability is only a provider row that is absent or disabled; any other not-ready state is unknown.
    const readOverflows = async () => {
      const fields = {};
      for (const { step, runtime: { provider: id }, usage } of CURSOR_HOST_OVERFLOWS) {
        const own = entries.filter(row => row?.provider === id);
        let status = own.length === 0 ? 'missing' : own.length > 1 ? 'unknown'
          : own[0].enabled !== true ? 'disabled' : own[0].status === 'ready' ? 'ready' : 'unknown';
        let caps = null;
        if (status === 'ready') {
          const models = answered(await client.listProviderModels(id, options), `the ${id} model list`).models;
          const modes = answered(await client.listProviderModes(id, options), `the ${id} mode list`).modes;
          if (Array.isArray(models) && Array.isArray(modes)) {
            caps = { provider: id, enabled: true, status: 'available', models: structuredClone(models), modes: structuredClone(modes) };
          } else status = 'unknown';
        }
        const read = caps ? await cursorUsageState(client, usage) : UNKNOWN_USAGE;
        Object.assign(fields, { [`${step}Status`]: status, [`${step}Capabilities`]: caps, [`${step}Usage`]: read.state, [`${step}UsageAt`]: read.at });
      }
      return fields;
    };
    if (bound && cursorLaunch) {
      const overflows = await readOverflows();
      if (!CURSOR_HOST_OVERFLOWS.some(({ step }) => overflows[`${step}Capabilities`])) {
        throw Error('the remote daemon reports no Cursor-host overflow provider enabled and ready; the Cursor lane stops');
      }
      const attestation = deepFreeze({
        serverId, platform: entry.platform, version, readAt: Date.now(), workspace: bound,
        agyStatus: 'cursor-launch', capabilities: null, piCapabilities: null, ...overflows,
      });
      return attest(attestation, registry);
    }
    if (bound && allowBackup) {
      const piCapabilities = await readPi();
      if (!piCapabilities) throw Error('the remote daemon does not report pi enabled and ready; the remote backup lane stops');
      const attestation = deepFreeze({
        serverId, platform: entry.platform, version, readAt: Date.now(),
        workspace: bound, agyStatus: 'backup-launch', capabilities: null, piCapabilities, ...noOverflows(),
      });
      return attest(attestation, registry);
    }
    const rows = entries.filter(row => row?.provider === provider);
    const agyReady = rows.length === 1 && rows[0].enabled === true && rows[0].status === 'ready';
    let agyStatus = 'ready', capabilities = null;
    if (agyReady) {
      const models = answered(await client.listProviderModels(provider, options), 'the model list').models;
      const modes = answered(await client.listProviderModes(provider, options), 'the mode list').modes;
      if (!Array.isArray(models) || !Array.isArray(modes)) throw Error('the remote daemon listed no models or modes; no remote Neon target');
      capabilities = { provider, enabled: true, status: 'available', models: structuredClone(models), modes: structuredClone(modes) };
    } else if (!bound && (allowBackup || isCursorHost)) {
      agyStatus = rows.length === 0 ? 'missing' : rows[0].enabled !== true ? 'disabled' : 'not-available';
    } else {
      throw Error(`the remote daemon does not report ${provider} enabled and ready; no remote Neon target`);
    }
    const piCapabilities = !bound ? await readPi() : null;
    const attestation = deepFreeze({
      serverId, platform: entry.platform, version, readAt: Date.now(),
      workspace: bound, agyStatus, capabilities, piCapabilities, ...(!bound && isCursorHost ? await readOverflows() : noOverflows()),
    });
    return attest(attestation, registry);
  } finally { await client.close?.(); }
}

const noOverflows = () => Object.fromEntries(CURSOR_HOST_OVERFLOWS.flatMap(({ step }) => [[`${step}Status`, null],
  [`${step}Capabilities`, null], [`${step}Usage`, UNKNOWN_USAGE.state], [`${step}UsageAt`, UNKNOWN_USAGE.at]]));

const paseoHome = () => resolve(homedir(), (process.env.PASEO_HOME ?? '~/.paseo').replace(/^~(?=$|[\\/])/, homedir()));
export async function readLocalManagedWorkspace({ workspaceId, worktreeSlug, branchName } = {}) {
  if (![workspaceId, worktreeSlug, branchName].every(value => typeof value === 'string' && value.length > 0 && value.length <= 256)) {
    throw Error('workspaceId, worktreeSlug and branchName of the managed workspace required');
  }
  const sdk = await loadSdk();
  const client = await sdk.connectToDaemon({ target: { kind: 'instance', home: paseoHome() }, timeout: 20000 });
  try {
    const found = await remoteWorkspace(client, workspaceId);
    if (!found) throw Error('local workspace not found');
    return deepFreeze({
      workspaceId: found.id, cwd: found.workspaceDirectory, serverId: client.getLastServerInfoMessage?.()?.serverId,
      worktreeSlug, branchName, platform: process.platform, readAt: Date.now(),
    });
  } finally { await client.close?.(); }
}

export const readRemoteNeonTarget = readRemoteAgyTarget;

export const verifiedRemote = (value, target) => attestationSources.get(value) === 'published' &&
  value.serverId === target?.daemon && isArmedServer(value.serverId);
export const verifiedRawRemote = (value, target) => attestationSources.get(value) === 'raw' &&
  value.serverId === target?.daemon && rawArmedEntry(value.serverId) != null;

export function remoteServesModel(value, modelId) {
  const runtime = replacementRuntimeForModel(modelId);
  if (!runtime || value?.agyStatus !== 'ready') return false;
  const { models, modes } = value?.capabilities ?? {};
  return servesExactEffort(models, runtime.provider, runtime.model, runtime.effort) &&
    (modes ?? []).filter(row => row?.id === runtime.mode).length === 1;
}
export const remoteServesNeon = value => remoteServesModel(value, REPLACEMENT_RUNTIME.model);
export const remoteServesOpus = value => remoteServesModel(value, OPUS_REPLACEMENT_RUNTIME.model);

// Remote agy provider-level positive unavailability: only a resolve read (workspace null) of this target whose provider
// snapshot positively shows antigravity missing or disabled. Never inferred from a launch-only, Pi-only, or Cursor-only
// attestation, a transient not-ready status, or a partial model or mode subset.
export function remoteAgyProviderUnavailable(value) {
  return value != null && value.workspace === null && ['missing', 'disabled'].includes(value.agyStatus);
}
// Decision 398a: the Cursor step on a verified resolve or Cursor launch attestation of the configured Cursor host. 'available' with
// the one unattended mode when it serves the configured model and passes a fresh quota preflight;
// unavailable when the Cursor host positively shows Cursor missing, disabled, unserved, or spent; else unknown (an
// unreadable preflight or ambiguous mode never unlocks Sol). The preflight's age is re-checked now: a reading past the max
// age is unknown, whether it said ok or spent.
// Any Cursor-host overflow (provider id) reads the same way; a row naming its mode (Grok) takes exactly that served mode
// instead of the one advertised unattended mode.
export function remoteOverflowStep(value, provider = 'cursor') {
  const overflow = overflowByProvider(provider);
  if (!overflow || !value || !isCursorHostServer(value.serverId) || value.platform !== CURSOR_HOST_PLATFORM) return { status: 'unknown' };
  const { step, runtime } = overflow;
  if (['missing', 'disabled'].includes(value[`${step}Status`])) return { status: 'unavailable' };
  const cur = value[`${step}Capabilities`];
  if (!cur) return { status: 'unknown' };
  if (cur.enabled !== true || cur.status !== 'available' || !Array.isArray(cur.models) || !Array.isArray(cur.modes)) {
    return { status: 'unknown' };
  }
  const rows = cur.models.filter(row => row?.id === runtime.model);
  const unattended = cur.modes.filter(mode => typeof mode?.id === 'string' && mode.id &&
    (runtime.mode ? mode.id === runtime.mode : mode.isUnattended === true));
  const usage = cursorUsageFresh(value[`${step}UsageAt`]) ? value[`${step}Usage`] : 'unknown';
  if (rows.length !== 1 || usage === 'spent') return { status: 'unavailable' };
  if (unattended.length !== 1 || usage !== 'ok') return { status: 'unknown' };
  return { status: 'available', mode: unattended[0].id };
}
export const remoteCursorStep = value => remoteOverflowStep(value, 'cursor');
export const remoteCursorUnattendedMode = value => remoteCursorStep(value).mode ?? null;

export function remoteServesBackup(value) {
  const pi = value?.piCapabilities;
  if (!pi || pi.enabled !== true || pi.status !== 'available' || !Array.isArray(pi.modes) || pi.modes.length !== 0 ||
      !Array.isArray(pi.models)) return false;
  const rows = pi.models.filter(row => row?.id === PACE_BACKUP_RUNTIME.model && row.label === PACE_BACKUP_RUNTIME.label &&
    Array.isArray(row.thinkingOptions) && row.thinkingOptions.some(option => option?.id === PACE_BACKUP_RUNTIME.effort));
  return rows.length === 1;
}
