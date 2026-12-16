import test from "node:test";
import assert from "node:assert/strict";
import { bootWorker, flush, waitFor } from "./bridge-fakes.mjs";
import { formatBridgeTrace } from "../sidepanel/settings/sections/loom-bridge.js";

const read = (env) => env.sendMessage({ type: "bridge/get-trace" });

test("trace is opt-in, orders API and wire events, redacts payloads and clears on disable", async (t) => {
  const env = await bootWorker(t);
  env.call("before", "list_tabs");
  await flush();
  assert.deepEqual((await read(env)).loom.calls, []);
  env.changeLocal({ bridgeTracing: true });
  env.chrome.tabs.query = async () => [{ id: 1, title: "private-title", url: "https://private.example/" }];
  env.chrome.scripting = { async executeScript() { return [{ result: { ok: true, message: "page-value ☃" } }]; } };
  env.socket.bufferedAmount = 17;
  const send = env.socket.send.bind(env.socket);
  env.socket.send = (json) => { send(json); env.socket.bufferedAmount += Buffer.byteLength(json); };
  env.call("sample-1", "click_element", { selector: "private-selector" });
  await flush();
  const bytes = Buffer.byteLength(env.socket.sent.at(-1));
  env.socket.receive({ type: "ping", data: "private-raw" });
  env.call("sample-2", "list_tabs");
  await flush();
  env.call("https://private.example/", "private-name");
  await flush();
  const traces = await read(env);
  const { loom, manual } = traces;
  assert.equal(loom.enabled, true);
  assert.match(loom.workerId, /^[a-f0-9]{32}$/);
  assert.equal(manual.workerId, loom.workerId);
  assert.deepEqual(manual.calls, []);
  assert.equal(loom.calls.length, 3);
  const [first, second] = loom.calls;
  assert.equal(first.generation, 1);
  assert.equal(first.callId, "sample-1");
  assert.equal(first.tool, "click_element");
  assert.equal(second.callId, "sample-2");
  assert.deepEqual(first.events.map((e) => [e.event, e.api].filter(Boolean).join(" ")), [
    "frame.received", "access.ready", "executor.enter",
    "api.submit storage.session.get", "api.complete storage.session.get",
    "api.submit tabs.query", "api.complete tabs.query",
    "api.submit scripting.executeScript", "api.complete scripting.executeScript",
    "serialize.start", "serialize.end", "send.before", "send.after"
  ]);
  assert.ok(first.events.every((e, i, all) => e.at >= (all[i - 1]?.at ?? 0)));
  assert.equal(first.events.at(-3).bytes, bytes);
  assert.equal(first.events.at(-2).readyState, WebSocket.OPEN);
  assert.equal(first.events.at(-2).bufferedAmount, 17);
  assert.equal(first.events.at(-1).bufferedAmount, 17 + bytes);
  assert.deepEqual(loom.events.map((e) => e.event), ["ping.received", "pong.sent"]);
  assert.doesNotMatch(JSON.stringify(traces), /private-|https?:|page-value|fixture|arguments|proof|nonce/);
  assert.match(formatBridgeTrace(traces), /loom #1 sample-1 click_element send.after/);

  env.socket.receive({ type: "diagnostics/get" });
  assert.deepEqual(env.server.frames.at(-1), { type: "diagnostics/result", trace: loom });
  env.changeLocal({ bridgeTracing: false });
  const cleared = (await read(env)).loom;
  assert.equal(cleared.enabled, false);
  assert.deepEqual(cleared.calls, []);
  assert.deepEqual(cleared.events, []);
});

test("debugger completion and cleanup are correlated even after disconnect", async (t) => {
  const env = await bootWorker(t, { local: { bridgeTracing: true, toolAccess: { enabled: { run_js: true } } } });
  let complete;
  env.chrome.tabs.query = async () => [{ id: 7 }];
  env.chrome.debugger = {
    attach(target, version, done) { done(); },
    sendCommand(target, method, params, done) { complete = done; },
    detach(target, done) { done(); }
  };
  env.call("debug", "run_js", { code: "private-code" });
  await flush();
  env.changeLocal({ loomBridge: { enabled: false } });
  await flush();
  complete({ result: { value: "private-result" } });
  env.changeLocal({ loomBridge: { enabled: true } });
  await waitFor(() => env.server.flags.length === 2);
  const { loom } = await read(env);
  assert.deepEqual(loom.calls[0].events.slice(-7).map(({ event, api }) => [event, api]), [
    ["api.submit", "debugger.attach"], ["api.complete", "debugger.attach"],
    ["api.submit", "debugger.Runtime.evaluate"], ["cancelled", undefined],
    ["api.submit", "debugger.detach"], ["api.complete", "debugger.detach"],
    ["api.complete", "debugger.Runtime.evaluate"]
  ]);
  assert.deepEqual(loom.events.slice(-3).map(({ generation, event }) => [generation, event]),
    [[1, "disconnect"], [2, "reconnect"], [2, "registered"]]);
  assert.doesNotMatch(JSON.stringify(loom), /private-|fixture/);
});

test("trace bounds calls, per-call events and heartbeat history separately", async (t) => {
  const env = await bootWorker(t, { local: { bridgeTracing: true } });
  for (let i = 0; i < 50; i++) env.call(i, "list_tabs");
  for (let i = 0; i < 300; i++) {
    env.call(49, "list_tabs");
    env.socket.receive({ type: "ping" });
  }
  await flush();
  const { loom } = await read(env);
  assert.equal(loom.calls.length, 24);
  assert.equal(loom.calls[0].callId, 26);
  assert.equal(loom.calls.at(-1).events.length, 256);
  assert.equal(loom.events.length, 128);
});

test("the Loom section can enable, read and clear the trace without reconnecting", async (t) => {
  const env = await bootWorker(t);
  const { loomBridgeSection } = await import("../sidepanel/settings/sections/loom-bridge.js");
  const elements = {};
  for (const id of ["bridge-tracing", "bridge-trace", "bridge-trace-status", "bridge-trace-output", "bridge-trace-refresh"]) {
    elements[id] = { addEventListener(type, callback) { this[type] = callback; } };
  }
  globalThis.document = { getElementById: (id) => elements[id] };
  t.after(() => { delete globalThis.document; });
  env.chrome.storage.local.set = async (values) => env.changeLocal(values);
  env.chrome.runtime.sendMessage = env.sendMessage;
  loomBridgeSection.init();
  await flush();
  const toggle = elements["bridge-tracing"];
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  await toggle.change({ stopPropagation() {} });
  env.call("panel", "list_tabs");
  await flush();
  elements["bridge-trace"].open = true;
  await elements["bridge-trace"].toggle();
  assert.match(elements["bridge-trace-output"].textContent, /panel list_tabs send.after/);
  toggle.checked = false;
  await toggle.change({ stopPropagation() {} });
  assert.equal(elements["bridge-trace-output"].textContent, "");
  assert.equal(env.server.registered.length, 1);
  assert.deepEqual((await read(env)).loom.calls, []);
});
