import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { bootWorker, flush, waitFor } from "./bridge-fakes.mjs";

test("a legacy registration never starts a watchdog or changes the wire shapes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const env = await bootWorker(t);
  assert.equal(env.server.flags[0].capabilities, undefined);
  assert.deepEqual(env.server.frames.map(({ type }) => type), ["hello", "register", "feature-flags/set"]);
  t.mock.timers.tick(180000);
  assert.equal(env.server.frames.length, 3);
  env.socket.receive({ type: "ping", id: 9 });
  assert.deepEqual(env.server.frames.at(-1), { type: "pong" });
  env.call("legacy", "list_tabs");
  await flush();
  assert.equal(env.server.results[0].result.isError, false);
});

test("negotiated pongs must match, a half-open socket is replaced with fresh discovery", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const env = await bootWorker(t, { serverOptions: { capabilities: { heartbeatAck: true } } });
  assert.equal(env.server.flags[0].capabilities.heartbeatAck, true);
  env.socket.receive({ type: "ping", id: 42 });
  assert.deepEqual(env.server.frames.at(-1), { type: "pong", id: 42 });
  t.mock.timers.tick(25000);
  assert.deepEqual(env.server.frames.at(-1), { type: "ping", id: 1 });
  env.socket.receive({ type: "pong", id: 1 });
  t.mock.timers.tick(25000);
  assert.deepEqual(env.server.frames.at(-1), { type: "ping", id: 2 });
  env.socket.receive({ type: "pong", id: 1 });
  env.call("modern", "list_tabs");
  await flush();
  assert.equal(env.server.results[0].id, "modern");
  env.server.capabilities = undefined;
  t.mock.timers.tick(25000);
  assert.equal(env.socket.readyState, WebSocket.CLOSED);
  await waitFor(() => env.server.flags.length === 2, { timeoutMs: 4000 });
  assert.equal(env.nativeRuntime.requests.length, 2);
  assert.equal(env.server.flags[1].capabilities, undefined);
  t.mock.timers.tick(125000);
  assert.equal(env.network.openSockets().length, 1);
  assert.equal(env.server.frames.at(-1).type, "feature-flags/set");
});

// Mirror the peer's disconnect rule. The simulated client has no retry queue.
function launch(t, port, mutations) {
  const worker = new Worker(new URL("./bridge-worker.mjs", import.meta.url), { workerData: { port } });
  t.after(() => worker.terminate());
  const pending = new Map();
  const ready = once(worker, "message").then(([message]) => message);
  worker.on("message", (frame) => {
    if (frame.type === "mutation") mutations.push(port);
    if (frame.type === "tool/result") {
      pending.get(frame.id)?.resolve(frame.result);
      pending.delete(frame.id);
    }
  });
  worker.on("exit", () => {
    for (const { reject } of pending.values()) reject(new Error("Disconnected, outcome unknown"));
    pending.clear();
  });
  return {
    ready,
    stop: () => worker.terminate(),
    call(id, name, args = {}) {
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ type: "tool/call", id, name, arguments: args });
      });
    }
  };
}

test("worker loss rejects an in-flight mutation, then rediscovery registers once without replay", { timeout: 5000 }, async (t) => {
  const mutations = [];
  const old = launch(t, 40123, mutations);
  const before = await old.ready;
  const pending = old.call("old", "navigate", { url: "https://example.org/", new_tab: true });
  const rejection = assert.rejects(pending, /outcome unknown/);
  await waitFor(() => mutations.length > 0);
  await old.stop();
  await rejection;
  const fresh = launch(t, 40234, mutations);
  const after = await fresh.ready;
  assert.notEqual(before.workerId, after.workerId);
  for (const summary of [before, after]) {
    assert.equal(summary.asks, 1);
    assert.equal(summary.registrations, 1);
    assert.equal(summary.catalogs, 1);
    assert.ok(summary.tools.includes("navigate"));
    assert.ok(!summary.tools.includes("take_snapshot"));
  }
  assert.equal((await fresh.call("later", "list_tabs")).isError, false);
  assert.deepEqual(mutations, [40123]);
});

test("a late navigation callback cannot focus a window or overwrite an unknown outcome", async (t) => {
  const env = await bootWorker(t);
  let release;
  let focuses = 0;
  let queries = 0;
  env.chrome.tabs.get = async () => ({ id: 3, windowId: 4 });
  env.chrome.tabs.update = () => new Promise((resolve) => { release = resolve; });
  env.chrome.tabs.query = async () => { queries++; return []; };
  env.chrome.windows = { async update() { focuses++; } };
  env.call("nav", "navigate", { url: "https://example.org/", tab_id: 3 });
  await waitFor(() => release);
  env.socket.serverClose();
  await flush();
  assert.deepEqual(env.store.toolJournal.map((entry) => entry.outcome), ["unknown"]);
  release();
  await flush();
  assert.equal(focuses, 0);
  assert.equal(queries, 0);
  assert.deepEqual(env.store.toolJournal.map((entry) => entry.outcome), ["unknown"]);
});
