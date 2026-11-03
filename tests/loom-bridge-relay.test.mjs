import test from "node:test";
import assert from "node:assert/strict";
import {
  createBackgroundChrome,
  createFakeBridgeNetwork,
  createFakeNativeRuntime,
  sleep,
  waitFor
} from "./bridge-fakes.mjs";

// Loom break-in G4: a program on the port Margin dials passes Margin's hello
// to Loom's real bridge on another port and its answers back. Here the host
// names 40124, where the relay answers with proofs the real bridge on 40123
// made. With handshake v2 they name 40123, so Margin never registers and the
// relay gets no client proof to pass on. The manual bridge's server is older
// (v1 only) and still connects.
const network = createFakeBridgeNetwork();
const manualServer = network.listen(9229, "manual-token", { v1Only: true });
const relay = network.listen(40124, "loom-secret", { signPort: 40123 });
const nativeRuntime = createFakeNativeRuntime((port) => port.reply({ v: 1, port: 40124, token: "loom-secret" }));
const env = createBackgroundChrome({
  local: { mcpBridge: { enabled: true, port: 9229, token: "manual-token" } },
  nativeRuntime
});
globalThis.chrome = env.chrome;
globalThis.WebSocket = network.WebSocket;

test("Margin refuses a relayed v2 proof that names another port, and an older v1 server still connects", async () => {
  await import(`../background.js?relay=${Date.now()}`);
  await waitFor(() => relay.frames.some((frame) => frame.type === "hello"), { label: "the hello to the relay" });
  await waitFor(() => manualServer.registered.length === 1, { label: "the v1 manual bridge" });
  await sleep(100);

  assert.equal(relay.frames.find((frame) => frame.type === "hello").handshake, 2);
  assert.equal(relay.frames.some((frame) => frame.type === "register"), false);
  assert.equal(relay.registered.length, 0);

  const loom = await env.sendMessage({ type: "loom-bridge/get-status" });
  assert.notEqual(loom.status.state, "connected");

  env.changeLocal({ mcpBridge: { enabled: false, port: 9229, token: "manual-token" } });
  env.changeLocal({ loomBridge: { enabled: false } });
});
