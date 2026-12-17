// Decision 443a: the one route-policy input, ~/.config/opc/route-inputs.json (Windows %USERPROFILE%\.config\opc\...),
// published atomically with identical bytes on every host by Config. Selection never falls back to raw producer files.
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const ROUTE_INPUTS_SCHEMA = 4;
export const ROUTE_INPUTS_MAX_WINDOW_MS = 600 * 1000;
export const ROUTE_INPUTS_MAX_BYTES = 1 << 20;
export const DEVIN_READY_WINDOW_MS = 180 * 1000;
const MAX_REMOTE_TARGETS = 8;
const MAX_LIST = 256;
const REMOTE_PLATFORMS = Object.freeze(['linux', 'win32']);
const TARGET_STATES = Object.freeze(['armed', 'held']);
const ENDPOINT = /^ssh:\/\/[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const TARGET_ID = /^[\x21-\x7e]{1,256}$/;
const ROOT_KEYS = ['schema', 'published_at', 'expires_at', 'routing', 'devin', 'agy_quota', 'remote_targets'];
const LEGACY_KEYS = ['agy_holds', 'main_pm_hold_target'];

export const routeInputsPath = () => join(homedir(), '.config', 'opc', 'route-inputs.json');

const RFC3339_UTC = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?Z$/;
export function utcTime(value) {
  const m = typeof value === 'string' ? RFC3339_UTC.exec(value) : null;
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const time = Date.UTC(year, month - 1, day, hour, minute, second, Number((m[7] ?? '0').padEnd(3, '0')));
  const date = new Date(time);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day &&
    date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second ? time : null;
}
const exactKeys = (value, keys) => value != null && typeof value === 'object' && !Array.isArray(value) &&
  isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
const plainObject = value => value != null && typeof value === 'object' && !Array.isArray(value);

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

const stringList = value => value === null || (Array.isArray(value) && value.length <= MAX_LIST &&
  value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 256));

const PACE_KEYS = ['off_pace', 'as_of', 'expires_at'];
export const validPaceKeys = state => exactKeys(state, PACE_KEYS) || exactKeys(state, [...PACE_KEYS, 'quotaBalance']) ||
  ['forecast', 'paceReturns'].some(key => exactKeys(state, [...PACE_KEYS, key])) ||
  exactKeys(state, [...PACE_KEYS, 'forecast', 'paceReturns']);

function validRouting(routing, published, schema) {
  if (routing === null) return true;
  if (!exactKeys(routing, ['antigravityFallback', 'replacementExcludedLaunchers', 'cursorExcludedProjects'])) return false;
  const fallback = routing.antigravityFallback;
  if (fallback !== null) {
    if (!exactKeys(fallback, ['enabled', 'state']) || typeof fallback.enabled !== 'boolean' ||
        !(schema >= 3 ? validPaceKeys(fallback.state) : exactKeys(fallback.state, PACE_KEYS)) || fallback.state.off_pace !== fallback.enabled ||
        utcTime(fallback.state.as_of) == null || utcTime(fallback.state.expires_at) == null) return false;
    // Ignore retired preferences; malformed projections must not erase named-lane inputs.
    const state = fallback.state;
    delete state.quotaBalance;
    if (!exactKeys(state.forecast, ['claude', 'codex']) ||
        !Object.values(state.forecast).every(value => ['short', 'lasts', 'unknown'].includes(value)) ||
        new Date(utcTime(state.as_of)).toISOString() !== state.as_of || utcTime(state.as_of) > published) delete state.forecast;
  }
  return stringList(routing.replacementExcludedLaunchers) && stringList(routing.cursorExcludedProjects);
}
const validDevin = devin => devin === null || (exactKeys(devin, ['ready', 'as_of', 'expires_at']) &&
  typeof devin.ready === 'boolean' && utcTime(devin.as_of) != null &&
  utcTime(devin.expires_at) - utcTime(devin.as_of) === DEVIN_READY_WINDOW_MS);

// Config's native account projection. Only the two pool decisions enter the route bundle.
const QUOTA_BUCKETS = {
  'gemini-4-neon-high': { group: 'Gemini Models', keys: ['gemini-5h', 'gemini-weekly'] },
  'claude-opus-5-5-high': { group: 'Claude and GPT models', keys: ['3p-5h', '3p-weekly'] },
};
const QUOTA_MODELS = Object.keys(QUOTA_BUCKETS);
export function evaluateAgyQuotaProjection(doc, now = Date.now()) {
  const none = Object.freeze(Object.fromEntries(QUOTA_MODELS.map(model => [model, false])));
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return none;
  const validRoot = exactKeys(doc, ['ok', 'as_of', 'expires_at', 'buckets']) ||
    (exactKeys(doc, ['ok', 'as_of', 'expires_at', 'reason', 'buckets']) && typeof doc.reason === 'string');
  if (!validRoot || typeof doc.ok !== 'boolean' || !doc.buckets || typeof doc.buckets !== 'object' || Array.isArray(doc.buckets)) {
    return none;
  }
  const asOf = utcTime(doc.as_of), expiresAt = utcTime(doc.expires_at);
  if (asOf == null || expiresAt == null || !(asOf < expiresAt)) return none;
  for (const bucket of Object.values(doc.buckets)) {
    if (!exactKeys(bucket, ['group', 'left', 'reset']) || typeof bucket.group !== 'string' || !bucket.group ||
        typeof bucket.left !== 'number' || !Number.isFinite(bucket.left) || bucket.left < 0 || bucket.left > 1 ||
        (!(bucket.left === 1 && bucket.reset === null) && utcTime(bucket.reset) == null)) {
      return none;
    }
  }
  if (doc.ok !== true || !(asOf <= now && now < expiresAt)) return none;
  const held = {};
  for (const [modelId, spec] of Object.entries(QUOTA_BUCKETS)) {
    let modelHeld = false;
    for (const bucketKey of spec.keys) {
      if (!Object.hasOwn(doc.buckets, bucketKey)) continue;
      const bucket = doc.buckets[bucketKey];
      if (bucket.group !== spec.group) return none;
      const resetMs = utcTime(bucket.reset);
      if (resetMs != null && bucket.left <= 0.02 && now < resetMs) modelHeld = true;
    }
    held[modelId] = modelHeld;
  }
  return Object.freeze(held);
}

const modelFlags = flags => exactKeys(flags, QUOTA_MODELS) && QUOTA_MODELS.every(model => typeof flags[model] === 'boolean');
const validQuota = quota => quota === null || ((exactKeys(quota, ['as_of', 'expires_at', 'held']) ||
  (exactKeys(quota, ['as_of', 'expires_at', 'held', 'available']) ||
    exactKeys(quota, ['as_of', 'expires_at', 'held', 'available', 'opus_overflow_until']) &&
    utcTime(quota.opus_overflow_until) != null) && modelFlags(quota.available)) &&
  utcTime(quota.as_of) != null && utcTime(quota.expires_at) != null && utcTime(quota.as_of) < utcTime(quota.expires_at) &&
  modelFlags(quota.held));
function validRemoteTargets(doc) {
  if (doc === null) return true;
  if (!exactKeys(doc, ['targets']) || !plainObject(doc.targets) || Object.keys(doc.targets).length > MAX_REMOTE_TARGETS) return false;
  return Object.entries(doc.targets).every(([id, entry]) => TARGET_ID.test(id) &&
    (exactKeys(entry, ['endpoint', 'platform', 'state']) ||
      (exactKeys(entry, ['cursorOverflow', 'endpoint', 'platform', 'state']) && entry.cursorOverflow === true)) &&
    typeof entry.endpoint === 'string' && ENDPOINT.test(entry.endpoint) && REMOTE_PLATFORMS.includes(entry.platform) &&
    TARGET_STATES.includes(entry.state));
}

function validWeeklyStop(doc) {
  if (doc === null) return true;
  return exactKeys(doc, ['as_of', 'providers']) && utcTime(doc.as_of) != null &&
    exactKeys(doc.providers, ['claude', 'codex']) && Object.values(doc.providers).every(entry => entry === null ||
      (exactKeys(entry, ['blocked', 'as_of', 'hold_until']) && typeof entry.blocked === 'boolean' &&
       utcTime(entry.as_of) != null && utcTime(entry.hold_until) != null));
}

export function validBurn(doc) {
  return ['claude', 'codex', 'antigravity', 'off'].includes(doc?.provider) &&
    (exactKeys(doc, ['provider']) || (exactKeys(doc, ['provider', 'until']) && utcTime(doc.until) != null));
}

const deepFreeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};

const SECTION_VALID = Object.freeze({
  routing: validRouting, devin: validDevin, agy_quota: validQuota,
  remote_targets: validRemoteTargets, burn: validBurn,
});

function parseUniqueJson(text) {
  let doc;
  try { doc = JSON.parse(text); if (repeatsKey(text)) return null; } catch { return null; } // probe-ok: fails closed, invalid JSON confers no authority; expires 2027-05-22
  return doc;
}

// The versioned bundle parsed from its bytes, deep frozen. A wholly malformed bundle (unparsable, a repeated key, an
// unknown or missing top-level key, a bad schema or publication window) is null, the same as missing; a malformed
// section is null only for that section, so its rule is unknown while the other sections apply. Freshness is separate.
export function parseRouteInputs(text) {
  if (typeof text !== 'string' || text.length > ROUTE_INPUTS_MAX_BYTES) return null;
  const doc = parseUniqueJson(text);
  if (![1, 2, 3, ROUTE_INPUTS_SCHEMA].includes(doc?.schema)) return null;
  const keys = [...ROOT_KEYS];
  if (doc.schema >= 2) {
    if (!validWeeklyStop(doc.weekly_stop)) return null;
    keys.push('weekly_stop');
  }
  if (doc.schema === 3) keys.push('codex_override');
  if (doc.schema === 4) keys.push('burn');
  // Schema 3 publishers predating retirement still emit the pair. Never expose it to selection.
  if (doc.schema < 3 || !exactKeys(doc, keys)) {
    if (doc.schema > 3 || !exactKeys(doc, [...keys, ...LEGACY_KEYS])) return null;
    for (const key of LEGACY_KEYS) delete doc[key];
  }
  delete doc.codex_override;
  const published = utcTime(doc.published_at), expires = utcTime(doc.expires_at);
  if (published == null || expires == null || !(expires > published && expires - published <= ROUTE_INPUTS_MAX_WINDOW_MS)) return null;
  for (const [section, valid] of Object.entries(SECTION_VALID)) if (Object.hasOwn(doc, section) && !valid(doc[section], published, doc.schema)) doc[section] = null;
  return deepFreeze(doc);
}

// A bundle is fresh only from its publication up to (not at) its expiry; republishing never extends a section's own window.
export const routeInputsFresh = (doc, now = Date.now()) => doc != null &&
  utcTime(doc.published_at) <= now && now < utcTime(doc.expires_at);

// Windows: no reparse point (symlink, junction, mount point) on the file or any directory up to the user profile, and
// owner and every access rule by SID only the current user, SYSTEM or Administrators, with the directory's rules protected
// from inheritance (the file inherits the directory's entries). Read back on every check through PowerShell Get-Acl.
const WINDOWS_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$file = $env:OPC_ROUTE_INPUT_FILE; $dir = [IO.Path]::GetDirectoryName($file)
$stop = [IO.Path]::GetDirectoryName([Environment]::GetFolderPath('UserProfile'))
for ($q = $file; $q -and $q -ne $stop; $q = [IO.Path]::GetDirectoryName($q)) {
  if ([IO.File]::GetAttributes($q).HasFlag([IO.FileAttributes]::ReparsePoint)) { 'reparse'; exit 0 }
}
if ([IO.File]::GetAttributes($file).HasFlag([IO.FileAttributes]::Directory)) { 'not-file'; exit 0 }
$sid = [Security.Principal.SecurityIdentifier]
$ok = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
foreach ($p in @($dir, $file)) {
  $acl = Get-Acl -LiteralPath $p
  if ($ok -notcontains $acl.GetOwner($sid).Value) { 'owner'; exit 0 }
  if ($p -eq $dir -and -not $acl.AreAccessRulesProtected) { 'inherited-dir'; exit 0 }
  $rules = @($acl.GetAccessRules($true, $true, $sid))
  if (-not $rules.Count) { 'no-rules'; exit 0 }
  foreach ($r in $rules) {
    if ($r.AccessControlType -eq 'Allow' -and $ok -notcontains $r.IdentityReference.Value) { 'broad-grant'; exit 0 }
  }
}
'ok'
`;
// System Windows PowerShell by absolute path under the Windows directory (never a bare name a working directory or PATH
// entry could shadow); null when SystemRoot is not an absolute drive directory.
export function systemPowerShell(systemRoot = process.env.SystemRoot) {
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:\\[^\\/:*?"<>|]+$/.test(systemRoot)) return null;
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
// The Windows readback, run on every read (never reused: a later ACL change on the file or a parent is seen at once).
// PSModulePath is dropped: one inherited from PowerShell 7 points Windows PowerShell 5.1 at PS7 modules, Get-Acl then
// fails to autoload and every read would be unreadable; without it 5.1 uses its own default module path.
function windowsAclOk(path) {
  const shell = systemPowerShell();
  if (!shell) return false;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'));
  try {
    return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_SCRIPT],
      { env: { ...env, OPC_ROUTE_INPUT_FILE: path }, encoding: 'utf8', timeout: 20000, windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 16 }).trim() === 'ok';
  } catch { return false; } // probe-ok: fails closed, an unreadable ACL makes the file unsafe; expires 2027-05-22
}

// The directories a read's safety rests on: POSIX the file's own directory; Windows every directory the readback checks,
// from the file's directory up to the user profile. On Windows a directory's identity includes its change time (NTFS
// ChangeTime, which a security descriptor change updates), so an ACL change on a checked directory between the identity
// read before the ACL readback and the one after the file read refuses that read.
function guardedDirs(path, windows) {
  if (!windows) return [dirname(path)];
  const dirs = [], stop = dirname(homedir());
  for (let dir = dirname(path); dir !== stop && dirname(dir) !== dir; dir = dirname(dir)) dirs.push(dir);
  return dirs;
}
const fileIdentity = stat => [stat.dev, stat.ino, stat.mode, stat.uid, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
const dirIdentity = (stat, windows) => [stat.dev, stat.ino, stat.mode, stat.uid, ...(windows ? [stat.ctimeMs] : [])].join(':');

// An owner-only local OPC file's text: {text} when safe, {missing: true} when absent, or null when unsafe or unreadable.
// POSIX: the file is a regular non-symlink file owned by this user with no group or other bits (0600), its directory a
// non-symlink directory owned by this user with no group or other write, at most maxBytes. Windows: a regular file with
// the reparse and ACL readback above. Opened without following links, and bound to what was read: the file and every
// guarded directory must still be the same objects (identity, and for the file its change time) after the checks and the
// read, so a file or parent swapped or re-permissioned in between is refused.
export function readOwnerOnlyText(path, maxBytes = ROUTE_INPUTS_MAX_BYTES) {
  const read = readOwnerOnly(path, maxBytes);
  return read?.changed ? null : read;
}
// Transient failures (a publisher's replace in progress, a briefly locked file) read as {changed: true}.
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOENT']);
function readOwnerOnly(path, maxBytes) {
  const windows = process.platform === 'win32';
  if (!windows && typeof process.getuid !== 'function') return null;
  let link;
  try { link = lstatSync(path); } catch (error) { return error?.code === 'ENOENT' ? { missing: true } : null; }
  try {
    if (!link.isFile() || link.size > maxBytes) return null;
    const dirs = guardedDirs(path, windows);
    const before = dirs.map(dir => lstatSync(dir));
    if (before.some(dir => !dir.isDirectory())) return null;
    if (!windows && (before[0].uid !== process.getuid() || (before[0].mode & 0o022) !== 0 ||
        link.uid !== process.getuid() || (link.mode & 0o077) !== 0)) return null;
    const fd = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW));
    let text;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.ino !== link.ino || stat.dev !== link.dev || stat.size > maxBytes ||
          (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) return null;
      if (windows && !windowsAclOk(path)) return null;
      text = readFileSync(fd, 'utf8');
      if (fileIdentity(fstatSync(fd)) !== fileIdentity(stat)) return { changed: true };
    } finally { closeSync(fd); }
    if (fileIdentity(lstatSync(path)) !== fileIdentity(link) ||
        dirs.some((dir, i) => dirIdentity(lstatSync(dir), windows) !== dirIdentity(before[i], windows))) return { changed: true };
    return { text };
  } catch (error) { return TRANSIENT.has(error?.code) ? { changed: true } : null; } // probe-ok: fails closed, an unreadable owner file is unsafe; expires 2027-05-22
}

// The outcome of the last bundle read: null before any read, then 'ok', 'expired' (past its publication window),
// 'not-yet-valid' (published later than this host's clock), 'missing', 'unreadable' or 'malformed'.
let lastRead = null, lastDoc = null;
export const lastRouteInputsRead = (now = Date.now()) => lastRead === 'ok' && !routeInputsFresh(lastDoc, now)
  ? (now < utcTime(lastDoc.published_at) ? 'not-yet-valid' : 'expired') : lastRead;
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const readBundle = path => {
  // Retry a read that raced a change for about 1 s: the publisher's atomic replace can race it, on Windows most (443a).
  // Each retry is a full bound read; an unsafe file is refused at once.
  let read = readOwnerOnly(path, ROUTE_INPUTS_MAX_BYTES);
  for (let retry = 0; retry < 4 && read?.changed; retry++) { sleepSync(250); read = readOwnerOnly(path, ROUTE_INPUTS_MAX_BYTES); }
  if (read?.changed) read = null;
  const doc = read?.text != null ? parseRouteInputs(read.text) : null;
  lastRead = read == null ? 'unreadable' : read.missing ? 'missing' : doc ? 'ok' : 'malformed';
  lastDoc = doc;
  return doc;
};
// One validated snapshot per route decision and per launch recheck (decision 443a): inside withRouteInputs(fn) every
// adapter below reads the one bundle read when the scope opened, so a republish between two reads can never mix two
// bundles into one decision; a nested call joins the open scope. Freshness is still judged at each use.
const scope = new AsyncLocalStorage();
export function withRouteInputs(fn) {
  return scope.getStore() ? fn() : scope.run(Object.freeze({ doc: readBundle(routeInputsPath()) }), fn);
}
// The fresh published bundle, or null when it is missing, unsafe, malformed, or stale (uniformly on every host).
export function readRouteInputs(now = Date.now(), path = routeInputsPath()) {
  const store = scope.getStore();
  const doc = store && path === routeInputsPath() ? store.doc : readBundle(path);
  return routeInputsFresh(doc, now) ? doc : null;
}

// Route-policy adapters over the fresh bundle. A null section is unknown for that rule; a missing bundle makes every one
// unknown, so soft policy takes its class defaults and evidence-requiring launches refuse.
export function publishedWeeklyStop(now = Date.now()) {
  const providers = readRouteInputs(now)?.weekly_stop?.providers;
  const state = entry => entry && utcTime(entry.as_of) <= now && now < utcTime(entry.hold_until) ? entry.blocked : null;
  const claude = state(providers?.claude), codex = state(providers?.codex);
  if (claude === true) return codex === true ? 'both' : codex === false ? 'claude' : 'claude-other-unknown';
  return codex === true ? (claude === false ? 'codex' : 'codex-other-unknown') : 'default';
}
export function publishedBurn(now = Date.now()) {
  const burn = readRouteInputs(now)?.burn;
  return burn && (!burn.until || now < utcTime(burn.until)) ? burn.provider : 'off';
}
function freshForecastState(doc, now) {
  const state = doc?.routing?.antigravityFallback?.state;
  if (!state?.forecast || !routeInputsFresh(doc, now) || utcTime(doc.expires_at) - utcTime(doc.published_at) > 300_000) return null;
  const start = utcTime(state.as_of), end = utcTime(state.expires_at);
  return start <= now && now < end && end - start <= ROUTE_INPUTS_MAX_WINDOW_MS ? state : null;
}

export function publishedQuotaPreference(now = Date.now()) {
  const doc = readRouteInputs(now), pair = freshForecastState(doc, now)?.forecast;
  const preferred = pair?.codex === 'short' && pair.claude === 'lasts' ? 'claude'
    : pair?.claude === 'short' && pair.codex === 'lasts' ? 'codex' : null;
  const stop = preferred && doc.weekly_stop?.providers?.[preferred];
  return stop?.blocked === false && utcTime(stop.as_of) <= now && now < utcTime(stop.hold_until) ? preferred : null;
}

const validPairs = (pairs, min, max) => Array.isArray(pairs) && pairs.length >= min && pairs.length <= max &&
  pairs.every(g => exactKeys(g, ['serverId', 'obligationId']) && typeof g.serverId === 'string' && TARGET_ID.test(g.serverId) &&
    typeof g.obligationId === 'string' && /^pm-return:[0-9a-f]{24}$/.test(g.obligationId)) &&
  new Set(pairs.map(g => g.obligationId)).size === pairs.length;

// Enrollment is independent of the live publisher. Missing evidence is never a negative match.
export function enrolledReturn(serverId, obligationId, pin) {
  if (!serverId || typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin)) return null;
  const raw = readOwnerOnlyText(join(dirname(routeInputsPath()), 'c77-enrollment.json'), 16384)?.text;
  if (!raw || createHash('sha256').update(raw).digest('hex') !== pin) return null;
  const doc = parseUniqueJson(raw);
  if (!exactKeys(doc, ['version', 'grants']) || doc.version !== 1 || !validPairs(doc.grants, 8, 8)) return null;
  const matched = doc.grants.find(g => g.obligationId === obligationId);
  return !matched ? false : matched.serverId === serverId ? true : null;
}

// Config owns fleet selection. Never infer permission from a forecast or allocate a host-local budget.
export function publishedReturnPass(serverId, obligationId, pin) {
  const doc = readRouteInputs(), now = Date.now(); // ACL verification can outlive the lease.
  const state = freshForecastState(doc, now), lease = state?.paceReturns;
  if (state?.forecast.claude !== 'lasts' || !exactKeys(lease, ['version', 'enrollmentSha256', 'pass', 'expires_at', 'grants']) ||
      lease.version !== 2 || typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin) || lease.enrollmentSha256 !== pin || lease.pass !== state.as_of) return null;
  const stop = doc.weekly_stop?.providers?.claude;
  if (stop?.blocked !== false || utcTime(stop.as_of) !== utcTime(lease.pass) || utcTime(stop.hold_until) < utcTime(lease.expires_at)) return null;
  const end = utcTime(lease.expires_at), grants = lease.grants;
  if (end == null || new Date(end).toISOString() !== lease.expires_at || now >= end || end > utcTime(lease.pass) + 120_000 ||
      end > utcTime(state.expires_at) || !validPairs(grants, 1, 3)) return null;
  return grants.some(g => g.serverId === serverId && g.obligationId === obligationId) ? lease.pass : null;
}
export const publishedRouting = (now = Date.now()) => readRouteInputs(now)?.routing ?? null;
export function publishedDevinReady(now = Date.now()) {
  const devin = readRouteInputs(now)?.devin;
  return devin != null && devin.ready === true && utcTime(devin.as_of) <= now && now < utcTime(devin.expires_at);
}
// 2026-12-17 weekly window: publisher leases Claude seven_day >= 90% or weekly stop AND 3p-5h left > 0.20.
// The publisher caps the lease at the weekly reset and source expiry; never extend it by republishing.
export function publishedOpusOverflow(now = Date.now()) {
  const quota = readRouteInputs(now)?.agy_quota, model = 'claude-opus-5-5-high';
  return quota != null && utcTime(quota.as_of) <= now && now < utcTime(quota.expires_at) &&
    now < utcTime(quota.opus_overflow_until) && quota.available?.[model] === true && !quota.held[model];
}
export function publishedQuotaHolds(now = Date.now()) {
  const quota = readRouteInputs(now)?.agy_quota;
  const fresh = quota != null && utcTime(quota.as_of) <= now && now < utcTime(quota.expires_at);
  return Object.freeze(Object.fromEntries(QUOTA_MODELS.map(model => [model, fresh && quota.held[model] === true])));
}
export const publishedRemoteTargets = (now = Date.now()) => readRouteInputs(now)?.remote_targets ?? null;
