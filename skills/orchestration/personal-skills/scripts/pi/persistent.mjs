// Pi 1.10.0, loaded by launch.mjs. Patch only the verified in-memory ESM sources.
// Native reference: openai/codex rust-v0.177.4, codex-rs/core/src/session/{time_reminder,
// reasoning_effort}.rs and context/world_state/persistent_mode.rs. No model text in this file.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const id = 'gpt-6.3-astra', level = 'persistent', persistentRuntime = 'pi-1.10.0-v1';
const exact = m => m?.provider === 'fleet' && m.id === id && m.api === 'openai-responses'
  && m.reasoning === true && m.thinkingLevelMap?.persistent === level;
function requireProof(ok) { if (!ok) throw Error('Astra persistent unavailable'); }
const hash = data => createHash('sha256').update(data).digest('hex');

// Use only the native model data needed by this root. Never log or persist model text.
function nativeProfile() {
  try {
    // Resolve once at preload, before Pi or project extensions run. Never interpret
    // a relative override or follow a catalog link back into the workspace.
    const home = process.env.CODEX_HOME || join(userInfo().homedir, '.codex');
    requireProof(isAbsolute(home));
    const path = realpathSync(join(home, 'models_cache.json'));
    const local = relative(realpathSync(process.cwd()), path);
    requireProof(isAbsolute(local) || local.startsWith('..' + sep));
    const cache = JSON.parse(readFileSync(path, 'utf8'));
    const rows = cache.models.filter(m => m.slug === id), model = rows[0];
    requireProof(rows.length === 1);
    const { persistent_instructions: mode, persistent_turn_budget: budget } = model.model_messages;
    requireProof(mode.trim() && budget.instructions.trim() && budget.budget_seconds === 86400
      && budget.refresh_interval_seconds === 43200 && budget.deadline_template.includes('{{ deadline }}'));
    return { mode: mode.trim().replaceAll('{{ approval_request_channel }}', '').replaceAll('{{ async_message_tool }}', 'commentary'), budget };
  } catch { throw Error('Missing Astra persistent model data'); }
}

const utc = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
const developer = text => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
const clock = { type: 'namespace', name: 'clock', description: 'Read or wait on the UTC clock.', tools:
  ['curr_time', 'sleep'].map(name => ({ type: 'function', name, strict: false,
    description: name === 'sleep' ? 'Wait until interrupted by input or duration_ms elapses.' : 'Read current UTC time.',
    parameters: { type: 'object', additionalProperties: false, ...(name === 'sleep'
      ? { properties: { duration_ms: { type: 'integer', minimum: 1, maximum: 43200000 } }, required: ['duration_ms'] }
      : { properties: {}, required: [] }) } })) };

// One root per AgentSession._startRun, never per tool result, steer or agent.continue().
// The journal ends with this job, not shared across prompts, sessions or subprocesses.
// Never place model-owned instructions in Pi history or RPC.
class Root {
  constructor(session) {
    this.start = Math.floor(Date.now() / 1000) * 1000;
    this.hasQueuedInput = () => session.agent.hasQueuedMessages();
    this.window = new Map();
    this.wait = new AbortController();
  }
  compact(messages) {
    // Prune at the committed Pi projection, not at summary preparation. A failed
    // summary keeps the previous window. Never replay a summarized response.
    const kept = new Set(messages.filter(m => m.role === 'assistant').map(m => m.responseId));
    for (const [key, record] of this.window) {
      if (!kept.has(key)) this.window.delete(key);
      else record.context = [];
    }
    this.header = undefined;
    this.lastReminder = undefined;
    this.compacted = true;
    this.pending = undefined;
  }
  request(params, now = Date.now()) {
    requireProof(params.model === id && params.reasoning?.effort === level && Array.isArray(params.input));
    // Expand after payload hooks. Keep each response at its original position, with
    // the clock context that preceded it. Retry only commits state on a terminal event.
    const replayed = new Set();
    params.input = params.input.flatMap(item => {
      if (item.type !== 'pi_astra_replay') return [item];
      const record = this.window.get(item.id);
      requireProof(record && !replayed.has(item.id));
      replayed.add(item.id);
      return [...record.context, ...record.items];
    });
    requireProof(replayed.size === this.window.size);
    const { mode, budget } = profile;
    const renew = now - this.start >= budget.refresh_interval_seconds * 1000;
    const start = renew ? now : this.start; // One renewal from now, even after multiple missed intervals.
    const deadline = budget.deadline_template.replaceAll('{{ deadline }}', utc(start + budget.budget_seconds * 1000));
    const header = this.header ?? {
      at: this.compacted ? params.input.findIndex(x => x.role === 'user') : params.input.findLastIndex(x => x.role === 'user'),
      parts: [developer('<persistent_mode>\n' + mode + '\n</persistent_mode>'),
        developer('<developer_instructions>' + budget.instructions + '</developer_instructions>\n\n' + deadline)],
    };
    requireProof(header.at >= 0 && params.input[header.at]?.role === 'user');
    params.input.splice(header.at, 0, ...header.parts);
    const context = [];
    let lastReminder = this.lastReminder;
    if (lastReminder === undefined || now - lastReminder >= 1000) {
      context.push(developer('<current_time_reminder>It is ' + utc(now) + '.</current_time_reminder>'));
      lastReminder = now;
    }
    if (this.header && renew) context.push(developer('<developer_instructions>' + deadline + ' This replaces the previous task deadline.</developer_instructions>'));
    if (!this.header && !this.compacted) context.push({ type: 'configuration_update', reasoning: { effort: 'disabled' } });
    params.reasoning = { effort: 'disabled', context: 'all_turns' };
    params.parallel_tool_calls = false;
    params.include = ['reasoning.encrypted_content'];
    const tools = params.tools ?? [];
    requireProof(!tools.some(t => t.name === 'clock'));
    delete params.tools;
    params.input.unshift({ type: 'additional_tools', role: 'developer', tools: [...tools, clock] });
    params.input.push(...context);
    this.pending = { start, header, lastReminder, context, items: [] };
  }
  event(event) {
    const { items } = this.pending;
    if (event.type === 'response.output_item.done') {
      requireProof(Number.isSafeInteger(event.output_index) && event.output_index >= 0);
      items[event.output_index] = structuredClone(event.item);
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      // Native replays output_item.done, not the (sometimes redacted or reordered)
      // terminal snapshot. Failed/partial attempts never become replay history.
      const { id } = event.response;
      requireProof(id && !this.window.has(id) && !Array.from(items).includes(undefined));
      const { start, header, lastReminder, context } = this.pending;
      Object.assign(this, { start, header, lastReminder });
      this.window.set(id, { context, items });
      this.pending = undefined;
    }
  }
  replay(message) {
    if (this.window.has(message.responseId)) return [{ type: 'pi_astra_replay', id: message.responseId }];
  }
  interrupt() { this.wait.abort(); this.wait = new AbortController(); }
  tool(call) {
    if (call.namespace !== 'clock') return;
    const spec = clock.tools.find(t => t.name === call.name);
    if (!spec) return;
    return { ...spec, execute: async (_, args, signal) => {
      let text = 'It is ' + utc(Date.now()) + '.';
      if (call.name === 'sleep') {
        const start = performance.now(), wake = AbortSignal.any([this.wait.signal, signal].filter(Boolean));
        const interrupted = await new Promise(resolve => {
          const stop = () => { clearTimeout(timer); resolve(true); };
          const timer = setTimeout(() => { wake.removeEventListener('abort', stop); resolve(false); }, args.duration_ms);
          if (wake.aborted || this.hasQueuedInput()) stop(); else wake.addEventListener('abort', stop, { once: true });
        });
        text = 'Wall time: ' + ((performance.now() - start) / 1000).toFixed(4) + ' seconds\n'
          + (interrupted ? 'Sleep interrupted by new input.' : 'Sleep completed.');
      }
      return { content: [{ type: 'text', text }], details: {} };
    } };
  }
}

// This process is a single explicitly selected RPC job. Never clamp an incompatible
// model or silently change its effort mid-run. Non-job launches do not load this module.
let active, profile;
export const runtime = {
  advertise(model) { return exact(model) ? { ...model, persistentRuntime } : model; },
  validate(model, value) {
    requireProof(exact(model) && value === level);
    return value;
  },
  begin(session) {
    this.validate(session.model, session.thinkingLevel);
    active = new Root(session);
  },
  finish() { active?.interrupt(); active = undefined; },
  get active() { return active; },
};

// Each substitution must match exactly once.
const core = 'chunks/chunk-A6IMDCBN.js', levels = 'chunks/chunk-GY4LWJZJ.js';
const provider = 'chunks/openai-responses-B2B72AXS.js', responses = 'chunks/chunk-VTP3ARJO.js';
const pins = {
  'cli.js': 'e79626f2dd6f94aa45d30f3fa63cd84319a6eefcd150b353cfaf274366926774',
  'cli-runtime.js': '9be6705f08effa8b7e8a9ef81a4c6e4ec8f0e1aca458f2c87ced2762a078980f',
  'chunks/chunk-BMONOXP4.js': '49e6c861cb68712a7131902d7370a68b752a40947d63086969c64c4e4a370a30',
  'chunks/chunk-NNJPE6BD.js': '6e954cae913fb5ef90ad978795aefb2e77bb974fe21d16ebad6441c01bf9e3c4',
  [core]: '2175d4ef778df5a818e2a7a6a167f53d594c4d704a1b38a0589bee58a5f5abe6',
  [levels]: 'b3e7b4571c2654e0a464f1375658443fc4c9a8836664e2640d8b2b69ff335b10',
  [provider]: 'e6cc01b799ec875110168d513c0901b1f2442233931deed21f2a468d083b931b',
  [responses]: '8d15f355952f346598f331e75cad418653e8d73bdc8b4482547ec75d22ce8dfc',
};
const changes = {
  [core]: [
    ['VALID_THINKING_LEVELS=["off"', 'VALID_THINKING_LEVELS=["persistent","off"'],
    ['model?thinkingLevel=clampThinkingLevel(model,thinkingLevel)',
      'thinkingLevel=astra.validate(model,thinkingLevel),model?thinkingLevel=clampThinkingLevel(model,thinkingLevel)'],
    ['case"get_state":{let state2={model:session.model', 'case"get_state":{let state2={model:astra.advertise(session.model)'],
    ['success(id,"get_available_models",{models})', 'success(id,"get_available_models",{models:models.map(m=>astra.advertise(m))})'],
    ['_getThinkingLevelForModelSwitch(targetModel,explicitLevel){',
      '_getThinkingLevelForModelSwitch(targetModel,explicitLevel){if(targetModel)return astra.validate(targetModel,explicitLevel??"persistent");'],
    ['setThinkingLevel(level,options={}){let availableLevels=', 'setThinkingLevel(level,options={}){astra.validate(this.model,level);let availableLevels='],
    ['let messages;try{messages=await this._prepareRun(trigger)}catch(error){',
      'let messages;try{astra.begin(this);messages=await this._prepareRun(trigger)}catch(error){astra.finish();'],
    ['finally{this._agentRunAbortRequested&&this._finishCancelledRetry()',
      'finally{astra.finish();this._agentRunAbortRequested&&this._finishCancelledRetry()'],
    ['this._steeringMessages.push(text)', 'astra.active?.interrupt(),this._steeringMessages.push(text)'],
    ['this._followUpMessages.push(text)', 'astra.active?.interrupt(),this._followUpMessages.push(text)'],
    ['let tool=tools.find(t=>t.name===toolCall.name);', 'let tool=astra.active?.tool(toolCall)??tools.find(t=>t.name===toolCall.name);'],
    // Keep Pi's retry and one-shot overflow recovery. Do not retry an interrupted
    // stream once output has started, or launch a new agent job to recover one.
    ['_isRetryableError(message){return ', '_isRetryableError(message){return message.responseId||message.content.length?!1:'],
    ['abortController.signal.throwIfAborted(),this.sessionManager.appendCompaction(summary,firstKeptEntryId,tokensBefore,details,fromExtension,usage);',
      'abortController.signal.throwIfAborted(),this.sessionManager.appendCompaction(summary,firstKeptEntryId,tokensBefore,details,fromExtension,usage);astra.active?.compact(this.sessionManager.buildSessionProjection().messages);'],
    // Summaries are internal, not another root turn. Match the existing fleet summary cap.
    [':{model:selectedModel,thinkingLevel:this.thinkingLevel};if(this.agent.streamFunction',
      ':{model:selectedModel,thinkingLevel:this.thinkingLevel==="persistent"?"medium":this.thinkingLevel};if(this.agent.streamFunction'],
  ],
  [levels]: [
    ['function clampThinkingLevel(model2,level){',
      'function clampThinkingLevel(model2,level){if(level==="persistent"){return astra.validate(model2,level)}'],
  ],
  [provider]: [
    ['configurationUpdateEffort=getConfigurationUpdateEffort(model,options,compat)',
      'persistent=options?.reasoningEffort==="persistent",configurationUpdateEffort=persistent?void 0:getConfigurationUpdateEffort(model,options,compat)'],
    ['nextParams!==void 0&&(params=nextParams);let requestOptions=',
      'nextParams!==void 0&&(params=nextParams);if(persistent){astra.validate(model,options.reasoningEffort);astra.active.request(params)}let requestOptions='],
    ['onProviderStreamEvent:options?.onProviderStreamEvent,',
      'onProviderStreamEvent:persistent?((event,m)=>{astra.active.event(event);return options?.onProviderStreamEvent?.(event,m)}):options?.onProviderStreamEvent,'],
    ['{grammarToolInputProperties,supportsMidConvoSystemMessages:',
      '{astraReplay:options?.reasoningEffort==="persistent",grammarToolInputProperties,supportsMidConvoSystemMessages:'],
  ],
  [responses]: [
    ['else if(msg.role==="assistant"){let output=[]',
      'else if(msg.role==="assistant"){let journal=options?.astraReplay&&astra.active?.replay(msg);if(journal){messages.push(...journal);msgIndex++;continue}let output=[]'],
  ],
};

function sources(cli) {
  const files = new Map();
  const base = dirname(realpathSync(cli));
  requireProof(realpathSync(cli) === join(base, 'cli.js') && JSON.parse(readFileSync(join(base, '../../package.json'))).version === '1.10.0');
  for (const [name, digest] of Object.entries(pins)) {
    const path = join(base, name);
    let source = readFileSync(path, 'utf8');
    requireProof(hash(source) === digest && realpathSync(path) === path);
    for (const [before, after] of changes[name] ?? []) {
      if (source.split(before).length !== 2) throw Error('Pi patch mismatch: ' + name + ' ' + before.slice(0, 36));
      source = source.replace(before, () => after);
    }
    if (changes[name]) source = 'import {runtime as astra} from ' + JSON.stringify(import.meta.url) + ';\n' + source;
    files.set(pathToFileURL(path).href, source);
  }
  return files;
}
function install(cli) {
  profile = nativeProfile();
  const files = sources(cli);
  registerHooks({ load(url, context, next) {
    if (!files.has(url)) return next(url, context);
    return { shortCircuit: true, format: 'module', source: files.get(url) };
  } });
}
if (new URL(import.meta.url).search === '?bootstrap') install(process.argv[1]);
