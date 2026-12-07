// Shared by the remote programs: fleet.run_node ships it ahead of each one as a single script.
// Callers pass fs, path and os, so no top-level name here clashes with a program's own.

// Absence is only ENOENT or ENOTDIR. Any other error (EACCES, EPERM, EIO, ELOOP, ...) leaves the state unknown, so it
// is thrown, never read as absent, empty, or a default; fs.existsSync and a bare catch read every error as absence.
const isAbsent = e => !!e && (e.code === "ENOENT" || e.code === "ENOTDIR");

// What is at file: its lstat (its stat with follow), or null when it is absent. Any other error is thrown.
function probe(fs, file, follow = false) {
  try { return follow ? fs.statSync(file) : fs.lstatSync(file); } catch (e) { if (isAbsent(e)) return null; throw e; }
}

// The caller has checked the regular file and size limit using st (lstat).
function readVerifiedText(fs, file, st) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) throw new Error('changed');
    const bytes = Buffer.alloc(st.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== st.size || fs.fstatSync(fd).size !== st.size) throw new Error('changed');
    return bytes.toString('utf8');
  } finally { fs.closeSync(fd); }
}

// Throws unless file is strictly inside root and each existing directory from root down to the
// file's parent is real: lstat, so a symlink (even a dangling one) or a file is refused. base, a
// trusted directory above root (see baseFor), extends the check to every directory below base down to root.
function checkAncestors(fs, path, root, file, base) {
  const rel = path.relative(root, file), up = base === undefined ? "" : path.relative(base, root);
  // Also refuses root itself, "..x" directly under root, and another drive on Windows.
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("path escapes its root: " + file);
  if (up.startsWith("..") || path.isAbsolute(up)) throw new Error("path escapes its root: " + root);
  const dirs = r => r && r !== "." ? r.split(path.sep) : [];
  let cur = path.resolve(up ? base : root); // with a trailing separator, lstat would follow a symlinked root
  for (const part of (up ? dirs(up) : [""]).concat(dirs(path.dirname(rel)))) {
    cur = part ? path.join(cur, part) : cur;
    let st;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("not a real directory: " + cur);
  }
}

// The trusted directory checkAncestors starts from: home for a root inside it, so a linked ~/.claude or
// ~/.config is refused too; otherwise root's own parent, so a root named outside home is checked from itself down.
function baseFor(path, home, root) {
  const rel = path.relative(home, root);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? home : path.dirname(root);
}

// Config reads and writes must not follow linked directories or a linked/non-regular final file.
// Recheck at each point of use, including when a previous read found the file absent.
function checkConfigPath(fs, path, os, file) {
  const root = path.dirname(path.resolve(file));
  checkAncestors(fs, path, root, path.resolve(file), baseFor(path, os.homedir(), root));
  let st;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code === "ENOENT") return; throw e; }
  if (!st.isFile() || st.isSymbolicLink()) throw new Error("not a regular config file: " + file);
}

// Whether a path from the source names the same file on every host: "/"-separated components that are
// not empty, "." or "..", hold no backslash, colon (a drive or an NTFS stream) or control character, and
// neither end in a dot or space nor name a device, which Windows drops or maps.
const portable = rel => rel.split("/").every(x =>
  x && x !== "." && x !== ".." && !/[\\:\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(x));

// One key for names a case-insensitive (macOS or Windows) host treats as the same file.
const foldPath = rel => rel.normalize("NFC").toUpperCase().toLowerCase();

// Throws unless every path is portable and no two name one file on a case-insensitive host.
function checkPaths(rels) {
  const seen = new Map();
  for (const rel of rels) {
    if (!portable(rel)) throw new Error("invalid path from source: " + rel);
    const key = foldPath(rel);
    if (seen.has(key)) throw new Error(`paths from source name one file on a case-insensitive host: ${seen.get(key)}, ${rel}`);
    seen.set(key, rel);
  }
}

// The per-user Loadout directory that holds this host's sync records.
const loadoutDir = (path, os) => process.platform === "win32"
  ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "loadout")
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "loadout");

// A fleet MCP server's entry in Claude Code's user ~/.claude.json, or with pi set in Pi's agent/mcp.json. No token
// is in it: at each connection the harness runs this Node and the launcher the providers step installs in
// loadoutDir, whose --mcp-header mode reads the bearer from the server's owner-only env file (see mcp_env.cjs). Pi
// runs a header value starting with ! as a shell command and sends its output; Claude Code runs headersHelper and
// merges the JSON object it prints. The shell is /bin/sh on POSIX; on Windows it is Git Bash or cmd.exe for Pi and
// cmd.exe for Claude Code. Each path is double-quoted, which all of them read alike only while it holds no quote,
// backquote, $, %, ! or control character, nor on POSIX a backslash, so such a path is refused.
function mcpEntry(path, os, server, pi) {
  const quote = word => {
    if (/["`$%!\x00-\x1f]/.test(word) || process.platform !== "win32" && word.includes("\\"))
      throw new Error("MCP header command refused, a path holds a shell-special character: " + word);
    return '"' + word + '"';
  };
  if (!/^[A-Za-z0-9_-]+$/.test(server.name)) throw new Error("invalid MCP server name: " + server.name);
  const command = [quote(process.execPath), quote(path.join(loadoutDir(path, os), "mcp-env.cjs")), "--mcp-header",
    pi ? "pi" : "claude", server.name].join(" ");
  // Pi alone gets the pinned description, the server's line in its system prompt.
  return pi ? { ...(server.description ? { description: server.description } : {}), url: server.url,
    headers: { Authorization: "!" + command }, enabled: server.enabled, exposure: "codemode" }
    : { type: "http", url: server.url, headersHelper: command };
}

const sha256 = buf => require("crypto").createHash("sha256").update(buf).digest("hex");

// Throws unless file is still what preflight accepted: absent when accepted is null, else a regular
// file whose sha256 is one of accepted. Run at the point of use, since a preflight is not a lock.
function checkUnchanged(fs, file, accepted) {
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (accepted === null ? st : !st || !st.isFile() || !accepted.includes(sha256(fs.readFileSync(file))))
    throw new Error("changed since preflight, nothing written there: " + file);
}

// A unique temp file, created exclusively, replaces file only while it is still the inode this run wrote,
// and only when check, run just before the rename, does not throw. A temp file this run wrote is never
// left behind, and one that is not ours is never removed.
function replaceFile(fs, file, data, mode = 0o666, prep, check) {
  const tmp = file + ".loadout-tmp-" + require("crypto").randomBytes(8).toString("hex"), fd = fs.openSync(tmp, "wx", mode);
  const own = fs.fstatSync(fd), ours = () => {
    try { const now = fs.lstatSync(tmp); return now.ino === own.ino && now.dev === own.dev; } catch { return false; }
  };
  let renamed = false;
  try {
    try { fs.writeFileSync(fd, data); if (prep) prep(fd); } finally { fs.closeSync(fd); }
    if (!ours()) throw new Error("temp file is not ours: " + tmp);
    if (check) check();
    fs.renameSync(tmp, file);
    renamed = true;
  } finally {
    try { if (!renamed && ours()) fs.unlinkSync(tmp); } catch { /* the error on its way out says more */ }
  }
}

// Removes file only while it is a regular file whose sha256 is one of accepted. It is first renamed to a
// unique name beside itself, so the bytes checked are the bytes removed. A changed file is put back
// (a hard link never replaces what took the path meanwhile); anything else, or a file that cannot be
// put back, is kept at that name. Either way the removal throws.
function removeFile(fs, file, accepted) {
  const held = file + ".loadout-rm-" + require("crypto").randomBytes(8).toString("hex");
  fs.renameSync(file, held);
  const st = fs.lstatSync(held);
  if (st.isFile() && accepted.includes(sha256(fs.readFileSync(held)))) return fs.unlinkSync(held);
  let back = false;
  if (st.isFile()) try { fs.linkSync(held, file); fs.unlinkSync(held); back = true; } catch { /* kept at held */ }
  throw new Error("changed since preflight, not removed: " + file + (back ? "" : "; kept at " + held));
}

// Backup retention. A writer that leaves a timestamped backup beside a file it replaced calls this once the
// replacement is done, with the backup it just wrote and the pattern of its own backup names: an anchored RegExp
// for the rest of a sibling's name after the file's name, whose groups 1 to 6 capture the stamp's year, month, day,
// hour, minute and second. Of the matching siblings it keeps the newest `keep`, counting the one just written, by
// the stamp in the name (not mtime), and deletes the rest with remove. The one just written is never deleted. A
// sibling counts only when its whole name matches with a real date and lstat finds a regular file, so a symlink is
// never followed or removed, and a hand-made backup under another name (.before-*, .bak-pr*, ...) never matches.
// It never throws: it returns its errors, so a failed prune never fails or undoes the write.
function pruneBackups(fs, path, file, written, pattern, remove = f => fs.unlinkSync(f), keep = 5) {
  const errors = [], dir = path.dirname(file), base = path.basename(file), mine = path.basename(written);
  const valid = m => {
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number), t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
    return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
      && t.getUTCHours() === h && t.getUTCMinutes() === mi && t.getUTCSeconds() === s;
  };
  try {
    const found = [];
    for (const name of fs.readdirSync(dir)) {
      if (name === mine || !name.startsWith(base)) continue;
      const m = pattern.exec(name.slice(base.length));
      if (!m || m[0] !== name.slice(base.length) || !valid(m)) continue;
      try { if (fs.lstatSync(path.join(dir, name)).isFile()) found.push([m.slice(1, 7).join(""), name]); }
      catch (e) { if (!isAbsent(e)) errors.push(name + ": " + e.message); }
    }
    found.sort((a, b) => a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0);
    for (const [, name] of found.slice(Math.max(keep - 1, 0)))
      try { remove(path.join(dir, name)); } catch (e) { errors.push(name + ": " + e.message); }
  } catch (e) { errors.push(base + ": " + e.message); }
  return errors.map(e => "backup prune failed, kept: " + e);
}

if (typeof module === "object") module.exports = { isAbsent, probe, checkAncestors, baseFor, checkConfigPath, portable, foldPath, checkPaths, loadoutDir, checkUnchanged, replaceFile, removeFile, pruneBackups };
