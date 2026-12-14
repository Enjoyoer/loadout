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
  syncBuiltinESMExports();
  const scenario = process.env.FIXTURE;
  let n = 0, main = 0;
  Date.now = () => start + (scenario === 'recover' ? n * 60000 : scenario === 'steer' ? 0 : n * 12 * hour);
  const fetch = async (url, init) => {
    assert.equal(String(url), 'https://fixture.invalid/v1/responses');
    const params = JSON.parse(init.body);
    n++;
    process.send(params);
    let output = n === 1 ? items : answer;
    if (scenario === 'steer' && n === 1) {
      // Hold generation until Pi has accepted the new input, before sleep even exists.
      await once(process, 'message');
      output = [{ ...items[1], name: 'sleep', arguments: '{"duration_ms":43200000}' }];
    }
    if (scenario === 'recover' && params.reasoning.effort === 'disabled') {
      main++;
      if ([2, 4, 6].includes(main)) {
        const status = main === 2 ? 429 : 400;
        const message = status === 429 ? 'rate limit' : 'context window exceeded';
        return Response.json({ error: { message } }, { status, headers: { 'retry-after-ms': '1' } });
      }
      if (main < 7) output = [{ type: 'reasoning', id: 'rs_' + main, summary: [], encrypted_content: 'rs' + main },
        { type: 'timing', value: main }, { ...items[1], id: 'fc_' + main, call_id: 'call_' + main },
        { type: 'opaque', value: main }];
    }
    // Done events are authoritative, not the terminal snapshot.
    const response = { id: 'response_' + n, status: 'completed', output: output.map(x => x.type === 'timing' ? { ...x, value: -1 } : x) };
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
  mkdirSync(join(dir, 'native'));
  const workspace = join(dir, 'work');
  mkdirSync(workspace);
  for (const name of ['launch.mjs', 'persistent.mjs'])
    copyFileSync(new URL('../skills/orchestration/personal-skills/scripts/pi/' + name, import.meta.url), join(dir, name));
  mkdirSync(join(dir, 'agent'));
  writeFileSync(join(dir, 'service-guard.mjs'), '');
  writeFileSync(join(dir, 'pi-app'), 'app-1.10.0');
  symlinkSync(resolve(dirname(cli), '../../../../..'), join(dir, 'app-1.10.0'), 'junction');
  json('runtime.json', { paseoMcp: { url: 'https://fixture.invalid' } });
  json('agent/settings.json', { codemode: { mode: 'on' }, defaultTools: ['+codemode'], extensions: [join(dir, 'fleet-routing.mjs')] });
  json('native/models_cache.json', {
    models: [{ slug: model.id,
      model_messages: { persistent_instructions: profile.mode, persistent_turn_budget: profile.budget } }] });
  json('models.json', { providers: { fleet: { api: model.api, baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', models: [model, { ...model, id: 'other', name: 'Other' }] } } });
  json('settings.json', { defaultProvider: 'fleet', defaultModel: model.id, defaultThinkingLevel: 'medium', enableInstallTelemetry: false, cacheWarming: 'off',
    compaction: { enabled: true, keepRecentTokens: 1 }, retry: { enabled: true, baseDelayMs: 1, maxRetries: 1 } });
  async function run(effort, launch = true, scenario = 'standard') {
    const wire = [], patched = effort === 'persistent';
    const args = ['--mode', 'rpc', '--no-session', '--no-skills', '--model', 'fleet/' + model.id, '--thinking', effort];
    const preload = ['--import', pathToFileURL(fixture).href];
    const selected = spawnSync(process.execPath, [...preload, join(dir, 'launch.mjs'), ...args],
      { cwd: dir, encoding: 'utf8', env: { HOME: dir, PATH: process.env.PATH } });
    assert.equal(selected.status, 0, selected.stderr);
    const argv = JSON.parse(selected.stdout);
    assert.equal(argv.includes('--import'), patched);
    const child = spawn(process.execPath, [...preload, ...(launch ? argv : [cli, ...args])],
      { cwd: workspace, stdio: ['pipe', 'pipe', 'inherit', 'ipc'], env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, CODEX_HOME: join(dir, 'native'),
        FIXTURE: scenario, NODE_DISABLE_COMPILE_CACHE: '1', PI_SKIP_VERSION_CHECK: '1' } });
    child.on('message', params => {
      wire.push(params);
      if (scenario === 'steer' && wire.length === 1) send({ id: 'wake', type: 'steer', message: 'continue' });
    });
    const send = command => child.stdin.write(JSON.stringify(command) + '\n');
    const timer = setTimeout(() => child.kill(), 12000);
    let done = false, compacted = 0, tools = 0;
    try {
      send({ id: 'list', type: 'get_available_models' });
      for await (const line of createInterface({ input: child.stdout })) {
        const ev = JSON.parse(line);
        assert(!line.includes(profile.mode) && !line.includes(profile.budget.instructions));
        if (ev.id === 'switch') {
          assert.equal(ev.success, false);
          send({ id: 'state', type: 'get_state' });
          continue;
        }
        if (ev.type === 'response') assert(ev.success, ev.error);
        if (ev.id === 'wake') child.send('accepted');
        if (ev.type === 'tool_execution_start') tools++;
        if (ev.type === 'compaction_end') {
          assert(ev.result && ev.willRetry, ev.errorMessage);
          compacted++;
        }
        if (ev.id === 'list') {
          const entries = ev.data.models.filter(m => m.provider === 'fleet' && m.id === model.id);
          assert.equal(entries.length, 1);
          if (patched) assert.equal(entries[0].persistentRuntime, 'pi-1.10.0-v1');
          if (patched) send({ id: 'switch', type: 'set_model', provider: 'fleet', modelId: 'other' });
          else send({ id: 'state', type: 'get_state' });
        } else if (ev.id === 'state') {
          assert.equal(ev.data.model.id, model.id);
          assert.equal(ev.data.thinkingLevel, effort);
          if (patched) assert.equal(ev.data.model.persistentRuntime, 'pi-1.10.0-v1');
          send({ id: 'prompt', type: 'prompt', message: 'fixture' });
        } else if (ev.type === 'agent_end') {
          done = ev.messages.at(-1).stopReason === 'stop';
          if (!done && scenario !== 'recover') assert.fail(ev.messages.at(-1).errorMessage);
        } else if (ev.type === 'agent_settled') {
          break;
        }
      }
      assert(done, JSON.stringify({ compacted, tools, requests: wire.map(p => p.reasoning.effort) }));
      if (scenario === 'recover') { assert.equal(compacted, 2); assert.equal(tools, 3); }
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
    assert.equal(one.parallel_tool_calls, false);
    const user = one.input.findLastIndex(i => i.role === 'user');
    assert(one.input[user - 2].content[0].text.includes(profile.mode));
    assert(one.input[user - 1].content[0].text.includes(profile.budget.instructions));
    assert(one.input[user + 1].content[0].text.includes('current_time_reminder'));
    assert.equal(one.input[user + 2].type, 'configuration_update');
    const [, steering] = await run('persistent', true, 'steer');
    assert.match(JSON.stringify(steering.input), /Sleep interrupted by new input/);
    assert.equal(texts(steering).filter(s => s.includes('current_time_reminder')).length, 1);
    const recovered = await run('persistent', true, 'recover');
    const calls = recovered.filter(p => p.reasoning.effort === 'disabled');
    assert.equal(calls.length, 7);
    assert(recovered.filter(p => p.reasoning.effort === 'medium').length >= 2);
    for (const [i, retained] of [[4, 3], [6, 5]]) {
      const request = calls[i];
      const wire = request.input.filter(x => ['reasoning', 'timing', 'function_call', 'opaque', 'function_call_output'].includes(x.type));
      assert.deepEqual(wire.map(x => x.type), ['reasoning', 'timing', 'function_call', 'opaque', 'function_call_output']);
      assert.equal(wire[0].id, 'rs_' + retained);
      assert.equal(wire[1].value, retained);
      assert.equal(wire[3].value, retained);
      assert.equal(wire[4].call_id, 'call_' + retained);
      assert.equal(texts(request).filter(s => s.includes(profile.mode)).length, 1);
      assert(texts(request).some(s => s.includes('Due 2030-01-02 00:00:00 UTC.')));
    }
    // Independent Pi sessions have distinct random prompt-cache IDs.
    const ordinary = requests => {
      assert(requests[0].prompt_cache_key && requests[0].prompt_cache_key === requests[1].prompt_cache_key);
      return requests.map(({ prompt_cache_key, ...body }) => body);
    };
    assert.deepEqual(ordinary(await run('medium')), ordinary(await run('medium', false)));
    console.log('Pi RPC, order, renewal, pending steer, retry, two overflow summaries, bounded replay, model refusal and Medium passed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
