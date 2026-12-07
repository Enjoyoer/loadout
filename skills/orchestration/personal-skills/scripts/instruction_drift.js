// Report-only host check shipped with remote_common.js via fleet.run_node.
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { roots, excludes = [] } = JSON.parse(zlib.gunzipSync(Buffer.from(process.argv[2], 'base64')));
const report = { checked: 0, candidates: [], partial: [] };
const cloud = /[\\/](CloudStorage|Mobile Documents|My Drive|Google Drive|OneDrive[^\\/]*|Dropbox|iCloud[^\\/]*)([\\/]|$)/i;
const rules = [{
  id: 'mfa-human-only',
  candidates: [
    /\b(?:MFA|2FA)\s*(?:[:=]|is|are|remains?)?\s*(?:(?:strictly|always) )?(?:human[- ]only|user[- ]only|manual[- ]only|(?:a |the )?(?:human|user)(?:['’]s)? step)\b/i,
    /\b(?:MFA|2FA) must (?:be (?:handled|entered|completed) by|go to) (?:the )?(?:user|human)\b/i,
    /\b(?:human[- ]only|user[- ]only)(?: steps?)?\s*[:(]?\s*(?:MFA|2FA)\b/i,
    /\b(?:always (?:stop|pause|ask the user) for|(?:give|leave|hand) the (?:user|human)|(?:is|are) asked only for|alone enters?)\s+(?:any |all )?(?:MFA|2FA)\b/i,
    /\b(?:never (?:enter|type)|only (?:the user|a human) (?:may|can) enter) (?:an? |any )?(?:OTPs?|(?:MFA|2FA|two[- ]factor|one[- ]time|verification) codes?)\b/i,
  ],
  // Require a code, its handoff and the matching sign-in, not just nearby policy vocabulary.
  exception: text => /\b(?:current|matching|this|same) (?:site['’]s )?(?:verification )?(?:prompt|challenge|sign[- ]in)\b/i.test(text)
    && /\b(?:code (?:that |which )?(?:(?:the )?(?:user|owner)|\w+) (?:explicitly )?(?:sends?|sent|provides?|supplies|pastes?)|(?:sends?|sent|provides?|supplies|pastes?) (?:an? |the )?(?:one[- ]time )?code|(?:user[- ](?:supplied|provided)|relayed verbatim) code)\b/i.test(text),
}];
function expand(dir) { return /^~[\\/]/.test(dir) ? path.join(os.homedir(), dir.slice(2)) : dir; }
const excludedDirs = excludes.map(expand);
function excluded(dir) {
  return excludedDirs.some(base => {
    const rel = path.relative(base, dir);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  });
}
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
    const text = readVerifiedText(fs, file, st);
    const lines = text.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      if (Date.now() >= deadline || report.candidates.length >= 500) throw limit;
      for (const rule of rules) if (rule.candidates.some(pattern => pattern.test(line))
          && !rule.exception(line) && !(/^\s*(?:(?:the|a|an) (?:signing-in )?agent may enter|unless|except (?:if|when))\b/i.test(lines[i + 1] || '')
            && rule.exception(lines[i + 1]))) report.candidates.push([file, i + 1, rule.id]);
    }
    report.checked++;
  } catch (e) { if (e === limit) throw e; report.partial.push([file, 'unreadable']); }
}
function visit(dir, depth) {
  budget();
  try {
    const git = probe(fs, path.join(dir, '.git'));
    if (git || probe(fs, path.join(dir, 'AGENTS.md'))) {
      if (!git || git.isDirectory() || git.isFile()) inspect(dir);
      return;
    }
    if (depth === 2) return;
    const handle = fs.opendirSync(dir);
    try {
      let ent;
      while ((ent = handle.readSync())) {
        budget();
        const child = path.join(dir, ent.name);
        if (ent.isDirectory() && !ent.name.startsWith('.') && !cloud.test(child) && !excluded(child)) visit(child, depth + 1);
      }
    } finally { handle.closeSync(); }
  } catch (e) { if (e === limit) throw e; report.partial.push([dir, 'unreadable']); }
}
try {
  const invalidExclude = excludedDirs.some(dir => {
    const resolved = path.resolve(dir);
    return !path.isAbsolute(dir) || path.dirname(resolved) === resolved;
  });
  if (invalidExclude) report.partial.push(['(configured scope)', 'exclusion must be absolute and below the filesystem root; scan skipped']);
  for (const root of invalidExclude ? [] : roots) {
    budget();
    const dir = expand(root);
    if (!path.isAbsolute(dir) || path.resolve(dir) === path.parse(dir).root) { report.partial.push([root, 'invalid root']); continue; }
    if (excluded(dir)) { report.partial.push([root, 'root skipped by instruction_excludes']); continue; }
    try {
      if (!fs.lstatSync(path.resolve(dir)).isDirectory() || cloud.test(fs.realpathSync(dir))) { report.partial.push([root, 'excluded root']); continue; }
    } catch { report.partial.push([root, 'unavailable root']); continue; }
    visit(path.resolve(dir), 0);
  }
} catch (e) { if (e !== limit) throw e; report.partial.push(['(remaining scope)', 'scan limit reached']); }
process.stdout.write('\n@@LOADOUT-RESULT ' + JSON.stringify(report) + ' @@END\n');
