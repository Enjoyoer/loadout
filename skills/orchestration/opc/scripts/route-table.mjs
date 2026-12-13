// The one ordered OPC route policy table (decisions 448, 447a, 451a). Selection reads only normalized inputs (INPUTS);
// the first row whose `when` matches wins, and a row either selects its output or refuses with a code. Rows carry stable
// ids and order numbers with gaps, so a new row never renumbers another; retired rows are former defaults that only a
// recorded lane (REC) still matches. Everything here is plain data: the same bytes, and so the same TABLE_HASH, on every
// host. agent-routing.mjs derives its route constants from these rows and route.mjs selects through selectRow; evidence
// checks outside this file only produce an input before selection or refuse the selected row after it.
import { createHash } from 'node:crypto';

// Each input's values; the first is the default when a stated input omits it.
export const INPUTS = Object.freeze({
  class: ['none', 'code', 'review', 'review-security', 'plan', 'research', 'screen', 'browser-hard', 'sites', 'smoke',
    'watcher', 'ui-design', 'ui-check', 'main-pm', 'pm', 'opn-browser', 'call-coach', 'other'],
  recorded: ['no', 'yes'],
  scope: ['none', 'ordinary', 'preserved'],
  owner: ['none', 'named'],
  named: ['none', 'unstuck', 'opn-code', 'persistent', 'project'], // project: a PM override's own fallback, never a CLI --named start
  devin: ['no', 'ready'],
  quotaPreference: ['none', 'codex', 'claude'], // effective only for a flexible, unconstrained baseline
  codexOverride: ['off', 'on'], // active window with the ordinary GPT equivalent served
  opus: ['no', 'served'],
  terra: ['no', 'served'], // exact eligible default PM row
  sonnet: ['no', 'served'], // the catalog serves Pi Sonnet high (call-coach worker)
  codexAlt: ['no', 'served'], // exactly one catalog row serves the class's Claude row for a published Codex weekly stop (pm, research, smoke, watcher and the browser classes), or for a Claude forecast alternative (research)
  sol: ['no', 'served'],
  pace: ['unknown', 'forced', 'parity'],
  launcher: ['no', 'allowed'],
  bound: ['none', 'inert', 'bad', 'local', 'remote'],
  holds: ['unknown', 'known'],
  turn: ['unknown', 'opus', 'agy'],
  fable: ['ok', 'down'],
  evidence: ['valid', 'invalid'],
  nh: ['blocked', 'unproven', 'ready'],
  oh: ['blocked', 'unproven', 'ready'],
  agy: ['open', 'exhausted', 'subset'],
  cursor: ['no', 'unknown', 'available'],
  weekly: ['default', 'claude', 'codex', 'both', 'claude-other-unknown', 'codex-other-unknown'],
  rev: ['unknown', 'other', 'anthropic', 'pinned-sol', 'pinned-opus'],
  esc: ['no', 'yes'],
  sec: ['none', 'sol'],
});
for (const values of Object.values(INPUTS)) Object.freeze(values);

const PI_OPUS = 'fleet/claude-opus-5-5';
const PI_SOL = 'fleet/gpt-6.2-sol';
const PI_SONNET = 'fleet/claude-sonnet-5-5';
const PI_TERRA = 'fleet/gpt-6.1-terra';
const worker = (label, effort, { ceiling = null, fastMode = false, model = undefined } = {}) =>
  Object.freeze({ label, effort, ceiling, fastMode, ...(model ? { model } : {}) });
// Runtimes keep the exact shapes the launch validators compare against.
const NEON_HIGH = Object.freeze({ provider: 'agy-opc', extends: 'acp', model: 'gemini-4-neon-high', effort: 'high', fastMode: false, mode: 'auto' });
const AGY_OPUS_HIGH = Object.freeze({ provider: 'agy-opc', extends: 'acp', model: 'claude-opus-5-5-high', effort: 'high', fastMode: false, mode: 'auto' });
const CURSOR_NEON = Object.freeze({ provider: 'cursor', model: 'gemini-4-neon', effort: null, fastMode: false, context: '300k' });
const TERRA_HIGH = worker('Terra', 'high', { model: PI_TERRA });
const ASTRA_MEDIUM = worker('Astra', 'medium', { model: 'fleet/gpt-6.3-astra' });
const SOL_MEDIUM = Object.freeze({ model: PI_SOL, label: 'Sol', effort: 'medium', fastMode: false });
const SOL_HIGH = Object.freeze({ model: PI_SOL, label: 'Sol', effort: 'high', fastMode: false });
const OPUS_HIGH = Object.freeze({ model: PI_OPUS, label: 'Opus', effort: 'high', fastMode: false });
const OPUS_MEDIUM = Object.freeze({ model: PI_OPUS, label: 'Opus', effort: 'medium', fastMode: false });

const PRESERVED = { class: ['code'], scope: ['preserved'] };
const FORCED = { ...PRESERVED, pace: ['forced'], launcher: ['allowed'] };
const PARITY_AGY = { ...PRESERVED, pace: ['parity'], launcher: ['allowed'], turn: ['agy'], bound: ['none', 'local', 'remote'] };
const FABLE_DOWN = { class: ['plan', 'ui-design', 'ui-check'], fable: ['down'], launcher: ['allowed'], bound: ['local', 'remote'] };
const LIVE_BOUND = ['none', 'local', 'remote'];
// A ladder step refuses missing proof on a bound lane; with no replacement context (bound none) it is a preview.
const PREVIEW = { bound: ['none'] };
const ladder = (base, prefix, family, when, { cursor = true } = {}) => [
  { order: base, id: `${prefix}-HOLDS`, when: { ...when, holds: ['unknown'] }, refuse: `${family}-holds` },
  { order: base + 2, id: `${prefix}-EVID`, when: { ...when, evidence: ['invalid'] }, refuse: `${family}-closed` },
  { order: base + 4, id: `${prefix}-NH`, when: { ...when, nh: ['ready', 'unproven'] }, source: 'replacement', output: NEON_HIGH,
    proof: 'nh', inPlace: false, preview: PREVIEW,
    refuses: [{ when: { nh: ['unproven'], bound: ['local', 'remote'] }, code: `${family}-proof` }] },
  { order: base + 6, id: `${prefix}-OH`, when: { ...when, oh: ['ready', 'unproven'] }, source: 'replacement', output: AGY_OPUS_HIGH,
    proof: 'oh', inPlace: false, preview: PREVIEW,
    refuses: [{ when: { oh: ['unproven'], bound: ['local', 'remote'] }, code: `${family}-proof` }] },
  ...(cursor ? [{ order: base + 8, id: `${prefix}-CUR`, when: { ...when, agy: ['exhausted', 'subset'], cursor: ['available', 'unknown'] },
    source: 'cursor-overflow', output: CURSOR_NEON, proof: 'cursor', inPlace: false, preview: PREVIEW,
    refuses: [{ when: { agy: ['subset'] }, code: `${family}-subset` },
      { when: { cursor: ['unknown'], bound: ['local', 'remote'] }, code: `${family}-proof` }] }] : []),
  { order: base + 10, id: `${prefix}-SOL`, when, source: 'pace-backup', output: SOL_MEDIUM, inPlace: false, preview: PREVIEW,
    refuses: [{ when: { agy: ['subset'] }, code: `${family}-subset` }, { when: { sol: ['no'] }, code: `${family}-closed` }] },
];

// order: id, when (every listed input takes one of the listed values), and either refuse (a code) or source and output.
// preview: inputs for which the selected row is shown but grants no launch; inPlace: false for managed-only rows;
// resolverOnly: a policy row that never launches a Worker; consumes: the row consumes the launcher's parity turn when bound.
const CODEX_STOPPED = [{ when: { weekly: ['codex', 'codex-other-unknown', 'both'] }, code: 'codex-weekly-stop' }];
// Config/Tri 12/08 browser stop gap: native Codex browser workers (screen, opn-browser, browser-hard, sites) hang while
// Codex is weekly-stopped, so their stop rows run Pi Sonnet high, Fast off, with the Paseo browser tools; with Sonnet high
// not served, or Claude stopped too, they refuse.
const BROWSER_STOP = worker('Sonnet', 'high', { model: PI_SONNET });
const BROWSER_STOPPED = [{ when: { weekly: ['codex', 'codex-other-unknown', 'both'] }, code: 'browser-codex-stop' }];
const BROWSER_STOP_WHEN = { weekly: ['codex', 'codex-other-unknown'], codexAlt: ['served'] };
const solReviewConditions = [{ rev: ['pinned-sol'] }, { weekly: ['claude'], rev: ['other', 'unknown', 'anthropic'] },
  { weekly: ['default', 'claude-other-unknown', 'codex-other-unknown'], rev: ['anthropic'] }];
const ROWS = [
  { order: 10, id: 'REC', when: { recorded: ['yes'] }, source: 'recorded', output: null, note: 'a recorded lane replays its recorded route unchanged' },
  { order: 20, id: 'OPNB-OWNER', when: { class: ['opn-browser'], owner: ['named'] }, refuse: 'opn-browser-owner' },
  // Owner-named main PM profiles are restricted to Opus or Neon; project PM profiles are unchanged.
  { order: 30, id: 'OWNER-PM', when: { class: ['pm', 'main-pm'], owner: ['named'] }, source: 'owner-explicit', output: null, resolverOnly: true },
  { order: 40, id: 'OWNER', when: { owner: ['named'] }, source: 'owner-explicit', output: null },
  { order: 50, id: 'PM-MAIN', when: { class: ['main-pm'] }, source: 'policy-default', output: OPUS_MEDIUM, resolverOnly: true,
    // Owner 404b correction (2026-11-25): only Neon High or Opus High, in this order; Sol is never a main-PM fallback.
    fallbackChain: [
      { step: 'agy-neon', provider: 'agy-opc/gemini-4-neon-high', model: 'gemini-4-neon-high', effort: 'high', fast: false, standIn: true },
      { step: 'cursor-neon', provider: 'cursor/gemini-4-neon', model: 'gemini-4-neon', effort: 'high', fast: false },
      { step: 'agy-opus', provider: 'agy-opc/claude-opus-5-5-high', model: 'claude-opus-5-5-high', effort: 'high', fast: false, standIn: true },
    ] },
  // Named Sol High profiles cover catalog absence. They do not automatically substitute after an Opus launch failure
  // or quota stop: the resolver has no authenticated outcome bound to that named start. Do not bypass the launch gate.
  { order: 60, id: 'PM-UNSTUCK', when: { class: ['pm'], named: ['unstuck'], opus: ['served'] }, source: 'policy-default', output: OPUS_HIGH, resolverOnly: true },
  { order: 65, id: 'PM-UNSTUCK-SOL', when: { class: ['pm'], named: ['unstuck'] }, source: 'policy-default', output: SOL_HIGH, resolverOnly: true },
  // A published Codex weekly stop is hard: it outranks pace and the quota preference. The default PM takes the exact
  // served Opus medium; with none, or Claude stopped too, it refuses.
  { order: 66, id: 'PM-STOP-OPUS', when: { class: ['pm'], named: ['none', 'project'], weekly: ['codex', 'codex-other-unknown'], codexAlt: ['served'] }, source: 'policy-default', output: OPUS_MEDIUM, resolverOnly: true },
  { order: 67, id: 'PM-STOP', when: { class: ['pm'], named: ['none', 'project'], weekly: ['codex', 'codex-other-unknown', 'both'] }, refuse: 'codex-weekly-stop' },
  // C61: only eligible fresh PM and research defaults follow the forecast.
  { order: 67.2, id: 'PM-QUOTA-OPUS', when: { class: ['pm'], named: ['none'], quotaPreference: ['claude'], weekly: ['default'], codexOverride: ['off'] }, source: 'policy-default', output: OPUS_MEDIUM, resolverOnly: true },
  // Owner 2026-12-08: a fresh default project PM takes exact served Terra high, Fast off, whatever the pace, while Codex
  // is not weekly-stopped (and, owner 2026-12-11, the quota preference is not claude).
  { order: 67.5, id: 'PM-TERRA', when: { class: ['pm'], named: ['none'], terra: ['served'], weekly: ['default', 'claude', 'claude-other-unknown'] },
    source: 'policy-default', output: TERRA_HIGH, resolverOnly: true },
  { order: 70, id: 'PM-SOL', when: { class: ['pm'], sol: ['served'] }, anyOf: [{ weekly: ['claude'] }, { named: ['project'], pace: ['forced'] }], source: 'policy-default', output: ASTRA_MEDIUM, resolverOnly: true },
  { order: 75, id: 'PM-QUOTA-SOL', when: { class: ['pm'], named: ['none'], quotaPreference: ['codex'], weekly: ['default'], codexOverride: ['off'], sol: ['served'] }, source: 'policy-default', output: ASTRA_MEDIUM, resolverOnly: true },
  { order: 80, id: 'PM', when: { class: ['pm'] }, source: 'policy-default', output: OPUS_MEDIUM, resolverOnly: true },
  // The in-place mode of screen (decision 412a): the PM's own workspace and Paseo tabs, same model settings as SCREEN.
  { order: 88, id: 'OPNB-STOP', when: { class: ['opn-browser'], ...BROWSER_STOP_WHEN }, source: 'owner-explicit', output: BROWSER_STOP },
  // Owner 2026-12-08 ("Routing down: browser Terra high", all browser work): Terra high, superseding 412a's Sol medium.
  { order: 90, id: 'OPNB', when: { class: ['opn-browser'] }, source: 'owner-explicit', provider: 'codex',
    output: Object.freeze({ provider: 'codex', model: 'gpt-6.1-terra', effort: 'high', fastMode: false, modeId: 'full-access' }),
    refuses: BROWSER_STOPPED },
  { order: 90.5, id: 'CODE-PERSISTENT', when: { class: ['code'], named: ['persistent'] }, resolverOnly: true,
    source: 'policy-default', provider: 'codex', refuses: CODEX_STOPPED,
    output: Object.freeze({ provider: 'codex', model: 'gpt-6.3-astra', effort: 'persistent', fastMode: false }),
    note: 'requests persistent mode; the client cannot confirm the server activated it (Codex 0.177.3 events carry no marker)' },
  // A Codex weekly stop outranks pace and the Codex override.
  ...[['NH', NEON_HIGH], ['OH', AGY_OPUS_HIGH]].map(([step, output], index) => ({ order: 91 + index, id: `CODE-STOP-${step}`,
    when: { class: ['code'], scope: ['ordinary'], weekly: ['codex', 'codex-other-unknown', 'both'],
      bound: ['local', 'remote'], [step.toLowerCase()]: ['ready'] }, source: 'replacement', proof: step.toLowerCase(), output, inPlace: false })),
  { order: 93, id: 'CODE-STOP-XH', when: { class: ['code'], scope: ['ordinary'], weekly: ['codex', 'codex-other-unknown'], codexAlt: ['served'] },
    source: 'task-default', inPlace: false, output: worker('Opus', 'xhigh', { model: PI_OPUS }) },
  { order: 98, id: 'CODE-ORD-STOP', when: { class: ['code'], scope: ['ordinary'], weekly: ['codex', 'codex-other-unknown', 'both'] }, refuse: 'codex-weekly-stop' },
  // C63b: exact Pi Astra 6.3 Medium, Fast off, when no higher-priority code row applies.
  { order: 100, id: 'CODE-ORD', when: { class: ['code'], scope: ['ordinary'] }, source: 'task-default', inPlace: false, output: ASTRA_MEDIUM },
  { order: 110, id: 'DEVIN', when: { class: ['code', 'plan', 'ui-design', 'ui-check'], devin: ['ready'], opus: ['served'],
    bound: ['none', 'bad', 'local', 'remote'] }, source: 'devin-first', output: OPUS_HIGH, inPlace: false, preview: { bound: ['none'] } },
  ...ladder(120, 'FBL', 'fable', FABLE_DOWN, { cursor: false }),
  { order: 170, id: 'UI', when: { class: ['ui-design', 'ui-check'] }, source: 'owner-explicit', output: worker('Fable', 'high') },
  { order: 180, id: 'PLAN', when: { class: ['plan'] }, source: 'task-default', output: worker('Fable', 'high') },
  { order: 190, id: 'CP-F-BAD', when: { ...FORCED, bound: ['bad'] }, refuse: 'forced-target' },
  ...ladder(200, 'CP-F', 'forced', { ...FORCED, bound: LIVE_BOUND }),
  { order: 260, id: 'CP-P-BAD', when: { ...PARITY_AGY, bound: ['bad'] }, refuse: 'parity-unplaced' },
  ...ladder(270, 'CP-P', 'parity', PARITY_AGY),
  // Same catalog-only limit as PM-UNSTUCK-SOL; this profile never grants code Worker launch authority.
  { order: 330, id: 'CP-OPN-SOL', when: { ...PRESERVED, named: ['opn-code'], opus: ['no'] }, source: 'policy-default', output: SOL_HIGH, resolverOnly: true },
  { order: 335, id: 'CP-P-OPUS', when: { ...PRESERVED, pace: ['parity'], launcher: ['allowed'], turn: ['opus'], bound: LIVE_BOUND, holds: ['known'] },
    source: 'task-default', output: worker('Opus', 'high', { ceiling: 'xhigh' }), inPlace: false, consumes: true },
  { order: 340, id: 'CP', when: { class: ['code'] }, source: 'task-default', output: worker('Opus', 'high', { ceiling: 'xhigh' }) },
  // Decision 448: a review of a task whose recorded code lanes ran an Anthropic model runs on Sol, Fast off (decision 452).
  { order: 349, id: 'REVIEW-STOP', when: { class: ['review', 'review-security'], weekly: ['both'] }, refuse: 'weekly-stop-both' },
  { order: 350, id: 'REV-SOL', when: { class: ['review'] }, anyOf: solReviewConditions, source: 'task-default', output: worker('Sol', 'high', { model: PI_SOL }) },
  // Owner 2026-12-08 ("Frontier: review Opus xhigh"): the general review default is Opus xhigh, Fast off.
  { order: 360, id: 'REV', when: { class: ['review'] }, source: 'task-default', output: worker('Opus', 'xhigh') },
  // Decision 332: one explicit Opus xhigh escalation, only after a recorded Sol-first security review of the same task.
  { order: 370, id: 'RSEC-ESC', when: { class: ['review-security'], esc: ['yes'] }, source: 'task-default', output: worker('Opus', 'xhigh'),
    refuses: [{ when: { weekly: ['claude', 'claude-other-unknown'] }, code: 'weekly-stop-escalation' },
      { when: { sec: ['none'] }, code: 'escalation-sol-first' },
      { when: { sec: ['sol'] }, code: 'escalation-outcome-unverified' }] },
  { order: 380, id: 'RSEC-SOL', when: { class: ['review-security'] }, anyOf: solReviewConditions, source: 'task-default', output: worker('Sol', 'xhigh', { model: PI_SOL }),
    refuses: [{ when: { sec: ['sol'] }, code: 'security-review-status-unverified' }] },
  { order: 390, id: 'RSEC', when: { class: ['review-security'] }, source: 'task-default', output: worker('Opus', 'xhigh'),
    refuses: [{ when: { sec: ['sol'] }, code: 'security-review-status-unverified' }] },
  // Codex weekly stop: research, smoke and watcher take their Claude row when the catalog serves it, else refuse.
  // Owner 2026-12-08 ("Research stop: Opus high"): research under a Codex stop runs Pi Opus high, Fast off (Fable high
  // before, R-RESEARCH-STOP-FABLE).
  { order: 395, id: 'RESEARCH-STOP', when: { class: ['research'], weekly: ['codex', 'codex-other-unknown'], codexAlt: ['served'] }, source: 'task-default', output: worker('Opus', 'high', { model: PI_OPUS }) },
  { order: 396, id: 'RESEARCH-QUOTA', when: { class: ['research'], quotaPreference: ['claude'], weekly: ['default'], codexOverride: ['off'], codexAlt: ['served'] }, source: 'task-default', output: worker('Opus', 'high', { model: PI_OPUS }) },
  { order: 400, id: 'RESEARCH', when: { class: ['research'] }, source: 'task-default', output: worker('Terra', 'high'), refuses: CODEX_STOPPED },
  // Owner 2026-12-06: one screen class for browser and computer use (aliases browser, computer-use, cuse), native Codex
  // full-access; browser-hard is its escalation for hard pages. Owner 2026-12-08: Terra high (Sol medium before, R-SCREEN-SOL).
  { order: 405, id: 'SCREEN-STOP', when: { class: ['screen'], ...BROWSER_STOP_WHEN }, source: 'task-default', output: BROWSER_STOP },
  { order: 410, id: 'SCREEN', when: { class: ['screen'] }, source: 'task-default', provider: 'codex', output: worker('Terra', 'high'),
    refuses: BROWSER_STOPPED },
  // Config/Tri 12/08 ("browser-hard -> Sol xhigh (frontier)"): Sol xhigh (Sol high before, R-BROWSER-HARD-SOL-HIGH).
  { order: 415, id: 'BROWSER-HARD-STOP', when: { class: ['browser-hard'], ...BROWSER_STOP_WHEN }, source: 'task-default', output: BROWSER_STOP },
  { order: 420, id: 'BROWSER-HARD', when: { class: ['browser-hard'] }, source: 'task-default', provider: 'codex', output: worker('Sol', 'xhigh'),
    refuses: BROWSER_STOPPED },
  { order: 425, id: 'SITES-STOP', when: { class: ['sites'], ...BROWSER_STOP_WHEN }, source: 'task-default', output: BROWSER_STOP },
  { order: 430, id: 'SITES', when: { class: ['sites'] }, source: 'task-default', provider: 'codex', output: worker('Luna', 'xhigh', { fastMode: true }),
    refuses: BROWSER_STOPPED },
  { order: 435, id: 'SMOKE-STOP', when: { class: ['smoke'], weekly: ['codex', 'codex-other-unknown'], codexAlt: ['served'] }, source: 'task-default', output: worker('Sonnet', 'low', { model: PI_SONNET }) },
  { order: 440, id: 'SMOKE', when: { class: ['smoke'] }, source: 'task-default', output: worker('Luna', 'low', { fastMode: true }), refuses: CODEX_STOPPED },
  { order: 445, id: 'WATCHER-STOP', when: { class: ['watcher'], weekly: ['codex', 'codex-other-unknown'], codexAlt: ['served'] }, source: 'task-default', output: worker('Sonnet', 'low', { model: PI_SONNET }) },
  { order: 450, id: 'WATCHER', when: { class: ['watcher'] }, source: 'task-default', output: worker('Sol', 'low'), refuses: CODEX_STOPPED },
  // Owner 2026-12-03: the call-coach worker runs Pi Sonnet high, Fast off, with Pi Terra high as the fallback when
  // Sonnet high is not served or Claude is capped (off pace or weekly-stopped). Terra refuses when Codex is stopped too.
  // Owner C32 (2026-12-08): "call coach on Sonnet high while Codex is stopped": a Codex-only weekly stop takes served
  // Sonnet high whatever Claude's pace, and ends with the stop.
  { order: 458, id: 'CC-SONNET-STOP', when: { class: ['call-coach'], sonnet: ['served'], weekly: ['codex', 'codex-other-unknown'] },
    source: 'task-default', output: worker('Sonnet', 'high', { model: PI_SONNET }) },
  { order: 460, id: 'CC-SONNET', when: { class: ['call-coach'], sonnet: ['served'], pace: ['unknown', 'parity'],
    weekly: ['default', 'codex', 'codex-other-unknown'] }, source: 'task-default', output: worker('Sonnet', 'high', { model: PI_SONNET }) },
  { order: 465, id: 'CC-TERRA', when: { class: ['call-coach'] }, source: 'task-default', output: worker('Terra', 'high', { model: PI_TERRA }),
    refuses: [{ when: { weekly: ['both', 'codex', 'codex-other-unknown'] }, code: 'call-coach-stopped' }] },
  { order: 900, id: 'NONE', when: {}, refuse: 'unresolved' },
];
// Fixed roles outside Worker selection: the scout (owner decision 277a, adopted by decision 429a).
const ROLES = [
  { order: 910, id: 'SCOUT', role: 'scout', output: Object.freeze({ label: 'Terra', fallbackProvider: 'codex', effort: 'high', fastMode: false }) },
];
// Former defaults: a lane recorded on one still validates and rebuilds on it; no fresh lane selects one. Exception: a
// lane recorded as browser Sol low (before the screen class, 2026-12-06) is below the screen minimum and resolves fresh.
const RETIRED = [
  { id: 'R-WATCHER-LUNA', class: 'watcher', output: Object.freeze({ label: 'Luna', effort: 'xhigh', fastMode: true }) },
  { id: 'R-PLAN-SOL', class: 'plan', output: Object.freeze({ label: 'Sol', effort: 'high', fastMode: false }) },
  // Sol high ran Fast off before decision 327 and Fast on after it, until decision 411a.
  { id: 'R-REV-SOL-FAST', class: 'review', output: Object.freeze({ label: 'Sol', effort: 'high', fastMode: true }) },
  { id: 'R-REV-SOL', class: 'review', output: Object.freeze({ label: 'Sol', effort: 'high', fastMode: false }) },
  // Opus high before decision 332, then Sol xhigh, Fast on until decision 411a.
  { id: 'R-RSEC-OPUS', class: 'review-security', output: Object.freeze({ label: 'Opus', effort: 'high', fastMode: false }) },
  { id: 'R-RSEC-SOL-FAST', class: 'review-security', output: Object.freeze({ label: 'Sol', effort: 'xhigh', fastMode: true }) },
  // Before the owner's 2026-12-08 frontier picks. The screen row is a class former default; the ordinary code and research
  // stop rows are read only through their ids (a recorded lane of their exact shape), never as class former defaults.
  { id: 'R-SCREEN-SOL', class: 'screen', output: Object.freeze({ label: 'Sol', effort: 'medium', fastMode: false }) },
  // A screen lane recorded at the former SCREEN ceiling (Sol high) still rebuilds.
  { id: 'R-SCREEN-SOL-HIGH', class: 'screen', output: Object.freeze({ label: 'Sol', effort: 'high', fastMode: false }) },
  // browser-hard ran Sol high until Config/Tri 12/08 (Sol xhigh).
  { id: 'R-BROWSER-HARD-SOL-HIGH', class: 'browser-hard', output: Object.freeze({ label: 'Sol', effort: 'high', fastMode: false }) },
  // C61: preserve recorded quota routes by exact id, never as fresh defaults.
  { id: 'CODE-QUOTA-OPUS', source: 'task-default', output: OPUS_MEDIUM },
  { id: 'REV-QUOTA-SOL', source: 'task-default', output: worker('Sol', 'high', { model: PI_SOL }) },
  { id: 'CODE-ORD-OPUS', output: OPUS_MEDIUM },
  { id: 'R-CODE-ORD-SOL', output: SOL_MEDIUM },
  { id: 'R-CODE-ORD-TERRA', output: TERRA_HIGH },
  { id: 'R-CODE-ORD-ASTRA', output: worker('Astra', 'medium', { model: 'fleet/gpt-6.2-astra' }) },
  { id: 'R-RESEARCH-STOP-FABLE', output: worker('Fable', 'high') },
  { id: 'R-SCOUT-SOL', role: 'scout', output: Object.freeze({ label: 'Sol', fallbackProvider: 'codex', effort: 'xhigh', fastMode: false }) },
];

// Per-project PM overrides (owner 618f, 2026-12-04): `route.mjs --class pm|main-pm --project <name>` returns the row's
// output instead of the class default; with no row for the project the output is unchanged. A named start (unstuck)
// and an owner-named route ignore them. provider/model is the Paseo provider and model id, effort its thinking; next, when
// set, is the fallback provider shown, else nextFallback is the class default (the same class without --project; for a
// main-pm row that is PM-MAIN's model, not its chain step);
// fallbackChain (main-pm) is the 404b chain of that class; source is the owner's decision.
const PROJECT_PM = [
  { id: 'PM-P-LOCAL-AI', class: 'pm', project: 'local-ai',
    output: Object.freeze({ provider: 'agy-opc', model: NEON_HIGH.model, effort: 'high', fastMode: false }),
    source: 'owner 597a (2026-12-03, "LAI should be nh"); fallback class default (owner, 2026-12-05)' },
];

const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};
export const ROUTE_ROWS = deepFreeze(ROWS);
export const ROLE_ROWS = deepFreeze(ROLES);
export const PROJECT_PM_ROWS = deepFreeze(PROJECT_PM);
if (new Set(PROJECT_PM_ROWS.map(row => row.class + ' ' + row.project)).size !== PROJECT_PM_ROWS.length) throw Error('one project PM row per class and project');
if (ROUTE_ROWS.some((row, i) => i > 0 && !(row.order > ROUTE_ROWS[i - 1].order))) throw Error('route table orders must increase');
export const RETIRED_ROWS = deepFreeze(RETIRED.map(row => ({ ...row, retired: true })));
const byId = new Map([...ROUTE_ROWS, ...ROLE_ROWS, ...RETIRED_ROWS, ...PROJECT_PM_ROWS].map(row => [row.id, row]));
if (byId.size !== ROUTE_ROWS.length + ROLE_ROWS.length + RETIRED_ROWS.length + PROJECT_PM_ROWS.length) throw Error('route table row ids must be unique');
export const rowById = id => byId.get(id) ?? null;
export const isRowId = id => typeof id === 'string' && byId.has(id);
export const rowOutput = id => byId.get(id)?.output ?? null;

// Canonical JSON: object keys sorted, so the hash is a function of the data alone.
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object'
    ? `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value);
const sha256 = text => createHash('sha256').update(text).digest('hex');
export const TABLE_HASH = sha256(canonical({ inputs: INPUTS, rows: ROUTE_ROWS, roles: ROLE_ROWS, retired: RETIRED_ROWS,
  projectPms: PROJECT_PM_ROWS }));
export const projectPmRow = (kind, project) => PROJECT_PM_ROWS.find(row => row.class === kind && row.project === project) ?? null;

// Stated inputs with every omitted key at its default; an unknown key or value is refused.
export function normalizeInputs(stated = {}) {
  if (stated == null || typeof stated !== 'object' || Array.isArray(stated)) throw Error('route inputs must be an object');
  const unknown = Object.keys(stated).find(key => !Object.hasOwn(INPUTS, key));
  if (unknown) throw Error(`unknown route input ${unknown}`);
  const inputs = {};
  for (const [key, values] of Object.entries(INPUTS)) {
    // A code lane's scope is ordinary unless named preserved; no other class takes a scope.
    const fallback = key === 'scope' && stated.class === 'code' ? 'ordinary' : values[0];
    const value = Object.hasOwn(stated, key) ? stated[key] : fallback;
    if (!values.includes(value)) throw Error(`route input ${key} must be one of ${values.join(', ')}`);
    inputs[key] = value;
  }
  if ((inputs.class === 'code') !== (inputs.scope !== 'none')) throw Error('route input scope is ordinary or preserved for code, none otherwise');
  if (inputs.named === 'persistent' && (inputs.class !== 'code' || inputs.scope !== 'ordinary' || inputs.owner !== 'none' || inputs.recorded !== 'no' || inputs.bound !== 'none')) {
    throw Error('persistent requires a fresh, unbound ordinary code job without an owner override');
  }
  return Object.freeze(inputs);
}
export const inputsHash = inputs => sha256(canonical(normalizeInputs(inputs)));

const matches = (when, inputs) => Object.entries(when).every(([key, values]) => values.includes(inputs[key]));
// The first matching row (REC only for a recorded lane), with its refusal code when it refuses, and whether it is a
// preview (shown, never launched) or consumes a parity turn for these inputs.
export function selectRow(stated) {
  const inputs = normalizeInputs(stated);
  const row = ROUTE_ROWS.find(candidate => matches(candidate.when, inputs) &&
    (!candidate.anyOf || candidate.anyOf.some(condition => matches(condition, inputs))));
  const refusal = row.refuse ?? row.refuses?.find(entry => matches(entry.when, inputs))?.code ?? null;
  const preview = Boolean(row.resolverOnly || (row.preview && matches(row.preview, inputs)));
  return Object.freeze({
    rowId: row.id, row, inputs, refusal, preview, launchable: !refusal && !preview,
    proofRequired: row.proof != null && inputs[row.proof] !== 'ready' && inputs[row.proof] !== 'available',
    consumes: Boolean(row.consumes) && inputs.bound !== 'none',
  });
}

// The public view of a selection: row id, table hash and the normalized inputs' hash only, never the inputs themselves.
export const selectionStamp = selection => Object.freeze({ rowId: selection.rowId, tableHash: TABLE_HASH,
  inputsHash: inputsHash(selection.inputs) });

// `route.mjs --rows`: every row, fixed role and retired row with the table hash; reads nothing from the host.
export const tableListing = () => ({ tableHash: TABLE_HASH, inputs: INPUTS, rows: ROUTE_ROWS, roles: ROLE_ROWS, retired: RETIRED_ROWS,
  projectPms: PROJECT_PM_ROWS });

// `route.mjs --inputs FILE`: stated normalized inputs evaluated with no host reads. It returns a row id and its output or
// refusal code, never a route object, so it can never be launched or recorded.
// An array may hold vectors ({name, inputs, expect}); each result then carries its name, and expect is not read.
export function evaluateStatedInputs(stated) {
  const one = value => {
    const vector = value != null && typeof value === 'object' && Object.hasOwn(value, 'inputs');
    const selection = selectRow(vector ? value.inputs : value);
    return { ...(vector ? { name: String(value.name ?? '') } : {}), ...selectionStamp(selection),
      ...(selection.refusal ? { refusal: selection.refusal }
      : { source: selection.row.source, output: selection.row.output, launchable: false, preview: selection.preview,
        proofRequired: selection.proofRequired }) };
  };
  if (!Array.isArray(stated)) return one(stated);
  const results = stated.map(one);
  return { tableHash: TABLE_HASH, results, resultsHash: sha256(canonical(results)) };
}
