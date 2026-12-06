#!/usr/bin/env node
// check-route-bench.mjs [--base <git ref>]: every route-table row that selects an output has one route-bench.mjs entry
// with a known role and a relative .md evidence path. With --base, a row whose provider, model/label or effort changed
// since the base must also have changed its evidence, or carry bench: 'none (<reason>)'.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const TABLE = 'route-table.mjs', BENCH = 'route-bench.mjs';

// Rows that select an output (null included): refuse-only rows and retired rows need no entry.
const selecting = table => [...table.ROUTE_ROWS.filter(row => Object.hasOwn(row, 'output')), ...table.ROLE_ROWS, ...table.PROJECT_PM_ROWS];
// Everything a row routes to: any change here needs new evidence or bench: 'none (...)'.
const routeKey = row => JSON.stringify([row.provider ?? null, row.output ?? null, row.fallbackChain ?? null, row.next ?? null]);
// A row's place in the table apart from its id, so a renamed row is still compared with its base row.
const slot = row => row.order != null && !row.role ? `order ${row.order}` : row.role ? `role ${row.role}` : `project ${row.class} ${row.project}`;

function entryProblem(entry, roles) {
  if (entry == null || typeof entry !== 'object') return 'no entry';
  if (Object.hasOwn(entry, 'bench')) {
    return Object.keys(entry).length === 1 && /^none \(.+\)$/.test(entry.bench) ? null : "bench must be 'none (<reason>)' alone";
  }
  const names = Array.isArray(entry.role) ? entry.role : [entry.role];
  if (!names.length || names.some(name => !roles.includes(name))) return `unknown role ${JSON.stringify(entry.role)}`;
  const ev = entry.evidence;
  if (typeof ev !== 'string' || !ev.endsWith('.md') || ev.startsWith('/') || /^[A-Za-z]:/.test(ev) || ev.split(/[\\/]/).includes('..')) {
    return `evidence must be a relative .md path without '..', got ${JSON.stringify(ev)}`;
  }
  return null;
}

async function loadBase(ref) {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: here, encoding: 'utf8' }).trim();
  const rel = relative(top, here).split('\\').join('/');
  // Like check_io.py: origin/main stands in for an empty, all-zero or unfetched base.
  const known = candidate =>
    spawnSync('git', ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], { cwd: top, stdio: 'ignore' }).status === 0;
  if (!ref || /^0+$/.test(ref) || !known(ref)) {
    console.log(`route-bench: base ${ref || '(empty)'} unknown; using origin/main`);
    ref = 'origin/main';
  }
  // Only a path missing at the base reads as absent; any other git failure stops the check.
  const show = name => {
    const r = spawnSync('git', ['show', `${ref}:${rel}/${name}`], { cwd: top, encoding: 'utf8' });
    if (r.status === 0) return r.stdout;
    if (/does not exist in|exists on disk, but not in/.test(r.stderr ?? '')) return null;
    throw Error(`route-bench: git show ${ref}:${rel}/${name} failed: ${(r.stderr || r.error?.message || '').trim()}`);
  };
  const dir = mkdtempSync(join(tmpdir(), 'route-bench-'));
  try {
    const files = { table: show(TABLE), bench: show(BENCH) };
    if (files.table == null) throw Error(`route-bench: ${TABLE} not found at ${ref}`);
    writeFileSync(join(dir, TABLE), files.table);
    const table = await import(pathToFileURL(join(dir, TABLE)).href);
    if (files.bench == null) return { ref, table, bench: null };
    writeFileSync(join(dir, BENCH), files.bench);
    return { ref, table, bench: (await import(pathToFileURL(join(dir, BENCH)).href)).ROUTE_BENCH };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function main(argv) {
  if (!(argv.length === 0 || (argv.length === 2 && argv[0] === '--base'))) throw Error('usage: check-route-bench.mjs [--base <git ref>]');
  const table = await import(pathToFileURL(resolve(here, TABLE)).href);
  const { ROUTE_BENCH, BENCH_ROLES } = await import(pathToFileURL(resolve(here, BENCH)).href);
  const rows = selecting(table), ids = new Set(rows.map(row => row.id)), problems = [];
  for (const row of rows) {
    const problem = entryProblem(ROUTE_BENCH[row.id], BENCH_ROLES);
    if (problem) problems.push(`${row.id}: ${problem}`);
  }
  for (const id of Object.keys(ROUTE_BENCH)) if (!ids.has(id)) problems.push(`${id}: entry names no route-table row that selects an output`);
  if (argv[0] === '--base') {
    const base = await loadBase(argv[1]);
    if (!base.bench) console.log(`route-bench: ${BENCH} absent at ${base.ref}; route-change check skipped`);
    else {
      const baseRows = selecting(base.table);
      const byId = new Map(baseRows.map(row => [row.id, row])), bySlot = new Map(baseRows.map(row => [slot(row), row]));
      for (const row of rows) {
        const old = byId.get(row.id) ?? bySlot.get(slot(row)), entry = ROUTE_BENCH[row.id];
        if (!old || routeKey(old) === routeKey(row) || !entry || Object.hasOwn(entry, 'bench')) continue;
        if (base.bench[old.id]?.evidence !== entry.evidence) continue;
        problems.push(`${row.id}: route changed ${routeKey(old)} -> ${routeKey(row)}; change its bench evidence or set bench: 'none (<reason>)'`);
      }
    }
  }
  if (problems.length) {
    for (const line of problems) console.log(`route-bench: ${line}`);
    return 1;
  }
  console.log(`route-bench: ok (${rows.length} rows)`);
  return 0;
}

try { process.exitCode = await main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
