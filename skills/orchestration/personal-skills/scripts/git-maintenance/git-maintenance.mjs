#!/usr/bin/env node
// Gated weekly git maintenance for the git checkouts under one or more folders. See README.md beside this file.
//
//   node git-maintenance.mjs run --root ~/Projects [--root D:\DProjects] [--dry-run]
//        [--skip-synced] [--gate <arg> ...] [--notify <arg> ... --notify-label role=pm --notify-label project=x [--notify-host ssh://h]]
//
// --skip-synced skips a repo with a Syncthing .stfolder in it or in any folder above it, so that only one host of
// a synced pair maintains it. A maintained repo's .git is scanned for *.sync-conflict* files afterwards.
// --gate and --notify are repeated, one command word each (no quoting to get wrong in a scheduler entry).
//
// Per repo: skip it when busy (a git lock file, or the index or HEAD log changed in the last hour, in the repo or any
// of its worktrees); check it (fsck --connectivity-only, and a snapshot of every ref and worktree HEAD); run gc (which packs
// refs and writes the commit graph, keeping every reflog entry and worktree record); check it again. A failing first check skips that repo and the run goes on. A changed snapshot
// or a failing second check stops the whole run. Nothing is sent on a clean run.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BUSY_MS = 60 * 60 * 1000;
const LOCKS = ["index.lock", "HEAD.lock", "packed-refs.lock", "config.lock", "shallow.lock", "gc.pid", "commit-graph.lock"];
// Never under a cloud-sync folder: a sync client may hold or rewrite files under git's feet.
const CLOUD = /[\\/](CloudStorage|Mobile Documents|My Drive|Google Drive|OneDrive[^\\/]*|Dropbox|iCloud[^\\/]*)([\\/]|$)/i;

// Only ENOENT or ENOTDIR mean a path is absent; any other error propagates (the run fails closed).
const absent = (e) => { if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return true; throw e; };
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch (e) { absent(e); return null; } };
const parseOrNull = (s) => { try { return JSON.parse(s); } catch (e) { if (e instanceof SyntaxError) return null; throw e; } };

const expand = (p) => (p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(2)) : p);

function parseArgs(argv) {
  const a = { cmd: argv[0], roots: [], labels: [], gate: [], notify: [], dryRun: false, skipSynced: false };
  for (let i = 1; i < argv.length; i++) {
    const k = argv[i], v = () => { if (i + 1 >= argv.length) throw Error(`${k} needs a value`); return argv[++i]; };
    if (k === "--root") a.roots.push(expand(v()));
    else if (k === "--gate") a.gate.push(v());
    else if (k === "--notify") a.notify.push(v());
    else if (k === "--notify-label") a.labels.push(v());
    else if (k === "--notify-host") a.notifyHost = v();
    else if (k === "--dry-run") a.dryRun = true;
    else if (k === "--skip-synced") a.skipSynced = true;
    else throw Error(`unknown option ${k}`);
  }
  if (a.notify.length && !a.labels.length) throw Error("--notify needs at least one --notify-label");
  return a;
}

function run(argv, opts = {}) {
  const r = spawnSync(argv[0], argv.slice(1).map(expand), { encoding: "utf8", windowsHide: true, timeout: (opts.timeout || 1800) * 1000, cwd: opts.cwd || os.homedir() });
  return { ok: !r.error && r.status === 0, status: r.status, out: r.stdout || "", err: (r.stderr || r.error?.message || "").trim() };
}

// gc keeps every reflog entry and every worktree record, so commits reachable only from a reflog or from a removed
// worktree are never pruned; it still packs refs and writes the commit graph (gc.packRefs, gc.writeCommitGraph).
const GC_KEEP = ["-c", "gc.reflogExpire=never", "-c", "gc.reflogExpireUnreachable=never", "-c", "gc.worktreePruneExpire=never"];
const git = (repo, args, timeout) => run(["git", "-C", repo, "-c", "gc.autoDetach=false", ...GC_KEEP, ...args], { timeout });

// Checkouts directly under each root, or one level deeper (depth 2); a checkout's own subfolders are not searched.
// Only a real .git folder counts: linked worktrees and submodules (a .git file) belong to another repo.
// Hidden folders (for example a sync tool's .stversions archive) are not searched.
function discover(roots) {
  const repos = [], skipped = [];
  const isRepo = (d) => Boolean(lstatOrNull(path.join(d, ".git"))?.isDirectory());
  const dirs = (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith(".")).map((e) => path.join(d, e.name));
  for (const root of roots) {
    let real;
    try { real = fs.realpathSync(root); } catch (e) { absent(e); skipped.push(`${root}: missing`); continue; }
    if (CLOUD.test(real)) { skipped.push(`${root}: cloud-sync folder`); continue; }
    for (const d1 of dirs(real)) {
      if (CLOUD.test(d1)) continue;
      if (isRepo(d1)) { repos.push(d1); continue; }
      for (const d2 of dirs(d1)) if (!CLOUD.test(d2) && isRepo(d2)) repos.push(d2);
    }
  }
  return { repos: repos.sort(), skipped };
}

function gitDirs(repo) {
  const main = path.join(repo, ".git");
  const out = [main];
  const wt = path.join(main, "worktrees");
  if (lstatOrNull(wt)?.isDirectory()) for (const e of fs.readdirSync(wt)) out.push(path.join(wt, e));
  return out;
}

function busy(repo, now) {
  for (const d of gitDirs(repo)) {
    for (const l of LOCKS) if (lstatOrNull(path.join(d, l))) return `${path.relative(repo, path.join(d, l))} exists`;
    for (const f of ["index", path.join("logs", "HEAD")]) {
      const st = lstatOrNull(path.join(d, f));
      if (st && now - st.mtimeMs < BUSY_MS) return `${path.relative(repo, path.join(d, f))} changed in the last hour`;
    }
  }
  return null;
}

// Every ref with its object, and every worktree's HEAD: maintenance must leave all of them as they were.
function check(repo) {
  const fsck = git(repo, ["fsck", "--connectivity-only", "--no-progress"]);
  if (!fsck.ok) return { ok: false, why: `fsck exit ${fsck.status}: ${(fsck.err || fsck.out).split("\n")[0].slice(0, 160)}` };
  const refs = git(repo, ["for-each-ref", "--format=%(objectname) %(refname)"], 300);
  const wts = git(repo, ["worktree", "list", "--porcelain"], 300);
  if (!refs.ok || !wts.ok) return { ok: false, why: `cannot list refs: ${(refs.err || wts.err).slice(0, 160)}` };
  return { ok: true, snap: refs.out + "\n--\n" + wts.out };
}

function maintain(repo) {
  const r = git(repo, ["gc", "--quiet"]);
  return r.ok ? null : `git gc exit ${r.status}: ${r.err.split("\n")[0].slice(0, 160)}`;
}

// Size of a .git folder, and any Syncthing conflict copies in it.
const scanGit = (d) => {
  let n = 0;
  const conflicts = [];
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const f = path.join(p, e.name);
      if (e.name.includes(".sync-conflict")) conflicts.push(path.relative(d, f));
      if (e.isDirectory()) walk(f); else if (e.isFile()) n += fs.statSync(f).size;
    }
  };
  walk(d);
  return { kb: Math.round(n / 1024), conflicts };
};

// The nearest Syncthing folder (a .stfolder marker) that syncs this repo: the repo itself, or a folder above it whose
// .stignore does not exclude the repo's top folder there with a "/<name>" line.
function syncedBy(repo) {
  for (let d = repo; ; d = path.dirname(d)) {
    if (lstatOrNull(path.join(d, ".stfolder"))) {
      if (d === repo) return d;
      const top = path.relative(d, repo).split(path.sep)[0];
      let ignore = "";
      try { ignore = fs.readFileSync(path.join(d, ".stignore"), "utf8"); } catch (e) { absent(e); }
      if (!ignore.split(/\r?\n/).some((l) => l.trim() === `/${top}`)) return d;
    }
    if (path.dirname(d) === d) return null;
  }
}

function stateDir() {
  const d = path.join(os.homedir(), ".local", "state", "loadout", "git-maintenance");
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

// One line to the owning PM, resolved by labels at send time; exactly one match or nothing is sent.
function sendLine(a, line) {
  if (!a.notify.length) return false;
  const host = a.notifyHost ? ["--host", a.notifyHost] : [];
  // role=pm also finds a main PM (role=mpm).
  const sets = a.labels.includes("role=pm") ? [a.labels, a.labels.map((l) => (l === "role=pm" ? "role=mpm" : l))] : [a.labels];
  const agents = [];
  for (const labels of sets) {
    const ls = run([...a.notify, "ls", ...labels.flatMap((l) => ["--label", l]), "--json", ...host], { timeout: 60 });
    const found = parseOrNull(ls.out);
    if (!ls.ok || !Array.isArray(found)) return false;
    agents.push(...found);
  }
  if (agents.length !== 1 || typeof agents[0].id !== "string") return false;
  return run([...a.notify, "send", "--no-wait", ...host, agents[0].id, line], { timeout: 60 }).ok;
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.cmd !== "run" || !a.roots.length) {
    console.error("usage: git-maintenance.mjs run --root <dir> [--root <dir>] [--dry-run] [--skip-synced] [--gate <word> ...] [--notify <word> ... --notify-label k=v ...] [--notify-host ssh://h]");
    return 2;
  }
  const report = { host: os.hostname(), started: new Date().toISOString(), dryRun: a.dryRun, done: [], skipped: [], stopped: null };
  const finish = (code) => {
    report.ended = new Date().toISOString();
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, "last.json"), JSON.stringify(report, null, 1) + "\n", { mode: 0o600 });
    fs.appendFileSync(path.join(dir, "runs.jsonl"), JSON.stringify(report) + "\n", { mode: 0o600 });
    console.log(JSON.stringify(report, null, 1));
    // Only what needs a person: a stop, a repo that failed its first check, a missing root, a broken gate, sync-conflict copies.
    const problems = [...(report.stopped ? [`STOPPED at ${report.stopped}`] : []), ...report.skipped.filter((s) => /: (first check failed|missing|gate failed)/.test(s)),
      ...report.done.filter((r) => r.syncConflicts?.length).map((r) => `${r.repo}: ${r.syncConflicts.length} sync-conflict files in .git`)];
    if (problems.length && !a.dryRun) {
      const line = `git maintenance on ${report.host}: ${report.done.length} repos done; ${problems.join("; ")}. Details: ${path.join(dir, "last.json")}`;
      report.notified = sendLine(a, line.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 600));
    }
    return code;
  };
  // An unexpected error stops the run fail-closed, and is still written and sent like any other stop.
  try { return work(a, report, finish); } catch (e) { report.stopped = `error: ${e.message}`; return finish(2); }
}

function work(a, report, finish) {
  if (a.gate.length) {
    const g = run(a.gate, { timeout: 120 });
    const reading = g.ok ? parseOrNull(g.out.trim().split("\n").pop()) : null;
    // A gate that ran and said "ok": false is a normal closed gate; one that failed or printed no JSON is broken,
    // which would silently stop all maintenance on this host, so it is reported.
    if (!reading || typeof reading.ok !== "boolean") { report.skipped.push(`all: gate failed (exit ${g.status}: ${(g.err || g.out).trim().slice(0, 160)})`); return finish(0); }
    if (!reading.ok) { report.skipped.push(`all: gate closed (${g.out.trim().slice(0, 160)})`); return finish(0); }
  }
  const { repos, skipped } = discover(a.roots);
  report.skipped.push(...skipped);
  for (const repo of repos) {
    const synced = a.skipSynced && syncedBy(repo);
    if (synced) { report.skipped.push(`${repo}: synced folder (.stfolder in ${synced}), maintained on another host`); continue; }
    const why = busy(repo, Date.now());
    if (why) { report.skipped.push(`${repo}: busy, ${why}`); continue; }
    const before = check(repo);
    if (!before.ok) { report.skipped.push(`${repo}: first check failed, ${before.why}`); continue; }
    if (a.dryRun) { report.done.push({ repo, dryRun: true }); continue; }
    const kb = scanGit(path.join(repo, ".git")).kb;
    const failed = maintain(repo);
    const after = check(repo);
    const changed = after.ok && after.snap !== before.snap;
    if (failed || !after.ok || changed) {
      report.stopped = `${repo}: ${failed || (!after.ok ? `second check failed, ${after.why}` : "refs or worktree HEADs changed during maintenance")}`;
      return finish(1);
    }
    const end = scanGit(path.join(repo, ".git"));
    report.done.push({ repo, gitKbBefore: kb, gitKbAfter: end.kb, syncConflicts: end.conflicts });
  }
  return finish(0);
}

try { process.exitCode = main(); } catch (e) { console.error(`git-maintenance: ${e.message}`); process.exitCode = 2; }
