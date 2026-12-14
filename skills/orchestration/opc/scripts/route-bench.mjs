// Links each route-table row to the bench role results it was chosen from (plain data, keyed by row id). Kept out of
// route-table.mjs so TABLE_HASH and recorded lanes do not change. evidence is relative to the bench root, which
// ~/.config/opc/bench.json {"root": "<abs dir>"} names on each host. A row whose provider, model or effort changes must
// change its evidence or carry bench: 'none (<reason>)'.
export const BENCH_ROLES = Object.freeze(['opc-implementer', 'opc-planner', 'review-general', 'review-security', '3d-visual',
  'pm', 'pm-judgment', 'opn-worker']);

// Provisional table; a later change replaces it.
const V22 = 'model-evals-v2.2-20261201/tables-1206T0817Z/all-original.md';
const role = name => Object.freeze({ role: Array.isArray(name) ? Object.freeze([...name]) : name, evidence: V22 });
const none = reason => Object.freeze({ bench: `none (${reason})` });
const CODE = role('opc-implementer');
const PLAN = role('opc-planner');
const UI = role('3d-visual');
const PM = role(['pm', 'pm-judgment']);
const NO_ROLE = none('no bench role yet');
const NO_ROUTE = none('no fixed route');
const NATIVE_AGY = none('owner-selected native Antigravity profile, C54; no comparable bench');
const CODEX_STOP = none('Claude row while Codex is weekly-stopped; no bench role yet');
const ladder = (prefix, entry, { cursor = true } = {}) =>
  Object.fromEntries([...(cursor ? ['CUR'] : []), 'SOL'].map(step => [prefix + '-' + step, entry]));

export const ROUTE_BENCH = Object.freeze({
  REC: NO_ROUTE,
  ADVISOR: none('fable-ask executor and advisor pair'),
  'AGY-NEON': NATIVE_AGY,
  'AGY-PM': NATIVE_AGY,
  'AGY-OPUS': NATIVE_AGY,
  'OWNER-PM': NO_ROUTE,
  OWNER: NO_ROUTE,
  'PM-MAIN': NATIVE_AGY,
  'PM-UNSTUCK': PM,
  'PM-UNSTUCK-SOL': PM,
  'PM-ASTRA': none('owner-selected default project PM Astra 6.3 medium'),
  'PM-SOL': none('owner-selected project PM Astra 6.3 Medium fallback, C66a'),
  'PM-QUOTA-SOL': none('owner-selected project PM Astra 6.3 Medium fallback, C66a'),
  'PM-QUOTA-OPUS': PM,
  'PM-STOP-OPUS': PM,
  PM,
  'OPNB-STOP': CODEX_STOP,
  OPNB: none('owner-selected Terra high browser lane, 2026-12-08; no bench role for screen tasks'),

  'CODE-STOP-OPUS': CODEX_STOP,
  'CODE-PERSISTENT-PI': none('named code request; no comparable bench'),
  'CODE-PERSISTENT': none('PM-selected native one-job request; no activation marker or comparable bench'),
  'CODE-ORD': none('owner-selected ordinary code Astra 6.3 Medium, C63b'),
  // Devin-first serves code, plan and UI classes.
  DEVIN: role(['opc-implementer', 'opc-planner', '3d-visual']),
  // The Fable-down ladder serves plan and UI classes.
  ...ladder('FBL', role(['opc-planner', '3d-visual']), { cursor: false }),
  UI,
  PLAN,
  ...ladder('CP-F', CODE),
  ...ladder('CP-P', CODE),
  'CP-OPN-SOL': CODE,
  'CP-P-OPUS': CODE,
  CP: CODE,
  'REV-SOL': role('review-general'),
  REV: none('owner-selected frontier review Opus xhigh, 2026-12-08'),
  'RSEC-ESC': role('review-security'),
  'RSEC-SOL': role('review-security'),
  RSEC: role('review-security'),
  RESEARCH: NO_ROLE,
  'RESEARCH-QUOTA': none('owner-selected Opus high research while the quota preference is claude, 2026-12-11'),
  'RESEARCH-STOP': none('owner-selected Opus high research while Codex is weekly-stopped, 2026-12-08'),
  'SCREEN-STOP': CODEX_STOP,
  SCREEN: none('owner-selected Terra high browser lane, 2026-12-08; no bench role for screen tasks'),
  'SITES-STOP': none('owner-selected native Codex Terra medium Sites lane while Codex is weekly-stopped, 2026-12-14'),
  SITES: NO_ROLE,
  'SMOKE-STOP': CODEX_STOP,
  SMOKE: NO_ROLE,
  'WATCHER-STOP': CODEX_STOP,
  WATCHER: NO_ROLE,
  'CC-SONNET-STOP': CODEX_STOP,
  'CC-TERRA': NO_ROLE,
  SCOUT: NO_ROLE,
  'PM-P-LOCAL-AI': NATIVE_AGY,
});
