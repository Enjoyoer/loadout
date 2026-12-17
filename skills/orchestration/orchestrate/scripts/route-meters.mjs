import { LADDERS } from './route-ladders.mjs';

const fresh = (ms, now) => Number.isSafeInteger(ms) && ms <= now && now - ms <= 900_000;
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const one = rows => rows?.length === 1 ? rows[0] : null;
function subscription(doc, provider, now) {
  if (!Array.isArray(doc.pools) || !Array.isArray(doc.accounts)) return null;
  const pool = one(doc.pools.filter(p => p?.provider === provider));
  const accounts = doc.accounts.filter(a => a?.provider === provider);
  if (!accounts?.length || pool?.accounts !== accounts.length || pool.staleAccounts !== 0 || pool.readStale ||
      accounts.some(a => !Array.isArray(a.windows) || !a.plan || a.plan !== accounts[0].plan || a.fresh !== true)) return null;
  function left(a, id) {
    const w = one(a.windows.filter(w => w?.id === id));
    if (!w || w.fresh !== true || !['live', 'blocking'].includes(w.state) || !fresh(w.observedAt * 1000, now) ||
        !Number.isSafeInteger(w.resetAt) || w.resetAt * 1000 <= now) return null;
    const value = Object.hasOwn(w, 'measuredLeftPct') ? w.measuredLeftPct : w.leftPct;
    return percent(value) && !(w.state === 'blocking' && value > 0) ? value : null;
  }
  const mean = id => {
    const values = accounts.map(a => left(a, id));
    return values.includes(null) ? null : values.reduce((a, b) => a + b) / accounts.length;
  };
  const weekly = mean('seven_day');
  if (weekly == null) return null;
  const active = accounts.filter(a => left(a, 'seven_day') > 0);
  const short = active.map(a => a.windows.some(w => w?.id === 'five_hour') ? left(a, 'five_hour') : 100);
  if (short.includes(null)) return null;
  return { weekly, out: !short.some(value => value > 0), fable: provider === 'claude' ? mean('seven_day_fable') : null };
}

// Projected resets alone never clear a native hold. Both buckets must refill.
export function nativeBand(doc, pool, now, held) {
  if (held) return { out: true };
  if (!Array.isArray(doc?.quota)) return null;
  const prefix = pool === 'gemini' ? 'gemini' : '3p';
  const windows = ['5h', 'weekly'].map(id => one(doc.quota.filter(w => w?.provider === 'agy' && w.window === prefix + '-' + id)));
  const valid = w => w?.status === 'ok' && fresh(w.observed_at, now) && percent(w.used_pct) &&
    (Number.isSafeInteger(w.resets_at) && w.resets_at > now || w.used_pct === 0 && w.resets_at == null);
  if (windows.some(w => valid(w) && w.used_pct >= 98)) return { out: true };
  if (!windows.every(valid)) return null;
  // pq exposes current windows, not which host saw the previous block. Use the latest
  // cycle boundary as the shared return fence. Idle full buckets have no active cycle.
  const since = Math.max(...windows.map((w, i) => w.resets_at == null ? -Infinity : w.resets_at - (i ? 168 : 5) * 3_600_000));
  if (windows.some(w => w.observed_at < since + 1_800_000) || windows[0].used_pct >= 90) return { out: true };
  return { weekly: 100 - windows[1].used_pct, out: false };
}

export function selectRung(anchor, { doc, now, stopped, native }) {
  const snapshot = doc?.schemaVersion === 1 && doc.snapshotStale === false && fresh(doc.snapshotWrittenAt, now) ? doc : null;
  const steps = LADDERS[anchor];
  for (let i = 0; i < steps.length; i += 2) {
    const { pool } = steps[i];
    if (stopped(pool)) continue;
    const meter = ['gemini', 'agy'].includes(pool) ? native(snapshot, pool) : snapshot && subscription(snapshot, pool, now);
    if (!meter) {
      if (i === 0) return { ...steps[0], rungId: anchor + '-1', snapshotId: null, unmetered: true };
      throw Error('hold: missing or stale ' + pool + ' quota');
    }
    if (meter.out) continue;
    const low = meter.weekly <= 10 || (steps[i].label === 'Fable' && meter.fable != null && meter.fable <= 10);
    const index = i + Number(low), step = steps[index];
    return { ...step, rungId: anchor + '-' + (index + 1), snapshotId: doc.snapshotWrittenAt };
  }
  throw Error('hold: no eligible pool for ' + anchor);
}
