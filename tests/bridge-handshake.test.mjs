import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  V2_NONCE_MARK,
  answerHelloProof,
  helloMessage,
  newClientNonce,
  v2ProofPayload
} from "../shared/bridge-handshake.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const SERVER_NONCE = "cd".repeat(32);

function hmac(payload) {
  return crypto.createHmac("sha256", TOKEN).update(payload).digest("hex");
}

test("the hello asks for v2 and its nonce carries the v2 mark", () => {
  const nonce = newClientNonce();
  assert.match(nonce, /^[0-9a-f]{82}$/);
  assert.ok(nonce.endsWith(V2_NONCE_MARK));
  assert.notEqual(newClientNonce(), nonce);
  assert.deepEqual(helloMessage(nonce, "1.8.0"), {
    type: "hello", handshake: 2, client: "margin-extension", version: "1.8.0", nonce
  });
});

test("v2 proofs name the side, the port and both nonces", () => {
  assert.equal(v2ProofPayload("server", 9239, "aa", "bb"), "margin-v2|server|9239|aa|bb");
  assert.equal(v2ProofPayload("client", 9239, "aa", "bb"), "margin-v2|client|9239|aa|bb");
});

test("a v2 server proof over the dialled port is accepted and answered with the v2 client proof", async () => {
  const clientNonce = newClientNonce();
  const message = {
    type: "hello/proof",
    handshake: 2,
    nonce: SERVER_NONCE,
    proof: hmac(v2ProofPayload("server", 9239, clientNonce, SERVER_NONCE))
  };
  const answer = await answerHelloProof({ token: TOKEN, port: 9239, clientNonce, message });
  assert.deepEqual(answer, {
    ok: true,
    handshake: 2,
    proof: hmac(v2ProofPayload("client", 9239, clientNonce, SERVER_NONCE))
  });
});

test("a v2 server proof made on another port, as a relay passes it on, is refused", async () => {
  const clientNonce = newClientNonce();
  // The real bridge on 50123 signed its own port; the extension dialled the relay on 9239.
  const relayed = {
    type: "hello/proof",
    handshake: 2,
    nonce: SERVER_NONCE,
    proof: hmac(v2ProofPayload("server", 50123, clientNonce, SERVER_NONCE))
  };
  const answer = await answerHelloProof({ token: TOKEN, port: 9239, clientNonce, message: relayed });
  assert.deepEqual(answer, { ok: false, handshake: 2 });
});

test("a v2 answer with a wrong token, another client nonce or a bad server nonce is refused", async () => {
  const clientNonce = newClientNonce();
  const cases = [
    { nonce: SERVER_NONCE, proof: crypto.createHmac("sha256", "x".repeat(32))
      .update(v2ProofPayload("server", 9239, clientNonce, SERVER_NONCE)).digest("hex") },
    { nonce: SERVER_NONCE, proof: hmac(v2ProofPayload("server", 9239, newClientNonce(), SERVER_NONCE)) },
    { nonce: "XY", proof: hmac(v2ProofPayload("server", 9239, clientNonce, "XY")) },
    { nonce: SERVER_NONCE, proof: hmac(`margin-bridge-server:${clientNonce}`) }
  ];
  for (const fields of cases) {
    const answer = await answerHelloProof({
      token: TOKEN, port: 9239, clientNonce, message: { type: "hello/proof", handshake: 2, ...fields }
    });
    assert.equal(answer.ok, false);
  }
});

test("an older server's v1 answer is still accepted, with the v1 client proof", async () => {
  const clientNonce = newClientNonce();
  const message = { type: "hello/proof", nonce: SERVER_NONCE, proof: hmac(`margin-bridge-server:${clientNonce}`) };
  const answer = await answerHelloProof({ token: TOKEN, port: 9229, clientNonce, message });
  assert.deepEqual(answer, { ok: true, handshake: 1, proof: hmac(`margin-bridge-client:${SERVER_NONCE}`) });

  // A v2 proof sent without the v2 label is not a v1 proof.
  const relabelled = { ...message, proof: hmac(v2ProofPayload("server", 9229, clientNonce, SERVER_NONCE)) };
  assert.equal((await answerHelloProof({ token: TOKEN, port: 9229, clientNonce, message: relabelled })).ok, false);
});

// The background service worker, with a fake WebSocket: what it sends on the
// port it dialled.
async function loadBackground(port) {
  const sockets = [];
  globalThis.WebSocket = class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  };
  const event = () => ({ addListener() {} });
  const stored = { mcpBridge: { enabled: true, port, token: TOKEN } };
  globalThis.chrome = {
    alarms: { create() {}, onAlarm: event() },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    permissions: { async contains() { return true; }, onAdded: event(), onRemoved: event() },
    runtime: {
      getManifest() { return { version: "1.8.0" }; },
      lastError: null,
      onInstalled: event(),
      onConnect: event(),
      onMessage: event(),
      onStartup: event(),
      async sendMessage() {}
    },
    sidePanel: { async setPanelBehavior() {} },
    storage: {
      local: {
        async get(keys) {
          const wanted = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(wanted.filter((key) => key in stored).map((key) => [key, stored[key]]));
        },
        async set() {},
        async remove() {},
        async setAccessLevel() {}
      },
      onChanged: event(),
      session: { async get() { return {}; }, async remove() {}, async set() {} }
    },
    tabs: { async get() {}, onRemoved: event(), onUpdated: event(), async query() { return []; }, async create() {} }
  };
  await import(`../background.js?handshake-test=${port}-${Date.now()}`);
  for (let i = 0; i < 50 && sockets.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(sockets.length, 1, "the worker dials the bridge once");
  const socket = sockets[0];
  assert.equal(socket.url, `ws://127.0.0.1:${port}`);
  socket.readyState = 1;
  socket.onopen();
  const hello = socket.sent[0];
  assert.equal(hello.type, "hello");
  assert.equal(hello.handshake, 2);
  return { socket, hello, sockets };
}

test("the extension registers with the v2 proof for the port it dialled", async () => {
  const { socket, hello } = await loadBackground(9239);
  await socket.onmessage({ data: JSON.stringify({
    type: "hello/proof",
    handshake: 2,
    nonce: SERVER_NONCE,
    proof: hmac(v2ProofPayload("server", 9239, hello.nonce, SERVER_NONCE))
  }) });
  assert.equal(socket.sent.length, 2);
  assert.equal(socket.sent[1].type, "register");
  assert.equal(socket.sent[1].proof, hmac(v2ProofPayload("client", 9239, hello.nonce, SERVER_NONCE)));
});

test("the extension drops a relay that passes on a real bridge's v2 proof for another port", async () => {
  const { socket, hello } = await loadBackground(9241);
  await socket.onmessage({ data: JSON.stringify({
    type: "hello/proof",
    handshake: 2,
    nonce: SERVER_NONCE,
    proof: hmac(v2ProofPayload("server", 50123, hello.nonce, SERVER_NONCE))
  }) });
  assert.equal(socket.sent.length, 1, "no register is sent, so the relay has no client proof to pass on");
  assert.equal(socket.readyState, 3);
});
