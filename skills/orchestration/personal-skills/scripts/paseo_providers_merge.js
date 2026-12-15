// Merge pinned Paseo provider fields into this host's Paseo config.
// Shipped gzip+base64 by paseo_providers.py; argv[2] is the gzip+base64 JSON payload:
// {host, providers, disabled, env, required_env, launch, stamp, dry_run, config_path, paseo_home}.
// It ships without whole-line comments and indentation (merge_program), so it holds no multiline string.
const fs = require("fs"), os = require("os"), path = require("path"), zlib = require("zlib"), crypto = require("crypto");
const p = JSON.parse(zlib.gunzipSync(Buffer.from(process.argv[2], "base64")).toString());
// wrote: this run changed, or may have changed, the host (its config or its Pi runtime), so a reload is owed.
const disabled = p.disabled || [];
const retire = p.retireProviders === undefined ? {} : p.retireProviders;
const sortedJson = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value;
const digestOf = value => crypto.createHash('sha256').update(JSON.stringify(value, sortedJson)).digest('hex');
const native = p.providers.antigravity?.models === null;
const modelOverride = row => Object.keys(row).some(k => /model/i.test(k));
// result.disabled: only the listed ids this run turns off (enabled or missing before); a row already off is not news.
const result = { host: p.host, changed: false, wrote: false, backup: null, preserved: [], disabled: [], verified: false, prune_errors: [], error: null };
function done(code) {
  process.stdout.write("\n@@LOADOUT-RESULT " + JSON.stringify(result) + " @@END\n");
  process.exit(code);
}
// A disabled provider reads back as enabled:false with no models key, so its picker shows nothing.
function labelsMatch(providers) {
  if (native && (providers.antigravity?.enabled !== true || modelOverride(providers.antigravity))) return false;
  if (Object.keys(retire).some(k => Object.hasOwn(providers, k))) return false;
  if (!disabled.every(k => providers[k] && providers[k].enabled === false && !('models' in providers[k]))) return false;
  return Object.keys(p.providers).every(k => {
    const want = p.providers[k].models, got = (providers[k] || {}).models || [];
    return !want || want.length === got.length && want.every((m, i) => got[i].id === m.id && got[i].label === m.label);
  });
}
try {
  // paseo_providers.py refuses these first; the merge never trusts its payload alone.
  for (const [id, row] of Object.entries(p.providers)) {
    if (row.models === null && (id !== 'antigravity' || row.enabled !== true)) throw Error('invalid native catalog request');
  }
  if ('retireAntigravityModels' in p && (!native || typeof p.retireAntigravityModels !== 'string' || !/^[a-f0-9]{64}$/.test(p.retireAntigravityModels)))
    throw Error('invalid retireAntigravityModels');
  if (!retire || typeof retire !== 'object' || Array.isArray(retire)) throw Error('invalid retireProviders');
  for (const [k, digest] of Object.entries(retire)) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(k) || ['pi','claude','codex','copilot','opencode','omp','antigravity','cursor','acp'].includes(k) ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || disabled.includes(k) ||
        [p.providers, p.env, p.required_env, p.launch].some(map => map && k in map)) throw Error('invalid retirement for ' + k);
  }
  for (const k of disabled) {
    if (['pi', 'claude', 'codex'].includes(k)) throw Error('refusing to disable protected provider ' + k);
    if (k in p.providers) throw Error('provider ' + k + ' is both pinned and disabled');
  }
  // The host's paseo_home from hosts.json, ~ expanded here, or the default home; never an inherited PASEO_HOME.
  const home = p.paseo_home ? p.paseo_home.replace(/^~(?=[/\\]|$)/, os.homedir()) : path.join(os.homedir(), ".paseo");
  const cfgPath = p.config_path || path.join(home, "config.json");
  // Mirror remote_common's home/root ancestor and regular-file checks.
  const check = (target = cfgPath) => {
    const root = path.dirname(path.resolve(target)), rel = path.relative(os.homedir(), root);
    const base = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? os.homedir() : root;
    const dirs = path.relative(base, root).split(path.sep).filter(Boolean);
    let cur = base;
    for (const part of ["", ...dirs]) {
      cur = path.join(cur, part);
      let st;
      try { st = fs.lstatSync(cur); } catch (e) { if (e.code === "ENOENT") return; throw e; }
      if (!st.isDirectory() || st.isSymbolicLink()) throw Error("not a real directory: " + cur);
    }
    let st;
    try { st = fs.lstatSync(target); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    if (!st.isFile() || st.isSymbolicLink()) throw Error("not a regular config file: " + target);
  };
  const read = () => { check(); return fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "{}"; };
  const expand = value => value.replace(/^~(?=[/\\]|$)/, os.homedir())
    .replace(/%([^%]+)%/g, (_, key) => {
      // A host value lands in config.json and its backups in plain text, so never copy a secret.
      // PAT, PASSWD and PWD only as a whole _ part, so PATH and LOCALAPPDATA pass.
      if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|(^|_)(PAT|PASSWD|PWD)(_|$)/i.test(key)) throw Error('refusing secret-looking host env ' + key);
      return process.env[key] || (() => { throw Error('missing host env ' + key); })();
    });
  for (const env of Object.values(p.env)) for (const key of Object.keys(env)) env[key] = expand(env[key]);
  const visit = value => typeof value === 'string' ? value.replace(/\$\{([A-Z_]+)\}/g,
    (_, key) => p.env.pi?.[key] || (() => { throw Error('missing provider env ' + key); })())
    : Array.isArray(value) ? value.map(visit) : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)])) : value;
  p.providers = visit(p.providers);
  // The isolated Pi row, on the host: this host's absolute node after the env scrub (so a per-agent PATH cannot pick
  // another node) and its sandbox profile or profile root with ~ expanded. Only macOS takes an isolated row (see paseo_providers.py).
  for (const row of Object.values(p.providers)) {
    const command = Array.isArray(row.command) ? row.command : [], at = command.indexOf('--loadout-isolated');
    if (at < 0) continue;
    if (process.platform !== 'darwin') throw Error('the isolated Pi provider needs a macos host');
    if (command[0] !== '/usr/bin/env' || command[at - 2] !== 'node') throw Error('unexpected isolated Pi command');
    command[at - 2] = process.execPath;
    for (const marker of ['--loadout-sandbox-profile', '--loadout-sandbox-root']) {
      const at = command.indexOf(marker);
      if (at >= 0) command[at + 1] = expand(command[at + 1]);
    }
  }
  const servers = p.mcpServers || [];
  const envRoot = process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData/Roaming'), 'loadout')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'loadout');
  const launcher = path.join(envRoot, 'mcp-env.cjs');
  // The servers the launcher reads: each one's owner-only env file, for Codex at launch and for Claude Code and Pi
  // when they connect.
  // The launcher needs no description, so mcp-env.json leaves it out.
  const envServers = servers.filter(s => s.envFile).map(({ description, ...s }) => s);
  // Strip inherited credentials even after the client attachments retire. These disabled
  // rows go only to the launcher, never to clients or the Pi runtime.
  const strip = p.stripBearerEnv || [];
  for (const bearerTokenEnvVar of strip) {
    if (!envServers.some(s => s.bearerTokenEnvVar === bearerTokenEnvVar))
      envServers.push({ bearerTokenEnvVar, enabled: false });
  }
  // Per provider launch settings, read by the launcher for the harness it names: token files, leading args, and for
  // Codex mcpTokens, the MCP bearers in its environment.
  const launch = { ...(p.launch || {}) };
  // Rollout bridge: a client whose MCP config still sends `Bearer ${VAR}` for an enabled server (client-config, or
  // this run's Pi runtime step, has not moved it to the reader yet, or failed here) keeps the bearers in its
  // environment, as before, so it never has neither. Claude Code's ~/.claude.json, and Pi's runtime agent/mcp.json
  // whether or not this run writes it; a file that does not parse fails the host. The bridge covers both the command
  // the daemon runs now and the one this run publishes: `providers[id].mcpTokens` for a `--provider <id>` launch,
  // and `unnamed.mcpTokens` for a launch without one. It is written with the launcher, before any other step, and
  // the first run after the file has moved drops it.
  const enabled = servers.filter(s => s.enabled), bridged = [];
  const rows = JSON.parse(read()).agents?.providers || {}, commandOf = id => [].concat(rows[id]?.command || []);
  const envRefs = file => {
    const cfg = file && enabled.length && probe(fs, file, true) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    return enabled.some(s => String(cfg.mcpServers?.[s.name]?.headers?.Authorization).includes('${' + s.bearerTokenEnvVar + '}'));
  };
  if (envRefs(path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json'))) bridged.push('claude');
  const piLaunch = p.pi ? path.join(expand(p.pi.root), 'launch.mjs')
    : commandOf('pi').find(arg => typeof arg === 'string' && path.basename(arg) === 'launch.mjs');
  if (envRefs(piLaunch && path.join(path.dirname(piLaunch), 'agent/mcp.json'))) bridged.push('pi');
  const unnamedFor = [];
  for (const id of bridged) {
    const now = commandOf(id), named = now[1] === launcher && now[2] === '--provider' && now[3] === id;
    if (!named) unnamedFor.push(id);
    if (named || (p.launch || {})[id]) launch[id] = { ...launch[id], mcpTokens: true };
  }
  const unnamed = unnamedFor.length > 0;
  // The shipped launcher, loaded from the payload without running its launch.
  const launcherModule = () => {
    const Module = require('module'), mod = new Module(launcher);
    mod.filename = launcher;
    mod._compile(p.mcp_env_launcher, launcher);
    return mod.exports;
  };
  const providerWrapped = raw => Object.values((JSON.parse(raw).agents || {}).providers || {}).some(row =>
    Array.isArray(row.command) && row.command[1] === launcher && row.command[2] === '--provider');
  // Wiring stays managed while a provider still launches with --provider, so dropping its settings unwraps it.
  const manageLaunch = envServers.length > 0 || Object.keys(launch).length > 0 || providerWrapped(read());
  const envPlans = [];
  if (manageLaunch) {
    // Without MCP servers or launch settings the payload carries no launcher; the one on the host stays.
    if (p.mcp_env_launcher) envPlans.push([launcher, p.mcp_env_launcher]);
    envPlans.push([path.join(envRoot, 'mcp-env.json'), JSON.stringify({ servers: envServers, providers: launch,
      ...(unnamed ? { unnamed: { mcpTokens: true } } : {}) }, null, 2) + '\n']);
    for (const [file] of envPlans) check(file);
  }
  // Reported only when set, so a result without launch settings keeps its earlier shape.
  if (Object.keys(launch).length || unnamed) result.launch = [];
  if (unnamed) result.launch.push('launches without --provider MCP bearer env from env files until the MCP config of '
    + unnamedFor.join(', ') + ' uses the reader (run providers again after client-config)');
  for (const [id, settings] of Object.entries(launch)) {
    if (settings.args) result.launch.push(id + ' args ' + settings.args.join(' '));
    if (settings.mcpTokens) result.launch.push(id + ' MCP bearer env from env files' + (bridged.includes(id)
      ? ' until its MCP config uses the reader (run providers again after client-config)' : ''));
    for (const [key, tokenFile] of Object.entries(settings.tokenFiles || {})) {
      check(tokenFile.replace(/^~(?=[\\/])/, os.homedir()));
      // The launcher's own owner-only check (mode and uid, or the Windows ACL); it reads the value only at launch.
      const problem = launcherModule().tokenFileProblem(tokenFile);
      result.launch.push(id + ' ' + key + ' tokenFile ' + tokenFile + (problem ? ' missing or unsafe (' + problem + ')' : ' present, owner-only'));
      if (problem && !p.dry_run) throw Error('token file missing or unsafe for ' + id + ' ' + key);
    }
  }
  result.mcp = [];
  for (const s of servers) {
    result.mcp.push(s.name + ' ' + (s.enabled ? s.url + ' bearer env ' + s.bearerTokenEnvVar : 'disabled'));
    if (!s.enabled) continue;
    if (!s.envFile) throw Error('MCP server ' + s.name + ' has no envFile');
    check(s.envFile.replace(/^~(?=[\\/])/, os.homedir()));
    // The launcher's own owner-only check (mode and uid, or the Windows ACL), without reading the value.
    const problem = launcherModule().tokenFileProblem(s.envFile);
    result.mcp.push(s.bearerTokenEnvVar + ' envFile ' + s.envFile + (problem ? ' missing or unsafe (' + problem + ')' : ' present, owner-only'));
    if (problem && !p.dry_run) throw Error('MCP envFile missing or unsafe for ' + s.bearerTokenEnvVar);
  }
  // Pi's MCP entries hold this host's Node and launcher paths, so they are built here, as client-config builds them.
  if (p.pi && servers.length) p.pi.runtime.mcpServers = Object.fromEntries(servers.map(s => [s.name, mcpEntry(path, os, s, true)]));
  // The pinned rows merged into one config revision, with the required env checked on the result. It changes
  // nothing, so it runs before the Pi runtime is touched, and again on any newer revision before publishing.
  const merge = raw => {
    const cfg = JSON.parse(raw), agents = cfg.agents || {}, prev = agents.providers || {};
    const merged = Object.assign({}, prev);
    for (const [k, row] of Object.entries(p.providers)) {
      merged[k] = Object.assign({}, prev[k] || {}, row);
      // Pi has already consumed apiModelId. Keep only the native model's existing value, if any.
      if (Array.isArray(row.models)) merged[k].models = row.models.map(({ apiModelId, ...model }) => {
        const prior = Array.isArray(prev[k]?.models) && prev[k].models.find(m => m?.id === model.id);
        if (prior && Object.hasOwn(prior, 'apiModelId')) model.apiModelId = prior.apiModelId;
        return model;
      });
    }
    if (native) {
      const prior = prev.antigravity || {};
      if (Object.hasOwn(prior, 'models') && (!Array.isArray(prior.models) || digestOf(prior.models) !== p.retireAntigravityModels))
        throw Error('refusing to retire divergent antigravity models');
      delete merged.antigravity.models;
      if (modelOverride(merged.antigravity)) throw Error('refusing residual antigravity model overrides');
    }
    for (const k of Object.keys(p.env)) {
      merged[k] = Object.assign({}, merged[k] || {});
      merged[k].env = Object.assign({}, (prev[k] || {}).env || {}, p.env[k]);
    }
    // An isolated Pi provider (derived from pi, its command carrying --loadout-isolated) that this sync no longer
    // declares is removed, so dropping pi.isolated drops its row.
    const removed = Object.keys(prev).filter(k => !(k in p.providers) && !(k in p.env) && !disabled.includes(k)
      && prev[k] && prev[k].extends === 'pi' && [].concat(prev[k].command || []).includes('--loadout-isolated'));
    for (const [k, digest] of Object.entries(retire)) {
      if (!Object.hasOwn(prev, k)) continue;
      const row = prev[k];
      if (row?.extends !== 'acp' || digestOf(row) !== digest)
        throw Error('refusing to retire divergent provider ' + k);
      removed.push(k);
    }
    for (const k of removed) delete merged[k];
    // Turned off: keep every other existing field, drop the models.
    for (const k of disabled) {
      const { models, ...rest } = merged[k] || {};
      merged[k] = { ...rest, enabled: false };
    }
    if (manageLaunch) for (const provider of ['codex', 'claude', 'pi']) {
      // Launch settings for a built-in provider with no row of its own wrap Paseo's default: its bare command. A
      // bridged client with no row was not wrapped before either, so it stays as it is.
      if (!merged[provider] && (p.launch || {})[provider]) {
        if (provider === 'pi') throw Error('launch settings for pi need a pi provider row');
        merged[provider] = {};
      }
      // A provider turned off launches no agent, so it has nothing to route.
      if (!merged[provider] || merged[provider].enabled === false) continue;
      const rawCommand = merged[provider].command || [provider];
      const command = typeof rawCommand === 'string' ? [rawCommand] : rawCommand;
      if (!Array.isArray(command) || !command.length || !command.every(arg => typeof arg === 'string'))
        throw Error('unsupported MCP provider command for ' + provider);
      const named = command[1] === launcher && command[2] === '--provider' && command[4] === '--';
      const wasWrapped = named || command[1] === launcher && command[2] === '--';
      const original = wasWrapped ? command.slice(named ? 5 : 3) : command;
      const own = launch[provider];
      if (own && own.args && original.length !== 1)
        throw Error('launch args for ' + provider + ' need a command that is the executable alone');
      merged[provider] = { ...merged[provider], command: own || strip.length || envServers.some(s => s.enabled)
        ? [process.execPath, launcher, ...(own ? ['--provider', provider] : []), '--', ...original] : original };
    }
    const missing = [];
    for (const k of Object.keys(p.required_env))
      for (const key of p.required_env[k]) if (!((merged[k] || {}).env || {})[key]) missing.push(k + "." + key);
    if (missing.length) throw new Error("required env missing: " + missing.join(", "));
    return { raw, prev, merged, removed, rows: digestOf(prev) !== digestOf(merged),
             text: JSON.stringify({ ...cfg, agents: { ...agents, providers: merged } }, null, 2) };
  };
  let m = merge(read());
  const envChanged = envPlans.filter(([file, data]) => !probe(fs, file, true) || fs.readFileSync(file, 'utf8') !== data);
  if (!p.dry_run) for (const [file, data] of envChanged) {
    check(file);
    fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700});
    check(file);
    const before = probe(fs, file, true) ? fs.readFileSync(file) : null;
    const tag = p.stamp + '-' + crypto.randomBytes(8).toString('hex'), backup = file + '.bak-loadout-' + tag;
    if (before) {
      replaceFile(fs, backup, before, 0o600, undefined, () => {
        check(backup); if (probe(fs, backup, true)) throw Error('MCP backup already exists');
      });
      if (!fs.readFileSync(backup).equals(before)) throw Error('MCP backup failed');
    }
    // An uncertain replacement also owes a reload through the existing provider debt record.
    result.wrote = true;
    replaceFile(fs, file, data, 0o600, fd => fs.fsyncSync(fd), () => {
      check(file);
      const now = probe(fs, file, true) ? fs.readFileSync(file) : null;
      if (before === null ? now !== null : now === null || !now.equals(before))
        throw Error('MCP launcher changed during merge, left as is');
    });
    if (fs.readFileSync(file, 'utf8') !== data) throw Error('MCP launcher write failed');
    // Keep this file's newest 5 backups by this merge: <file>.bak-loadout-<%Y%m%d-%H%M%S>-<16 hex>.
    if (before) result.prune_errors.push(...pruneBackups(fs, path, file, backup,
      /^\.bak-loadout-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]{16}$/));
  }
  if (envChanged.length) result.mcp.push('env loader ' + envChanged.map(([file]) => path.basename(file)).join(', '));
  if (p.pi) {
    const {spawnSync} = require('child_process');
    const runtimeRoot = expand(p.pi.root);
    if (!p.dry_run) {
      const env={...process.env};for(const key of ['PASEO_HOME','PASEO_HOST','PASEO_AGENT_ID','PASEO_AGENT_CWD']) delete env[key];
      if(p.paseo_home) env.PASEO_HOME=home;
      // Windows ships the CLI as an npm .cmd shim, which only runs through a shell. The command is a
      // constant; one string avoids Node's DEP0190 warning for args with shell:true.
      const status=process.platform==='win32'
        ? spawnSync('paseo daemon status --json',{env,encoding:'utf8',shell:true})
        : spawnSync('paseo',['daemon','status','--json'],{env,encoding:'utf8'});
      const daemon=status.status===0 ? JSON.parse(status.stdout) : {};
      // Only the reviewed stock release lines, not prereleases or intervening versions.
      const supported=/^(?:0\.(?:(?:15|18|19)\.\d+|20\.[123]|(?:2[1-9]|[3-9]\d|[1-9]\d{2,})\.\d+)|[1-9]\d*\.\d+\.\d+)$/.test(typeof daemon.daemonVersion==='string'?daemon.daemonVersion:'');
      if(!supported||daemon.connectedDaemon!=='reachable') throw Error('reachable stock Paseo >=0.15.0 <0.16.0 or >=0.18.0 <0.20.0 or 0.20.1 or 0.20.2 or 0.20.3 or >=0.21.0 required for Pi sync');
    }
    const pkg = path.join(runtimeRoot, 'app/node_modules/@earendil-works/pi-coding-agent/package.json');
    if (!p.dry_run && (!fs.existsSync(pkg) || JSON.parse(fs.readFileSync(pkg)).version !== '1.0.0'))
      throw Error('install official Pi 1.0.0 with the reviewed apply script first');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'loadout-pi-provider-'));
    try {
      for (const [name, content] of Object.entries(p.pi_files)) fs.writeFileSync(path.join(temp, name), content, {mode:0o600});
      const spec = path.join(temp, 'spec.json');
      const catalogModelIds = (p.pi.provider.models ?? []).filter(row => row.isSelectable !== false).map(row => row.id);
      fs.writeFileSync(spec, JSON.stringify({...p.pi.runtime, catalogModelIds}), {mode:0o600});
      const args=[path.join(temp,'configure.py'),'--spec',spec,'--root',runtimeRoot];
      if(p.dry_run) args.push('--dry-run');
      const configured=spawnSync(p.pi.runtime.python || (process.platform==='win32'?'python':'python3'),args,{encoding:'utf8'});
      let report=null;
      try { report=configured.status===0 ? JSON.parse(configured.stdout) : null; } catch (e) { /* below */ }
      if(!report) {
        // configure.py backs up and replaces runtime files one by one, so unless it never started, a failure can
        // leave some written: they count as written, and the reload they need stays owed.
        if(!p.dry_run && !configured.error) result.wrote=true;
        throw Error('Pi runtime configuration failed'+(result.wrote?'; runtime files may have changed':''));
      }
      result.pi=report;
      result.prune_errors.push(...(report.prune_errors||[]));
      if(!p.dry_run && report.changed.length) result.wrote=true;
    } finally {fs.rmSync(temp,{recursive:true,force:true});}
  }
  let published = false, written = null;
  if (!p.dry_run) {
    // Replace the config only while it still holds the revision this merge read. A change another writer (the
    // daemon, an editor) made since then is merged again, never overwritten, and the backup is the revision
    // replaced, under a name no other run uses.
    for (let attempt = 1; ; attempt++) {
      const raw = read();
      if (raw !== m.raw) m = merge(raw);
      if (!m.rows) break;
      if (attempt > 3) throw new Error("config.json kept changing during the merge; it was not replaced");
      const tag = p.stamp + "-" + crypto.randomBytes(4).toString("hex");
      const bak = cfgPath + ".bak-loadout-" + tag, next = cfgPath + ".loadout-next-" + tag;
      check();
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      check();
      fs.writeFileSync(bak, m.raw, { mode: 0o600, flag: "wx" });
      if (fs.readFileSync(bak, "utf8") !== m.raw) throw new Error("backup failed: " + bak);
      check();
      fs.writeFileSync(next, m.text, { mode: 0o600, flag: "wx" });
      if (read() === m.raw) {
        check();
        fs.renameSync(next, cfgPath);
        result.backup = path.basename(bak);
        result.wrote = published = true;
        written = bak;
        break;
      }
      fs.rmSync(next, { force: true });
      fs.rmSync(bak, { force: true });
    }
  }
  if (servers.length || Object.keys(launch).length) {
    const fields = Object.entries(m.merged).flatMap(([provider, row]) => Object.keys(row).filter(key =>
      JSON.stringify(row[key]) !== JSON.stringify(m.prev[provider]?.[key])).map(key => provider + '.' + key));
    (servers.length ? result.mcp : result.launch).push('provider fields: ' + (fields.join(', ') || 'unchanged'));
    if (result.pi) result.mcp.push('Pi runtime files: ' + (result.pi.changed.join(', ') || 'unchanged'));
  }
  result.preserved = Object.keys(m.prev).filter(k => !(k in p.providers) && !(k in p.env) && !disabled.includes(k)
    && !m.removed.includes(k));
  // Reported only when set, so a result without one keeps its earlier shape.
  if (m.removed.length) result.removed = m.removed;
  result.disabled = disabled.filter(k => m.prev[k]?.enabled !== false);
  result.changed = Boolean(result.pi?.changed?.length) || m.rows || envChanged.length > 0;
  const now = published ? JSON.parse(read()).agents.providers : m.merged;
  result.verified = labelsMatch(now);
  // Only once the labels read back as pinned, keep config.json's newest 5 backups by this merge:
  // config.json.bak-loadout-<%Y%m%d-%H%M%S>-<8 hex>.
  if (written && result.verified) result.prune_errors.push(...pruneBackups(fs, path, cfgPath, written, /^\.bak-loadout-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-[0-9a-f]{8}$/));
  done(result.verified ? 0 : 4);
} catch (e) {
  result.error = String(e && e.message || e);
  done(3);
}
