import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const SCRIPT = fileURLToPath(import.meta.url);

export function gitEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('GIT_') || [
      'GIT_ASKPASS', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT',
    ].includes(key)));
}

export const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8', env: gitEnvironment(),
}).trim();

// Signal 0 only probes existence; EPERM means the process exists under another user.
export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// A process's start time as an exact token in one fixed format, compared as text and never parsed: ps lstart under
// LC_ALL=C and TZ=UTC on POSIX, the creation time as UTC round-trip text on Windows. null when it cannot be read.
const START_FORMAT = process.platform === 'win32' ? /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/
  : /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/;
export function processStartTime(pid) {
  if (!processAlive(pid)) return null;
  try {
    const options = { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true };
    const output = process.platform === 'win32'
      ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToUniversalTime().ToString('o')`], options)
      : execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { ...options, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
    const start = output.trim().replace(/\s+/g, ' ');
    return START_FORMAT.test(start) ? start : null;
  } catch { return null; }
}

let ownStart;
export const ownStartTime = () => (ownStart === undefined ? (ownStart = processStartTime(process.pid)) : ownStart);

// Whether pid is still the process recorded with start: 'same'; 'gone' when no process has that pid; 'reused' when
// the pid names a process with a different start; 'unknown' when it is alive but either start time is missing or
// unreadable.
export function processIdentity(pid, start) {
  if (!processAlive(pid)) return 'gone';
  const now = typeof start === 'string' && START_FORMAT.test(start) ? processStartTime(pid) : null;
  return now === null ? 'unknown' : now === start ? 'same' : 'reused';
}

export const fullCommitId = id => typeof id === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id);

function validate(task) {
  if (task.schema !== 'opc_task_v2' || task.contract_version !== 2) {
    throw Error('incompatible task contract; create a fresh task');
  }
  if (!/^[0-9a-f-]{36}$/.test(task.id) || typeof task.owner !== 'string' || !task.owner.trim()) {
    throw Error('invalid task identity');
  }
  if (!task.repository || typeof task.repository !== 'object') throw Error('invalid repository record');
  if(typeof task.repository.working_directory!=='string'||!isAbsolute(task.repository.working_directory))throw Error('absolute repository path required');
  if (!['local', 'pr', 'merge'].includes(task.delivery)) throw Error('invalid task delivery target');
  if (typeof task.browser_review !== 'boolean') throw Error('browser review choice required');
  if (typeof (task.ui ?? false) !== 'boolean') throw Error('UI choice must be boolean');
  if (Object.hasOwn(task, 'payment_data') && typeof task.payment_data !== 'boolean') {
    throw Error('payment_data sensitivity flag must be boolean');
  }
  if (task.ui && task.browser_review) throw Error('UI work never uses the web reviewer (owner rule)');
  if (!['ready', 'cancelled'].includes(task.status)) throw Error('invalid task status');
  // Only the native CLI Worker (worker.mjs, removed in OPC 7.28) wrote task.worker; a leftover record is refused, never read or dropped.
  if (task.worker != null) {
    throw Error('task.worker holds a native CLI Worker record, which OPC 7.28 removed; create a fresh task');
  }
  return task;
}

// The checkout's origin URL, or null when it has no remote named origin (a local-only repository). An origin that
// exists but cannot be read still throws.
export function originUrl(cwd) {
  return git(cwd, 'remote').split('\n').includes('origin') ? git(cwd, 'remote', 'get-url', 'origin') : null;
}

export function readTask(taskPath) {
  return validate(JSON.parse(readFileSync(taskPath, 'utf8')));
}

export function createTask({ workingDirectory, runDirectory, owner, baseRef = 'HEAD', delivery = 'local', browserReview = false, ui = false, paymentData = undefined }) {
  if (browserReview !== false) throw Error('web reviewer retired; no replacement is selected');
  if (paymentData !== undefined && typeof paymentData !== 'boolean') throw Error('paymentData sensitivity flag must be boolean');
  let baseBranch = null;
  if (delivery !== 'local') {
    if (baseRef === 'HEAD') throw Error('PR/merge delivery requires an explicit base branch ref');
    const symbolic = git(workingDirectory, 'rev-parse', '--symbolic-full-name', baseRef);
    if (!/^refs\/(?:heads\/|remotes\/origin\/).+/.test(symbolic)) {
      throw Error('baseRef must identify a local or origin branch');
    }
    baseBranch = symbolic.replace(/^refs\/(?:heads\/|remotes\/origin\/)/, '');
  }
  const task = {
    schema: 'opc_task_v2', id: randomUUID(), owner, delivery, browser_review: browserReview, ui,
    ...(paymentData !== undefined ? { payment_data: paymentData } : {}),
    repository: {
      working_directory: workingDirectory,
      // null for a local-only repository (no origin remote); such a task delivers only locally.
      remote: originUrl(workingDirectory),
      branch: git(workingDirectory, 'branch', '--show-current'),
      base_sha: git(workingDirectory, 'rev-parse', `${baseRef}^{commit}`),
      base_branch: baseBranch,
      assigned_head_sha: git(workingDirectory, 'rev-parse', 'HEAD'),
    },
    contract_version: 2,
    status: 'ready',
    tests: null,
    merge: null,
    reviewer: null,
  };
  if (!task.repository.branch) throw Error('detached worktree cannot own a task');
  if (task.repository.remote === null && delivery !== 'local') throw Error('a repository without an origin remote supports only local delivery');
  const taskPath = join(runDirectory, 'task.json');
  validate(task);
  writeFileSync(taskPath, JSON.stringify(task, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return { taskPath, task };
}

// A lock file holds its writer's pid, that process's start time when it could be read (else an empty line), and a
// token unique to the acquisition. It is published whole (publish below), so a live writer's lock is never empty.
const lockLines = text => text.trim().split(/\r?\n/).map(line => line.trim());

// The lock's text and its holder: pid, start time, and whether that process is the same one (processIdentity), or
// 'no recorded pid'. null when there is no lock.
function lockHolder(lock) {
  let content;
  try { content = readFileSync(lock, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  const [pid = '', start = ''] = lockLines(content);
  return { pid, start, state: /^\d+$/.test(pid) ? processIdentity(Number(pid), start) : 'no recorded pid' };
}
const holderText = ({ pid, start, state }) =>
  `pid ${pid || 'none'}${start ? ` started ${start}` : ''} (${state === 'same' ? 'running' : state})`;

function lockToken(path) {
  try { return lockLines(readFileSync(path, 'utf8'))[2] ?? null; } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

// Creates path holding content, or fails with EEXIST when path exists, like an exclusive write; but the content is
// written to a private file first and then hard-linked to path, so path never exists empty or partly written. The link
// alone decides: a draft Windows briefly reports busy is left behind rather than failing a lock already taken.
function publish(path, content) {
  const draft = join(dirname(path), `.lock-${randomUUID()}.tmp`);
  writeFileSync(draft, content, { flag: 'wx', mode: 0o600 });
  try { linkSync(draft, path); } finally { try { unlinkSync(draft); } catch { /* inert leftover */ } }
}

function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function releaseOwn(path, token) {
  if (lockToken(path) === token) unlinkSync(path);
}

export function unlockTask(taskPath) {
  const name = basename(taskPath) === 'code-alternation.json' ? 'alternation lock' : 'task lock';
  const lock = `${taskPath}.lock`, held = lockHolder(lock);
  if (!held) return `no ${name}`;
  unlinkSync(lock);
  return `${name} removed: held by ${holderText(held)}`;
}

// Runs fn while holding path's lock (path.lock), with held() telling whether the lock still holds this writer's token.
export function withFileLock(path, fn, name = 'lock', waitMs = 2000) {
  const lock = `${path}.lock`, token = randomUUID();
  const holder = `${process.pid}\n${ownStartTime() ?? ''}\n${token}`;
  const deadline = Date.now() + waitMs;
  while (true) {
    try { publish(lock, holder); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (Date.now() >= deadline) {
      const held = lockHolder(lock);
      if (held) throw Error(`${name} busy: held by ${holderText(held)}; retry after it finishes or run node ${SCRIPT} unlock ${path} for a stale lock`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  // Release only our own lock; a lock holding another token belongs to someone else.
  try { return fn(() => lockToken(lock) === token); } finally { releaseOwn(lock, token); }
}

export function updateTask(taskPath, mutator) {
  return withFileLock(taskPath, () => writeLockedTask(taskPath, mutator), 'task lock');
}

function writeLockedTask(taskPath, mutator) {
  let temporary;
  try {
    const task = readTask(taskPath);
    const result = mutator(task);
    if (result?.then) throw Error('task mutation must be synchronous');
    validate(task);
    temporary = join(dirname(taskPath), `.task-${randomUUID()}.tmp`);
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(task, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, taskPath);
    // POSIX syncs the file and then the directory entry the rename wrote, so an update it returned survives an OS crash or power loss. Node cannot sync a directory on Windows: there an update gets
    // a flushed file and an atomic rename only.
    if (process.platform !== 'win32') syncDirectory(dirname(taskPath));
    return task;
  } finally {
    if (temporary && existsSync(temporary)) unlinkSync(temporary);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, path, ...rest] = process.argv.slice(2);
    if (command !== 'unlock' || !path || rest.length) {
      throw Error('usage: task-state.mjs unlock <task.json | code-alternation.json>');
    }
    console.log(unlockTask(path));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
