import test from "node:test";
import assert from "node:assert/strict";
import { bootWorker, flush, waitFor } from "./bridge-fakes.mjs";

for (const behavior of ["throw", "discard"]) {
  test(`disconnect stops a batch and never attempts a stale send (${behavior})`, async (t) => {
    const env = await bootWorker(t);
    let release;
    let sends = 0;
    let navigations = 0;
    env.chrome.tabs.query = () => new Promise((resolve) => { release = resolve; });
    env.chrome.tabs.create = async () => { navigations++; };
    env.call("batch", "browser_batch", { stop_on_error: false, actions: [
      { tool: "get_active_tab" },
      { tool: "navigate", arguments: { url: "https://example.org", new_tab: true } }
    ] });
    await waitFor(() => release);
    env.socket.send = () => {
      sends++;
      if (behavior === "throw") throw new Error("dead socket");
    };
    env.socket.serverClose();
    if (behavior === "discard") {
      env.changeLocal({ loomBridge: { enabled: false } });
      env.changeLocal({ loomBridge: { enabled: true } });
      await waitFor(() => env.server.flags.length === 2);
    }
    release([{ id: 1 }]);
    await flush();
    assert.equal(navigations, 0);
    assert.equal(sends, 0);
    assert.deepEqual(env.server.results, []);
  });
}

test("active ids execute once and independent calls finish without another frame", async (t) => {
  const env = await bootWorker(t);
  let starts = 0;
  let release;
  env.chrome.tabs.create = () => new Promise((resolve) => { starts++; release = resolve; });
  for (let i = 0; i < 2; i++) env.call("one", "navigate", { url: "https://example.org", new_tab: true });
  for (let i = 0; i < 100; i++) env.call(i, "list_tabs");
  await waitFor(() => env.server.results.length === 100, { timeoutMs: 1000 });
  assert.equal(new Set(env.server.results.map(({ id }) => id)).size, 100);
  assert.equal(starts, 1);
  release({ id: 1 });
  await flush();
  assert.equal(env.server.results.length, 101);
  assert.equal(env.server.results.at(-1).id, "one");
});

test("a pending click times out with an unknown outcome and never replays", async (t) => {
  const env = await bootWorker(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  env.chrome.tabs.query = async () => [{ id: 7 }];
  env.chrome.scripting = { executeScript() { attempts++; return new Promise(() => {}); } };
  env.call("pending", "click_element", { selector: "button" });
  await flush();
  assert.equal(attempts, 1);
  t.mock.timers.tick(114999);
  assert.equal(env.server.results.length, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(env.server.results.length, 1);
  const { result } = env.server.results[0];
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timed out.*outcome unknown/i);
  assert.equal(attempts, 1);
});

for (const stage of ["attach", "command"]) {
  test(`cancellation during debugger ${stage} still detaches`, async (t) => {
    const env = await bootWorker(t, { local: { toolAccess: { enabled: { run_js: true } } } });
    let attached;
    let commands = 0;
    let detached = 0;
    env.chrome.tabs.query = async () => [{ id: 7 }];
    env.chrome.debugger = {
      attach(target, version, done) { attached = done; if (stage === "command") done(); },
      sendCommand() { commands++; },
      detach(target, done) { detached++; done(); }
    };
    env.call("debug", "run_js", { code: "1" });
    await flush();
    env.changeLocal({ loomBridge: { enabled: false } });
    if (stage === "attach") attached();
    await flush();
    assert.equal(commands, stage === "attach" ? 0 : 1);
    assert.equal(detached, 1);
    assert.deepEqual(env.server.results, []);
  });
}

test("a failed send retires its socket and does not repeat the action", async (t) => {
  const env = await bootWorker(t);
  let sends = 0;
  env.socket.send = () => { sends++; throw new Error("send failure"); };
  env.call("send", "list_tabs");
  await flush();
  assert.equal(sends, 1);
  assert.equal(env.socket.readyState, WebSocket.CLOSED);
});
