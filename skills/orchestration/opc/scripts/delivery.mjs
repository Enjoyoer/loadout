import { execFileSync, spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git, gitEnvironment, processIdentity, processStartTime, readTask } from './task-state.mjs';

// The test command runs as its own process group (POSIX) or tree root (Windows). Windows has no process groups here:
// taskkill /T follows parent ids down from a live root, so a descendant orphaned after its parent exited is not found
// and keeps running. Returns whether anything was left to signal.
function stopGroup(pid, signal = 'SIGKILL') {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
    else process.kill(-pid, signal);
    return true;
  } catch (error) { if (error.code !== 'ESRCH' && error.status !== 128) throw error; return false; }
}
function cleanupTests(tests) {
  if (!tests.child_pid) return 'unknown: no test command pid recorded';
  const identity = processIdentity(tests.child_pid, tests.child_start);
  if (identity === 'same' || (identity === 'gone' && process.platform !== 'win32')) {
    return stopGroup(tests.child_pid) ? 'group signalled' : 'nothing left to signal';
  }
  return identity === 'reused' ? 'cleanup incomplete: PID reused' : identity === 'unknown' ? 'incomplete: start time unreadable'
    : 'incomplete: root exited, and Windows cannot find its descendants';
}
export async function runTests(taskPath, {argv, graceMs=10000}) {
  if(!Array.isArray(argv) || !argv.length || argv.some(a=>typeof a !== 'string') || !argv[0]) throw Error('test argv required');
  const task=readTask(taskPath);
  let code,child,childStart=null,signal=null,cleanup='exited after signal',timer,abandon;
  const escalate=()=>{
    cleanup=cleanupTests({child_pid:child?.pid,child_start:childStart});
    const giveUp=()=>{child?.unref();abandon?.(null);};
    if(cleanup==='group signalled')timer=setTimeout(()=>{cleanup='cleanup incomplete: did not exit';giveUp();},graceMs);
    else giveUp();
  };
  const stop=name=>{if(signal===null)timer=setTimeout(escalate,graceMs);signal??=name;if(child?.pid)stopGroup(child.pid,name);};
  for(const name of ['SIGINT','SIGTERM'])process.on(name,stop);
  try {
    code=await new Promise((resolve,reject)=>{
      abandon=resolve;
      child=spawn(argv[0],argv.slice(1),{cwd:task.repository.working_directory,env:gitEnvironment(),stdio:'inherit',detached:true});
      child.once('error',reject); child.once('close',code=>resolve(code));
      child.once('spawn',()=>{childStart=processStartTime(child.pid);});
    });
  } finally { clearTimeout(timer); for(const name of ['SIGINT','SIGTERM'])process.off(name,stop); }
  if(signal)return {argv,status:'blocked',reason:'interrupted',signal,exit_code:code,cleanup};
  return {argv,status:code===0?'passed':'failed',exit_code:code};
}
function repositoryName(remote) {
  const name=/^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote)?.[1];
  if(!name) throw Error('GitHub origin required');
  return name;
}
function github(args) {
  const output=execFileSync('gh',args,{encoding:'utf8',env:gitEnvironment(),maxBuffer:8*1024*1024,timeout:120000});
  return args[0]==='api'?JSON.parse(output):output;
}
export function verifyDelivery(taskPath,{pr,query=github}={}) {
  const task=readTask(taskPath), blockers=[];
  const head=git(task.repository.working_directory,'rev-parse','HEAD');
  if(task.status==='cancelled')blockers.push('task cancelled');
  // Paseo, not the task record, tracks a managed Worker's lifecycle, so this is the label managed Workers always got.
  const workflow='direct-or-incomplete';
  let publication=null;
  if(task.delivery!=='local') {
    try {
      if(!Number.isSafeInteger(pr)||pr<1)throw Error('numeric PR required');
      const repo=repositoryName(task.repository.remote);
      const state=query(['api',`repos/${repo}/pulls/${pr}`]);
      if(state.draft || (!state.merged&&state.state!=='open'))throw Error('PR not open for delivery');
      publication={pr,url:state.html_url,base:state.base.sha,
        pr_head:state.head.sha,merged:state.merged,merge_commit:state.merge_commit_sha};
    } catch(error){blockers.push(error.message);}
  }
  return {status:blockers.length?'blocked':'verified',blockers,workflow,head,publication};
}
export function mergeDelivery(taskPath,{pr,query=github}={}) {
  const task=readTask(taskPath);
  if(task.delivery!=='merge'||task.status==='cancelled')throw Error('merge not authorized by task');
  if(!Number.isSafeInteger(pr)||pr<1)throw Error('numeric PR required');
  const repo=repositoryName(task.repository.remote);
  const head=git(task.repository.working_directory,'rev-parse','HEAD');
  query(['pr','merge',String(pr),'--repo',repo,'--merge','--match-head-commit',head]);
  return {pr,head,status:'merged'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command,path,...args]=process.argv.slice(2);
    let result;
    if(command==='test')result=await runTests(path,{argv:args});
    else if(command==='verify')result=verifyDelivery(path,{pr:Number(args[0])});
    else if(command==='merge')result=mergeDelivery(path,{pr:Number(args[0])});
    else throw Error('usage: delivery.mjs test <task.json> <executable> [args...] | verify <task.json> <PR> | merge <task.json> <PR>');
    console.log(JSON.stringify(result));
    if(['failed','blocked'].includes(result.status))process.exitCode=1;
  } catch(error){console.error(error.message);process.exitCode=1;}
}
