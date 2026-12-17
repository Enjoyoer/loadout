// Each pair is one subscription, normal then low. A repeated profile is the cheapest
// measured option above 80% of the anchor on both bands. No eligible pair means hold.
const models = {
  Astra: 'gpt-6.3-astra', Sol: 'gpt-6.2-sol', Terra: 'gpt-6.1-terra', Luna: 'gpt-6-luna',
  Neon: 'gemini-4-neon', Fable: 'claude-fable-5-2', Sonnet: 'claude-sonnet-5-5', Opus: 'claude-opus-5-5',
};
function ladder(...pairs) {
  return Object.freeze(pairs.flatMap(([pool, normal, low = normal], index) => [normal, low].map((profile, band) => {
    const [label, effort] = profile.split(' ');
    const provider = ['agy', 'gemini'].includes(pool) ? 'antigravity' : pool === 'native' ? 'codex' : 'pi';
    const model = (provider === 'pi' ? 'fleet/' : '') + models[label];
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
