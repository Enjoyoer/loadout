// Report-only host check shipped with remote_common.js via fleet.run_node.
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { roots } = JSON.parse(zlib.gunzipSync(Buffer.from(process.argv[2], 'base64')));
const report = { checked: 0, candidates: [], partial: [] };
const cloud = /[\\/](CloudStorage|Mobile Documents|My Drive|Google Drive|OneDrive[^\\/]*|Dropbox|iCloud[^\\/]*)([\\/]|$)/i;
const rules = [{
  id: 'mfa-human-only',
  candidates: [
    /\b(?:MFA|2FA)\b.{0,32}\b(?:human[- ]only|user[- ]only|manual[- ]only|(?:a |the )?(?:human|user)(?:'s)? step|must (?:be (?:handled|entered|completed) by|go to) (?:the )?(?:user|human))\b/i,
    /\b(?:human[- ]only|user[- ]only|always (?:stop|pause|ask the user) for|(?:give|leave|hand) (?:the user|the human))\s+(?:any |all )?(?:MFA|2FA)\b/i,
    /\b(?:never (?:enter|type)|only (?:the user|a human) (?:may|can) enter) (?:an? |any )?(?:MFA|2FA) codes?\b/i,
  ],
  exception: context => /\b(?:prompt|challenge)\b/i.test(context) && /\bcode\b/i.test(context)
    && /\b(?:sends?|sent|suppl(?:y|ies|ied)|provid(?:e|es|ed)|relay(?:ed)?|pastes?)\b/i.test(context),
}];
const deadline = Date.now() + 8000, seen = new Set();
let entries = 0;
const limit = new Error('scan limit');
function budget() {
  if (++entries > 20000 || Date.now() >= deadline || report.candidates.length + report.partial.length >= 500) throw limit;
}
function inspect(dir) {
  const file = path.join(dir, 'AGENTS.md');
  try {
    const st = probe(fs, file);
    if (!st || seen.has(file)) return;
    seen.add(file);
    if (!st.isFile() || st.size > 256 * 1024) { report.partial.push([file, 'not regular or too large']); return; }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    let text;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) throw new Error('changed');
      const bytes = Buffer.alloc(st.size);
      if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== st.size || fs.fstatSync(fd).size !== st.size) throw new Error('changed');
      text = bytes.toString('utf8');
    } finally { fs.closeSync(fd); }
    const lines = text.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      if (Date.now() >= deadline || report.candidates.length >= 500) throw limit;
      for (const rule of rules) if (rule.candidates.some(pattern => pattern.test(line))
          && !rule.exception(lines.slice(Math.max(0, i - 2), i + 4).join(' '))) report.candidates.push([file, i + 1, rule.id]);
    }
    report.checked++;
  } catch (e) { if (e === limit) throw e; report.partial.push([file, 'unreadable']); }
}
function visit(dir, depth) {
  budget();
  try {
    const git = probe(fs, path.join(dir, '.git'));
    if (git) { if (git.isDirectory()) inspect(dir); return; }
    if (depth === 2) return;
    const handle = fs.opendirSync(dir);
    try {
      let ent;
      while ((ent = handle.readSync())) {
        budget();
        const child = path.join(dir, ent.name);
        if (ent.isDirectory() && !ent.name.startsWith('.') && !cloud.test(child)) visit(child, depth + 1);
      }
    } finally { handle.closeSync(); }
  } catch (e) { if (e === limit) throw e; report.partial.push([dir, 'unreadable']); }
}
try {
  for (const root of roots) {
    budget();
    const dir = /^~[\\/]/.test(root) ? path.join(os.homedir(), root.slice(2)) : root;
    if (!path.isAbsolute(dir) || path.resolve(dir) === path.parse(dir).root) { report.partial.push([root, 'invalid root']); continue; }
    try {
      if (!fs.lstatSync(path.resolve(dir)).isDirectory() || cloud.test(fs.realpathSync(dir))) { report.partial.push([root, 'excluded root']); continue; }
    } catch { report.partial.push([root, 'unavailable root']); continue; }
    visit(path.resolve(dir), 0);
  }
} catch (e) { if (e !== limit) throw e; report.partial.push(['(remaining scope)', 'scan limit reached']); }
process.stdout.write('\n@@LOADOUT-RESULT ' + JSON.stringify(report) + ' @@END\n');
