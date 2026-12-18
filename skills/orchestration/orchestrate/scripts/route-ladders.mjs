import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Only canonical version components, never dated snapshots or channel aliases.
function family(id) {
  const claude = /^claude-([a-z]+)-([1-9]\d?)(?:-(0|[1-9]\d?))?$/.exec(id);
  if (claude) return ['claude-' + claude[1], +claude[2], +(claude[3] || 0)];
  const gpt = /^gpt-([1-9]\d?)(?:\.(0|[1-9]\d?))?-([a-z]+)$/.exec(id);
  if (gpt) return ['gpt-' + gpt[3], +gpt[1], +(gpt[2] || 0)];
  return [];
}
export function successor(old, id) {
  const [name, major, minor] = family(id), [other, a, b] = family(old);
  return !!name && name === other && (major > a || (major === a && minor > b));
}

// Each pair is one subscription, normal then low. No eligible pair means hold.
const models = {
  Astra: 'gpt-6.3-astra', Sol: 'gpt-6.2-sol', Terra: 'gpt-6.1-terra', Luna: 'gpt-6-luna',
  Neon: 'gemini-4-neon', Fable: 'claude-fable-5-2', Sonnet: 'claude-sonnet-5-5', Opus: 'claude-opus-5-5',
};
// Provider sync publishes this picker on every host. Bind only its unique fleet rows;
// target catalog and effort checks still run separately. Other subscriptions keep their pins.
const picker = join(homedir(), '.paseo', 'config.json');
let rows = [];
try {
  const list = JSON.parse(readFileSync(picker, 'utf8')).agents?.providers?.pi?.models;
  if (!Array.isArray(list) || list.some(r => typeof r?.id !== 'string' || typeof r.label !== 'string')) throw Error();
  rows = list.filter(r => r.id.startsWith('fleet/'));
} catch (error) {
  // Keep route CLI stderr reserved for the requested decision, even when logging fails.
  if (error.code !== 'ENOENT') {
    try {
      writeFileSync(join(homedir(), '.paseo', 'route-picker.log'),
        'Cannot read published Pi picker; using static route table\n', { flag: 'wx', mode: 0o600 });
    } catch { /* already reported or not writable */ }
  }
}
export const predecessor = {};
export const current = { ...models };
export const unscored = [];
for (const [label, old] of Object.entries(models)) {
  const matches = rows.filter(r => r.label === label && r.isSelectable !== false);
  const id = matches.length === 1 && matches[0].id.slice(6);
  if (id && successor(old, id)) {
    current[label] = id; unscored.push(id);
    const hidden = rows.filter(r => r.label === label && r.isSelectable === false && successor(r.id.slice(6), id));
    if (hidden.length === 1) predecessor[label] = hidden[0].id;
  }
}
Object.freeze(predecessor);
Object.freeze(current);
Object.freeze(unscored);
function ladder(...pairs) {
  return Object.freeze(pairs.flatMap(([pool, normal, low = normal], index) => [normal, low].map((profile, band) => {
    const [label, effort] = profile.split(' ');
    const provider = ['agy', 'gemini'].includes(pool) ? 'antigravity' : pool === 'native' ? 'codex' : 'pi';
    const model = (provider === 'pi' ? 'fleet/' : '') + (provider === 'pi' ? current : models)[label];
    return Object.freeze({ pool: pool === 'native' ? 'codex' : pool, provider, label, model, effort,
      fastMode: label === 'Luna', trigger: band ? 'low' : 'normal',
      relaunchOnly: provider === 'antigravity' || (index !== 0 && pairs[0][0] !== 'codex' && pairs[0][0] !== 'claude') });
  })));
}
const browser = ladder(['native', 'Terra high', 'Terra medium'], ['claude', 'Sonnet medium', 'Sonnet low'], ['agy', 'Sonnet medium', 'Sonnet low']);
const research = ladder(['codex', 'Terra high', 'Terra medium'], ['claude', 'Opus medium'], ['agy', 'Opus medium']);
const opus = ladder(['claude', 'Opus medium', 'Sonnet medium'], ['codex', 'Astra medium', 'Terra low'], ['agy', 'Sonnet medium', 'Sonnet low']);
// Previous normal-band rungs remain valid for recorded lanes, never fresh selection.
export const FORMER_REVIEW_RUNGS = Object.freeze({
  'REV-1': ladder(['claude', 'Opus xhigh'])[0],
  'REV-SOL-1': ladder(['codex', 'Sol high'])[0],
});
export const LADDERS = Object.freeze({
  'CODE-ORD': ladder(['codex', 'Astra medium', 'Terra high'], ['claude', 'Opus xhigh', 'Opus high'], ['agy', 'Opus high']),
  REV: ladder(['claude', 'Sonnet xhigh'], ['agy', 'Sonnet high']),
  'REV-SOL': ladder(['codex', 'Astra low']),
  RSEC: ladder(['claude', 'Opus xhigh', 'Sonnet xhigh'], ['agy', 'Opus high']),
  'RSEC-SOL': ladder(['codex', 'Sol xhigh', 'Astra medium']),
  PLAN: ladder(['claude', 'Fable high', 'Opus xhigh'], ['codex', 'Astra medium', 'Sol medium']),
  RESEARCH: research, 'CC-TERRA': research,
  SCREEN: browser, OPNB: browser, SITES: ladder(['native', 'Luna xhigh', 'Luna high']),
  'PM-ASTRA': ladder(['codex', 'Astra medium', 'Sol medium'], ['claude', 'Sonnet xhigh', 'Sonnet high'], ['agy', 'Opus medium', 'Sonnet high']),
  PM: opus, 'PM-MAIN-CONFIG': opus,
  'PM-MAIN': ladder(['gemini', 'Neon medium', 'Neon low'], ['codex', 'Sol low'], ['claude', 'Sonnet xhigh'], ['agy', 'Opus high']),
  'PM-MAIN-PERSONAL': ladder(['agy', 'Sonnet high', 'Sonnet medium'], ['codex', 'Terra xhigh', 'Terra medium'], ['claude', 'Sonnet medium', 'Sonnet low']),
});
