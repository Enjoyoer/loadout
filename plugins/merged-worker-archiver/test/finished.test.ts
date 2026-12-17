import assert from "node:assert/strict";
import { it } from "node:test";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { defaultConfig } from "../server/config.ts";
import type { DaemonConnection } from "../server/daemon.ts";
import { completedAt } from "../server/finished.ts";
import { Sweeper, type ArchiverApi } from "../server/sweeper.ts";
import type { AgentView } from "../server/types.ts";
import { notify } from "../server/worker-notices.ts";
import { agent, fakeFs, fakeRunner, LONG_AGO, memoryNotifyStore, NOW, scenario } from "./fakes.ts";

const boundary = NOW - 3_600_000;
const stamp = new Date(boundary).toISOString();
const labels = { role: "worker", "paseo.parent-agent-id": "parent" };
const parent = agent({ id: "parent", labels: { role: "pm" } });
const page = <T>(entries: T[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });

function fixture() {
  const worker = agent({ labels: { ...labels }, createdAt: LONG_AGO, updatedAt: stamp });
  const events: string[] = [];
  const live = [parent, worker];
  const deliveries = new Map<string, number>();
  const resume = new Map<string, string[]>();
  const tail = { item: { type: "assistant_message", text: "Done" }, timestamp: stamp, seqEnd: 9, turnMetrics: [{ label: "Time", value: "1s" }] };
  const history = { agent: worker, agentId: worker.id, projection: "projected", direction: "tail", gap: false, reset: false, staleCursor: false, hasNewer: false,
    error: null, entries: [tail], window: { maxSeq: 9 }, endCursor: { seq: 9 } };
  const queue = { held: false, items: [] as unknown[] };
  const client = { fetchAgentTimeline: async () => history, listAgentQueue: async () => queue } as unknown as DaemonClient;
  const api: ArchiverApi = {
    agents: {
      list: async () => page(live.map(agent => ({ agent }))),
      get: async id => live.find(a => a.id === id) ?? null,
      archive: async id => events.push(`archive:${id}`),
    },
    completedAt: id => completedAt(client, id),
    sendAgentMessage: async id => events.push(`notify:${id}`),
    schedules: { list: async () => [] },
    projects: { list: async () => ({ projects: [] }) },
    workspaces: { list: async () => page([]), archive: async () => assert.fail("workspace archive") },
  };
  const s = scenario({});
  const fs = fakeFs(s);
  const receipts = { newestDeliveries: async () => new Map(deliveries) };
  const peer: AgentView[] = [];
  const sweeper = new Sweeper({
    acquireApi: async () => ({ api, release: async () => {} }),
    merge: { fs, run: fakeRunner(s) }, fs, resolveCommonDir: async () => null, now: () => NOW,
    log: () => {}, notifyStore: memoryNotifyStore(), deliveries: receipts, resumeState: { read: async () => resume },
    peerConnector: async () => ({ listAgents: async () => peer, getAgent: async () => null, close: async () => {}, send: async () => assert.fail() }),
  });
  const run = (preview = false) => sweeper.finishedPass(api, defaultConfig({ peerHosts: ["ssh://example"] }), preview);
  return { worker, events, api, run, history, queue, tail, resume, receipts, deliveries, live, peer };
}

for (const status of ["idle", "closed"]) {
  it(`${status}: one hour inclusive even when the sweep starts after completion`, async () => {
    const { worker, run, events } = fixture();
    worker.status = status;
    worker.updatedAt = new Date(boundary + 1).toISOString();
    await run();
    assert.deepEqual(events, []);
    worker.updatedAt = stamp;
    assert.equal((await run(true)).wouldArchive, 1);
    assert.deepEqual(events, []);
    await run();
    assert.deepEqual(events, ["notify:parent", `archive:${worker.id}`]);
  });
}

it("finished preview respects existing pins and registered background watches without sending or archiving", async () => {
  const { worker, events, run } = fixture();
  assert.equal((await run(true)).wouldArchive, 1);
  worker.labels!.keep = "1";
  const pinned = await run(true);
  assert.equal(pinned.keep, 1);
  assert.equal(pinned.wouldArchive, undefined);
  assert.equal(worker.labels!.keep, "1");
  delete worker.labels!.keep;
  worker.backgroundWork = { count: 1, runningCount: 0 };
  const watched = await run(true);
  assert.equal(watched["background-work"], 1);
  assert.equal(watched.wouldArchive, undefined);
  assert.deepEqual(events, []);
});

it("keeps incomplete or interrupted workers and unreadable evidence in preview and live", async () => {
  const cases: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => f.history.entries.splice(0), f => { f.history.gap = true; }, f => { f.history.hasNewer = true; },
    f => { f.history.window.maxSeq++; }, f => { f.history.endCursor.seq--; },
    f => { f.tail.turnMetrics = []; }, f => { f.tail.item.type = "error"; }, f => { f.tail.item.type = "user_message"; },
    f => { f.tail.item.type = "tool_call"; }, f => { f.tail.item.type = "compaction"; }, f => { f.queue.held = true; }, f => f.queue.items.push({ sender: { kind: "agent_message" } }),
    f => { f.api.completedAt = async () => { throw Error("unreadable queue"); }; },
    f => { f.receipts.newestDeliveries = async () => { throw Error("unreadable receipts"); }; },
    f => f.deliveries.set(f.worker.id, Infinity), f => f.resume.set(f.worker.id, ["owed"]),
    f => { f.api.schedules!.list = async () => [{ id: "heartbeat", status: "paused", target: { type: "agent", agentId: f.worker.id } }]; },
    f => f.live.push(agent({ id: "child", labels: { parent: f.worker.id } })),
    f => f.peer.push(agent({ id: "child", background: true, labels: { parent: f.worker.id } })),
    f => { f.api.agents.get = async () => null; },
  ];
  for (const patch of [{ labels: {} }, ...["pm-superseded", "mpm", "relay"].map(role => ({ labels: { role } })),
    { labels: { ...labels, noarchive: "" } }, { status: "running" }, { nextTurnPending: true }, { activeTurn: {} },
    { pendingPermissions: [{}] }, { backgroundWork: { count: 1 } }, { requiresAttention: true, attentionReason: "permission" },
    { lastUserMessageAt: new Date(boundary + 1).toISOString() }]) cases.push(f => Object.assign(f.worker, patch));
  for (const change of cases) {
    const f = fixture();
    f.worker.status = "closed";
    change(f);
    assert.equal((await f.run(true)).wouldArchive, undefined, String(change));
    await f.run();
    assert.deepEqual(f.events, [], String(change));
  }
});

it("refused or uncertain PM sends and changes during notice delivery block archive", async () => {
  for (const change of [
    () => { throw Error("Agent not found: parent"); }, () => { throw Error("lost response"); },
    (f: ReturnType<typeof fixture>) => { f.worker.labels!.keep = "1"; },
    (f: ReturnType<typeof fixture>) => f.queue.items.push({ sender: { kind: "agent_message" } }),
    (f: ReturnType<typeof fixture>) => { f.tail.item.type = "user_message"; },
    (f: ReturnType<typeof fixture>) => f.deliveries.set(f.worker.id, NOW),
    (f: ReturnType<typeof fixture>) => f.resume.set(f.worker.id, ["owed"]),
    (f: ReturnType<typeof fixture>) => f.peer.push(agent({ id: "late", labels: { parent: f.worker.id } })),
  ]) {
    const f = fixture();
    f.api.sendAgentMessage = async () => { f.events.push("notice"); change(f); };
    await f.run();
    assert.deepEqual(f.events, ["notice"], String(change));
  }
});

it("only silent completions get the prompt notice; neither report state starts an archive clock", async () => {
  for (const reported of [false, true]) {
    const f = fixture();
    const notices: string[] = [];
    const event = { agent: { id: f.worker.id, parentAgentId: parent.id }, outcome: { kind: "completed" }, turnId: "turn" } as Parameters<typeof notify>[0];
    const client = {
      fetchAgent: async ({ agentId }: { agentId: string }) => ({ agent: await f.api.agents.get!(agentId) }),
      getLastServerInfoMessage: () => ({ features: { agentMessageQueue: true } }),
      listAgentQueue: async () => ({ items: reported ? [{ sender: { kind: "agent_message", agentId: f.worker.id }, enqueuedAt: stamp, text: "done" }] : [] }),
      fetchAgentTimeline: async () => ({ entries: [] }),
      sendAgentMessage: async (_: string, text: string) => notices.push(text),
    };
    await notify(event, Date.parse(LONG_AGO), defaultConfig(), undefined, async () => ({ client, close: async () => {} } as unknown as DaemonConnection));
    assert.equal(notices.length, reported ? 0 : 1);
    if (!reported) assert.match(notices[0]!, /finished without a report/);
    assert.equal((await f.run()).archived, 1);
  }
});
