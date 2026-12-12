import assert from "node:assert/strict";
import type { spawn, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { after, it } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ZodType } from "zod";
import { command, registerHiddenDirty } from "../server/hidden-dirty.ts";

const pm = "11111111-1111-4111-8111-111111111111";
const child = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";
const path = "/opt/tools/.local/bin/open-page";
const windows = process.platform === "win32";
const ssh = { target: { mode: "ssh", alias: "inbox", path } } as const;
const enabled = windows ? ssh : { target: { mode: "local", path } };
const winEnv = { SystemRoot: "D:\\Windows", ProgramData: "D:\\ProgramData", USERPROFILE: "D:\\Profiles\\Agent User" };
// The Windows fixture exercises SSH without relying on the account running the check.
if (windows) {
  const original = process.env;
  process.env = { ...original, ...winEnv };
  after(() => { process.env = original; });
}
const winArgs = ["-nT", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oForwardAgent=no",
  "-oClearAllForwardings=yes", "-oConnectTimeout=10", "-oServerAliveInterval=5", "-oServerAliveCountMax=2",
  "--", "inbox", path, "hidden-dirty", pm];
const winFile = "D:\\Windows\\System32\\OpenSSH\\ssh.exe";
const pmCall = windows ? [winFile, ...winArgs] : [path, "hidden-dirty", pm];
const ended = "agent.turn.after";

function fixture(values: unknown = enabled, manual = false) {
  const children: { process: EventEmitter; options: SpawnOptions }[] = [];
  let notify: ((state: unknown) => void) | undefined;
  let revision = 1;
  const calls: string[][] = [];
  const reads: string[] = [];
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  const server = {
    registerSettings({ schema }: { schema: ZodType }) {
      return {
        read: async () => ({ status: "ready", revision: String(revision), values: schema.parse(values) }),
        subscribe(listener: (state: unknown) => void) {
          notify = listener;
          return () => { notify = undefined; };
        },
      };
    },
    addHook(name: string, handler: NonNullable<ReturnType<typeof hooks.get>>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  };
  function launch(file: string, args: string[], options: SpawnOptions) {
    const process = new EventEmitter();
    children.push({ process, options });
    calls.push([file, ...args]);
    const abort = () => process.emit("error", new Error("aborted"));
    const detach = () => options.signal?.removeEventListener("abort", abort);
    options.signal?.addEventListener("abort", abort, { once: true });
    process.once("close", detach);
    process.once("error", detach);
    if (!manual) queueMicrotask(() => process.emit("close", 0));
    return process;
  }
  const stop = registerHiddenDirty(server as unknown as PluginServerContext, launch as unknown as typeof spawn);
  function disable(viaSdk = true) {
    values = { target: null };
    revision++;
    if (viaSdk) notify?.({ status: "ready", values, revision: String(revision) });
  }
  function emit(name: string, id: string, parentAgentId: string | null, kind = "completed") {
    const agent = { id, parentAgentId, workspaceId: null, title: "PM", cwd: "/shared" };
    const agents = { ref(key: string) {
      reads.push(key);
      return { refresh: async () => {
        if (key === other) throw new Error("unavailable");
        return { agent: { id: key, labels: { role: key === pm ? "pm" : "worker", project: "$(ignored)" } } };
      } };
    } };
    return hooks.get(name)!({ agent, outcome: { kind }, turnId: null }, { paseo: { agents } });
  }
  return { calls, children, disable, hooks, reads, stop, emit };
}

for (const kind of ["completed", "failed", "canceled"]) {
  it(`refreshes a PM on ${kind} and hands off only its UUID`, async () => {
    const f = fixture();
    await f.emit(ended, pm, null, kind);
    await flush();
    assert.deepEqual(f.reads, [pm]);
    assert.deepEqual(f.calls, [pmCall]);
    f.stop();
  });
}

it("coalesces duplicate child starts, preserves the last child end during delivery, and rechecks archive", async () => {
  const f = fixture(enabled, true);
  void f.emit("agent.turn.before", child, pm);
  void f.emit("agent.turn.before", child, pm);
  await flush();
  assert.equal(f.calls.length, 1);
  await f.emit(ended, child, pm);
  await flush();
  f.children[0]!.process.emit("close", 0);
  await flush();
  assert.equal(f.calls.length, 2);
  f.children[1]!.process.emit("close", 0);
  await f.emit("agent.archive.after", child, pm);
  await flush();
  assert.deepEqual(f.calls, Array(3).fill(pmCall));
  f.stop();
});

it("defaults off and removes all hooks; unload also fences pending reads", async () => {
  const off = fixture({});
  for (const name of off.hooks.keys()) await off.emit(name, child, pm);
  await flush();
  assert.deepEqual([off.calls, off.reads], [[], []]);
  off.stop();
  assert.equal(off.hooks.size, 0);
  const f = fixture();
  void f.emit(ended, pm, null);
  f.stop();
  await flush();
  assert.deepEqual(f.calls, []);
});

it("refuses invalid agent and parent IDs; unavailable snapshots go by exact UUID over SSH", async () => {
  const f = fixture(ssh);
  await f.emit(ended, `${child};exit`, pm);
  await f.emit(ended, child, `-${pm}`);
  await f.emit(ended, other, null);
  await flush();
  assert.deepEqual(f.reads, [child, other]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0]?.slice(-5), ["--", "inbox", path, "hidden-dirty", other]);
  f.stop();
});

it("bounds a hung child, advances the queue and retries only on the next external edge", async () => {
  const f = fixture(enabled, true);
  await f.emit(ended, pm, null);
  await flush();
  await f.emit(ended, other, null);
  await flush();
  const hung = f.children[0]!;
  assert.equal(hung.options.timeout, 30_000);
  assert.equal(hung.options.killSignal, "SIGKILL");
  assert.equal(f.calls.length, 1);
  hung.process.emit("close", null, hung.options.killSignal);
  await flush();
  assert.deepEqual(f.calls.map((c) => c.at(-1)), [pm, other]);
  f.children[1]!.process.emit("close", 1);
  await flush();
  assert.equal(f.calls.length, 2);
  // This edge is also for a failed PM: one delivery, not retry plus refresh.
  await f.emit(ended, pm, null);
  await flush();
  f.children[2]!.process.emit("close", 0);
  await flush();
  f.children[3]!.process.emit("close", 0);
  await flush();
  await f.emit(ended, child, null);
  await flush();
  assert.deepEqual(f.calls.map((c) => c.at(-1)), [pm, other, pm, other]);
  f.stop();
});

it("does not lose or replay the last child end when its in-flight predecessor fails", async () => {
  const f = fixture(enabled, true);
  await f.emit("agent.turn.before", child, pm);
  await flush();
  await f.emit(ended, child, pm);
  await f.emit(ended, child, pm);
  await flush();
  f.children[0]!.process.emit("error", new Error("spawn failed"));
  await flush();
  f.children[1]!.process.emit("close", 0);
  await flush();
  await f.emit(ended, child, null);
  await flush();
  assert.deepEqual(f.calls, Array(2).fill(pmCall));
  f.stop();
});

for (const action of ["unload", "null target", "file reset"] as const) {
  it(action + " fences queued IDs and aborts on observed disable", async () => {
    const f = fixture(enabled, true);
    await f.emit("agent.archive.after", pm, null);
    await flush();
    assert.deepEqual(f.calls, [pmCall]);
    await f.emit(ended, other, null);
    await flush();
    const first = f.children[0]!;
    if (action === "unload") f.stop();
    else f.disable(action === "null target");
    if (action === "file reset") first.process.emit("close", 0);
    await flush();
    assert.equal(first.options.signal?.aborted, true);
    assert.equal(f.calls.length, 1);
    if (action !== "unload") f.stop();
  });
}

it("uses the validated Windows system OpenSSH path, fixed argv and only three environment keys", () => {
  const target = ssh.target;
  const env = winEnv;
  const result = command(target, pm, "win32", { ...env, EXTRA: "not forwarded" });
  assert.equal(result.file, winFile);
  assert.deepEqual(result.env, env);
  assert.deepEqual(result.args, winArgs);
  assert.throws(() => command({ mode: "local", path }, pm, "win32", env));
  assert.deepEqual(command({ mode: "local", path }, pm, "darwin", {}), {
    file: path, args: ["hidden-dirty", pm], env: {},
  });
  for (const bad of [
    {}, { ...env, SystemRoot: "Windows" }, { ...env, USERPROFILE: "D:\\..\\temp" },
    { SystemRoot: env.SystemRoot, USERPROFILE: env.USERPROFILE },
    { ...env, ProgramData: "ProgramData" }, { ...env, ProgramData: "D:\\..\\ProgramData" },
    { ...env, ProgramData: "D:\\Other" },
  ]) {
    assert.throws(() => command(target, pm, "win32", bad));
  }
});
