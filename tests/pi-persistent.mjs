// Owner-requested offline proof. node tests/pi-persistent.mjs <Pi 1.10.0 dist/bundle/cli.js>
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Root } from '../skills/orchestration/personal-skills/scripts/pi/persistent.mjs';

const fixture = fileURLToPath(import.meta.url);
const start = Date.UTC(2030, 0, 1), hour = 3600000;
const profile = { mode: 'MODE_FIXTURE', budget: { instructions: 'BUDGET_FIXTURE', deadline_template: 'Due {{ deadline }}.',
  budget_seconds: 86400, refresh_interval_seconds: 43200 } };
const model = { id: 'gpt-6.3-astra', name: 'Astra', api: 'openai-responses', reasoning: true,
  thinkingLevelMap: { off: null, minimal: null, low: null, medium: 'medium', high: null, xhigh: null, max: null, persistent: 'persistent' } };
const items = [{ type: 'timing', value: 1 }, { type: 'function_call', namespace: 'clock', name: 'curr_time',
  arguments: '{}', call_id: 'call_a', id: 'fc_a', status: 'completed' }, { type: 'opaque', encrypted_content: 'fixture' },
  { type: 'timing', value: 2 }];
const answer = [{ type: 'message', id: 'msg_a', role: 'assistant', status: 'completed', phase: 'final_answer',
  content: [{ type: 'output_text', text: 'ok', annotations: [] }] }];
const texts = p => p.input.flatMap(i => i.role === 'developer' && Array.isArray(i.content) ? i.content.map(c => c.text) : []);

if (process.argv[1] !== fixture) {
  // Child preload: synthetic catalog, fake UTC and fake SSE. No sockets, model or auth service.
  // Record the launcher's exact Node argv without starting a second process tree.
  if (process.argv[1].endsWith('launch.mjs')) {
    const capture = args => { process.stdout.write(JSON.stringify(args)); process.exit(0); };
    process.execve = (_, argv) => capture(argv.slice(1));
    (await import('node:child_process')).default.spawn = (_, argv) => capture(argv);
  }
  const info = os.userInfo();
  os.userInfo = () => ({ ...info, homedir: process.cwd() });
  syncBuiltinESMExports();
  let n = 0;
  Date.now = () => start + n * 12 * hour;
  const fetch = async (url, init) => {
    assert.equal(String(url), 'https://fixture.invalid/v1/responses');
    const params = JSON.parse(init.body);
    const output = ++n === 1 ? items : answer;
    const response = { id: 'response_' + n, status: 'completed', output };
    process.send(params);
    const events = [{ type: 'response.created', response: { id: response.id } },
      ...output.flatMap((item, output_index) => ['added', 'done'].map(action => ({ type: 'response.output_item.' + action, item, output_index }))),
      { type: 'response.completed', response }];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  Object.defineProperty(globalThis, 'fetch', { get: () => fetch, set() {} });
} else {
  const cli = resolve(process.argv[2]);
  const scratch = join(os.homedir(), '.cache/fleet-scratch/loadout/c120-pi-proof');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'fixture-'));
  const json = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data), { mode: 0o600 });
  mkdirSync(join(dir, '.codex'));
  for (const name of ['launch.mjs', 'persistent.mjs'])
    copyFileSync(new URL('../skills/orchestration/personal-skills/scripts/pi/' + name, import.meta.url), join(dir, name));
  mkdirSync(join(dir, 'agent'));
  writeFileSync(join(dir, 'service-guard.mjs'), '');
  writeFileSync(join(dir, 'pi-app'), 'app-1.10.0');
  symlinkSync(resolve(dirname(cli), '../../../../..'), join(dir, 'app-1.10.0'), 'junction');
  json('runtime.json', { paseoMcp: { url: 'https://fixture.invalid' } });
  json('agent/settings.json', { codemode: { mode: 'on' }, defaultTools: ['+codemode'], extensions: [join(dir, 'fleet-routing.mjs')] });
  json('.codex/models_cache.json', {
    models: [{ slug: model.id,
      model_messages: { persistent_instructions: profile.mode, persistent_turn_budget: profile.budget } }] });
  json('models.json', { providers: { fleet: { api: model.api, baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', models: [model] } } });
  json('settings.json', { defaultProvider: 'fleet', defaultModel: model.id, defaultThinkingLevel: 'medium', enableInstallTelemetry: false, cacheWarming: 'off' });
  async function run(effort, launch = true) {
    const wire = [], patched = effort === 'persistent';
    const args = ['--mode', 'rpc', '--no-session', '--no-skills', '--model', 'fleet/' + model.id, '--thinking', effort];
    const preload = ['--import', pathToFileURL(fixture).href];
    const selected = spawnSync(process.execPath, [...preload, join(dir, 'launch.mjs'), ...args],
      { cwd: dir, encoding: 'utf8', env: { HOME: dir, PATH: process.env.PATH } });
    assert.equal(selected.status, 0, selected.stderr);
    const argv = JSON.parse(selected.stdout);
    assert.equal(argv.includes('--import'), patched);
    const child = spawn(process.execPath, [...preload, ...(launch ? argv : [cli, ...args])],
      { cwd: dir, stdio: ['pipe', 'pipe', 'inherit', 'ipc'], env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir,
        NODE_DISABLE_COMPILE_CACHE: '1', PI_SKIP_VERSION_CHECK: '1' } });
    child.on('message', params => wire.push(params));
    const send = command => child.stdin.write(JSON.stringify(command) + '\n');
    const timer = setTimeout(() => child.kill(), 12000);
    let done = false;
    try {
      send({ id: 'list', type: 'get_available_models' });
      for await (const line of createInterface({ input: child.stdout })) {
        const ev = JSON.parse(line);
        assert(!line.includes(profile.mode) && !line.includes(profile.budget.instructions));
        if (ev.type === 'response') assert(ev.success, ev.error);
        if (ev.id === 'list') {
          const entries = ev.data.models.filter(m => m.provider === 'fleet' && m.id === model.id);
          assert.equal(entries.length, 1);
          if (patched) assert.equal(entries[0].persistentRuntime, 'pi-1.10.0-v1');
          send({ id: 'state', type: 'get_state' });
        } else if (ev.id === 'state') {
          assert.equal(ev.data.thinkingLevel, effort);
          if (patched) assert.equal(ev.data.model.persistentRuntime, 'pi-1.10.0-v1');
          send({ id: 'prompt', type: 'prompt', message: 'fixture' });
        } else if (ev.type === 'agent_end') {
          assert.equal(ev.messages.at(-1).stopReason, 'stop', ev.messages.at(-1).errorMessage);
          done = true;
          break;
        }
      }
      assert(done);
      return wire;
    } finally { clearTimeout(timer); child.kill(); if (child.exitCode === null && !child.signalCode) await once(child, 'exit'); }
  }
  try {
    const [one, two] = await run('persistent');
    assert.deepEqual(one.reasoning, { effort: 'disabled', context: 'all_turns' });
    assert.deepEqual(two.reasoning, one.reasoning);
    assert(texts(one).some(s => s.includes('Due 2030-01-02 00:00:00 UTC.')));
    assert(texts(two).some(s => s.includes('Due 2030-01-02 12:00:00 UTC. This replaces')));
    assert.equal(texts(two).filter(s => s.includes(profile.budget.instructions)).length, 1);
    const at = two.input.findIndex(x => x.type === 'timing');
    assert.deepEqual(two.input.slice(at, at + items.length), items);
    assert.equal(two.input[at + items.length].type, 'function_call_output');
    assert.match(JSON.stringify(two.input[at + items.length]), /It is 2030-01-01 12:00:00 UTC/);
    const root = new Root(profile, start);
    const params = () => ({ model: model.id, input: [], reasoning: { effort: 'persistent' } });
    root.request(params(), start);
    for (const i of [3, 2, 0, 1]) root.event({ type: 'response.output_item.done', item: items[i], output_index: i });
    root.event({ type: 'response.completed', response: { id: 'a' } });
    const before = params(); before.input.push(...root.replay({ responseId: 'a' }));
    root.request(before, start + 999);
    assert.equal(texts(before).filter(s => s.includes('current_time_reminder')).length, 1);
    root.event({ type: 'response.completed', response: { id: 'b', output: answer } });
    root.compact();
    const after = params(); after.input.push(...root.replay({ responseId: 'b' }));
    root.request(after, start + 30 * hour);
    assert.deepEqual(after.input.slice(1, 4), [items[0], items[2], items[3]]);
    assert(texts(after).some(s => s.includes('Due 2030-01-03 06:00:00 UTC.')));
    assert.equal(texts(after).filter(s => s.includes(profile.mode)).length, 1);
    // Independent Pi sessions have distinct random prompt-cache IDs.
    const ordinary = requests => {
      assert(requests[0].prompt_cache_key && requests[0].prompt_cache_key === requests[1].prompt_cache_key);
      return requests.map(({ prompt_cache_key, ...body }) => body);
    };
    assert.deepEqual(ordinary(await run('medium')), ordinary(await run('medium', false)));
    console.log('Pi RPC, first budget, clock tool, ordered continuation, expiry, compaction and ordinary wire passed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
