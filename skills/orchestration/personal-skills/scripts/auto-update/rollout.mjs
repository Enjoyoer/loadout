// One writable store per host. Only a receipt for this exact release opens the next gate.
import { execFileSync, spawn } from 'node:child_process';
import { rmSync, statSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === 'gate') {
  turns(process.argv[3], process.argv[4]);
  process.exit(0);
}
const [action, tool, version, next] = process.argv.slice(2);
const valid = v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);
if (!['paseo','pi','codex','claude'].includes(tool) || !valid(version)) throw Error('Invalid rollout target');
const windows = process.platform === 'win32';
const dir = join(homedir(), '.local', 'state', 'loadout', 'rollout', tool);
const present = file => statSync(file, {throwIfNoEntry: false});
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const config = join(dir, '..', 'order.json');
const enabled = present(config);
if (!enabled && action !== 'read') {
  if (action === 'decide' || action === 'plan') console.log('ungated');
  process.exit(0);
}
if (action !== 'plan' && action !== 'read') mkdirSync(dir, {recursive:true});
const receipt = join(dir, 'healthy.json');
const marker = v => join(dir, `bad-${v}`);
const healthy = present(receipt) ? read(receipt) : {};
const bad = (present(dir) ? readdirSync(dir) : []).filter(f => f.startsWith('bad-')).map(f => f.slice(4));
if (action === 'read') {
  const local = join(homedir(), '.local');
  const apps = windows ? join(process.env.LOCALAPPDATA, 'loadout') : join(local, 'share');
  const installed = tool === 'pi' ? !!present(apps) && readdirSync(apps).some(f => (windows ? /^pi-\d/ : /^loadout-pi-\d/).test(f))
    : tool === 'claude' ? !!present(join(local, 'bin', windows ? 'claude.exe' : tool))
    : windows ? !!present(join(process.env.APPDATA, 'npm', tool + '.cmd'))
    : [join(local, 'bin'), join(local, 'node-stable/bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin'].some(p => present(join(p, tool)));
  console.log(JSON.stringify({installed, version: enabled && !bad.includes(healthy.version) ? healthy.version ?? null : null, bad: enabled ? bad : []}));
  process.exit(0);
}
function kick() {
  const script = fileURLToPath(new URL(windows ? './update.ps1' : './update.sh', import.meta.url));
  const cmd = windows ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['bash'];
  execFileSync(cmd[0], [...cmd.slice(1), script, 'run', tool, 'rollback-only'], {stdio:'inherit'});
}
if (action === 'receive') {
  writeFileSync(marker(version), '');
  if (healthy.version === version) kick();
  process.exit(0);
}
const rollout = read(config);
const me = process.env.UPDATE_HOST_ALIAS || hostname().toLowerCase();
if (!Array.isArray(rollout) || !rollout.length || new Set(rollout.map(h => h.ssh)).size !== rollout.length ||
    rollout.some(h => !/^[a-zA-Z0-9][\w.-]*$/.test(h.ssh) || !/^[\w./-]+$/.test(h.node || 'node') ||
      !Number.isSafeInteger(h.seconds) || h.seconds < 1)) {
  throw Error('Missing or invalid rollout order or startup budget');
}
const index = rollout.findIndex(h => (h.hostname || h.ssh).toLowerCase() === me || h.ssh === me);
if (index < 0) throw Error('Set UPDATE_HOST_ALIAS to an alias in the rollout order');
const peers = rollout.filter((_, i) => i !== index);
function remote(host, op, retry = true) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', ['-oBatchMode=yes', '-oConnectTimeout=5', '-oServerAliveInterval=5', '-oServerAliveCountMax=2',
      host.ssh, host.node || 'node', '.claude/skills/personal-skills/scripts/auto-update/rollout.mjs', op, tool, version],
      {timeout: op === 'read' ? 15000 : 900000, stdio:['ignore','pipe','pipe']});
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('error', reject);
    child.on('close', code => {
      if (code === 255 && /^ssh: (?:could not resolve hostname |connect to host \S+ port \d+: (?:(?:operation|connection) timed out|no route to host|connection refused|network is unreachable|host is down)\s*$)/i.test(err)) {
        resolve(retry ? remote(host, op, false) : null);
      } else if (code !== 0) reject(Error(`Cannot ${op} ${tool} state on ${host.ssh}: ${err.slice(-200)}`));
      else resolve(out);
    });
  });
}
function rollback() {
  if (healthy.version !== version || !valid(healthy.previous) || healthy.previous === version) return 'blocked';
  return `back ${healthy.previous}`;
}
async function decide() {
  if (bad.includes(version) && rollback() !== 'blocked') return rollback();
  if (next === 'rollback-only') return 'current';
  const results = await Promise.allSettled(peers.map(async host => {
    const response = await remote(host, 'read');
    if (response === null) return null;
    const state = JSON.parse(response);
    if ((state.version !== null && !valid(state.version)) || !Array.isArray(state.bad) || !state.bad.every(valid)) throw Error('Invalid peer markers');
    if (action !== 'plan') for (const v of state.bad) writeFileSync(marker(v), '');
    return state;
  }));
  const states = results.map((r, i) => {
    if (r.status === 'rejected' && i < index) throw r.reason;
    return r.value;
  });
  const withdrawn = v => present(marker(v)) || states.some(s => s?.bad.includes(v));
  if (withdrawn(version) && rollback() !== 'blocked') return rollback();
  if (!valid(next) || withdrawn(next)) return 'blocked';
  if (next === version && healthy.version === next) return 'current';
  const prior = states.slice(0, index).filter(s => s && s.installed !== false).at(-1);
  const waiting = join(dir, 'waiting');
  if (prior && prior.version !== next) {
    if (action === 'plan') return 'wait';
    if (!present(waiting) || readFileSync(waiting, 'utf8') !== next) writeFileSync(waiting, next);
    return Date.now() - present(waiting).mtimeMs >= 86400000 ? 'overdue' : 'wait';
  }
  if (action !== 'plan') rmSync(waiting, {force:true});
  return `apply ${rollout[index].seconds}`;
}
if (action === 'decide' || action === 'plan') console.log(await decide());
else if (action === 'restored' && healthy.version === version) rmSync(receipt);
else if (action === 'pass' && valid(next)) {
  writeFileSync(receipt + '.new', JSON.stringify({version, previous:next, passed:new Date().toISOString()}));
  renameSync(receipt + '.new', receipt);
  if (present(marker(version))) throw Error('Release withdrawn during gates');
} else if (action === 'fail' || action === 'break') {
  writeFileSync(marker(version), '');
  const results = await Promise.allSettled(peers.map(host => remote(host, 'receive')).concat(
    action === 'break' ? [Promise.resolve().then(kick)] : []));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
} else throw Error('Unknown rollout action');

// The Unix turn probe, shared with Windows. Use the candidate CLI, not the old shim.
function turns(cli, cwd) {
  delete process.env.PASEO_AGENT_ID;
  delete process.env.PASEO_WORKSPACE_ID;
  function paseo(...args) {
    return JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], {
      cwd, timeout: args[0] === 'run' ? 75000 : 15000, killSignal: 'SIGKILL', encoding: 'utf8',
    }));
  }
  const probes = [];
  const messages = id => paseo('logs', id, '--filter', 'text').items;
  function turn(model, role, title, prompt, parent) {
    const probe = {tag: randomUUID()};
    probes.push(probe);
    const result = paseo('run', '--provider', `pi/fleet/${model}`, '--cwd', cwd, '--label', `probe=${probe.tag}`,
      '--label', `role=${role}`, ...(parent ? ['--label', `paseo.parent-agent-id=${parent}`] : []),
      '--title', title, '--wait-timeout', '60s', prompt);
    probe.id = result.agentId;
    if (!probe.id || result.status !== 'completed' ||
        messages(probe.id).filter(m => m.type === 'assistant_message').at(-1)?.text.trim() !== 'OK') {
      throw Error(`Pi turn failed: ${model}`);
    }
    return probe.id;
  }
  try {
    const pm = turn('gpt-6.3-astra', 'pm', 'PPM: Update probe',
      'Reply exactly OK now. On receiving a worker report, echo only its finished-UUID token. Do not use tools.');
    const token = `finished-${randomUUID()}`;
    turn('claude-sonnet-5-5', 'worker', 'Worker: Report update probe',
      `Health check. Run exactly: paseo send --behavior steer ${pm} ${token}\nOn success reply with exactly OK.`, pm);
    if (!messages(pm).some(m => m.type === 'assistant_message' && m.text.trim() === token)) {
      throw Error('Worker finish report did not reach probe PM');
    }
  } finally {
    const errors = [];
    for (const {tag, id} of probes.reverse()) {
      try {
        const target = id || paseo('ls', '-ag', '--label', `probe=${tag}`).find(a => a.labels?.probe === tag)?.id;
        if (target && (!/^[0-9a-f-]{36}$/.test(target) || paseo('agent', 'delete', target).deletedCount !== 1)) {
          throw Error(`Probe cleanup failed: ${tag}`);
        }
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Probe cleanup failed');
  }
}
