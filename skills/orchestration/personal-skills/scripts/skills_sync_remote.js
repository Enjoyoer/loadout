// Install verified Loadout skill files and global instructions on this host.
// Shipped by skills_sync.py through fleet.run_node in a digest-checked stdin envelope; process.argv[2] is the gzip+base64 JSON payload
// {dry_run, clients, files: {"<skill>/<file>": {sha256, data, prior, private}},
//  global: {sha256, data, targets: {client: path}} | null, bin: {name: {sha256, data}}, bin_retire}.
// Preflight first, write second: a file may be replaced only when it matches the
// desired blob or a prior publication (skills), or the last synced version
// (global instructions). Anything else is a conflict and nothing is written.
// The record also accepts a skill file's last synced version, and a version a cut-off run
// recorded as pending before writing it. Each write checks its file again right before it.
// A private file (from the fleet's overlay) is written 0600 in 0700 directories it creates, and
// one installed before that loses group and other access.
// global.claude may be "managed-settings:claudeMd": the claudeMd string field of
// Claude Code's managed-settings.json, preflighted by value; only that field changes.
// keep (null: retire nothing) names skills never retired. The record's skills section lists each
// skill file the sync installed or found current; a recorded skill not in keep is removed while
// every file in it is one of those, unedited, and otherwise kept, reported, and dropped from the record.
// The same rule holds per file: with keep set, a recorded file of a skill this run installs that the payload no
// longer holds is removed while unedited (directories it leaves empty go too), and otherwise kept and reported;
// either way it leaves the record.
// Private fleet bin files install flat in the user bin, independent of present clients. The bin record
// accepts only the last installed or pending hash; retirement of recorded files needs a full run.
// Helpers come from remote_common.js, which fleet.run_node ships ahead of this file.
const fs = require("fs"), os = require("os"), path = require("path"), zlib = require("zlib"), crypto = require("crypto");
const { execFileSync } = require("child_process");
const result = { status: null, clients: {}, added: [], changed: [], same: 0, conflicts: [], elevation: [], retired: [], kept: [], retired_files: [], kept_files: [], pi_excludes: [], prune_errors: [], error: null };
function done(code) {
  process.stdout.write("\n@@LOADOUT-RESULT " + JSON.stringify(result) + " @@END\n");
  process.exit(code);
}
const sha = buf => crypto.createHash("sha256").update(buf).digest("hex");
const home = os.homedir();
const codexHome = process.env.CODEX_HOME || path.join(home, ".codex");
const CLIENT_HOMES = { codex: codexHome, claude: path.join(home, ".claude"), cursor: path.join(home, ".cursor"),
  opencode: path.join(home, ".config", "opencode") };
// Cursor applies a user rule to every session only with alwaysApply front matter (cursor-agent and its ACP mode).
const CURSOR_RULE_HEAD = Buffer.from("---\nalwaysApply: true\n---\n");
const SKILL_ROOTS = { codex: path.join(codexHome, "skills"), claude: path.join(home, ".claude", "skills") };
// Claude Code invokes user skills directly as /name; it needs no duplicate command file.
const PROMPT_ROOTS = { codex: path.join(codexHome, "prompts") };
const recordPath = path.join(loadoutDir(path, os), "global-sync.json");
const MANAGED_CLAUDE_MD = "managed-settings:claudeMd";
// Every other global target is a path: ~, /, $VAR or ${VAR}, %VAR%, or a drive like C:\.
const GLOBAL_PATH = /^(~([\\/]|$)|\/|\$\{?[A-Za-z_]|%[A-Za-z_][A-Za-z0-9_]*%|[A-Za-z]:[\\/])/;
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "Z");

// Expand ~, $CODEX_HOME, %VAR%, $VAR, and ${VAR}; unset variables stay as written and land in unresolved.
function expandVars(template, unresolved = []) {
  const env = (m, a, b) => process.env[a || b] || (unresolved.push(m), m);
  let p = template.replace(/\$CODEX_HOME|\$\{CODEX_HOME\}/g, codexHome)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, env)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, env);
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = path.join(home, p.slice(1));
  return p;
}
const expand = template => path.resolve(expandVars(template));

// A global target that is not a path, or not absolute once expanded, is refused: never a file in the cwd.
function globalFile(client, target) {
  const unresolved = [];
  const p = GLOBAL_PATH.test(target) ? expandVars(target, unresolved) : "";
  if (!p || unresolved.length || !path.isAbsolute(p))
    throw new Error(`global.${client} is not an absolute path` + (client === "claude" ? ` or ${MANAGED_CLAUDE_MD}` : "")
      + `: ${JSON.stringify(target)}; refused, nothing written`);
  return path.resolve(p);
}

function managedSettingsPath() {
  const override = process.env.LOADOUT_CLAUDE_MANAGED_SETTINGS;
  if (override) {
    if (!path.isAbsolute(override)) throw new Error("LOADOUT_CLAUDE_MANAGED_SETTINGS must be an absolute path");
    return path.resolve(override);
  }
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  if (process.platform !== "win32") return "/etc/claude-code/managed-settings.json";
  const files = path.join(process.env.ProgramFiles || "C:\\Program Files", "ClaudeCode", "managed-settings.json");
  const data = path.join(process.env.ProgramData || "C:\\ProgramData", "ClaudeCode", "managed-settings.json");
  return fs.existsSync(data) && !fs.existsSync(files) ? data : files;
}

// Preflight the claudeMd field by value: {kind, why?, settings, text, st}.
function planManaged(file, want, allowed) {
  checkAncestors(fs, path, path.dirname(file), file);
  if (!fs.existsSync(file)) return { kind: "added", settings: {}, text: "", st: null };
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) return { kind: "conflict", why: "not a regular file" };
  const text = fs.readFileSync(file, "utf8");
  let settings;
  try { settings = JSON.parse(text); } catch { return { kind: "conflict", why: "not valid JSON" }; }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return { kind: "conflict", why: "not a JSON object" };
  if (!Object.hasOwn(settings, "claudeMd")) return { kind: "added", settings, text, st };
  if (typeof settings.claudeMd !== "string") return { kind: "conflict", why: "claudeMd is not a string" };
  const have = sha(Buffer.from(settings.claudeMd, "utf8"));
  return { kind: have === want ? "same" : allowed.includes(have) ? "changed" : "conflict", settings, text, st };
}

// The same document with only claudeMd replaced, in the file's indent and line endings.
function renderManaged(plan, claudeMd) {
  const indent = (plan.text.match(/\n([ \t]+)"/) || [null, "  "])[1];
  const eol = plan.text.includes("\r\n") ? "\r\n" : "\n";
  const body = JSON.stringify({ ...plan.settings, claudeMd }, null, indent).replace(/\n/g, eol);
  return Buffer.from(body + (plan.text && !plan.text.endsWith("\n") ? "" : eol));
}

// Whether this user can replace the file in place without changing its owner.
function canWrite(file) {
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  try {
    if (fs.existsSync(file)) {
      const uid = process.getuid ? process.getuid() : null;
      if (uid !== null && uid !== 0 && fs.statSync(file).uid !== uid) return false;
      fs.closeSync(fs.openSync(file, "r+"));
    }
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

function sudo(...args) {
  try { execFileSync("sudo", ["-n", ...args], { stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) { throw new Error(`sudo -n ${args[0]} failed: ${String(e.stderr || e.message).trim()}`); }
}

// Back up, replace atomically keeping owner and mode, then check that only claudeMd changed.
function writeManaged(w) {
  const { plan, bytes, elevate } = w.managed, st = plan.st, file = w.file;
  const mode = st ? st.mode & 0o7777 : 0o644;
  const backup = st ? `${file}.bak-${stamp}` : null, staged = file + ".loadout-tmp-" + crypto.randomBytes(8).toString("hex");
  // Right before the replace, the file must still hold what preflight read.
  const check = () => {
    checkAncestors(fs, path, path.dirname(file), file);
    if (st ? fs.readFileSync(file, "utf8") !== plan.text : fs.existsSync(file))
      throw new Error("changed since preflight, nothing written there: " + file + (backup ? "; backup at " + backup : ""));
  };
  if (!elevate) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (backup) { fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL); fs.chmodSync(backup, mode); }
      replaceFile(fs, file, bytes, mode, fd => {
        fs.fchmodSync(fd, mode);
        if (st && process.platform !== "win32") try { fs.fchownSync(fd, st.uid, st.gid); } catch { /* keep the user's group */ }
      }, check);
    } catch (e) {
      if (e.code !== "EACCES" && e.code !== "EPERM") throw e;
      throw new Error(`not permitted to write ${file} (${e.code})`
        + (process.platform === "win32" ? "; run the sync from an administrator shell" : ""));
    }
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loadout-"));
    try {
      const tmp = path.join(dir, "managed-settings.json");
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      if (backup) sudo("cp", "-p", file, backup); else sudo("mkdir", "-p", path.dirname(file));
      sudo("cp", tmp, staged);
      try {
        if (st) sudo("chown", `${st.uid}:${st.gid}`, staged);
        sudo("chmod", mode.toString(8), staged);
        const own = fs.lstatSync(staged);
        if (!own.isFile() || own.uid !== (st ? st.uid : 0)) throw new Error("staged file is not ours: " + staged);
        check();
        sudo("mv", "-f", staged, file);
      } catch (e) {
        try { sudo("rm", "-f", staged); } catch { /* the error on its way out says more */ }
        throw e;
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const now = JSON.parse(fs.readFileSync(file, "utf8")), after = fs.statSync(file);
  const others = o => JSON.stringify(Object.entries(o).filter(([k]) => k !== "claudeMd"));
  if (typeof now.claudeMd !== "string" || sha(Buffer.from(now.claudeMd, "utf8")) !== sha(w.data)
      || others(now) !== others(plan.settings) || (st && (after.uid !== st.uid || (after.mode & 0o7777) !== mode)))
    throw new Error("verification failed after write: " + w.label + (backup ? "; backup at " + backup : ""));
  // Keep this file's newest 5 backups by this sync: <file>.bak-<UTC %Y%m%dT%H%M%SZ>, removed as the user who wrote it.
  if (backup) result.prune_errors.push(...pruneBackups(fs, path, file, backup,
    /^\.bak-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, elevate ? f => sudo("rm", "-f", "--", f) : undefined));
}

// Returns [kind, have]: "same", "added", "changed", or "conflict", and the hash a changed file has now.
function plan(file, root, want, allowed, replaceIdenticalLink = false) {
  checkAncestors(fs, path, root, file, baseFor(path, home, root));
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") return ["added", null]; throw e; }
  if (st.isSymbolicLink()) {
    // Bin-only adoption: replace the link entry, never write or chmod its target.
    // A recorded prior hash does not authorize replacing a differing link.
    if (replaceIdenticalLink) try {
      if (fs.statSync(file).isFile() && sha(fs.readFileSync(file)) === want)
        return ['changed', want, { dev: st.dev, ino: st.ino, target: fs.readlinkSync(file) }];
    } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ELOOP') throw e; }
    return ['conflict'];
  }
  if (!st.isFile()) return ["conflict"];
  const have = sha(fs.readFileSync(file));
  if (have === want) return ["same"];
  return allowed.includes(have) ? ["changed", have] : ["conflict"];
}

function readSettings(file) {
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); } catch { throw Error('invalid settings JSON: ' + file); }
}

try {
  const p = JSON.parse(zlib.gunzipSync(Buffer.from(process.argv[2], "base64")).toString());
  // A configured Loadout Pi receives the same selected, verified skill blobs.
  // Discover its home from the host's provider command, not a second fleet list.
  const cfgPath = path.join(home, '.paseo', 'config.json');
  const agy = p.antigravity_notes;
  if (p.antigravity_only && !agy) throw Error('missing Antigravity pre-stage payload');
  if (agy) checkConfigPath(fs, path, os, cfgPath);
  let runtimeRoot = null, providers;
  if (fs.existsSync(cfgPath)) {
    providers = readSettings(cfgPath).agents?.providers;
    const provider = providers?.pi;
    const launcher = provider?.command?.find(arg => path.basename(arg) === 'launch.mjs');
    if (launcher) {
      runtimeRoot = path.dirname(expand(launcher));
      const agentHome = path.join(runtimeRoot, 'agent');
      const pkg = path.join(runtimeRoot, 'app', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
      checkAncestors(fs, path, home, path.join(agentHome, 'skills', 'probe'));
      if (fs.existsSync(pkg) && JSON.parse(fs.readFileSync(pkg, 'utf8')).version === '1.0.0') {
        CLIENT_HOMES.pi = agentHome;
        SKILL_ROOTS.pi = path.join(agentHome, 'skills');
        PROMPT_ROOTS.pi = path.join(agentHome, 'prompts');
        if (!p.antigravity_only) p.clients = [...new Set([...p.clients, 'pi'])];
        if (p.global) p.global.targets.pi = path.join(agentHome, 'AGENTS.md');
      }
    }
  }
  const bundle = path.join(home, '.gemini', 'config', 'plugins', 'loadout');
  const marker = path.join(bundle, 'plugin.json');
  let hooks;
  if (agy) {
    const row = providers?.antigravity, cmd = row?.command;
    const plain = row?.enabled === true && Object.keys(row).every(k => ['enabled', 'command'].includes(k)) &&
      (cmd === undefined || (Array.isArray(cmd) && cmd.length === 2 && cmd[1] === 'acp' &&
        path.isAbsolute(cmd[0]) && path.basename(cmd[0]) === (process.platform === 'win32' ? 'agy.exe' : 'agy')));
    if (!plain && !p.antigravity_only) throw Error('enable and verify the plain Antigravity provider before skills sync');
    if (!plain) result.clients.antigravity_provider = 'pre-stage only; plain provider required before use';
    const config = path.join(home, '.gemini', 'config'), settings = path.join(config, 'config.json');
    checkConfigPath(fs, path, os, settings);
    if (!probe(fs, config)?.isDirectory()) throw Error('missing Antigravity customization root');
    if (probe(fs, settings) && readSettings(settings).plugins?.loadout?.enabled === false)
      throw Error('Antigravity loadout plugin disabled; leaving settings untouched');
    if (!CLIENT_HOMES.pi || !path.isAbsolute(runtimeRoot)) throw Error('missing managed Pi runtime');
    const guard = path.join(runtimeRoot, 'service-guard.mjs'), runtime = path.join(runtimeRoot, 'runtime.json');
    checkConfigPath(fs, path, os, guard);
    checkConfigPath(fs, path, os, runtime);
    const pin = p.files['personal-skills/scripts/pi/service-guard.mjs'].sha256;
    if (sha(fs.readFileSync(guard)) !== pin || !Array.isArray(readSettings(runtime).guard?.protectedServices))
      throw Error('Antigravity requires the published Pi guard and runtime settings');
    CLIENT_HOMES.antigravity = config;
    SKILL_ROOTS.antigravity = path.join(bundle, 'skills');
    const rule = Buffer.from(p.global.data, 'base64');
    if (!rule.toString().trim() || rule.length > 24000) throw Error('Antigravity rule empty or over 24000 bytes');
    p.clients.push('antigravity');
    p.global.targets.antigravity = path.join(bundle, 'rules', 'AGENTS.md');
    const adapter = 'personal-skills/scripts/antigravity-hook.mjs';
    if (!p.files[adapter]) throw Error('missing published Antigravity hook adapter');
    // sh -c / cmd /c. Reject expansion and quote characters; no event data enters the command.
    const quoted = [process.execPath, path.join(SKILL_ROOTS.antigravity, adapter), runtimeRoot, pin].map(arg => {
      if (!/^[a-zA-Z0-9_./: ()+\\-]+$/.test(arg)) throw Error('unsafe Antigravity hook path');
      return '"' + arg + '"';
    }).join(' ');
    // cmd /c strips the outer quote pair when the command contains several quoted words.
    const command = process.platform === 'win32' ? '"' + quoted + '"' : quoted;
    hooks = { 'loadout-service-guard': { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command, timeout: 30 }] }] } };
  }
  const data = {};
  // Portable paths, so a file stays inside its own skill directory on every host.
  const allFiles = agy ? { ...p.files, ...agy } : p.files;
  checkPaths(Object.keys(allFiles));
  for (const [rel, f] of Object.entries(allFiles)) {
    if (rel.split("/").length < 2) throw new Error("invalid path from source: " + rel);
    data[rel] = Buffer.from(f.data, "base64");
    if (sha(data[rel]) !== f.sha256) throw new Error("hash mismatch in transfer: " + rel);
  }
  // Package slash files remain skill files too, and additionally install flat in prompt roots.
  const slash = Object.entries(p.files).filter(([rel]) => rel.split('/')[1] === 'slash');
  for (const [rel] of slash)
    if (!/^[^/]+\/slash\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(rel)) throw new Error('invalid slash path: ' + rel);
  checkPaths(slash.map(([rel]) => rel.split('/')[2]));
  if (agy) checkConfigPath(fs, path, os, recordPath);
  const record = fs.existsSync(recordPath) ? JSON.parse(fs.readFileSync(recordPath, "utf8")) : {};
  const owned = record.skills || {}, pending = record.pending || {}, roots = [], drops = [], settled = [], fileDrops = [];
  const promptOwners = record.slash || {}, promptInstalls = [], promptDrops = [];
  const binRoot = path.join(home, '.local', 'bin'), binOwned = record.bin || {}, binDrops = [];
  const binFiles = p.bin || {};
  const binMode = name => !path.extname(name) || name.endsWith('.sh') ? 0o755 : 0o644;
  const writes = [], records = {};
  let saved = JSON.stringify(record);
  const save = () => {
    if (JSON.stringify(record) === saved) return;
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    replaceFile(fs, recordPath, JSON.stringify(record, null, 2), 0o600);
    saved = JSON.stringify(record);
  };
  // Versions this sync wrote at key that the record still accepts: pending ones, and a skill file's last synced one.
  const accepted = (key, root, rel) => [...(pending[key] || []), ...(root && owned[root] && owned[root][rel] ? [owned[root][rel]] : [])];
  // A skill directory's entries, sorted: file hash, "dir", or false for anything else; null if it is not a directory.
  const snapshot = (root, dir) => {
    if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return null;
    const tree = [];
    const walk = d => fs.readdirSync(d).forEach(n => {
      const f = path.join(d, n), st = fs.lstatSync(f), r = path.relative(root, f).split(path.sep).join("/");
      if (st.isDirectory()) { tree.push([r, "dir"]); walk(f); } else tree.push([r, st.isFile() && sha(fs.readFileSync(f))]);
    });
    walk(dir);
    return tree.sort(([a], [b]) => a < b ? -1 : 1);
  };
  // Every file a regular one with the hash the record holds for it; directories need no record.
  const mine = (root, tree) => !!tree && tree.every(([r, h]) => h === "dir" || (h && owned[root][r] === h));
  const retire = (root, skill, label) => {
    const dir = path.join(root, skill);
    checkAncestors(fs, path, root, dir, baseFor(path, home, root));
    const tree = snapshot(root, dir), ours = mine(root, tree);
    if (fs.existsSync(dir)) result[ours ? "retired" : "kept"].push(label);
    drops.push({ root, skill, dir: ours && dir, tree, label });
  };
  const consider = (file, root, want, allowed, label, bytes, isGlobal, isPrivate, mode) => {
    const [kind, have, link] = plan(file, root, want, allowed, mode !== undefined);
    settled.push(file);
    if (kind === "conflict") result.conflicts.push(label);
    else if (kind === "same") { result.same++; if (isGlobal) records[file] = want; }
    else writes.push({ file, key: file, root, label, kind, have: have ? [have] : null, data: bytes, global: isGlobal, private: !!isPrivate, mode, link });
  };
  const considerManaged = (label, g) => {
    const file = managedSettingsPath(), key = file + "#claudeMd", claudeMd = g.toString("utf8");
    if (!Buffer.from(claudeMd, "utf8").equals(g)) throw new Error("global instructions are not UTF-8 text; claudeMd needs text");
    const plan = planManaged(file, p.global.sha256, [...(record[key] ? [record[key]] : []), ...accepted(key)]);
    settled.push(key);
    if (plan.kind === "conflict") return result.conflicts.push(`${label} (managed settings claudeMd${plan.why ? ": " + plan.why : ""})`);
    if (plan.kind === "same") { result.same++; records[key] = p.global.sha256; return; }
    const elevate = !canWrite(file);
    if (elevate) result.elevation.push(label + (process.platform === "win32" ? " (administrator)" : " (sudo -n)"));
    writes.push({ file, key, label, kind: plan.kind, data: g, global: true,
      managed: { plan, bytes: renderManaged(plan, claudeMd), elevate } });
  };
  if (agy) {
    checkAncestors(fs, path, home, marker);
    if (probe(fs, bundle)) {
      if (!record[marker] && !pending[marker]) throw Error('unmanaged Antigravity loadout plugin');
      const root = SKILL_ROOTS.antigravity;
      for (const [rel, hash] of snapshot(bundle, bundle)) {
        if (hash === 'dir') continue;
        const file = path.join(bundle, rel);
        if (!hash || ![record[file], ...accepted(file, root, rel.startsWith('skills/') ? rel.slice(7) : null)].includes(hash))
          result.conflicts.push('antigravity:' + rel);
      }
    }
  }
  const filesFor = root => root === SKILL_ROOTS.antigravity ? allFiles : p.files;
  for (const client of p.clients) {
    if (!CLIENT_HOMES[client] || !fs.existsSync(CLIENT_HOMES[client])) { result.clients[client] = "absent"; continue; }
    const root = SKILL_ROOTS[client];
    result.clients[client] = root ? "present" : "no skill directory";
    if (root) {
      roots.push(root);
      const files = filesFor(root);
      for (const [rel, f] of Object.entries(files))
        consider(path.join(root, ...rel.split("/")), root, f.sha256, [...f.prior, ...accepted(path.join(root, ...rel.split("/")), root, rel)],
          client + ":" + rel, data[rel], false, f.private);
      // A skill renamed only in case is the kept skill itself on a macOS or Windows host, so it stays.
      for (const skill of p.keep ? new Set(Object.keys(owned[root] || {}).map(r => r.split("/")[0])) : [])
        if (!p.keep.some(k => foldPath(k) === foldPath(skill))) retire(root, skill, client + ":" + skill);
      // A file this run's skills no longer hold. A path the payload holds in another case is the same file on a
      // macOS or Windows host, so it stays.
      const installing = new Set(Object.keys(p.files).map(rel => foldPath(rel.split("/")[0])));
      const current = new Set(Object.keys(files).map(foldPath));
      if (p.keep) for (const [rel, digest] of Object.entries(owned[root] || {})) {
        if (!installing.has(foldPath(rel.split("/")[0])) || current.has(foldPath(rel))) continue;
        checkPaths([rel]);
        const file = path.join(root, ...rel.split("/")), label = client + ":" + rel;
        const ours = plan(file, root, digest, [])[0] === "same";
        if (probe(fs, file)) result[ours ? "retired_files" : "kept_files"].push(label);
        fileDrops.push({ root, rel, file, label, ours, digest });
      }
    }
    const promptRoot = PROMPT_ROOTS[client];
    if (root && promptRoot) {
      for (const [rel, f] of slash) {
        const [skill, , name] = rel.split('/'), file = path.join(promptRoot, name);
        consider(file, promptRoot, f.sha256, [...f.prior, ...accepted(file, promptRoot, name)],
          client + ':prompts/' + name, data[rel], false, f.private);
        promptInstalls.push({ root: promptRoot, name, skill, f });
      }
      // A narrowed run or missing overlay retires nothing. Excluded packages stay managed and untouched.
      for (const [name, skill] of Object.entries(promptOwners[promptRoot] || {})) {
        checkPaths([name]);
        if (name.includes('/')) throw new Error('invalid recorded prompt path: ' + name);
        if (!p.keep || slash.some(([rel]) => foldPath(rel.split('/')[2]) === foldPath(name))
            || (p.keep.includes(skill) && !Object.keys(p.files).some(rel => rel.startsWith(skill + '/')))) continue;
        const file = path.join(promptRoot, name), label = client + ':prompts/' + name;
        const [kind] = plan(file, promptRoot, owned[promptRoot]?.[name], []);
        const ours = kind === 'same';
        if (fs.existsSync(file)) result[ours ? 'retired' : 'kept'].push(label);
        promptDrops.push({ root: promptRoot, name, file, label, ours });
      }
    }
    if (p.global && p.global.targets[client]) {
      let g = Buffer.from(p.global.data, "base64");
      if (sha(g) !== p.global.sha256) throw new Error("hash mismatch in transfer: global instructions");
      if (client === "cursor") g = Buffer.concat([CURSOR_RULE_HEAD, g]);
      const target = p.global.targets[client];
      if (target === MANAGED_CLAUDE_MD && client === "claude") { considerManaged(client + ":global", g); continue; }
      const file = globalFile(client, target);
      consider(file, path.dirname(file), sha(g), [...(record[file] ? [record[file]] : []), ...accepted(file)], client + ":global", g, true, client === 'antigravity');
    }
  }
  checkPaths(Object.keys(binFiles));
  for (const [name, f] of Object.entries(binFiles)) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name)) throw new Error('invalid bin name: ' + name);
    const bytes = Buffer.from(f.data, 'base64'), file = path.join(binRoot, name);
    if (sha(bytes) !== f.sha256) throw new Error('hash mismatch in transfer: bin/' + name);
    consider(file, binRoot, f.sha256, [...(binOwned[name] ? [binOwned[name]] : []), ...accepted(file)],
      'bin/' + name, bytes, false, false, binMode(name));
  }
  if (p.bin_retire) for (const [name, digest] of Object.entries(binOwned)) {
    checkPaths([name]);
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name)) throw new Error('invalid recorded bin name: ' + name);
    if (Object.keys(binFiles).some(n => foldPath(n) === foldPath(name))) continue;
    const file = path.join(binRoot, name), label = 'bin/' + name;
    const [kind] = plan(file, binRoot, digest, []), ours = kind === 'same';
    if (fs.existsSync(file)) result[ours ? 'retired' : 'kept'].push(label);
    binDrops.push({ name, file, label, ours, digest });
  }
  if (agy) {
    // The discovery marker is the last write on first install. No personal hooks or settings are merged.
    for (const [file, value] of [[path.join(bundle, 'hooks.json'), hooks], [marker, { name: 'loadout' }]]) {
      const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
      consider(file, bundle, sha(bytes), [record[file], ...accepted(file)], 'antigravity:' + path.basename(file), bytes, true, true);
    }
  }
  if (result.conflicts.length) { result.status = "conflict"; done(5); }
  // Report, never edit: Pi per-agent settings overlays whose skillsExclude names a skill this run retires. The launcher
  // skips such a name with a warning, so the entry is harmless; the owner may drop it.
  const retiring = new Set(drops.filter(d => d.dir).map(d => d.skill));
  const agentsDir = !p.antigravity_only && CLIENT_HOMES.pi && path.join(runtimeRoot, 'agents');
  if (retiring.size && agentsDir && probe(fs, agentsDir)?.isDirectory())
    for (const agent of fs.readdirSync(agentsDir).sort()) {
      const file = path.join(agentsDir, agent, 'settings.overlay.json');
      if (!probe(fs, file)?.isFile()) continue;
      // A malformed overlay is the launcher's to refuse; this report only names the ones it can read.
      let names;
      try { names = JSON.parse(fs.readFileSync(file, 'utf8')).skillsExclude; } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
      const hits = Array.isArray(names) ? [...new Set(names.filter(n => retiring.has(n)))] : [];
      if (hits.length) result.pi_excludes.push(`${agent} (${hits.join(', ')})`);
    }
  for (const w of writes) result[w.kind].push(w.label);
  result.status = writes.length + result.retired.length + result.kept.length + result.retired_files.length
    + result.kept_files.length ? (p.dry_run ? "would update" : "updated") : "same";
  if (p.dry_run) done(0);
  // Elevation is checked before any write, and never prompts.
  for (const w of writes.filter(x => x.managed && x.managed.elevate)) {
    if (process.platform === "win32")
      throw new Error(`${w.file} is not writable; run the sync from an administrator shell; nothing written`);
    try { sudo("true"); } catch (e) { throw new Error("elevation needs a password; nothing written (" + e.message + ")"); }
  }
  // Before any change, record each version this run writes as pending, so a run cut off part way
  // recognizes its own writes next time instead of reporting them as local edits.
  for (const w of writes) pending[w.key] = [...new Set([...(pending[w.key] || []), sha(w.data)])];
  if (writes.length) { record.pending = pending; save(); }
  const written = new Set();
  for (const w of writes) {
    // Two clients can share one global target: the first write installs it for both.
    if (written.has(w.key)) continue;
    written.add(w.key);
    if (w.managed) { writeManaged(w); records[w.key] = sha(w.data); continue; }
    // Right before the replace: the directories down to the file, and the file still as preflight found it.
    const check = () => {
      checkAncestors(fs, path, w.root, w.file, baseFor(path, home, w.root));
      if (!w.link) return checkUnchanged(fs, w.file, w.have);
      const st = fs.lstatSync(w.file);
      if (!st.isSymbolicLink() || st.dev !== w.link.dev || st.ino !== w.link.ino
          || fs.readlinkSync(w.file) !== w.link.target || !fs.statSync(w.file).isFile()
          || sha(fs.readFileSync(w.file)) !== sha(w.data))
        throw new Error('changed since preflight, nothing written there: ' + w.file);
    };
    check();
    fs.mkdirSync(w.root, { recursive: true });
    fs.mkdirSync(path.dirname(w.file), { recursive: true, ...(w.private ? { mode: 0o700 } : {}) });
    // A file keeps stricter permissions it already had.
    const mode = w.mode ?? ((w.private ? 0o600 : 0o666) & (w.have && process.platform !== "win32" ? fs.lstatSync(w.file).mode : 0o777));
    replaceFile(fs, w.file, w.data, mode,
      w.mode !== undefined && process.platform !== 'win32' ? fd => fs.fchmodSync(fd, mode) : null, check);
    if (sha(fs.readFileSync(w.file)) !== sha(w.data)) throw new Error("verification failed after write: " + w.label);
    if (w.global) records[w.key] = sha(w.data);
  }
  // A private file a sync installed before private files were owner-only, and its directories below the
  // skills root, lose group and other access. Opened without following a link, so only that entry changes.
  const tighten = file => {
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    try { const mode = fs.fstatSync(fd).mode; if (mode & 0o077) fs.fchmodSync(fd, mode & 0o700); } finally { fs.closeSync(fd); }
  };
  if (process.platform !== "win32")
    for (const root of roots) for (const [rel, f] of Object.entries(filesFor(root))) if (f.private) {
      const parts = rel.split("/");
      checkAncestors(fs, path, root, path.join(root, ...parts), baseFor(path, home, root));
      for (let i = 1; i <= parts.length; i++) tighten(path.join(root, ...parts.slice(0, i)));
    }
  for (const d of drops) {
    // Verify again right before removal: ancestors, tree, file types, and recorded hashes. A skill that
    // changed since preflight, or cannot be verified, is kept and reported as kept.
    let why = null;
    if (d.dir) try {
      checkAncestors(fs, path, d.root, d.dir, baseFor(path, home, d.root));
      const now = snapshot(d.root, d.dir);
      if (JSON.stringify(now) !== JSON.stringify(d.tree) || !mine(d.root, now)) why = "changed since preflight";
    } catch (e) { why = "could not be verified again: " + e.message; }
    if (d.dir && !why) fs.rmSync(d.dir, { recursive: true });
    else if (d.dir) { result.retired.splice(result.retired.indexOf(d.label), 1); result.kept.push(`${d.label} (${why})`); }
    for (const r of Object.keys(owned[d.root])) if (r.startsWith(d.skill + "/")) delete owned[d.root][r];
  }
  for (const d of fileDrops) {
    if (d.ours) try {
      checkAncestors(fs, path, d.root, d.file, baseFor(path, home, d.root));
      removeFile(fs, d.file, [d.digest]);
      // Directories the removal left empty go, up to the skill directory; rmdir refuses one holding anything.
      const top = path.join(d.root, d.rel.split("/")[0]);
      for (let dir = path.dirname(d.file); dir !== top; dir = path.dirname(dir))
        try { fs.rmdirSync(dir); } catch { break; }
    } catch (e) {
      result.retired_files.splice(result.retired_files.indexOf(d.label), 1);
      result.kept_files.push(`${d.label} (${e.message})`);
    }
    delete owned[d.root][d.rel];
  }
  for (const d of promptDrops) {
    if (d.ours) try {
      checkAncestors(fs, path, d.root, d.file, baseFor(path, home, d.root));
      removeFile(fs, d.file, [owned[d.root][d.name]]);
    } catch (e) {
      result.retired.splice(result.retired.indexOf(d.label), 1);
      result.kept.push(`${d.label} (${e.message})`);
    }
    if (owned[d.root]) delete owned[d.root][d.name];
    delete promptOwners[d.root][d.name];
  }
  for (const d of binDrops) {
    if (d.ours) try {
      checkAncestors(fs, path, binRoot, d.file, home);
      removeFile(fs, d.file, [d.digest]);
    } catch (e) {
      result.retired.splice(result.retired.indexOf(d.label), 1);
      result.kept.push(`${d.label} (${e.message})`);
    }
    delete binOwned[d.name];
  }
  for (const [name, f] of Object.entries(binFiles)) {
    const file = path.join(binRoot, name);
    checkAncestors(fs, path, binRoot, file, home);
    if (!fs.lstatSync(file).isFile() || sha(fs.readFileSync(file)) !== f.sha256)
      throw new Error('changed since preflight: bin/' + name);
    if (process.platform !== 'win32') {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { fs.fchmodSync(fd, binMode(name)); } finally { fs.closeSync(fd); }
    }
    binOwned[name] = f.sha256;
  }
  if (p.bin !== undefined || record.bin) record.bin = binOwned;
  for (const { root, name, skill, f } of promptInstalls) {
    if (f.private && process.platform !== 'win32') tighten(path.join(root, name));
    (owned[root] = owned[root] || {})[name] = f.sha256;
    (promptOwners[root] = promptOwners[root] || {})[name] = skill;
  }
  for (const root of roots) for (const [rel, f] of Object.entries(filesFor(root))) (owned[root] = owned[root] || {})[rel] = f.sha256;
  Object.assign(record, records, Object.keys(owned).length ? { skills: owned } : {},
    Object.keys(promptOwners).length ? { slash: promptOwners } : {});
  for (const key of settled) delete pending[key];
  if (Object.keys(pending).length) record.pending = pending; else delete record.pending;
  save();
  done(0);
} catch (e) {
  result.status = "failed";
  result.error = String(e && e.message || e);
  done(3);
}
