#!/usr/bin/env node
// call-coach: prep page, live bar and transcript reader for coaching the owner during a call.
// Node only; playwright-core is found at run time for `poll` and never vendored.
import { execFile, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT = fileURLToPath(import.meta.url);
const SKILL_DIR = path.resolve(path.dirname(SCRIPT), "..");
const WIN = process.platform === "win32";
const TTL_HOURS = 6; // a forgotten server or poller ends on its own after this long
const INJECT_MAX_BYTES = 4096; // one note sent from the page
const INJECT_MAX_CHARS = 1000;
const INJECT_FILE_CAP = 256 * 1024; // inject.jsonl stops growing here; facts.txt too
const SWAP_WARN_BYTES = 1024 ** 3; // poll and serve warn when this host has more than 1 GiB in swap
const HELP = `call-coach: coach the owner live during a call.

Usage: node call-coach.mjs <command> (--call <name> | --dir <folder>) [options]

The call folder holds all state. --call <name> uses <root>/call-coach/<name>, where <root>
is $FLEET_SCRATCH if set, else ~/.cache. --dir <folder> names it directly.

Commands:
  page <source.md>        Write the prep page from a source file (see SKILL.md for the format).
  serve                   Serve the page on the tailnet address only, on a free port; print the URL.
  share --https <port> [--path /<name>]
                          Also mount the page under this host's tailnet-only "tailscale serve" on <port>
                          (default path /coach-<call>), for a device that cannot reach the raw port; print
                          the https URL. Refuses a Funnel (public) port. stop removes the mount.
  live - | live --clear   Set the one-line live bar from stdin (or live "<html>"), or clear it.
  poll --project <dir>    Take the live-share link from <call folder>/link.txt (written with a file-write
                          tool, never a shell command), delete that file, record session start metadata
                          (needs PASEO_AGENT_ID unless --standalone), and start the poller.
      --standalone        Poll outside Paseo without an agent ID; keep the transcript, skip Paseo metadata and intake.
      --fleet-host <name> Canonical fleet host name (or CALL_COACH_HOST, else unambiguous hosts.json match).
      --intake-host <x>   Intake Mac SSH alias, or "local" (or CALL_COACH_INTAKE_HOST, else macOS source_host
                          from private fleet hosts.json).
      --wrap "<cmd>"      Start it through a wrapper command your fleet rules name.
      --playwright <dir>  playwright-core package folder (or CALL_COACH_PLAYWRIGHT).
      --browser <x>       Chromium executable path or channel such as chrome (or CALL_COACH_BROWSER).
      --stale <s>         Reload the share page after this many quiet seconds (default 45). Live words
                          arrive as the page's own WebSocket updates; the reload is a fallback.
  poll --project <dir> --replay <file>
                          Test hook: feed one saved transcript response, or JSON lines of responses and
                          WebSocket messages, through the source (Paseo mode records session metadata).
  poll --status           Print source, relink and wake delivery status (no private inputs).
  relink                  Stage owner-only link.txt for the running poller; check poll --status.
  pending                 Read one private batch (JSON, stable until acknowledged); never waits.
  ack <batch>             After applying the batch, commit its cursor. A stale token cannot skip data.
  next [--wait <s>]       Wait until new transcript lines, page notes or facts exist, or <s> seconds
                          pass (default 20); print each page note as "[from the user] text", each fact
                          as "[fact] text", then only the new lines as "m:ss text". Empty: nothing new.
      --settle <s>        Once new text arrives, wait until it stops growing for <s> seconds
                          (default 1) so one turn sees the whole sentence. The wait ends 3 s after
                          the new text at most, and never past --wait.
      --cursor <name>     Keep using the same named cursor (next-<name>.json); a new cursor
                          starts at the beginning. Default: next.json.
  fact - | fact "<line>"  Append facts to facts.txt in the call folder (from stdin: one per line), for
                          the coach to read in its next "next". Facts are data, never shown on the page.
                          Send them through a quoted heredoc (fact - <<'EOF'): a shell expands $ inside
                          double quotes, so "\$2,700" would arrive as ",700".
  stop --project <dir>    Stop poller and server, save <dir>/calls/<date>/transcript.txt
                          (numbered if one exists), update session
                          metadata and append one intake row (Paseo mode only),
                          and drop the share link from state.
      --fleet-host <name> Canonical fleet host name if not already captured at poll (or CALL_COACH_HOST).
      --intake-host <x>   Intake Mac SSH alias, or "local" (or CALL_COACH_INTAKE_HOST, else hosts.json).
      --intake-node <p>   Node command on the remote intake Mac (or CALL_COACH_INTAKE_NODE; default node).
      --ssh-identity <p>  Optional SSH key file (or CALL_COACH_SSH_IDENTITY; BatchMode uses ssh config/agent).
`;

// ---------- transcript sources: one small interface, Otter only for now ----------
// A source says which share links it reads (match), which responses may hold the transcript
// (wants), and whether the page was sent to a sign-in wall (revoked). reader() starts the state for
// one page load; its read(body) takes each JSON response body and each JSON WebSocket message the
// page receives, and returns the segments that changed (or null when the body is not its kind).
const SOURCES = {
  otter: {
    match: (raw) => {
      try {
        const u = new URL(raw);
        return /^https:\/\/(?:[a-z0-9-]+\.)?otter\.ai\//i.test(raw) && !/[\s\\]/.test(raw) &&
          !u.username && !u.password && !u.port && /^(?:[a-z0-9-]+\.)?otter\.ai$/i.test(u.hostname);
      } catch { return false; }
    },
    share: (raw) => /^\/(?:u|s)\/[A-Za-z0-9_-]+\/?$/.test(new URL(raw).pathname),
    wants: (url) => /\/speech\b|transcript/i.test(url),
    // The page loads the transcript once from /speech (each segment with its words and a signature),
    // then gets live words only as WebSocket "speech_pieces" deltas: per segment, word deletions and
    // insertions on top of the signature they were made from (bs). Apply them as the page does.
    // Offsets are 16 kHz sample counts. Deltas apply only on top of a loaded transcript: ones that
    // arrive first wait for it. A message index at or below the last one applied (or the loaded
    // transcript's own index) is a repeat: the socket re-sends recent indexes. The index does not reset
    // on a new socket: the page passes the loaded index when it connects, and the count carries on.
    reader() {
      const segs = new Map();
      const EMPTY = /^1B2M2Y8AsgTpg/; // the signature of an empty segment (base64 MD5 of ""), plus a counter
      let loaded = false, last = 0;
      const early = [];
      const out = (s) => ({ id: s.uuid, start: Math.round(s.start / 16), end: Math.round(s.end / 16), text: s.words.join(" ").trim(), speaker: s.speaker });
      return {
        mismatch: false,
        read(body) {
          if (body?.type === "speech_pieces") {
            if (!loaded) { if (early.length < 1000) early.push(body); return []; }
            const index = Number(body.index);
            if (Number.isFinite(index)) { if (index <= last) return []; last = index; }
            const changed = new Map();
            for (const p of body.speech_pieces?.transcript_pieces ?? []) {
              let s = segs.get(p.uuid);
              if (s && s.sig === p.sig) continue; // already applied
              if (s ? s.sig !== p.bs : !EMPTY.test(String(p.bs))) { this.mismatch = true; continue; }
              if (!s) segs.set(p.uuid, (s = { uuid: p.uuid, words: [] }));
              Object.assign(s, { sig: p.sig, start: Number(p.start_offset) || 0, end: Number(p.end_offset) || 0, speaker: p.speaker_id ?? null });
              for (const d of p.deletions ?? []) s.words.splice(d.begin, d.end - d.begin);
              for (const i of p.insertions ?? []) s.words.splice(i.at, 0, ...i.pieces.map((x) => x.t));
              changed.set(p.uuid, s);
            }
            return [...changed.values()].map(out);
          }
          const list = body?.speech?.transcripts ?? body?.transcripts;
          if (!Array.isArray(list)) return null;
          this.mismatch = false;
          loaded = true;
          last = Number(body?.speech?.pubsub_v2_index) || 0;
          segs.clear();
          const loadedSegs = list
            .filter((t) => t && (t.uuid ?? t.id) != null && typeof t.transcript === "string")
            .map((t) => {
              const s = { uuid: String(t.uuid ?? t.id), sig: t.sig, start: Number(t.start_offset) || 0, end: Number(t.end_offset) || 0, speaker: t.speaker_id ?? null,
                words: Array.isArray(t.alignment) ? t.alignment.map((a) => a.word) : t.transcript.trim().split(/\s+/) };
              segs.set(s.uuid, s);
              // The text printed is the page's transcript field; later deltas edit the alignment words. On a
              // live capture (Nov 2026) the joined alignment words equalled the transcript for every segment.
              return { ...out(s), text: t.transcript.trim() };
            });
          return [...loadedSegs, ...early.splice(0).flatMap((b) => this.read(b))];
        },
      };
    },
    revoked(pageUrl) {
      try { return new URL(pageUrl).pathname.startsWith("/signin"); } catch { return false; }
    },
    revokedMessage: "Otter sent the share link to its sign-in page: the share was revoked or is not public. Ask the owner for a new live-share link.",
  },
};

// ---------- small helpers ----------
function die(msg, code = 1) {
  process.stderr.write(`call-coach: ${msg}\n`);
  process.exit(code);
}

function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
  return JSON.parse(text);
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    if (fs.lstatSync(tmp).isSymbolicLink()) die(`temp file ${tmp} is a symlink; refusing to write`);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  if (!WIN) fs.chmodSync(tmp, 0o600);
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      // Windows refuses a rename over a file another process is reading; retry briefly.
      if (!WIN || i >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// The command line of a live process, or null when it cannot be read.
function commandLine(pid) {
  const r = WIN
    ? spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { encoding: "utf8", windowsHide: true })
    : spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout : null;
}

// A pid in state is ours only while its command line names this call's internal subcommand
// (_server or _poller) and this call's folder; a reused pid never matches. "gone", "ours" or "other".
function procState(pid, sub, dir) {
  if (!alive(pid)) return "gone";
  const cmd = commandLine(pid);
  const esc = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The exact folder after "<sub> --dir", ended by a space, a quote or the line end: "pre" never matches "pre2".
  const re = new RegExp(`(^|\\s)${sub}\\s+--dir\\s+"?${esc}"?(\\s|$)`);
  return cmd && re.test(cmd) ? "ours" : "other";
}
const ours = (pid, sub, dir) => procState(pid, sub, dir) === "ours";

async function killTree(pid, sub, dir) {
  const found = procState(pid, sub, dir);
  if (found !== "ours") return found;
  if (WIN) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    const signal = (sig) => { try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch {} } };
    signal("SIGTERM");
    for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
    if (alive(pid)) signal("SIGKILL");
  }
  for (let i = 0; i < 30 && alive(pid); i++) await sleep(100);
  return "killed";
}

function spawnDetached(argv, logFile) {
  const out = fs.openSync(logFile, "a", 0o600);
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: ["ignore", out, out], windowsHide: true });
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

function portOpen(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.setTimeout(1000);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", () => resolve(false));
  });
}

// True only when the host actively refuses the connection; a timeout or any other error is not proof that nothing listens.
function portRefused(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.setTimeout(5000);
    s.once("connect", () => { s.destroy(); resolve(false); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", (e) => resolve(e.code === "ECONNREFUSED"));
  });
}

const mmss = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ---------- the call folder ----------
function callPaths(dir) {
  return {
    dir,
    state: path.join(dir, "state.json"),
    server: path.join(dir, "server.json"),
    poll: path.join(dir, "poll.json"),
    lines: path.join(dir, "transcript.jsonl"),
    link: path.join(dir, "link.txt"),
    cursor: path.join(dir, "next.json"),
    inject: path.join(dir, "inject.jsonl"),
    facts: path.join(dir, "facts.txt"),
    site: path.join(dir, "site"),
    page: path.join(dir, "site", "index.html"),
    live: path.join(dir, "site", "live.txt"),
    rev: path.join(dir, "site", "rev.txt"),
  };
}

function resolveDir(values) {
  if (values.dir) return path.resolve(values.dir);
  if (values.call) {
    if (!/^[\w.-]+$/.test(values.call) || values.call.startsWith(".")) die("--call takes a plain name (letters, digits, . _ -)");
    // Under the user's own home, never the shared temp folder: the folder holds the share link and transcript.
    return path.join(process.env.FLEET_SCRATCH || path.join(os.homedir(), ".cache"), "call-coach", values.call);
  }
  die("name the call folder with --call <name> or --dir <folder>");
}

function mkdirPrivate(dir) {
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
}

// Use a folder only if it is a real folder (not a symlink) owned by this user and not writable by
// group or others; then make it owner-only. Windows has no POSIX owner or mode bits to check.
function checkPrivate(dir, label) {
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) die(`${label} ${dir} is a symlink; refusing to use it`);
  if (!st.isDirectory()) die(`${label} ${dir} is not a folder`);
  if (WIN) return;
  if (st.uid !== process.getuid()) die(`${label} ${dir} belongs to another user; refusing to use it`);
  if (st.mode & 0o022) die(`${label} ${dir} is writable by group or others; refusing to use it (chmod 700 it first)`);
  if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
}

function openCall(values) {
  const dir = resolveDir(values);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  if (!values.dir) checkPrivate(path.dirname(dir), "call root");
  mkdirPrivate(dir);
  checkPrivate(dir, "call folder");
  const p = callPaths(dir);
  mkdirPrivate(p.site);
  checkPrivate(p.site, "page folder");
  const state = readJson(p.state, null) ?? { created: new Date().toISOString() };
  if (!fs.existsSync(p.state)) writeJson(p.state, state);
  return { p, state, save: (s) => writeJson(p.state, s) };
}

// ---------- session metadata ----------
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FLEET_HOST_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const REMOTE_NODE_RE = /^[A-Za-z0-9._/][A-Za-z0-9._/-]{0,255}$/;
const SSH_BASE_OPTIONS = [
  "-T",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=15",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=4",
];
// Static remote intake appender: no single quotes, no caller values interpolated into argv/shell.
// Receives only the 4-key JSON row on stdin, validates it, enforces owner-only non-symlink paths,
// and appends one line to ~/Library/Application Support/calls-pipeline/inbox/coach-sessions.jsonl.
const REMOTE_INTAKE_APPEND_JS = [
  "const fs=require(\"fs\"),os=require(\"os\"),path=require(\"path\");",
  "const die=(m)=>{process.stderr.write(\"call-coach intake: \"+m+\"\\n\");process.exit(1);};",
  "const raw=fs.readFileSync(0,\"utf8\").trim();",
  "if(!raw)die(\"empty stdin payload\");",
  "let r;try{r=JSON.parse(raw);}catch{die(\"invalid JSON payload\");}",
  "const ks=r&&typeof r===\"object\"&&!Array.isArray(r)?Object.keys(r).sort():[];",
  "if(ks.join(\",\")!==\"agentId,end,host,start\")die(\"unexpected payload keys\");",
  "if(typeof r.agentId!==\"string\"||!r.agentId.trim()||/[\\r\\n\\0]/.test(r.agentId))die(\"invalid agentId\");",
  "if(typeof r.host!==\"string\"||!/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(r.host))die(\"invalid host\");",
  "if(!Number.isSafeInteger(r.start)||r.start<0||!Number.isSafeInteger(r.end)||r.end<=r.start)die(\"invalid timestamps\");",
  "const row={agentId:r.agentId,host:r.host,start:r.start,end:r.end};",
  "const uid=typeof process.getuid===\"function\"?process.getuid():null;",
  "const chkDir=(d,l,priv)=>{const s=fs.lstatSync(d);if(s.isSymbolicLink())die(l+\" is a symlink\");if(!s.isDirectory())die(l+\" is not a folder\");if(uid!==null){if(s.uid!==uid)die(l+\" belongs to another user\");if(s.mode&0o022)die(l+\" is writable by group or others\");if(priv&&(s.mode&0o077))fs.chmodSync(d,0o700);}};",
  "const mk=(d)=>{try{fs.mkdirSync(d,{mode:0o700});}catch(e){if(e.code!==\"EEXIST\")throw e;}};",
  "const home=os.homedir();chkDir(home,\"home\",false);",
  "const lib=path.join(home,\"Library\");mk(lib);chkDir(lib,\"Library\",false);",
  "const app=path.join(lib,\"Application Support\");mk(app);chkDir(app,\"Application Support\",false);",
  "const pipe=path.join(app,\"calls-pipeline\");mk(pipe);chkDir(pipe,\"calls-pipeline\",true);",
  "const inbox=path.join(pipe,\"inbox\");mk(inbox);chkDir(inbox,\"inbox\",true);",
  "const file=path.join(inbox,\"coach-sessions.jsonl\");",
  "try{const s=fs.lstatSync(file);if(s.isSymbolicLink())die(\"coach-sessions.jsonl is a symlink\");if(!s.isFile())die(\"coach-sessions.jsonl is not a regular file\");if(uid!==null){if(s.uid!==uid)die(\"coach-sessions.jsonl belongs to another user\");if(s.mode&0o022)die(\"coach-sessions.jsonl is writable by group or others\");if(s.mode&0o077)fs.chmodSync(file,0o600);}}catch(e){if(e.code!==\"ENOENT\")throw e;}",
  "const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_APPEND|fs.constants.O_CREAT|(fs.constants.O_NOFOLLOW||0),0o600);",
  "try{const s=fs.fstatSync(fd);if(!s.isFile())die(\"coach-sessions.jsonl is not a regular file\");if(uid!==null){if(s.uid!==uid)die(\"coach-sessions.jsonl belongs to another user\");if(s.mode&0o022)die(\"coach-sessions.jsonl is writable by group or others\");if(s.mode&0o077)fs.fchmodSync(fd,0o600);}const b=Buffer.from(JSON.stringify(row)+\"\\n\",\"utf8\");let o=0;while(o<b.length)o+=fs.writeSync(fd,b,o,b.length-o);}finally{fs.closeSync(fd);}",
].join("");

function checkSafeDir(dir, label) {
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) die(`${label} ${dir} is a symlink; refusing to use it`);
  if (!st.isDirectory()) die(`${label} ${dir} is not a folder`);
  if (WIN) return;
  if (st.uid !== process.getuid()) die(`${label} ${dir} belongs to another user; refusing to use it`);
  if (st.mode & 0o022) die(`${label} ${dir} is writable by group or others; refusing to use it`);
}

function precheckOptionalDir(dir, label) {
  let st;
  try { st = fs.lstatSync(dir); } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
  if (st.isSymbolicLink()) die(`${label} ${dir} is a symlink; refusing to use it`);
  if (!st.isDirectory()) die(`${label} ${dir} is not a folder`);
  if (!WIN) {
    if (st.uid !== process.getuid()) die(`${label} ${dir} belongs to another user; refusing to use it`);
    if (st.mode & 0o022) die(`${label} ${dir} is writable by group or others; refusing to use it`);
  }
  return true;
}

function checkPrivateFile(file, label, tighten = false) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  if (st.isSymbolicLink()) die(`${label} ${file} is a symlink; refusing to use it`);
  if (!st.isFile()) die(`${label} ${file} is not a regular file`);
  if (WIN) return;
  if (st.uid !== process.getuid()) die(`${label} ${file} belongs to another user; refusing to use it`);
  if (st.mode & 0o022) die(`${label} ${file} is writable by group or others; refusing to use it (chmod 600 it first)`);
  if (tighten && (st.mode & 0o077)) fs.chmodSync(file, 0o600);
}

function isInsideDir(candidate, base) {
  const rel = path.relative(base, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function samePath(a, b) {
  const ra = path.resolve(a), rb = path.resolve(b);
  if (ra === rb) return true;
  try { return fs.realpathSync(ra) === fs.realpathSync(rb); } catch { return false; }
}

function resolveProjectDir(raw, cmd) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) die(`${cmd} needs --project <dir>`);
  const dir = path.resolve(trimmed);
  let st;
  try { st = fs.lstatSync(dir); } catch (e) {
    if (e.code === "ENOENT") die(`project folder ${dir} does not exist`);
    throw e;
  }
  if (st.isSymbolicLink()) die(`project folder ${dir} is a symlink; refusing to use it`);
  if (!st.isDirectory()) die(`project folder ${dir} is not a folder`);
  if (!WIN) {
    if (st.uid !== process.getuid()) die(`project folder ${dir} belongs to another user; refusing to use it`);
    if (st.mode & 0o002) die(`project folder ${dir} is world-writable; refusing to use it`);
  }
  const realDir = fs.realpathSync(dir);
  const realSkill = fs.realpathSync(SKILL_DIR);
  if (isInsideDir(realDir, realSkill)) die(`project folder ${dir} is inside the call-coach skill folder; refusing to write metadata there`);
  return dir;
}

function sessionDateFor(state, fallbackIso) {
  const base = state.created ? new Date(state.created) : new Date(fallbackIso);
  return localDate(Number.isNaN(base.getTime()) ? new Date(fallbackIso) : base);
}

function sessionRecord(sess, stoppedAt) {
  return {
    paseo_agent_id: sess.paseo_agent_id,
    host: sess.host,
    started_at: sess.started_at,
    stopped_at: stoppedAt,
    project_dir: sess.project_dir,
  };
}

function validSessionFields(sess) {
  return Boolean(
    sess &&
    typeof sess.paseo_agent_id === "string" && sess.paseo_agent_id.trim() &&
    typeof sess.host === "string" && sess.host.trim() &&
    typeof sess.started_at === "string" && sess.started_at.trim() &&
    typeof sess.project_dir === "string" && sess.project_dir.trim() &&
    typeof sess.date === "string" && ISO_DATE_RE.test(sess.date)
  );
}

function requireAgentId() {
  const id = typeof process.env.PASEO_AGENT_ID === "string" ? process.env.PASEO_AGENT_ID.trim() : "";
  if (!id) die("PASEO_AGENT_ID is not set; refusing to start a coached session without an agent ID");
  if (/[\r\n\0]/.test(id)) die("PASEO_AGENT_ID contains invalid control characters");
  return id;
}

function requireHost() {
  const host = (os.hostname() || "").trim();
  if (!host || /[\r\n\0]/.test(host)) die("cannot determine a valid host name for session metadata");
  return host;
}

function sessionPaths(projectDir, date) {
  if (!ISO_DATE_RE.test(date)) die(`invalid session date ${JSON.stringify(date)}`);
  const home = os.homedir();
  const localDir = path.join(home, ".local");
  const stateDir = path.join(localDir, "state");
  const coachDir = path.join(stateDir, "call-coach");
  const callsDir = path.join(projectDir, "calls");
  const dayDir = path.join(callsDir, date);
  return {
    home,
    localDir,
    stateDir,
    coachDir,
    sessionsFile: path.join(coachDir, "sessions.jsonl"),
    callsDir,
    dayDir,
    sessionFile: path.join(dayDir, "session.json"),
  };
}

function precheckMetadataTargets(paths) {
  let hst;
  try { hst = fs.lstatSync(paths.home); } catch (e) {
    if (e.code === "ENOENT") die(`home folder ${paths.home} does not exist`);
    throw e;
  }
  if (hst.isSymbolicLink()) die(`home folder ${paths.home} is a symlink; refusing to use it`);
  if (!hst.isDirectory()) die(`home folder ${paths.home} is not a folder`);
  if (!WIN && hst.uid !== process.getuid()) die(`home folder ${paths.home} belongs to another user; refusing to use it`);

  if (precheckOptionalDir(paths.localDir, "state root")) {
    if (precheckOptionalDir(paths.stateDir, "state folder")) {
      if (precheckOptionalDir(paths.coachDir, "session state folder")) {
        checkPrivateFile(paths.sessionsFile, "session log file", false);
      }
    }
  }
  if (precheckOptionalDir(paths.callsDir, "calls folder")) {
    if (precheckOptionalDir(paths.dayDir, "call date folder")) {
      checkPrivateFile(paths.sessionFile, "session metadata file", false);
    }
  }
}

function appendPrivateLine(file, line) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    if (!WIN) {
      if (st.uid !== process.getuid()) throw new Error(`${file} belongs to another user`);
      if (st.mode & 0o022) throw new Error(`${file} is writable by group or others`);
      if (st.mode & 0o077) fs.fchmodSync(fd, 0o600);
    }
    const buf = Buffer.from(line, "utf8");
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
  } finally {
    fs.closeSync(fd);
  }
}

function writeProjectSessionFile(paths, record) {
  mkdirPrivate(paths.callsDir);
  checkPrivate(paths.callsDir, "calls folder");
  mkdirPrivate(paths.dayDir);
  checkPrivate(paths.dayDir, "call date folder");
  checkPrivateFile(paths.sessionFile, "session metadata file", true);
  writeJson(paths.sessionFile, record);
}

function appendHostSessionLog(paths, record) {
  mkdirPrivate(paths.localDir);
  checkSafeDir(paths.localDir, "state root");
  mkdirPrivate(paths.stateDir);
  checkSafeDir(paths.stateDir, "state folder");
  mkdirPrivate(paths.coachDir);
  checkPrivate(paths.coachDir, "session state folder");
  checkPrivateFile(paths.sessionsFile, "session log file", true);
  appendPrivateLine(paths.sessionsFile, JSON.stringify(record) + "\n");
}

function writeSessionTargets(p, save, phase, sess, paths, record) {
  const projKey = phase === "start" ? "startProjectWritten" : "stopProjectWritten";
  const logKey = phase === "start" ? "startLogAppended" : "stopLogAppended";
  const persist = () => {
    const cur = readJson(p.state, {});
    save({ ...cur, session: sess });
  };
  if (!sess[projKey]) {
    try {
      writeProjectSessionFile(paths, record);
      sess[projKey] = true;
      persist();
    } catch (e) {
      const partial = sess[logKey] ? ` (already wrote: ${paths.sessionsFile})` : "";
      die(`session ${phase} metadata write failed${partial}: ${paths.sessionFile}: ${e.message}`);
    }
  }
  if (!sess[logKey]) {
    try {
      appendHostSessionLog(paths, record);
      sess[logKey] = true;
      persist();
    } catch (e) {
      const partial = sess[projKey] ? ` (already wrote: ${paths.sessionFile})` : "";
      die(`session ${phase} metadata write failed${partial}: ${paths.sessionsFile}: ${e.message}`);
    }
  }
}

function resolveFleetDir() {
  const explicit = typeof process.env.LOADOUT_FLEET === "string" ? process.env.LOADOUT_FLEET.trim() : "";
  if (explicit) {
    const dir = path.resolve(explicit);
    let st;
    try { st = fs.lstatSync(dir); } catch (e) {
      if (e.code === "ENOENT") die(`LOADOUT_FLEET ${dir} does not exist`);
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) die(`LOADOUT_FLEET ${dir} must be a real folder`);
    return dir;
  }
  const base = WIN
    ? (process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"))
    : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"));
  const dir = path.join(base, "loadout", "fleet");
  let st;
  try { st = fs.lstatSync(dir); } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return null;
  return dir;
}

function loadFleetHosts() {
  const dir = resolveFleetDir();
  if (!dir) return null;
  const file = path.join(dir, "hosts.json");
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) die(`fleet hosts file ${file} is not a regular file; refusing to read it`);
  if (!WIN) {
    if (st.uid !== process.getuid()) die(`fleet hosts file ${file} belongs to another user; refusing to read it`);
    if (st.mode & 0o022) die(`fleet hosts file ${file} is writable by group or others; refusing to read it`);
  }
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
    die(`cannot parse fleet hosts file ${file}: ${e.message}`);
  }
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.hosts)) return null;
  const hosts = doc.hosts.filter((h) => h && typeof h.name === "string" && FLEET_HOST_RE.test(h.name));
  const sourceHost = typeof doc.source_host === "string" && FLEET_HOST_RE.test(doc.source_host) ? doc.source_host : null;
  return { file, sourceHost, hosts };
}

function currentFleetOs() {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return null;
}

function validateHostAlias(value, label) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) return null;
  if (!FLEET_HOST_RE.test(s)) die(`invalid ${label} ${JSON.stringify(s)}: must match ${FLEET_HOST_RE}`);
  return s;
}

function resolveCanonicalFleetHost(values, fleet) {
  const explicit = validateHostAlias(values["fleet-host"] ?? process.env.CALL_COACH_HOST, "fleet host");
  if (explicit) return explicit;
  if (!fleet || !fleet.hosts.length) return null;
  const osName = currentFleetOs();
  const candidates = osName ? fleet.hosts.filter((h) => h.os === osName) : fleet.hosts;
  // The OS name can drift (a macOS Bonjour conflict renamed one host); the Tailscale name is the fleet's.
  const tailnet = spawnSync("tailscale", ["status", "--self", "--json"], { encoding: "utf8", timeout: 10000 });
  let dns = "";
  try { dns = JSON.parse(tailnet.stdout || "{}").Self?.DNSName || ""; } catch {}
  const names = new Set([os.hostname(), dns].map((n) => (n || "").trim().toLowerCase().split(".")[0]).filter(Boolean));
  const matched = candidates.filter((h) => names.has(h.name.toLowerCase()));
  if (matched.length === 1) return matched[0].name;
  if (fleet.hosts.length === 1 && (!osName || fleet.hosts[0].os === osName)) return fleet.hosts[0].name;
  return null;
}

function resolveIntakeTarget(values, sess, fleet) {
  const raw = values["intake-host"] ?? process.env.CALL_COACH_INTAKE_HOST ?? sess?.intake_host;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const trimmed = String(raw).trim();
    if (trimmed === "local") return "local";
    return validateHostAlias(trimmed, "intake host");
  }
  if (fleet?.sourceHost) {
    const entry = fleet.hosts.find((h) => h.name === fleet.sourceHost);
    if (entry?.os === "macos") return entry.name;
  }
  return null;
}

function resolveIntakeNode(values) {
  const raw = values["intake-node"] ?? process.env.CALL_COACH_INTAKE_NODE ?? "node";
  const nodeBin = typeof raw === "string" ? raw.trim() : "";
  if (!nodeBin || nodeBin.startsWith("-") || nodeBin.includes("..") || !REMOTE_NODE_RE.test(nodeBin)) {
    die(`invalid intake node command ${JSON.stringify(raw)}`);
  }
  return nodeBin;
}

function resolveSshIdentity(values) {
  const raw = values["ssh-identity"] ?? process.env.CALL_COACH_SSH_IDENTITY;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const keyPath = path.resolve(String(raw).trim());
  let st;
  try { st = fs.lstatSync(keyPath); } catch (e) {
    if (e.code === "ENOENT") die(`SSH identity file ${keyPath} does not exist`);
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) die(`SSH identity file ${keyPath} is not a regular file; refusing to use it`);
  if (!WIN) {
    if (st.uid !== process.getuid()) die(`SSH identity file ${keyPath} belongs to another user; refusing to use it`);
    if (st.mode & 0o077) die(`SSH identity file ${keyPath} is accessible by group or others; refusing to use it (chmod 600 it first)`);
  }
  return keyPath;
}

function epochSeconds(iso, label) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) die(`invalid ${label} timestamp: ${iso}`);
  return Math.floor(ms / 1000);
}

function intakeRow(sess, fleetHost, stoppedAt) {
  const start = epochSeconds(sess.started_at, "started_at");
  return {
    agentId: sess.paseo_agent_id,
    host: fleetHost,
    start,
    end: Math.max(start + 1, epochSeconds(stoppedAt, "stopped_at")),
  };
}

function intakeLocalPaths() {
  const home = os.homedir();
  const libDir = path.join(home, "Library");
  const appSupportDir = path.join(libDir, "Application Support");
  const pipelineDir = path.join(appSupportDir, "calls-pipeline");
  const inboxDir = path.join(pipelineDir, "inbox");
  return {
    home,
    libDir,
    appSupportDir,
    pipelineDir,
    inboxDir,
    inboxFile: path.join(inboxDir, "coach-sessions.jsonl"),
  };
}

function appendIntakeRowLocal(row) {
  if (process.platform !== "darwin") {
    die("local intake inbox (~/Library/Application Support/calls-pipeline/inbox/coach-sessions.jsonl) requires macOS; pass the intake Mac SSH alias via --intake-host or CALL_COACH_INTAKE_HOST");
  }
  if (row.end <= row.start) die("invalid timestamps");
  const ip = intakeLocalPaths();
  checkSafeDir(ip.home, "home folder");
  mkdirPrivate(ip.libDir);
  checkSafeDir(ip.libDir, "Library folder");
  mkdirPrivate(ip.appSupportDir);
  checkSafeDir(ip.appSupportDir, "Application Support folder");
  mkdirPrivate(ip.pipelineDir);
  checkPrivate(ip.pipelineDir, "calls-pipeline folder");
  mkdirPrivate(ip.inboxDir);
  checkPrivate(ip.inboxDir, "calls-pipeline inbox folder");
  checkPrivateFile(ip.inboxFile, "intake inbox file", true);
  appendPrivateLine(ip.inboxFile, JSON.stringify(row) + "\n");
}

function appendIntakeRowSsh(alias, row, values) {
  const nodeBin = resolveIntakeNode(values);
  const identity = resolveSshIdentity(values);
  const sshArgs = [...SSH_BASE_OPTIONS];
  if (identity) sshArgs.push("-i", identity, "-o", "IdentitiesOnly=yes");
  // Through a login shell: a non-interactive SSH session often lacks the PATH entry where node lives.
  sshArgs.push("--", alias, `exec "$SHELL" -lc 'exec "$0" -e "$1"' ${nodeBin} '${REMOTE_INTAKE_APPEND_JS}'`);
  const payload = JSON.stringify(row) + "\n";
  const r = spawnSync("ssh", sshArgs, { input: payload, encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (r.error) {
    die(`intake SSH transport to ${alias} failed (call cleanup and local session metadata completed): ${r.error.message}`);
  }
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || "").trim().slice(0, 300);
    die(`intake SSH transport to ${alias} failed with exit ${r.status} (call cleanup and local session metadata completed)${detail ? `: ${detail}` : ""}`);
  }
}

function prepareSessionStart(values, state) {
  const projectDir = resolveProjectDir(values.project, "poll");
  if (values.standalone) {
    if (process.env.PASEO_AGENT_ID || state.session) die("--standalone cannot be used with a Paseo identity or session");
    if (state.stopped || (state.standaloneProject && !samePath(projectDir, state.standaloneProject))) {
      die("standalone call is stopped or belongs to another project; use a new call folder");
    }
    return { standaloneProject: projectDir };
  }
  if (state.standaloneProject) die("active standalone call requires poll --standalone");
  const fleet = loadFleetHosts();
  const explicitFleetHost = validateHostAlias(values["fleet-host"], "fleet host");
  const fleetHost = explicitFleetHost || resolveCanonicalFleetHost(values, fleet);
  const rawIntake = values["intake-host"] ?? process.env.CALL_COACH_INTAKE_HOST;
  const intakeHost = rawIntake !== undefined && String(rawIntake).trim() !== ""
    ? (String(rawIntake).trim() === "local" ? "local" : validateHostAlias(rawIntake, "intake host"))
    : null;
  if (state.session) {
    if (state.session.paseo_agent_id !== requireAgentId()) die("existing call belongs to a different coach");
    if (!validSessionFields(state.session)) die("existing session metadata in call state is incomplete or corrupt; refusing to fabricate fields");
    if (state.session.stopped_at !== null) die("session in this call folder is already stopped; use a new --call name or --dir for a new call");
    if (!samePath(projectDir, state.session.project_dir)) {
      die(`poll --project ${projectDir} does not match active session project ${state.session.project_dir}`);
    }
    const paths = sessionPaths(state.session.project_dir, state.session.date);
    if (!state.session.startProjectWritten || !state.session.startLogAppended) precheckMetadataTargets(paths);
    return { existing: true, projectDir: state.session.project_dir, date: state.session.date, paths, fleetHost, intakeHost };
  }
  const paseo_agent_id = requireAgentId();
  const host = requireHost();
  const now = new Date().toISOString();
  const date = sessionDateFor(state, now);
  const paths = sessionPaths(projectDir, date);
  precheckMetadataTargets(paths);
  return { existing: false, paseo_agent_id, host, projectDir, date, paths, fleetHost, intakeHost };
}

function startSessionMetadata(p, state, save, prep) {
  if (prep.standaloneProject) {
    save({ ...state, standaloneProject: prep.standaloneProject });
    return;
  }
  let sess;
  if (prep.existing) {
    sess = { ...state.session };
    if (sess.startProjectWritten && sess.startLogAppended) return sess;
  } else {
    const started_at = new Date().toISOString();
    sess = {
      paseo_agent_id: prep.paseo_agent_id,
      host: prep.host,
      started_at,
      stopped_at: null,
      project_dir: prep.projectDir,
      date: prep.date,
      fleet_host: prep.fleetHost || null,
      intake_host: prep.intakeHost || null,
      startProjectWritten: false,
      startLogAppended: false,
      stopProjectWritten: false,
      stopLogAppended: false,
      stopIntakeAppended: false,
    };
  }
  const record = sessionRecord(sess, null);
  writeSessionTargets(p, save, "start", sess, prep.paths, record);
  return sess;
}

function stopSessionMetadata(p, state, save, values, hadPoll) {
  if (!state.session) {
    if (hadPoll) die("session metadata missing from call state; non-metadata cleanup completed, refusing to fabricate stop metadata");
    return;
  }
  if (!validSessionFields(state.session)) {
    die("session metadata in call state is incomplete or corrupt; non-metadata cleanup completed, refusing to fabricate fields");
  }
  const sess = { ...state.session };
  const projectDir = resolveProjectDir(values.project, "stop");
  if (!samePath(projectDir, sess.project_dir)) {
    die(`stop --project ${projectDir} does not match started session project ${sess.project_dir}; non-metadata cleanup completed, session stop metadata not written`);
  }
  const localDone = sess.stopped_at !== null && sess.stopProjectWritten && sess.stopLogAppended;
  if (localDone && sess.stopIntakeAppended) return;

  const paths = sessionPaths(sess.project_dir, sess.date);
  if (!localDone) precheckMetadataTargets(paths);
  const stoppedAt = typeof sess.stopped_at === "string" && sess.stopped_at.trim()
    ? sess.stopped_at
    : new Date().toISOString();
  sess.stopped_at = stoppedAt;
  if (!localDone) {
    const record = sessionRecord(sess, stoppedAt);
    writeSessionTargets(p, save, "stop", sess, paths, record);
  }
  if (!sess.stopIntakeAppended) {
    const fleet = loadFleetHosts();
    const explicitStopFleet = validateHostAlias(values["fleet-host"], "fleet host");
    if (sess.fleet_host && explicitStopFleet && explicitStopFleet !== sess.fleet_host) {
      die(`stop --fleet-host ${explicitStopFleet} does not match started session fleet host ${sess.fleet_host}; call cleanup and local session metadata completed, intake row not written`);
    }
    const fleetHost = sess.fleet_host || resolveCanonicalFleetHost(values, fleet);
    if (!fleetHost) {
      die("cannot determine canonical fleet host name for intake row (call cleanup and local session metadata completed); pass --fleet-host <name>, set CALL_COACH_HOST, or ensure private fleet hosts.json matches this host");
    }
    const intakeTarget = resolveIntakeTarget(values, sess, fleet);
    if (!intakeTarget) {
      die("cannot determine intake Mac target (call cleanup and local session metadata completed); pass --intake-host <ssh-alias|local>, set CALL_COACH_INTAKE_HOST, or configure a macOS source_host in private fleet hosts.json");
    }
    const row = intakeRow(sess, fleetHost, stoppedAt);
    if (intakeTarget === "local" || intakeTarget === fleetHost) {
      try {
        appendIntakeRowLocal(row);
      } catch (e) {
        die(`local intake append failed (call cleanup and local session metadata completed): ${e.message}`);
      }
    } else {
      appendIntakeRowSsh(intakeTarget, row, values);
    }
    sess.fleet_host = fleetHost;
    sess.stopIntakeAppended = true;
    const cur = readJson(p.state, {});
    save({ ...cur, session: sess });
  }
}

// ---------- tailnet address ----------
function tailnetAddress() {
  const r = spawnSync("tailscale", ["ip", "-4"], { encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0) {
    die(`cannot read the tailnet address: \`tailscale ip -4\` ${r.error ? `did not run (${r.error.code})` : `exited ${r.status}`}. Start Tailscale or put its CLI on PATH; the page is never served on other addresses.`);
  }
  const ip = r.stdout.split(/\s+/).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x));
  const [a, b] = (ip || "").split(".").map(Number);
  if (!ip || a !== 100 || b < 64 || b > 127) die(`\`tailscale ip -4\` gave no tailnet (100.64.0.0/10) address: ${JSON.stringify(r.stdout.trim())}`);
  return ip;
}

// ---------- page ----------
function renderBody(src) {
  const inline = (s) => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  let title = "Call";
  const out = [];
  let list = null, say = null, dont = false;
  // A bullet with `~ ` lines under it becomes a fold: the bullet is the headline, the `~ ` lines open on a tap.
  const item = (x) => {
    if (!x.more.length) return `<li>${inline(x.text)}</li>`;
    const more = x.more.map((m) => `<li${/^(\*\*)?say:/i.test(m) ? ' class="sayit"' : ""}>${inline(m)}</li>`).join("");
    // The point being discussed (marked ▶) opens by default.
    return `<li class="fold"><details${/^\s*▶/.test(x.text) ? " open" : ""}><summary>${inline(x.text)}</summary><ul>${more}</ul></details></li>`;
  };
  const flush = () => {
    if (say) { out.push(`<div class="say">${say.map(inline).join("<br>")}</div>`); say = null; }
    if (list) { out.push(`<ul${dont ? ' class="stop"' : ""}>${list.map(item).join("")}</ul>`); list = null; }
  };
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.startsWith("# ")) { flush(); title = line.slice(2).trim(); out.push(`<h1>${inline(title)}</h1>`); continue; }
    if (line.startsWith("## ")) { flush(); const h = line.slice(3).trim(); dont = /^don'?t\b/i.test(h); out.push(`<h2>${inline(h)}</h2>`); continue; }
    if (/^\s*~ /.test(line)) {
      if (say) flush();
      if (!list) list = [{ text: "More", more: [] }]; // a `~ ` line with no bullet above folds under "More"
      list.at(-1).more.push(line.replace(/^\s*~ /, ""));
      continue;
    }
    if (line.startsWith(">")) { if (list) flush(); (say ??= []).push(line.replace(/^>\s?/, "")); continue; }
    if (/^[-*] /.test(line)) { if (say) flush(); (list ??= []).push({ text: line.slice(2), more: [] }); continue; }
    flush();
    if (line.startsWith("! ")) out.push(`<p class="stop">${inline(line.slice(2))}</p>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return { title, body: out.join("\n") };
}

function pageHtml({ title, body }, rev, token) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{margin:0;font:16px/1.45 -apple-system,"Segoe UI",Roboto,sans-serif;color:#14212b}
.w{max-width:900px;margin:0 auto;padding:140px 20px 40px}
h1{font-size:20px;margin:0 0 8px}
h2{font-size:14px;text-transform:uppercase;letter-spacing:.5px;color:#fff;background:#0f5d7a;margin:18px 0 6px;padding:5px 10px;border-radius:6px}
.say{background:#fff3c4;padding:8px 12px;border-radius:8px;margin:6px 0}
.stop{color:#8a2d0f;font-weight:700}
li{margin:3px 0}
#live{position:fixed;left:0;right:0;top:0;background:#8a2d0f;color:#fff;padding:10px 18px;font-size:17px;z-index:9;display:flex;gap:14px;align-items:center;flex-wrap:wrap}
#live.off{background:#4a4a4a}
#line{flex:1 1 420px;min-width:0}
#line.idle{opacity:.75;font-style:italic}
li.fold{list-style:none;margin-left:-18px}
summary{cursor:pointer}
details ul{margin:4px 0 6px;color:#2f404b;font-size:15px}
li.sayit{background:#fff3c4;border-radius:6px;padding:2px 6px}
#inj{display:flex;gap:6px;align-items:center;flex:0 1 auto;margin-left:auto}
#inj input{width:240px;max-width:52vw;font:inherit;font-size:15px;padding:4px 6px;border:0;border-radius:6px}
#inj button{font:inherit;font-size:15px;padding:4px 10px;border:0;border-radius:6px;cursor:pointer}
#injs{font-size:13px;min-width:3.5em}
</style></head><body>
<div class="w">
${body}
</div>
<div id="live"><div id="line" class="idle">Waiting for the coach's first line.</div><form id="inj" autocomplete="off"><input id="injt" maxlength="${INJECT_MAX_CHARS}" placeholder="Note to the coach (silent)"><button>Send</button><span id="injs"></span></form></div>
<script>
const REV=${JSON.stringify(rev)},TOKEN=${JSON.stringify(token)};
// Notes go to the coach only. The page never shows them back, only "sent". A reload keeps the draft.
// Open folds stay open across the 1 s reloads, keyed by their headline text.
const OK='open:'+location.pathname;let opened=[];try{opened=JSON.parse(sessionStorage.getItem(OK)||'[]')}catch(x){}
document.querySelectorAll('details').forEach(d=>{const k=d.querySelector('summary').textContent;if(opened.includes(k))d.open=true;
  d.addEventListener('toggle',()=>sessionStorage.setItem(OK,JSON.stringify([...document.querySelectorAll('details[open]')].map(x=>x.querySelector('summary').textContent))));});
const injf=document.getElementById('inj'),injt=document.getElementById('injt'),injs=document.getElementById('injs');
injt.value=sessionStorage.getItem('injDraft')||'';
injt.oninput=()=>sessionStorage.setItem('injDraft',injt.value);
injf.onsubmit=async(e)=>{e.preventDefault();const v=injt.value.trim();if(!v)return;injs.textContent='sending';
  try{const r=await fetch('inject',{method:'POST',headers:{'Content-Type':'text/plain','X-Inject-Token':TOKEN},body:v,cache:'no-store'});if(!r.ok)throw Error(r.status);
    injt.value='';sessionStorage.removeItem('injDraft');injs.textContent='sent';}
  catch(x){injs.textContent='not sent ('+x.message+')';}};
// A rewritten page opens at the top, where the current point is. The reload waits while the user reads:
// within 10 s of his own scrolling (wheel, touch, keys or scrollbar), or while he types a note.
history.scrollRestoration='manual';scrollTo(0,0);
let userAt=0,selfScroll=Date.now();
for(const ev of ['wheel','touchmove'])addEventListener(ev,()=>{userAt=Date.now();},{passive:true});
addEventListener('keydown',(e)=>{if(e.target!==injt&&/^(Arrow|Page|Home|End| )/.test(e.key))userAt=Date.now();});
addEventListener('scroll',()=>{if(Date.now()-selfScroll>800)userAt=Date.now();},{passive:true});
const busy=()=>(document.activeElement===injt&&injt.value)||Date.now()-userAt<10000;
let last='',shown=null,ok=Date.now();
const get=async(f)=>{const c=new AbortController(),t=setTimeout(()=>c.abort(),2000);try{const r=await fetch(f+'?'+Date.now(),{cache:'no-store',signal:c.signal});if(!r.ok)throw Error(r.status);return (await r.text()).trim();}finally{clearTimeout(t);}};
// The bar always shows, since it holds the note box; only the line on its left changes.
const show=(h,off,vis)=>{if(shown===h+off+vis)return;shown=h+off+vis;document.getElementById('live').classList.toggle('off',off);
  const e=document.getElementById('line');e.classList.toggle('idle',!vis);e.innerHTML=vis?h:"Waiting for the coach's first line.";};
// Every 0.5 s, one request at a time. OFFLINE only after 4 s without an answer, so one slow request never flaps it.
async function tick(){
  try{last=await get('live.txt');ok=Date.now();show('<b>LIVE:</b> '+last,false,!!last);
    // Never reload under a note being typed or a page being read; the new page loads once he is idle.
    if(!busy()&&await get('rev.txt')!==REV)location.reload();}
  catch(x){if(Date.now()-ok>4000)show('<b>OFFLINE:</b> the coach page is not answering; this line may be stale.'+(last?' Last: '+last:''),true,true);}
  setTimeout(tick,500);
}
// The bar grows when it wraps or holds a long line; keep the page's start below it.
new ResizeObserver(()=>document.querySelector('.w').style.paddingTop=document.getElementById('live').offsetHeight+18+'px').observe(document.getElementById('live'));
tick();
</script></body></html>
`;
}

function cmdPage(values, positionals) {
  const src = positionals[0];
  if (!src) die("page needs a source file: page <source.md>");
  const { p, state, save } = openCall(values);
  // The page sends this with each note; a page from another site cannot read it.
  if (!state.injectToken) { state.injectToken = crypto.randomBytes(24).toString("hex"); save(state); }
  const rev = String(Date.now());
  writeAtomic(p.page, pageHtml(renderBody(fs.readFileSync(src, "utf8")), rev, state.injectToken));
  writeAtomic(p.rev, rev + "\n");
  if (!fs.existsSync(p.live)) writeAtomic(p.live, "");
  console.log(`page written: ${p.page}`);
  if (state.url && ours(state.serverPid, "_server", p.dir)) console.log(`open pages reload within 1 s: ${state.url}`);
}

// ---------- live bar ----------
function cmdLive(values, positionals) {
  const { p } = openCall(values);
  if (!values.clear && fs.existsSync(stopFile(p))) die('call stopping or stopped');
  // "-" reads the line from stdin, so $, quotes and apostrophes reach the bar unchanged.
  const raw = values.clear ? "" : positionals[0] === "-" ? fs.readFileSync(0, "utf8") : positionals.join(" ");
  const text = raw.trim();
  if (!values.clear && !text) die("live needs the line on stdin (live -), or --clear");
  writeAtomic(p.live, text ? escapeHtml(text).replace(/&lt;(\/?b)&gt;/gi, "<$1>") + "\n" : "");
  console.log(text ? `live bar now: ${text}` : "live bar cleared");
}

// ---------- server ----------
async function cmdServe(values) {
  const { p, state, save } = openCall(values);
  if (state.url && ours(state.serverPid, "_server", p.dir)) { console.log(state.url); return; }
  warnIfSwapping();
  const host = tailnetAddress();
  if (!fs.existsSync(p.page)) console.error("call-coach: no page yet; run `page` before giving out the URL");
  if (!fs.existsSync(p.live)) writeAtomic(p.live, "");
  fs.rmSync(p.server, { force: true });
  const pid = spawnDetached([process.execPath, SCRIPT, "_server", "--dir", p.dir, "--host", host], path.join(p.dir, "server.log"));
  for (let i = 0; i < 100; i++) {
    const s = readJson(p.server, null);
    if (s?.port) {
      const url = `http://${host}:${s.port}/`;
      save({ ...state, serverPid: pid, host, port: s.port, url });
      console.log(url);
      return;
    }
    if (!alive(pid)) break;
    await sleep(100);
  }
  die(`the server did not start; see ${path.join(p.dir, "server.log")}`);
}

function runServer(values) {
  const p = callPaths(path.resolve(values.dir));
  const root = path.resolve(p.site);
  const types = { ".html": "text/html; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" };
  const fail = (res, code) => { if (!res.headersSent) res.writeHead(code, { "Cache-Control": "no-store" }); res.end(); };
  // No request may stop the server: every error becomes a 4xx or 5xx answer.
  const server = http.createServer((req, res) => {
    try {
      if (req.method === "POST") return void receiveNote(p, req, res, fail, `${values.host}:${server.address().port}`).catch(() => fail(res, 500));
      if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405);
      let rel;
      try { rel = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { return fail(res, 400); }
      if (rel.includes("\0")) return fail(res, 400);
      if (rel.endsWith("/")) rel += "index.html";
      const file = path.resolve(root, "." + rel);
      if (!file.startsWith(root + path.sep)) return fail(res, 404);
      fs.readFile(file, (err, data) => {
        if (err) return fail(res, ["ENOENT", "ENOTDIR", "EISDIR"].includes(err.code) ? 404 : 500);
        res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
        res.end(req.method === "HEAD" ? undefined : data);
      });
    } catch {
      fail(res, 500);
    }
  });
  server.listen(0, values.host, () => {
    writeJson(p.server, { pid: process.pid, host: values.host, port: server.address().port });
  });
  setTimeout(() => process.exit(0), TTL_HOURS * 3600e3).unref();
}

// A silent note from the page: POST /inject from this page only (same Host and Origin, the page's
// token), plain text, appended as {ts,text} to inject.jsonl outside the served folder. Never rendered.
async function receiveNote(p, req, res, fail, hostPort) {
  let rel;
  try { rel = new URL(req.url, "http://x").pathname; } catch { return fail(res, 400); }
  if (rel !== "/inject") return fail(res, 404);
  const host = req.headers.host, origin = req.headers.origin;
  if (host !== hostPort || (origin && origin !== `http://${hostPort}`)) {
    // Through the host's own `tailscale serve` (see `share`), the page's origin is https://<name>.ts.net[:port].
    // Accept that only for a serve entry that proxies to this server, so other sites still get 403.
    const served = await servedOrigins(`http://${hostPort}`);
    if (!served.hosts.has(host) || (origin && !served.origins.has(origin))) return fail(res, 403);
  }
  const want = String(readJson(p.state, {})?.injectToken || "");
  const got = String(req.headers["x-inject-token"] || "");
  const a = Buffer.from(got), b = Buffer.from(want);
  if (!want || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return fail(res, 403);
  const chunks = [];
  let size = 0, over = false;
  req.on("data", (c) => { size += c.length; if (size > INJECT_MAX_BYTES) over = true; else chunks.push(c); });
  req.on("error", () => fail(res, 400));
  req.on("end", () => {
    try {
      if (over) return fail(res, 413);
      const text = Buffer.concat(chunks).toString("utf8")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\s*\n\s*/g, " / ").trim().slice(0, INJECT_MAX_CHARS);
      if (!text) return fail(res, 400);
      const line = JSON.stringify({ ts: new Date().toISOString(), text }) + "\n";
      let have = 0;
      try { have = fs.statSync(p.inject).size; } catch (e) { if (e.code !== "ENOENT") throw e; }
      if (have + Buffer.byteLength(line) > INJECT_FILE_CAP) return fail(res, 507);
      fs.appendFileSync(p.inject, line, { mode: 0o600 });
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
    } catch {
      fail(res, 500);
    }
  });
}

// ---------- tailscale serve ----------
function serveStatus() {
  const r = spawnSync("tailscale", ["serve", "status", "--json"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout || "{}"); } catch { return null; }
}

// Serve entries ("name.ts.net:port" -> path -> handler) that proxy to `target`.
function serveMounts(status, target) {
  const out = [];
  for (const [key, web] of Object.entries(status?.Web || {})) {
    for (const [mount, h] of Object.entries(web?.Handlers || {})) {
      if (typeof h?.Proxy === "string" && h.Proxy.replace(/\/+$/, "") === target) out.push({ key, mount, funnel: Boolean(status?.AllowFunnel?.[key]) });
    }
  }
  return out;
}

// Cached for 5 s, read only when a note does not come straight to the tailnet address.
let servedCache = { at: 0, target: "", value: { hosts: new Set(), origins: new Set() } };
async function servedOrigins(target) {
  if (servedCache.target === target && Date.now() - servedCache.at < 5000) return servedCache.value;
  const status = await new Promise((resolve) => {
    execFile("tailscale", ["serve", "status", "--json"], { timeout: 10000, windowsHide: true }, (e, out) => {
      try { resolve(e ? null : JSON.parse(out || "{}")); } catch { resolve(null); }
    });
  });
  const hosts = new Set(), origins = new Set();
  for (const m of serveMounts(status, target)) {
    if (m.funnel) continue; // a public Funnel mount never counts as the page's own origin
    const bare = m.key.replace(/:443$/, "");
    for (const h of new Set([m.key, bare])) { hosts.add(h); origins.add(`https://${h}`); }
  }
  servedCache = { at: Date.now(), target, value: { hosts, origins } };
  return servedCache.value;
}

// Changing the serve config needs the Tailscale operator; where this user is not it, try `sudo -n` (never prompts).
function serveChange(args) {
  const opts = { encoding: "utf8", windowsHide: true, timeout: 20000 };
  let r = spawnSync("tailscale", ["serve", ...args], opts);
  if ((r.status !== 0 || r.error) && process.platform !== "win32" && /access denied|sudo/i.test(`${r.stderr}${r.stdout}`)) {
    r = spawnSync("sudo", ["-n", "tailscale", "serve", ...args], opts);
  }
  return r;
}

async function cmdShare(values) {
  const { p, state, save } = openCall(values);
  if (!state.url || !ours(state.serverPid, "_server", p.dir)) die("share needs a running page server; run `serve` first");
  const port = Number(values.https);
  if (!Number.isInteger(port) || port < 1 || port > 65535) die("share needs --https <port>: a port of this host's tailscale serve that the user's device can reach");
  const mount = values.path || `/coach-${path.basename(p.dir)}`;
  if (!/^\/[\w.-]+$/.test(mount)) die("--path takes one plain segment such as /coach");
  const target = `http://${state.host}:${state.port}`;
  let before = serveStatus();
  if (!before) die("cannot read `tailscale serve status --json`");
  if (Object.entries(before.AllowFunnel || {}).some(([k, on]) => on && k.endsWith(`:${port}`))) die(`port ${port} is public through Tailscale Funnel; pick a tailnet-only port`);
  // One mount per call: drop the earlier one (another port, or a dead server's port) before adding this one.
  if (state.serveMount) {
    const n = unshare(state);
    if (n) console.error(n);
    delete state.serveMount;
    save(state);
    before = serveStatus() || before;
  }
  for (const [key, web] of Object.entries(before.Web || {})) {
    if (!key.endsWith(`:${port}`)) continue;
    if (before.AllowFunnel?.[key]) die(`${key} is public through Tailscale Funnel; pick a tailnet-only port`);
    const h = web?.Handlers?.[mount];
    if (!h || h.Proxy?.replace(/\/+$/, "") === target) continue;
    // A mount left by an earlier call (stopped, or added by hand) that proxies to a dead port on this host is stale: replace it.
    const old = /^http:\/\/([^/:]+):(\d+)\/?$/.exec(h.Proxy || "");
    const stale = old && [state.host, "127.0.0.1", "localhost"].includes(old[1]) && (await portRefused(old[1], Number(old[2])));
    if (!stale) die(`${key}${mount} already serves something else; pick another --path`);
    const r = serveChange([`--https=${port}`, `--set-path=${mount}`, "off"]);
    if (r.error || r.status !== 0) die(`could not remove the stale mount ${key}${mount} -> ${h.Proxy}: ${(r.stderr || r.stdout || r.error?.message || "").trim()}`);
    console.error(`removed the stale mount ${key}${mount} -> ${h.Proxy} (nothing listens there)`);
  }
  const r = serveChange(["--bg", `--https=${port}`, `--set-path=${mount}`, target]);
  if (r.error || r.status !== 0) die(`tailscale serve failed: ${(r.stderr || r.stdout || r.error?.message || "").trim()}`);
  const m = serveMounts(serveStatus(), target).find((x) => x.mount === mount && x.key.endsWith(`:${port}`));
  if (!m) die("the serve mount did not appear in `tailscale serve status`");
  if (m.funnel) { console.error(unshare({ serveMount: { port, mount, target, url: m.key } })); die(`${m.key} is public through Tailscale Funnel; the mount was removed again`); }
  const url = `https://${m.key.replace(/:443$/, "")}${mount}/`;
  save({ ...readJson(p.state, state), serveMount: { port, mount, target, url } });
  console.log(url);
}

function unshare(state) {
  const m = state.serveMount;
  if (!m) return null;
  const r = serveChange([`--https=${m.port}`, `--set-path=${m.mount}`, "off"]);
  const left = serveMounts(serveStatus(), m.target).some((x) => x.mount === m.mount && x.key.endsWith(`:${m.port}`));
  if (left) return `WARNING: ${m.url} is still mounted (${(r.stderr || r.stdout || "").trim()}); remove it with: tailscale serve --https=${m.port} --set-path=${m.mount} off`;
  return `removed the serve mount ${m.url}`;
}

// ---------- poller ----------
function npmDirs() {
  const run = (args) => {
    const r = spawnSync("npm", args, { encoding: "utf8", shell: WIN, windowsHide: true });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const dirs = [];
  const globalRoot = run(["root", "-g"]);
  if (globalRoot) dirs.push(path.join(globalRoot, "playwright-core"), path.join(globalRoot, "playwright", "node_modules", "playwright-core"));
  const cache = run(["config", "get", "cache"]);
  if (cache) {
    const npx = path.join(cache, "_npx");
    let entries = [];
    try { entries = fs.readdirSync(npx); } catch (e) { if (e.code !== "ENOENT") throw e; }
    for (const e of entries) dirs.push(path.join(npx, e, "node_modules", "playwright-core"));
  }
  return dirs;
}

function findPlaywright(explicit) {
  const tried = [];
  const versionOf = (dir) => readJson(path.join(dir, "package.json"), null)?.version;
  const given = explicit || process.env.CALL_COACH_PLAYWRIGHT;
  if (given) {
    if (versionOf(given)) return given;
    die(`no playwright-core package at ${given} (from ${explicit ? "--playwright" : "CALL_COACH_PLAYWRIGHT"})`);
  }
  for (const from of [path.join(process.cwd(), "x"), SCRIPT]) {
    try { return path.dirname(createRequire(from).resolve("playwright-core/package.json")); } catch { tried.push(`require from ${path.dirname(from)}`); }
  }
  const found = npmDirs().filter((d) => versionOf(d));
  tried.push("npm global root", "npx cache");
  if (!found.length) {
    die(`playwright-core not found (tried: ${tried.join(", ")}). Install it with \`npm install -g playwright-core\`, or pass --playwright <dir> or set CALL_COACH_PLAYWRIGHT to its package folder.`);
  }
  const key = (d) => versionOf(d).split(/[.-]/).slice(0, 3).map((n) => Number(n) || 0);
  found.sort((a, b) => { const x = key(a), y = key(b); return (y[0] - x[0]) || (y[1] - x[1]) || (y[2] - x[2]); });
  return found[0];
}

// Try the browser the owner named, then Playwright's own build, then installed Chrome and Edge.
async function launchBrowser(chromium, named) {
  const choice = named || process.env.CALL_COACH_BROWSER;
  const base = { headless: true, handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false };
  const tries = choice
    ? [[choice, /[\\/]/.test(choice) ? { executablePath: choice } : { channel: choice }]]
    : [["Playwright's bundled browser", {}], ["Chrome (channel chrome)", { channel: "chrome" }], ["Edge (channel msedge)", { channel: "msedge" }]];
  const errors = [];
  for (const [label, extra] of tries) {
    try { return { browser: await chromium.launch({ ...base, ...extra }), label }; } catch (e) {
      errors.push(`${label}: ${String(e.message).split("\n")[0]}`);
    }
  }
  throw new Error(`no browser could start. ${errors.join("; ")}. Install Chrome, run \`npx playwright-core install chromium-headless-shell\`, or set --browser / CALL_COACH_BROWSER to a Chromium executable or channel.`);
}

function makeSink(p) {
  const known = new Map();
  if (fs.existsSync(p.lines)) {
    for (const l of fs.readFileSync(p.lines, "utf8").split("\n")) if (l.trim()) { const s = JSON.parse(l); known.set(s.id, s); }
  }
  return {
    get size() { return known.size; },
    add(segments) {
      const fresh = [];
      for (const s of segments) {
        const before = known.get(s.id);
        if (!s.text || before?.text === s.text) continue;
        const row = { ...s, epoch: before ? before.epoch || 0 : s.epoch || 0 };
        known.set(s.id, row); fresh.push(row);
      }
      if (!fresh.length) return 0;
      fs.appendFileSync(p.lines, fresh.map((s) => JSON.stringify(s) + "\n").join(""), { mode: 0o600 });
      return fresh.length;
    },
  };
}

// Read link.txt only if it is a regular file this user owns; make it owner-only first.
function takeLink(p) {
  let st;
  try { st = fs.lstatSync(p.link); } catch (e) {
    if (e.code === "ENOENT") die(`no link file: write the live-share link with your file-write tool to ${p.link}, never in a shell command`);
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) die(`${p.link} is not a regular file; refusing it`);
  if (!WIN) {
    if (st.uid !== process.getuid()) die(`${p.link} belongs to another user; refusing it`);
    if (st.mode & 0o077) fs.chmodSync(p.link, 0o600);
  }
  const url = fs.readFileSync(p.link, "utf8").trim();
  if (!url) { fs.rmSync(p.link, { force: true }); die(`${p.link} was empty; write the link again`); }
  return url;
}

async function cmdPoll(values, positionals) {
  const { p, state, save } = openCall(values);
  if (values.status) {
    const s = readJson(p.poll, null);
    if (state.stopped) { console.log('call stopped'); return; }
    if (s && state.pollerPid && !ours(state.pollerPid, '_poller', p.dir) && !['error','stopped'].includes(s.state)) {
      console.log('poller exited without terminal status; private inputs retained'); return;
    }
    console.log(s ? `${s.state}; wake: ${s.wake ?? "not armed"}; relink: ${fs.existsSync(path.join(p.dir, "relink.request")) && s.relink !== "checking" ? "queued" : s.relink ?? "none"}${s.message ? `: ${s.message}` : ""} (${s.segments ?? 0} segments, updated ${s.at})` : "no poller has run in this call folder");
    return;
  }
  const sourceName = values.source || state.source || "otter";
  const source = SOURCES[sourceName];
  if (!source) die(`unknown source ${sourceName}; known: ${Object.keys(SOURCES).join(", ")}`);
  if (values.replay) {
    const prep = prepareSessionStart(values, state);
    // One saved response body, or JSON lines of response bodies and WebSocket messages in order.
    const text = fs.readFileSync(values.replay, "utf8");
    let bodies;
    try { bodies = [JSON.parse(text)]; } catch { bodies = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)); }
    const reader = source.reader(), sink = makeSink(p);
    let segs = 0;
    const batches = [];
    for (const body of bodies) { const s = reader.read(body); if (s) { segs += s.length; batches.push(s); } }
    const step = reader.mismatch ? "; a live update was out of step (the poller would reload)" : "";
    if (!segs) die(`${values.replay} holds no ${sourceName} transcript${step}`);
    startSessionMetadata(p, state, save, prep);
    let added = 0;
    for (const s of batches) added += sink.add(s);
    console.log(`replayed ${segs} segment updates through ${sourceName}, ${added} new or changed${step}`);
    return;
  }
  // The link never appears in a command line (the agent's shell command included), since other users
  // can read process arguments. The agent writes it with its file-write tool to link.txt.
  if (positionals.length) die(`never pass the live-share link in a command; write it with your file-write tool to ${p.link}, then run poll`);
  if (ours(state.pollerPid, "_poller", p.dir)) die(`a poller is already running (pid ${state.pollerPid}); run stop first`);
  warnIfSwapping();
  const prep = prepareSessionStart(values, state);
  if (!values.standalone) {
    let problem; try { problem = inspectCoach(prep.paseo_agent_id ?? state.session?.paseo_agent_id); } catch { problem = 'Paseo JS CLI unavailable'; }
    if (problem) die(problem);
  }
  const url = takeLink(p);
  const named = Object.entries(SOURCES).find(([, s]) => s.match(url));
  if (!named) die(`no transcript source reads the link in ${p.link}; known: ${Object.keys(SOURCES).join(", ")}`);
  const pwDir = findPlaywright(values.playwright);
  startSessionMetadata(p, state, save, prep);
  save({ ...readJson(p.state, state), shareUrl: url, source: named[0] });
  fs.rmSync(p.link, { force: true });
  fs.rmSync(p.poll, { force: true });
  const wrap = (values.wrap || "").trim().split(/\s+/).filter(Boolean);
  const argv = [...wrap, process.execPath, SCRIPT, "_poller", "--dir", p.dir, "--playwright", pwDir, "--stale", String(values.stale || 45)];
  if (values.browser) argv.push("--browser", values.browser);
  const pid = spawnDetached(argv, path.join(p.dir, "poll.log"));
  save({ ...readJson(p.state, state), pollerPid: pid, wrap: wrap.join(" ") || undefined });
  console.log(`poller started (pid ${pid}${wrap.length ? `, through ${wrap.join(" ")}` : ""}); waiting up to 60 s for the first lines`);
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    const s = readJson(p.poll, null);
    if (s && (s.state === "revoked" || s.state === "error")) die(`poller ${s.state}: ${s.message}`, 3);
    if (!values.standalone && s?.state === 'listening' && s.wake === 'armed') { console.log('listening; coach wake armed'); return; }
    if (s?.segments > 0) { console.log(`listening through ${s.browser}: ${s.segments} transcript segments so far`); return; }
    if (!alive(pid)) die(`the poller exited; see ${path.join(p.dir, "poll.log")}`, 3);
  }
  const s = readJson(p.poll, null);
  console.log(`no transcript lines yet (poller: ${s ? s.state : "starting"}). Check that recording has started; \`next\` reports new lines.`);
}

// Delivery is a hint. Only ack commits offsets; a lost hint, failed turn or stale ack
// cannot discard input. One writer (the scoped coach) owns the batch file.
const eventFile = p => path.join(p.dir, 'events.json');
const statusFile = p => path.join(p.dir, 'status.jsonl');
const stopFile = p => path.join(p.dir, 'stopping');
const streams = p => [['status', statusFile(p), 'statusOffset'], ['note', p.inject, 'injectOffset'], ['fact', p.facts, 'factsOffset'], ['transcript', p.lines, 'offset']];
const lifecycle = new Set(['source revoked', 'source error', 'lifetime elapsed', 'replacement attached', 'replacement rejected', 'watch error']);
const wakeText = 'Call-coach event: read pending in your existing private call folder; apply, ack and end this turn.';
function eventState(p) {
  // Never expose JSON.parse errors: modern Node quotes the private input in them.
  try {
    const saved = readJson(eventFile(p), undefined);
    const value = saved === undefined ? {cursor: readJson(cursorFile(p, 'live'), {})} : saved;
    const valid = c => c && typeof c === 'object' && !Array.isArray(c) && streams(p).every(([,file,k]) =>
      !c[k+'Chars'] && (c[k] === undefined || Number.isSafeInteger(c[k]) && c[k] >= 0 && c[k] <= sizeOfPath(file)));
    if (!valid(value.cursor) || (value.batch !== undefined || value.end !== undefined) &&
      (!valid(value.end) || !streams(p).every(([, ,k]) => (value.end[k] || 0) >= (value.cursor[k] || 0)) ||
       !value.batch?.token || !Array.isArray(value.batch.rows) || !value.batch.rows.length ||
       !value.batch.rows.every(r => typeof r.text === 'string' && streams(p).some(([kind]) => kind === r.kind)) )) throw Error();
    return value;
  } catch { throw Error('invalid private event state'); }
}
function checkCoach(state) {
  if (state.stopped) die('this call is stopped');
  if (state.session && state.session.paseo_agent_id !== requireAgentId()) die('wrong coach for this call');
}
function paseoCli() {
  if (!WIN) return ['paseo'];
  // npm's Windows .cmd shim needs a shell. Use only its package-declared JS bin.
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const root of [path.join(dir, 'node_modules'), path.dirname(dir)]) {
      const pkg = path.join(root, '@getpaseo', 'cli');
      const bin = readJson(path.join(pkg, 'package.json'), {})?.bin?.paseo;
      if (typeof bin === 'string' && isInsideDir(path.resolve(pkg, bin), pkg) && fs.existsSync(path.resolve(pkg, bin))) return [process.execPath, path.resolve(pkg, bin)];
    }
  }
  throw Error('Paseo JS CLI unavailable');
}
function inspectCoach(id) {
  if (!id || id !== process.env.PASEO_AGENT_ID || !process.env.PASEO_AGENT_CWD) return 'coach identity mismatch';
  const [bin,...args] = paseoCli();
  const r = spawnSync(bin, [...args, 'agent', 'inspect', id, '--json'], {encoding:'utf8',timeout:5000,maxBuffer:65536,windowsHide:true});
  if (r.status !== 0) return /not.found|no matching agent|unknown agent/i.test(r.stderr || r.stdout) ? 'coach missing' : 'inspect unavailable';
  let row; try { row = JSON.parse(r.stdout); } catch { return 'inspect unavailable'; }
  if (!row || row.Archived === true) return 'coach archived or missing';
  return row.Id === id && row.Archived === false && row.Cwd && samePath(row.Cwd, process.env.PASEO_AGENT_CWD) ? null : 'coach identity mismatch';
}
function armWake(p, state, report) {
  if (!state.session) { report({wake:'standalone: no automatic wake'}); return () => {}; }
  const id = state.session.paseo_agent_id;
  let watcher, timer, child, disabled = false, retry = 0, inspectFailures = 0, lastAck, due = 0;
  const cancel = () => { clearTimeout(timer); timer = null; watcher?.close(); child?.kill(); child = null; };
  const disarm = reason => { disabled = true; cancel(); report({wake:'disarmed: ' + reason}); };
  const schedule = () => { if (!timer && !child && !disabled) timer = setTimeout(() => dispatch(false), Math.max(1000, due - Date.now())); };
  function dispatch(final) {
    timer = null;
    if (disabled || fs.existsSync(stopFile(p))) return;
    try {
      if (fs.existsSync(path.join(p.dir,'events.invalid'))) { disarm('invalid private input'); return; }
      const {cursor,batch,ack} = eventState(p);
      if (!final && !batch && !streams(p).some(([,file,k]) => sizeOfPath(file) > (cursor[k] || 0))) {
        lastAck = ack; due = retry = 0; report({wake:'armed'}); return;
      }
      if (lastAck !== ack) retry = 0;
      lastAck = ack;
      const problem = inspectCoach(id); // immediately before every send, including final/retry
      if (problem) {
        if (!final && problem === 'inspect unavailable' && ++inspectFailures < 3) {
          report({wake:'inspect unavailable: retry scheduled'}); due = Date.now() + inspectFailures * 10000; schedule();
        } else disarm(problem);
        return;
      }
      inspectFailures = 0;
      if (fs.existsSync(stopFile(p))) return;
      const [bin,...args] = paseoCli();
      return new Promise(resolve => {
        const sending = execFile(bin, [...args,'send','--behavior','steer','--no-wait',id,wakeText], {timeout:8000,maxBuffer:65536,windowsHide:true}, err => {
          if (child !== sending) { resolve(); return; }
          child = null;
          if (!disabled && !fs.existsSync(stopFile(p))) {
            report({wake:err ? (final ? 'final delivery failed' : 'delivery failed: retry scheduled') : (final ? 'final wake sent' : 'sent: awaiting ack')});
            due = Date.now() + Math.min(300000, 30000 * 2 ** Math.min(retry++,4));
            try { if (eventState(p).ack !== lastAck) due = Date.now() + 2000; }
            catch { disarm('invalid private event state'); }
            if (!final) schedule();
          }
          resolve();
        });
        child = sending;
      });
    } catch { disarm('invalid private state or CLI unavailable'); }
  }
  const watchError = () => { report({event:'watch error',wake:'watch error: final wake only'}); cancel(); void dispatch(true); };
  try {
    watcher = fs.watch(p.dir, (_kind,name) => {
      try {
        if (name === path.basename(eventFile(p)) && eventState(p).ack !== lastAck) {
          due = Date.now() + 2000; clearTimeout(timer); timer = null;
        } else if (name && !streams(p).some(([,file]) => path.basename(file) === name)) return;
        schedule();
      } catch { disarm('invalid private event state'); }
    }).once('error',watchError);
    report({wake:'armed'}); schedule();
  } catch { watchError(); }
  return async final => { cancel(); if (final) await dispatch(true); disabled = true; };
}
// Consume only whole records within a fixed byte window. The archive retains every
// revision. A pending batch keeps the latest revision of each ID in this window,
// ordered by its last occurrence; the next distinct ID never slips past the cursor.
function batchRows(file, kind, start) {
  const size = sizeOfPath(file), limit = 65536;
  if (size <= start) return { rows:[], end:start };
  const buf = Buffer.alloc(Math.min(limit,size-start)), fd = fs.openSync(file,'r');
  let n; try { n = fs.readSync(fd,buf,0,buf.length,start); } finally { fs.closeSync(fd); }
  let pos=0; const records=new Map();
  for (;;) {
    const nl = buf.indexOf(10,pos); if (nl < 0 || nl >= n) break;
    const raw = buf.toString('utf8',pos,nl), d = kind === 'fact' || kind === 'status' ? {text:raw} : JSON.parse(raw);
    if (typeof d.text !== 'string' || kind === 'status' && !lifecycle.has(d.text) || kind === 'transcript' && (typeof d.id !== 'string' || !Number.isFinite(d.start))) throw Error();
    const key = kind === 'transcript' ? d.id : pos;
    if (!records.has(key) && records.size >= 16) break;
    records.delete(key); records.set(key,{kind,...(kind==='transcript'?{id:d.id,start:d.start}:{}),text:d.text}); pos=nl+1;
  }
  if (!pos && n === limit) throw Error(); // oversized/corrupt record: do not skip it
  return {rows:[...records.values()],end:start+pos};
}
function cmdPending(values) {
  const {p,state} = openCall(values); checkCoach(state);
  if (fs.existsSync(stopFile(p))) die('call stopping');
  try {
    const saved = eventState(p);
    if (!saved.batch) {
      const end = {...saved.cursor}, rows=[];
      for (const [kind,file,key] of streams(p)) {
        const part=batchRows(file,kind,end[key]||0); end[key]=part.end; rows.push(...part.rows);
      }
      if (!rows.length) return;
      saved.batch={token:crypto.randomUUID(),rows}; saved.end=end; writeJson(eventFile(p),saved);
    }
    console.log(JSON.stringify(saved.batch));
  } catch { writeAtomic(path.join(p.dir,'events.invalid'), 'invalid private input\n'); die('invalid private input or event state; cursor not advanced'); }
}
function cmdAck(values,args) {
  const {p,state}=openCall(values); checkCoach(state);
  if (fs.existsSync(stopFile(p))) die('call stopping');
  let saved; try { saved=eventState(p); } catch { die('invalid private event state'); }
  const token=args[0];
  if (!token || saved.batch?.token!==token) { if (token && saved.ack===token) return; die('not the outstanding batch'); }
  writeJson(eventFile(p),{cursor:saved.end,ack:token});
}
function cmdRelink(values, args) {
  const { p, state } = openCall(values); checkCoach(state);
  if (args.length || !ours(state.pollerPid, '_poller', p.dir)) die('relink requires the running poller and only private link.txt input');
  if (fs.existsSync(stopFile(p))) die('call stopping');
  checkPrivateFile(p.link, 'replacement link');
  const url = takeLink(p);
  if (!SOURCES.otter.match(url) || !SOURCES.otter.share(url)) die('invalid replacement share; existing source unchanged');
  // Publish an immutable, complete request, without replacing an outstanding candidate.
  const tmp = path.join(p.dir, `candidate-${process.pid}.tmp`), dest = path.join(p.dir, 'relink.request');
  try {
    fs.writeFileSync(tmp, url, { mode: 0o600, flag: 'wx' });
    fs.linkSync(tmp, dest);
  } catch { fs.rmSync(tmp, { force: true }); die('cannot stage replacement; check for an outstanding relink'); }
  fs.rmSync(tmp);
  fs.rmSync(p.link); console.log('replacement queued; check poll --status');
}

async function runPoller(values) {
  const p = callPaths(path.resolve(values.dir));
  const state = readJson(p.state, {});
  const source = SOURCES[state.source];
  const status = { pid: process.pid, state: "starting", segments: 0 };
  // Browser errors can quote private URLs (including a rejected candidate). Only log fixed messages.
  const report = (patch) => {
    if (patch.event) {
      if (!lifecycle.has(patch.event)) throw Error('invalid status category');
      fs.appendFileSync(statusFile(p), patch.event + '\n', { mode: 0o600 });
    }
    Object.assign(status, patch, { at: new Date().toISOString() });
    writeJson(p.poll, status);
  };
  const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  report({});
  let browser, closeWake, finishing = false, failureCategory = 'poller initialization failed';
  const finish = async (code, final = false) => {
    if (finishing) return;
    finishing = true;
    try { await closeWake?.(final); } finally { try { await browser?.close(); } catch {} process.exit(code); }
  };
  const failed = () => {
    if (finishing) return;
    try { report({ state: 'error', message: failureCategory, event: 'source error' }); }
    catch { log('cannot persist poller status'); }
    return finish(1, true);
  };
  process.once('uncaughtException', failed);
  process.once('unhandledRejection', failed);
  process.on("SIGTERM", () => finish(0));
  process.on("SIGINT", () => finish(0));
  try {
    closeWake = armWake(p, state, report);
    if (!state.shareUrl || !source) throw new Error("no share link in state; write link.txt and run poll");
    failureCategory = 'browser unavailable';
    const { chromium } = createRequire(SCRIPT)(values.playwright);
    const launched = await launchBrowser(chromium, values.browser);
    browser = launched.browser;
    log('browser started');
    report({ browser: launched.label });
    failureCategory = 'private transcript storage unavailable';
    const sink = makeSink(p);
    let active, lastChange = Date.now(), lastReload = Date.now();
    const open = async (url, epoch) => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 2000 } });
      const slot = { page, reader: source.reader(), staged: [], ready: false };
      const safe = () => source.match(page.url()) && !source.revoked(page.url());
      const take = body => {
        if (finishing || !safe() || slot.closed) return;
        const rows = slot.reader.read(body);
        if (!rows) return;
        if (Array.isArray(body?.speech?.transcripts ?? body?.transcripts)) slot.ready = true;
        const segs = epoch ? rows.map(s => ({ ...s, epoch })) : rows;
        if (slot === active) {
          if (sink.add(segs)) { lastChange = Date.now(); report({ state: 'listening', segments: sink.size }); }
        } else slot.staged.push(...segs);
      };
      page.on('response', async r => {
        const owner = slot.reader;
        if (!source.match(r.url()) || !source.wants(r.url()) || !r.headers()['content-type']?.includes('json')) return;
        let body; try { body = JSON.parse(await r.text()); } catch { return; }
        if (owner === slot.reader) take(body);
      });
      page.on('websocket', ws => {
        const owner = slot.reader;
        ws.on('framereceived', ({payload}) => {
          if (owner !== slot.reader) return;
          let msg; try { msg = JSON.parse(String(payload)); } catch { return; }
          take(msg);
        });
      });
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        if (active) {
          const deadline = Date.now() + 20000;
          while (safe() && !slot.ready && Date.now() < deadline) await sleep(100);
          if (!safe() || !slot.ready || slot.reader.mismatch) throw Error('replacement source unavailable');
        }
        return slot;
      } catch (err) { slot.closed = true; await page.close(); throw err; }
    };
    const activate = slot => {
      active = slot; sink.add(slot.staged); slot.staged = []; lastChange = lastReload = Date.now();
      report({ state: 'listening', message: '', segments: sink.size });
    };
    failureCategory = 'source navigation failed';
    activate(await open(state.shareUrl, state.epoch || 0));
    failureCategory = 'source update failed';
    const stale = Number(values.stale) * 1000 || 45000, started = Date.now();
    const request = path.join(p.dir, 'relink.request');
    for (;;) {
      await sleep(1000);
      if (Date.now() - started > TTL_HOURS * 3600e3) { report({ state: 'stopped', message: 'call lifetime elapsed', event: 'lifetime elapsed' }); return finish(0, true); }
      if (fs.existsSync(request)) {
        report({ relink: 'checking' });
        let candidate;
        try {
          const url = fs.readFileSync(request, 'utf8');
          if (!source.match(url) || !source.share(url)) throw Error();
          const epoch = (state.epoch || 0) + 1;
          candidate = await open(url, epoch);
          writeJson(p.state, { ...readJson(p.state), shareUrl: url, epoch });
          state.epoch = epoch;
        } catch { report({ relink: 'rejected: previous source retained', event: 'replacement rejected' }); }
        if (candidate && status.relink === 'checking') {
          const old = active; old.closed = true; activate(candidate); await old.page.close(); report({ relink: 'attached', event: 'replacement attached' });
        } else if (candidate) { candidate.closed = true; await candidate.page.close(); }
        fs.rmSync(request, { force: true });
      }
      if (!source.match(active.page.url()) || source.revoked(active.page.url())) {
        if (status.state !== 'revoked') report({ state: 'revoked', message: source.revokedMessage, event: 'source revoked' });
        continue; // keep the note/fact watcher and the replacement path alive
      }
      if (Date.now() - lastReload > (active.reader.mismatch ? 10000 : stale) && (active.reader.mismatch || Date.now() - lastChange > stale)) {
        lastReload = Date.now(); active.reader = source.reader();
        try { await active.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }); } catch { log('reload failed'); }
      }
    }
  } catch {
    return failed();
  }
}


// ---------- next ----------
// The file a `next` cursor lives in: next.json by default, next-<name>.json for a lane of its own.
function cursorFile(p, name) {
  if (name === undefined) return p.cursor;
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name)) die("--cursor takes a plain name such as live or editor");
  return path.join(p.dir, `next-${name}.json`);
}

// New whole lines of an append-only file from byte `offset`; returns them and the new offset.
function newLines(file, offset, maxLines = Infinity) {
  let size;
  try { size = fs.statSync(file).size; } catch (e) { if (e.code !== "ENOENT") throw e; return { lines: [], offset }; }
  if (size <= offset) return { lines: [], offset };
  const fd = fs.openSync(file, "r");
  const chunks = [];
  let bytes = 0, count = 0, end = 0;
  try {
    while (offset + bytes < size && count < maxLines) {
      const buf = Buffer.alloc(Math.min(16384, size - offset - bytes));
      const n = fs.readSync(fd, buf, 0, buf.length, offset + bytes);
      if (!n) break;
      chunks.push(buf.subarray(0, n));
      for (let i = 0; i < n && count < maxLines; i++) if (buf[i] === 10) { count++; end = bytes + i + 1; }
      bytes += n;
    }
  } finally { fs.closeSync(fd); }
  const lines = Buffer.concat(chunks).subarray(0, end).toString('utf8').split('\n').slice(0, -1);
  return { lines, offset: offset + end };
}

async function cmdNext(values) {
  const { p, state } = openCall(values);
  const cursorPath = cursorFile(p, values.cursor);
  const cursor = readJson(cursorPath, { offset: 0, printed: {} });
  cursor.injectOffset ??= 0;
  cursor.factsOffset ??= 0;
  const deadline = Date.now() + (Number(values.wait ?? 20) || 20) * 1000;
  const settle = Number(values.settle ?? 1) * 1000;
  const sizeOf = () => sizeOfPath(p.lines);
  // Notes the user sent from the page (inject.jsonl) and facts from PMs or the editor (facts.txt):
  // whole new lines, read once each per cursor. Either ends the wait at once.
  const pending = () => sizeOfPath(p.inject) > cursor.injectOffset || sizeOfPath(p.facts) > cursor.factsOffset;
  const takeNotes = () => {
    const inj = newLines(p.inject, cursor.injectOffset);
    cursor.injectOffset = inj.offset;
    const notes = [];
    for (const l of inj.lines) {
      try { notes.push(`[from the user] ${JSON.parse(l).text}`); } catch { /* a broken line is skipped */ }
    }
    const facts = newLines(p.facts, cursor.factsOffset);
    cursor.factsOffset = facts.offset;
    return [...notes, ...facts.lines.map((l) => `[fact] ${l.trim()}`)];
  };
  for (;;) {
    let notes = takeNotes();
    let size = sizeOf();
    if (size > cursor.offset && settle > 0 && !notes.length) {
      // Let a growing line finish: wait until the file stops growing for `settle`, at most 3 s in all
      // and never past the --wait deadline.
      const cap = Math.min(Date.now() + 3000, deadline);
      let quietSince = Date.now();
      // A note from the page ends the settle at once.
      while (Date.now() - quietSince < settle && Date.now() < cap && !pending()) {
        await sleep(100);
        const now = sizeOf();
        if (now !== size) { size = now; quietSince = Date.now(); }
      }
      notes = takeNotes();
    }
    if (notes.length) writeJson(cursorPath, cursor);
    if (size > cursor.offset) {
      const fd = fs.openSync(p.lines, "r");
      const buf = Buffer.alloc(size - cursor.offset);
      fs.readSync(fd, buf, 0, buf.length, cursor.offset);
      fs.closeSync(fd);
      const end = buf.lastIndexOf(0x0a) + 1; // only whole lines
      cursor.offset += end;
      const latest = new Map();
      for (const l of buf.subarray(0, end).toString("utf8").split("\n")) if (l.trim()) { const s = JSON.parse(l); latest.set(s.id, s); }
      const out = [];
      for (const s of [...latest.values()].sort((a, b) => a.start - b.start)) {
        const before = cursor.printed[s.id];
        if (before === s.text) continue;
        const grown = before && s.text.startsWith(before) ? `... ${s.text.slice(before.length).trim()}` : s.text;
        out.push(`${mmss(s.start)} ${grown}`);
        cursor.printed[s.id] = s.text;
      }
      writeJson(cursorPath, cursor);
      if (out.length || notes.length) { console.log([...notes, ...out].join("\n")); return; }
    }
    if (notes.length) { console.log(notes.join("\n")); return; }
    if (Date.now() >= deadline) break;
    await sleep(200);
  }
  const s = readJson(p.poll, null);
  if (s && (s.state === "revoked" || s.state === "error")) die(`poller ${s.state}: ${s.message}`, 3);
  if (state.pollerPid && !ours(state.pollerPid, "_poller", p.dir)) die("the poller is not running; see poll.log, then run poll again", 3);
}

// ---------- facts ----------
// Optional private fact input for the coach; `next` prints newly appended lines.
function cmdFact(values, positionals) {
  const { p } = openCall(values);
  const raw = positionals[0] === "-" ? fs.readFileSync(0, "utf8") : positionals.join(" ");
  const lines = raw.split(/\r?\n/)
    .map((l) => l.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, INJECT_MAX_CHARS))
    .filter(Boolean);
  if (!lines.length) die("fact needs a line: fact - with lines on stdin (a quoted heredoc), or fact \"<line>\"");
  const data = lines.join("\n") + "\n";
  checkPrivateFile(p.facts, "facts file", true);
  if (sizeOfPath(p.facts) + Buffer.byteLength(data) > INJECT_FILE_CAP) die(`facts.txt would pass ${INJECT_FILE_CAP / 1024} KB; not added`);
  appendPrivateLine(p.facts, data);
  console.log(`added ${lines.length} fact${lines.length > 1 ? "s" : ""}`);
}

function sizeOfPath(file) {
  try { return fs.statSync(file).size; } catch (e) { if (e.code !== "ENOENT") throw e; return 0; }
}

// ---------- host memory ----------
// Bytes of swap in use on this host, or null when it cannot be read cheaply.
function swapUsed() {
  if (process.platform === "linux") {
    const m = fs.readFileSync("/proc/meminfo", "utf8");
    const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(m)?.[1]);
    const used = kb("SwapTotal") - kb("SwapFree");
    return Number.isFinite(used) ? used * 1024 : null;
  }
  if (process.platform === "darwin") {
    const r = spawnSync("sysctl", ["-n", "vm.swapusage"], { encoding: "utf8", timeout: 5000 });
    const m = /used\s*=\s*([\d.]+)([KMG])/.exec(r.stdout || "");
    return m ? Number(m[1]) * 1024 ** " KMG".indexOf(m[2]) : null;
  }
  if (WIN) {
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_PageFileUsage | Measure-Object CurrentUsage -Sum).Sum"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    const mb = Number(r.stdout.trim());
    return r.status === 0 && r.stdout.trim() && Number.isFinite(mb) ? mb * 1024 ** 2 : null;
  }
  return null;
}

// The live loop waits on this host for every line: a host that swaps adds seconds to each one.
function warnIfSwapping() {
  let used;
  try { used = swapUsed(); } catch (e) { console.error(`call-coach: could not read swap use: ${e.message}`); return; }
  if (used === null || used <= SWAP_WARN_BYTES) return;
  console.error(`call-coach: WARNING: this host has ${(used / 1024 ** 3).toFixed(1)} GiB in swap. The live loop lags on a swapping host; run the call from another fleet host that reaches the tailnet and is not swapping (see SKILL.md, Host).`);
}

// ---------- stop ----------
function savedTranscript(p) {
  const latest = new Map();
  let text;
  try { text = fs.readFileSync(p.lines, "utf8"); } catch (e) { if (e.code === "ENOENT") return []; throw e; }
  for (const l of text.split("\n")) if (l.trim()) { const s = JSON.parse(l); latest.set(s.id, s); }
  return [...latest.values()].sort((a, b) => (a.epoch || 0) - (b.epoch || 0) || a.start - b.start).map((s) => `${mmss(s.start)} ${s.text}`);
}

function exportTranscript(p, state, values, notes) {
  const lines = savedTranscript(p);
  if (lines.length) {
    const callDate = (state.session?.date && ISO_DATE_RE.test(state.session.date))
      ? state.session.date
      : localDate(new Date(state.created || Date.now()));
    const dayDir = path.join(path.resolve(values.project), "calls", callDate);
    if (state.standaloneProject) {
      if (!samePath(resolveProjectDir(values.project, "stop"), state.standaloneProject)) die("standalone transcript export requires the original project");
      const callsDir = path.dirname(dayDir);
      mkdirPrivate(callsDir);
      precheckOptionalDir(callsDir, "standalone transcript export: calls folder");
      mkdirPrivate(dayDir);
      checkPrivate(dayDir, "standalone transcript export: call date folder");
    } else {
      fs.mkdirSync(dayDir, { recursive: true });
    }
    let file = path.join(dayDir, "transcript.txt");
    for (let n = 2; fs.existsSync(file); n++) file = path.join(dayDir, `transcript-${n}.txt`);
    fs.writeFileSync(file, lines.join("\n") + "\n", { flag: "wx", ...(state.standaloneProject ? { mode: 0o600 } : {}) });
    notes.push(`saved ${lines.length} lines to ${file}`);
  } else {
    notes.push("no transcript lines; nothing saved");
  }
  return lines.length;
}

async function cmdStop(values) {
  if (!(values.project || "").trim()) die("stop needs --project <dir>: the transcript goes to <dir>/calls/<date>/transcript.txt");
  const { p, state, save } = openCall(values);
  // Close the send gate before killing the poller/process group. No terminal wake for user stop.
  writeAtomic(stopFile(p), 'stopping\n');
  const notes = [];
  for (const [label, pid, sub] of [["poller", state.pollerPid, "_poller"], ["server", state.serverPid, "_server"]]) {
    if (!pid) continue;
    const done = await killTree(pid, sub, p.dir);
    if (done === "killed") notes.push(`${label} stopped (pid ${pid}${label === "server" && state.url ? `, ${state.url}` : ""})`);
    else if (done === "other") notes.push(`${label} pid ${pid} now belongs to another process (its command line does not name ${sub} and this call folder); not killed`);
    else notes.push(`${label} had already exited (pid ${pid})`);
  }
  // Windows releases the port a moment after the process is gone.
  let open = Boolean(state.host && state.port);
  for (let i = 0; open && i < 30; i++) { open = await portOpen(state.host, state.port); if (open) await sleep(100); }
  if (open) notes.push(`WARNING: ${state.host}:${state.port} still accepts connections`);
  const standalone = state.standaloneProject && !state.session;
  const exported = standalone ? 0 : exportTranscript(p, state, values, notes);
  const hadPoll = Boolean(state.pollerPid || state.shareUrl || state.source || exported);
  const unmounted = unshare(state);
  if (unmounted) notes.push(unmounted);
  const { shareUrl, pollerPid, serverPid, serveMount, ...rest } = state;
  save({ ...rest, stopped: new Date().toISOString() });
  if (shareUrl) {
    // Belt and braces: drop any stray copy of the link from the poller's files.
    for (const file of [path.join(p.dir, "poll.log"), p.poll]) {
      let text;
      try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") continue; throw e; }
      if (text.includes(shareUrl)) writeAtomic(file, text.split(shareUrl).join("<share link>"));
    }
  }
  if (shareUrl) notes.push("share link removed from state");
  fs.rmSync(path.join(p.dir, "relink.request"), { force: true });
  let linkLeft = true;
  try { fs.rmSync(p.link); } catch (e) { if (e.code !== "ENOENT") throw e; linkLeft = false; }
  if (linkLeft) notes.push("leftover link.txt deleted");
  console.log(notes.join("\n"));
  if (standalone) {
    console.log("standalone call stopped; exporting project transcript");
    const exportNotes = [];
    try { exportTranscript(p, state, values, exportNotes); }
    catch (error) { die("standalone transcript export failed: " + error.message); }
    console.log(exportNotes.join("\n"));
  } else {
    stopSessionMetadata(p, readJson(p.state, rest), save, values, hadPoll);
  }
}

// ---------- main ----------
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    call: { type: "string" }, dir: { type: "string" }, host: { type: "string" },
    clear: { type: "boolean" }, wrap: { type: "string" }, playwright: { type: "string" },
    browser: { type: "string" }, stale: { type: "string" }, replay: { type: "string" },
    status: { type: "boolean" }, source: { type: "string" }, wait: { type: "string" }, settle: { type: "string" },
    cursor: { type: "string" }, standalone: { type: "boolean" },
    project: { type: "string" }, https: { type: "string" }, path: { type: "string" },
    "fleet-host": { type: "string" }, "intake-host": { type: "string" },
    "intake-node": { type: "string" }, "ssh-identity": { type: "string" },
  },
});
const [command, ...rest] = positionals;
const commands = {
  page: cmdPage, serve: cmdServe, share: cmdShare, live: cmdLive, poll: cmdPoll, next: cmdNext, fact: cmdFact, stop: cmdStop,
  relink: cmdRelink, pending: cmdPending, ack: cmdAck,
  _server: runServer, _poller: runPoller,
};
if (values.help || !command) { process.stdout.write(HELP); process.exit(0); }
if (!commands[command]) die(`unknown command ${command}; run --help`);
if (values.standalone && command !== "poll") die("--standalone is a poll option; stop uses the saved session mode");
await commands[command](values, rest);
