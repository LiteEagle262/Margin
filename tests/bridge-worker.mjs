// A real isolated JS worker. Termination drops all timers, sockets and
// continuations without running a graceful shutdown path.
import { parentPort, workerData } from "node:worker_threads";
import { createBackgroundChrome, createFakeBridgeNetwork, createFakeNativeRuntime, waitFor } from "./bridge-fakes.mjs";

const network = createFakeBridgeNetwork();
const { port } = workerData;
const server = network.listen(port, "fixture");
const nativeRuntime = createFakeNativeRuntime((host) => host.reply({ v: 1, port, token: "fixture" }));
const { chrome } = createBackgroundChrome({
  nativeRuntime,
  local: { bridgeTracing: true, toolAccess: { enabled: { take_snapshot: false } } }
});
globalThis.WebSocket = network.WebSocket;
globalThis.chrome = chrome;
chrome.tabs.create = () => {
  parentPort.postMessage({ type: "mutation" });
  return new Promise(() => {});
};
const send = WebSocket.prototype.send;
WebSocket.prototype.send = function (json) {
  send.call(this, json);
  const frame = JSON.parse(json);
  if (frame.type === "tool/result") parentPort.postMessage(frame);
};
await import("../background.js");
await Promise.all(chrome.runtime.onStartup.fire());
await waitFor(() => server.flags.length > 0);
const trace = await new Promise((resolve) => chrome.runtime.onMessage.fire({ type: "bridge/get-trace" }, {}, resolve));
parentPort.postMessage({
  type: "ready", workerId: trace.loom.workerId, asks: nativeRuntime.requests.length,
  registrations: server.registered.length, catalogs: server.flags.length,
  tools: server.flags[0].tools.map(({ name }) => name)
});
parentPort.on("message", (frame) => server.registered[0].receive(frame));
