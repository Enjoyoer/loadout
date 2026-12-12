import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ZodType } from "zod";
import { registerHiddenDirty } from "../server/hidden-dirty.ts";

const pm = "11111111-1111-4111-8111-111111111111";
const child = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";
const path = "/opt/tools/.local/bin/open-page";
const local = { target: { mode: "local", path } };
const ended = "agent.turn.after";

function fixture(values: unknown = local, wait?: Promise<void>) {
  const calls: string[][] = [];
  const reads: string[] = [];
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  const server = {
    registerSettings({ schema }: { schema: ZodType }) {
      return { read: async () => ({ status: "ready", values: schema.parse(values) }) };
    },
    addHook(name: string, handler: NonNullable<ReturnType<typeof hooks.get>>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  };
  const stop = registerHiddenDirty(server as unknown as PluginServerContext, async (file, args) => {
    calls.push([file, ...args]);
    await wait;
  });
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
  return { calls, hooks, reads, stop, emit };
}

for (const kind of ["completed", "failed", "canceled"]) {
  it(`refreshes a PM on ${kind} and hands off only its UUID`, async () => {
    const f = fixture();
    await f.emit(ended, pm, null, kind);
    await flush();
    assert.deepEqual(f.reads, [pm]);
    assert.deepEqual(f.calls, [[path, "hidden-dirty", pm]]);
    f.stop();
  });
}

it("coalesces duplicate child starts, preserves the last child end during delivery, and rechecks archive", async () => {
  let release!: () => void;
  const f = fixture(local, new Promise<void>((resolve) => { release = resolve; }));
  void f.emit("agent.turn.before", child, pm);
  void f.emit("agent.turn.before", child, pm);
  await flush();
  assert.equal(f.calls.length, 1);
  await f.emit(ended, child, pm);
  await flush();
  release();
  await flush();
  assert.equal(f.calls.length, 2);
  await f.emit("agent.archive.after", child, pm);
  await flush();
  assert.deepEqual(f.calls, Array(3).fill([path, "hidden-dirty", pm]));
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
  const f = fixture({ target: { mode: "ssh", alias: "inbox", path } });
  await f.emit(ended, `${child};exit`, pm);
  await f.emit(ended, child, `-${pm}`);
  await f.emit(ended, other, null);
  await flush();
  assert.deepEqual(f.reads, [child, other]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0]?.slice(-5), ["--", "inbox", path, "hidden-dirty", other]);
  f.stop();
});
