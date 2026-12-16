import test from "node:test";
import assert from "node:assert/strict";
import { bootWorker, createFakeBridgeNetwork, flush, waitFor } from "./bridge-fakes.mjs";

function silentWork(t, env) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let ticks = 0;
  env.chrome.runtime.getPlatformInfo = async () => { ticks++; };
  const completions = [];
  env.chrome.tabs.query = () => new Promise((resolve) => completions.push(() => resolve([{ id: 8 }])));
  return {
    completions,
    advance(ms) {
      t.mock.timers.tick(ms);
      return ticks;
    }
  };
}

test("silent work spans the idle threshold and releases the interval while still registered", async (t) => {
  const env = await bootWorker(t);
  const { advance, completions } = silentWork(t, env);
  assert.equal(advance(40000), 0);
  env.call("slow", "get_active_tab");
  await flush();
  assert.equal(advance(19999), 0);
  assert.equal(advance(20001), 2);
  completions[0]();
  await flush();
  assert.equal(env.server.results[0].result.isError, false);
  assert.equal(advance(60000), 2);
  assert.equal(env.socket.readyState, WebSocket.OPEN);
});

test("one interval serves concurrent calls on both bridges and stops on last disconnect", async (t) => {
  const network = createFakeBridgeNetwork();
  const manual = network.listen(9229, "manual");
  const env = await bootWorker(t, {
    network, local: { mcpBridge: { enabled: true, port: 9229, token: "manual" } }
  });
  await waitFor(() => manual.flags.length > 0);
  const { advance, completions } = silentWork(t, env);
  env.call("same", "get_active_tab");
  env.call("other", "get_active_tab");
  manual.registered[0].receive({ type: "tool/call", id: "same", name: "get_active_tab" });
  await flush();
  assert.equal(completions.length, 3);
  assert.equal(advance(20000), 1);
  completions[0]();
  await flush();
  assert.equal(advance(20000), 2);
  env.changeLocal({ loomBridge: { enabled: false } });
  assert.equal(advance(20000), 3);
  env.changeLocal({ mcpBridge: { enabled: false } });
  assert.equal(advance(80000), 3);
});

test("the deadline releases the shared interval even if a callback never arrives", async (t) => {
  const env = await bootWorker(t);
  const { advance } = silentWork(t, env);
  env.call("stalled", "get_active_tab");
  await flush();
  assert.equal(advance(115000), 5);
  assert.equal(env.server.results[0].result.isError, true);
  assert.equal(advance(60000), 5);
});
