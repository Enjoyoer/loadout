// Offline only. Node >=22.15, POSIX patch, unpacked @getpaseo siblings with dependencies.
// node scripts/paseo-0.20.3-pi-persistent.mjs <fixture/node_modules/@getpaseo> [--emit]
// --emit writes the verified adapter to stdout instead of replaying. Never redirect over the input.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(process.argv[2]);
const agent = 'server/dist/server/server/agent/';
const pi = agent + 'providers/pi/';
const file = resolve(root, pi + 'agent.js');
const sha = data => createHash('sha256').update(data).digest('hex');
for (const name of ['server', 'client', 'protocol']) {
  const pkg = JSON.parse(readFileSync(resolve(root, name, 'package.json')));
  assert.equal(pkg.name, '@getpaseo/' + name);
  assert.equal(pkg.version, '0.20.3', 'Re-review adapter and admission before upgrading Paseo');
}
assert.equal(sha(readFileSync(file)), 'da9144e20fab035358ee6d312a76eadae063fe60a5bc6b93a43ba64aeb45cd90');
const source = execFileSync('patch', ['-s', '-f', '-F', '0', '-o', '-', file], {
  input: readFileSync(new URL('./paseo-0.20.3-pi-persistent.patch', import.meta.url)), encoding: 'utf8',
});
assert.equal(sha(source), 'f02e05b95ac0f00d31dff3a8ae12fe9c328e0dcda323a83c1553a4b3fc84affa');
if (process.argv[3] === '--emit') {
  process.stdout.write(source);
} else {
  await replay();
}

async function replay() {
  // In-memory adapter fixture, real RPC serialization methods, no child Pi or daemon.
  const url = path => pathToFileURL(resolve(root, path)).href;
  const load = path => import(url(path));
  const stock = await load(pi + 'agent.js');
  const patched = url(pi + 'agent.js') + '?patched';
  const rpc = url(pi + 'cli-runtime.js') + '?fixture';
  const hook = registerHooks({ load(id, context, next) {
    if (id === patched) return { format: 'module', shortCircuit: true, source };
    if (id === rpc) return { format: 'module', shortCircuit: true,
      source: readFileSync(new URL(id), 'utf8') + '\nexport { PiCliRuntimeSession };' };
    return next(id, context);
  } });
  const { PiRpcAgentClient } = await import(patched);
  const { PiCliRuntimeSession } = await import(rpc);
  hook.deregister();
  const { buildPiLaunch } = await load(pi + 'runtime.js');
  const { toAgentPayload } = await load(agent + 'agent-projections.js');
  const { DaemonClientCore } = await load('client/dist/daemon-client-core.js');
  const { CreationClient } = await load('client/dist/creation/index.js');
  const wire = await load('protocol/dist/messages.js');
  const model = { provider: 'fleet', id: 'gpt-6.3-astra', reasoning: true,
    thinkingLevelMap: { persistent: 'persistent' }, persistentRuntime: 'pi-1.10.0-v1' };
  const config = { provider: 'pi', cwd: root, model: 'fleet/gpt-6.3-astra', thinkingOptionId: 'persistent',
    providerOptions: { persistentJob: 'CODE-PERSISTENT' } };
  assert(!stock.PiProviderOptionsSchema.safeParse(config.providerOptions).success);
  const state = { sessionId: randomUUID(), sessionFile: 'fixture.jsonl', model, thinkingLevel: 'persistent' };
  let available = [model], argv, closed = 0, starts = 0, event;
  const runtime = { async startSession(session) {
    starts++;
    argv = buildPiLaunch({ command: ['fixture'], session }).argv;
    return new PiCliRuntimeSession({ commandsRpcName: 'get_commands', process: {
      onMessage(callback) { event = callback; }, onExit() {}, close() { closed++; },
      async request(command) {
        switch (command.type) {
          case 'get_available_models': return structuredClone({ models: available });
          case 'get_state': return structuredClone(state);
          case 'get_commands': return { commands: [] };
          case 'set_thinking_level': assert.equal(command.level, 'persistent'); return;
          default: assert.fail(command.type);
        }
      },
    } });
  } };
  const adapter = new PiRpcAgentClient({ runtime, logger: console });
  const catalog = await adapter.fetchCatalog({ cwd: root });
  assert.equal(catalog.models[0].defaultThinkingOptionId, 'medium');
  assert(!catalog.models[0].thinkingOptions.some(o => o.id === 'persistent'));
  const id = randomUUID(), workspaceId = randomUUID(), idempotencyKey = randomUUID();
  let session, payload, receipt;
  // Substitute the transport and registry, not SDK create/fetch, wire schemas or projection.
  const sdk = Object.assign(Object.create(DaemonClientCore.prototype), {
    lastServerInfoMessage: { features: { creationLifecycle: true, providerOptionControls: true } },
    createRequestId: () => randomUUID(), codec: { parseInbound: msg => wire.FetchAgentRequestMessageSchema.parse(msg) },
    creations: new CreationClient({ supports: () => true, async request(kind, input) {
      const requestId = randomUUID();
      const msg = wire.AgentCreateRequestSchema.parse({ ...input, requestId, type: 'agent.create.request' });
      assert.equal(msg.initialPrompt, undefined);
      session = await adapter.createSession(msg.config);
      assert.equal(argv[argv.indexOf('--thinking') + 1], 'persistent');
      payload = toAgentPayload({ id, workspaceId, ...msg.config, config: msg.config,
        runtimeInfo: await session.getRuntimeInfo(), persistence: session.describePersistence(),
        effectiveOptions: msg.config.providerOptions, lifecycle: 'idle', createdAt: new Date(), updatedAt: new Date(),
        capabilities: session.capabilities, currentModeId: null, availableModes: [], pendingPermissions: new Map(),
        attention: { requiresAttention: false }, labels: {}, metadata: {}, controls: [] });
      const creation = { kind, idempotencyKey, phase: 'completed', revision: 1, agentId: id, workspaceId, agent: payload, error: null };
      return wire.AgentCreateResponseSchema.parse({ type: 'agent.create.response',
        payload: { requestId, agent: payload, creation, error: null } }).payload;
    } }),
    async sendRequest({ message, select }) {
      assert.equal(message.agentId, id);
      return select(wire.FetchAgentResponseMessageSchema.parse({ type: 'fetch_agent_response',
        payload: { requestId: message.requestId, agent: payload, error: null } }));
    },
  });
  const created = await sdk.createAgent({ workspaceId, idempotencyKey, config, onEvent: e => { receipt = e; } });
  assert.equal(receipt.phase, 'completed');
  const fetched = (await sdk.fetchAgent({ agentId: created.id })).agent;
  for (const a of [created, receipt.agent, fetched]) {
    assert.equal(a.id, id);
    assert.deepEqual(a.runtimeInfo, { provider: 'pi', sessionId: state.sessionId, model: config.model,
      thinkingOptionId: 'persistent', modeId: null, extra: { persistentAdapter: 'paseo-0.20.3-pi-1.10.0-v1' } });
  }
  await session.setThinkingOption('persistent');
  event({ type: 'thinking_level_changed', level: 'persistent' });
  await assert.rejects(session.setModel('other/gpt-6.3-astra'));
  await assert.rejects(session.setThinkingOption('medium'));
  const handle = session.describePersistence();
  await session.close();
  session = await adapter.resumeSession(handle, config);
  assert.equal(argv[argv.indexOf('--thinking') + 1], 'persistent');
  assert.deepEqual(await session.getRuntimeInfo(), fetched.runtimeInfo);
  state.thinkingLevel = 'medium';
  await assert.rejects(session.getRuntimeInfo(), /state mismatch/);
  // Deliberately drift after resume: the simulated turn must fail before any prompt RPC.
  const failed = new Promise(resolve => session.subscribe(e => { if (e.type === 'turn_failed') resolve(e); }));
  await session.startTurn('offline drift fixture');
  assert.match((await failed).error, /state mismatch/);
  await session.close();
  await assert.rejects(adapter.createSession(config), /state mismatch/);
  state.thinkingLevel = 'persistent';
  await assert.rejects(adapter.resumeSession({ ...handle, sessionId: randomUUID() }, config), /state mismatch/);
  await assert.rejects(adapter.resumeSession(handle, {}), /named/);
  await assert.rejects(adapter.resumeSession(handle, { ...config, thinkingOptionId: 'medium' }), /named/);
  await assert.rejects(adapter.createSession({ ...config, providerOptions: { persistentJob: 'other' } }));
  for (const override of [{ providerOptions: {} }, { model: 'other/gpt-6.3-astra' }, { thinkingOptionId: 'medium' }])
    await assert.rejects(adapter.createSession({ ...config, ...override }), /named/);
  state.model = { ...model, provider: 'other' };
  await assert.rejects(adapter.createSession(config), /state mismatch/);
  state.model = { ...model, persistentRuntime: undefined };
  await assert.rejects(adapter.createSession(config), /state mismatch/);
  state.model = model;
  for (available of [[], [model, model], [{ ...model, persistentRuntime: undefined }], [{ ...model, thinkingLevelMap: {} }]])
    await assert.rejects(adapter.createSession(config), /unavailable/);
  state.thinkingLevel = 'medium';
  session = await adapter.createSession({ provider: 'pi', cwd: root, model: config.model });
  assert(!argv.includes('--thinking'));
  assert.equal((await session.getRuntimeInfo()).extra, undefined);
  await assert.rejects(session.setThinkingOption('persistent'));
  state.thinkingLevel = 'persistent';
  await assert.rejects(session.getRuntimeInfo(), /state mismatch/);
  await session.close();
  assert.equal(starts, closed);
  console.log('PASS pinned 0.20.3: stock refusal, default, create/receipt/fetch, update, resume, RPC mismatch, cleanup');
}
