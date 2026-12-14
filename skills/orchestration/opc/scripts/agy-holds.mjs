// Read-only Config projections and historical holds. These inputs do not attest the target's native account.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  agyPool, isTargetId, OPUS_REPLACEMENT_RUNTIME, readOwnerJson, repeatsKey, REPLACEMENT_RUNTIME,
} from './agent-routing.mjs';

export const AGY_HOLDS_SCHEMA = 1;
export const MAX_HOLD_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEVIN_READY_WINDOW_MS = 180 * 1000;
export const AGY_QUOTA_HOLD_THRESHOLD = 0.02;

const MAX_HOLD_TARGETS = 16;


const ALLOWED_MODELS = Object.freeze([REPLACEMENT_RUNTIME.model, OPUS_REPLACEMENT_RUNTIME.model]);
const POOL_KEYS = ALLOWED_MODELS.map(agyPool);
const PROBE_DIRECTIONS = Object.freeze(['nh_to_oh', 'oh_to_nh']);

const DEVIN_READY_KEYS = Object.freeze(['ready', 'as_of', 'expires_at', 'retry_at']);
// Exact Config producer group labels in ~/.config/opc/agy-quota.json (Decision 399a).
const AGY_QUOTA_BUCKETS = Object.freeze({
  [agyPool(REPLACEMENT_RUNTIME.model)]: Object.freeze({ group: 'Gemini Models', keys: Object.freeze(['gemini-5h', 'gemini-weekly']) }),
  [agyPool(OPUS_REPLACEMENT_RUNTIME.model)]: Object.freeze({ group: 'Claude and GPT models', keys: Object.freeze(['3p-5h', '3p-weekly']) }),
});

const RFC3339_UTC = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?Z$/;


const exactKeys = (value, keys) => value != null && typeof value === 'object' && !Array.isArray(value) &&
  isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());

function parseRfc3339Utc(value) {
  const m = typeof value === 'string' ? RFC3339_UTC.exec(value) : null;
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const ms = Number((m[7] ?? '0').padEnd(3, '0'));
  const time = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const date = new Date(time);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day &&
    date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second ? time : null;
}


const isMacOwnerHost = () => process.platform === 'darwin' && typeof process.getuid === 'function';
export const agyHoldsPath = () => join(homedir(), '.config', 'opc', 'agy-model-holds.json');
export const devinReadyPath = () => join(homedir(), '.config', 'opc', 'devin-ready.json');
export const agyQuotaPath = () => join(homedir(), '.config', 'opc', 'agy-quota.json');

// Decision 399a / 397c: validates the Config-owned devin-ready.json projection strictly.
// Exact root {ready: boolean, as_of: RFC3339Z, expires_at: RFC3339Z, retry_at: string|null}, exact 180s window,
// ready === true only while as_of <= now < expires_at. Never emits retry_at or raw quota values.
export function isDevinReadyProjection(doc, now = Date.now()) {
  if (!exactKeys(doc, DEVIN_READY_KEYS) || typeof doc.ready !== 'boolean') return false;
  if (doc.retry_at !== null && parseRfc3339Utc(doc.retry_at) == null) return false;
  const asOf = parseRfc3339Utc(doc.as_of), expiresAt = parseRfc3339Utc(doc.expires_at);
  if (asOf == null || expiresAt == null || expiresAt - asOf !== DEVIN_READY_WINDOW_MS) return false;
  return doc.ready === true && asOf <= now && now < expiresAt;
}

export function readDevinReady(now = Date.now(), path = devinReadyPath()) {
  const doc = readOwnerJson(path);
  return isDevinReadyProjection(doc, now);
}

// Decision 399a: validates the Config-owned agy-quota.json projection strictly and reduces it to per-model booleans only.
// Exact root {ok: boolean, as_of: RFC3339Z, expires_at: RFC3339Z, reason?: string, buckets: Record<string, {group, left, reset}>}.
// Exact producer group labels: 'Gemini Models' (gemini-5h, gemini-weekly) for Neon; 'Claude and GPT models' (3p-5h,
// 3p-weekly) for agy Opus. A model is held iff either of its own buckets has left <= 0.02 and now < reset (past reset
// cannot hold). A full bucket (left === 1) may have reset: null until its window starts, and never holds.
// Unreadable, stale, ok !== true, or invalid projection is ignored cleanly (error holds remain active).
export function evaluateAgyQuotaProjection(doc, now = Date.now()) {
  const none = Object.freeze({ [agyPool(REPLACEMENT_RUNTIME.model)]: false, [agyPool(OPUS_REPLACEMENT_RUNTIME.model)]: false });
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return none;
  const validRoot = exactKeys(doc, ['ok', 'as_of', 'expires_at', 'buckets']) ||
    (exactKeys(doc, ['ok', 'as_of', 'expires_at', 'reason', 'buckets']) && typeof doc.reason === 'string');
  if (!validRoot || typeof doc.ok !== 'boolean' || !doc.buckets || typeof doc.buckets !== 'object' || Array.isArray(doc.buckets)) {
    return none;
  }
  const asOf = parseRfc3339Utc(doc.as_of), expiresAt = parseRfc3339Utc(doc.expires_at);
  if (asOf == null || expiresAt == null || !(asOf < expiresAt)) return none;
  for (const bucket of Object.values(doc.buckets)) {
    if (!exactKeys(bucket, ['group', 'left', 'reset']) || typeof bucket.group !== 'string' || !bucket.group ||
        typeof bucket.left !== 'number' || !Number.isFinite(bucket.left) || bucket.left < 0 || bucket.left > 1 ||
        (!(bucket.left === 1 && bucket.reset === null) && parseRfc3339Utc(bucket.reset) == null)) {
      return none;
    }
  }
  if (doc.ok !== true || !(asOf <= now && now < expiresAt)) return none;
  const held = {};
  for (const [modelId, spec] of Object.entries(AGY_QUOTA_BUCKETS)) {
    let modelHeld = false;
    for (const bucketKey of spec.keys) {
      if (!Object.hasOwn(doc.buckets, bucketKey)) continue;
      const bucket = doc.buckets[bucketKey];
      if (bucket.group !== spec.group) return none;
      const resetMs = parseRfc3339Utc(bucket.reset);
      if (resetMs != null && bucket.left <= AGY_QUOTA_HOLD_THRESHOLD && now < resetMs) modelHeld = true;
    }
    held[modelId] = modelHeld;
  }
  return Object.freeze(held);
}

export function readAgyQuotaProjectionHolds(now = Date.now(), path = agyQuotaPath()) {
  const doc = readOwnerJson(path);
  return evaluateAgyQuotaProjection(doc, now);
}


const emptyDoc = () => ({ schema: AGY_HOLDS_SCHEMA, holds: {}, probes: {} });

function validHoldEntry(entry) {
  if (!exactKeys(entry, ['recorded_at', 'until'])) return false;
  const recorded = parseRfc3339Utc(entry.recorded_at), until = parseRfc3339Utc(entry.until);
  return recorded != null && until != null && recorded < until && until - recorded <= MAX_HOLD_DURATION_MS;
}

function validProbeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const keys = entry.completed === true
    ? ['started_at', 'settled_at', 'completed', 'opposite_quota_reached', 'opposite_succeeded']
    : ['started_at', 'completed', 'opposite_quota_reached', 'opposite_succeeded'];
  if (!exactKeys(entry, keys) || typeof entry.completed !== 'boolean' ||
      typeof entry.opposite_quota_reached !== 'boolean' || typeof entry.opposite_succeeded !== 'boolean') {
    return false;
  }
  if (entry.opposite_quota_reached && entry.opposite_succeeded) return false;
  const started = parseRfc3339Utc(entry.started_at);
  if (started == null) return false;
  if (!entry.completed) return !entry.opposite_quota_reached && !entry.opposite_succeeded;
  const settled = parseRfc3339Utc(entry.settled_at);
  return settled != null && settled >= started;
}

function validDoc(doc) {
  if (!exactKeys(doc, ['schema', 'holds', 'probes']) || doc.schema !== AGY_HOLDS_SCHEMA) return false;
  if (!doc.holds || typeof doc.holds !== 'object' || Array.isArray(doc.holds) ||
      !doc.probes || typeof doc.probes !== 'object' || Array.isArray(doc.probes)) return false;
  const targetIds = new Set([...Object.keys(doc.holds), ...Object.keys(doc.probes)]);
  if (targetIds.size > MAX_HOLD_TARGETS) return false;
  for (const [targetId, models] of Object.entries(doc.holds)) {
    if (!isTargetId(targetId) || !models || typeof models !== 'object' || Array.isArray(models)) return false;
    for (const [model, entry] of Object.entries(models)) {
      if (!POOL_KEYS.includes(model) || !validHoldEntry(entry)) return false;
    }
  }
  for (const [targetId, dirs] of Object.entries(doc.probes)) {
    if (!isTargetId(targetId) || !dirs || typeof dirs !== 'object' || Array.isArray(dirs)) return false;
    for (const [dir, entry] of Object.entries(dirs)) {
      if (!PROBE_DIRECTIONS.includes(dir) || !validProbeEntry(entry)) return false;
    }
  }
  return true;
}

// Strict Mac-only, owner-only (0600, no symlink, no repeated keys) reader.
// Absent (ENOENT) or empty (freshly created before lock) returns an empty state.
// Anything unreadable, unsafe, malformed, or off macOS returns null (fail closed).
export function readModelHolds(path = agyHoldsPath()) {
  if (!isMacOwnerHost()) return null;
  let text;
  try {
    const link = lstatSync(path);
    if (!link.isFile()) return null;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.ino !== link.ino || stat.dev !== link.dev || stat.uid !== process.getuid() ||
          (stat.mode & 0o077) !== 0 || stat.size > 1 << 20) return null;
      text = readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  } catch (error) {
    return error?.code === 'ENOENT' ? emptyDoc() : null;
  }
  if (text === '') return emptyDoc();
  try {
    if (repeatsKey(text)) return null;
    const doc = JSON.parse(text);
    return validDoc(doc) ? doc : null;
  } catch { return null; } // probe-ok: fails closed, malformed hold file admits no off-pace route; expires 2027-05-22
}


export function activeModelHold(doc, targetId, model, now = Date.now()) {
  if (!doc || !isTargetId(targetId) || !ALLOWED_MODELS.includes(model)) return null;
  const key = agyPool(model);
  const entry = Object.hasOwn(doc.holds, targetId) && Object.hasOwn(doc.holds[targetId], key)
    ? doc.holds[targetId][key] : null;
  if (!entry || !validHoldEntry(entry)) return null;
  const recorded = parseRfc3339Utc(entry.recorded_at), until = parseRfc3339Utc(entry.until);
  return recorded <= now && now < until ? Object.freeze({ recorded_at: entry.recorded_at, until: entry.until }) : null;
}

export function probePoolRelation(entry) {
  if (!entry || !validProbeEntry(entry) || entry.completed !== true) return 'unknown';
  if (entry.opposite_quota_reached === true && entry.opposite_succeeded === false) return 'shared';
  if (entry.opposite_succeeded === true && entry.opposite_quota_reached === false) return 'separate';
  return 'unknown';
}

export function readOppositeModelProbe(targetId, direction, doc = readModelHolds()) {
  if (!doc || !isTargetId(targetId) || !PROBE_DIRECTIONS.includes(direction)) return 'unknown';
  const entry = Object.hasOwn(doc.probes, targetId) && Object.hasOwn(doc.probes[targetId], direction)
    ? doc.probes[targetId][direction] : null;
  return probePoolRelation(entry);
}

// Keep stale callers fail-closed without opening a lock, fetching an agent, or touching the old account's state.
function retired() {
  throw Error('Antigravity Worker quota writes and probes retired; use the verified provider projection');
}
export { retired as recordAgyQuotaHold, retired as beginOppositeModelProbe, retired as settleOppositeModelProbe };
export async function recordLaunchedWorkerQuotaHold() { retired(); }
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { retired(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
