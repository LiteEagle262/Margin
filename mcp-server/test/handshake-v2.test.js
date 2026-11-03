import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { startBridgeServer, v2ProofPayload } from "../index.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const EXTENSION_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const V2_NONCE_MARK = "6d617267696e2d7632";

function hmac(payload) {
  return crypto.createHmac("sha256", TOKEN).update(payload).digest("hex");
}

async function startTestServer() {
  const server = startBridgeServer({ bridgeHost: "127.0.0.1", bridgePort: 0, bridgeAuthToken: TOKEN });
  await once(server, "listening");
  return { server, port: server.address().port };
}

async function stopTestServer(server) {
  for (const client of server.clients) client.terminate();
  await new Promise((resolve) => server.close(resolve));
}

async function connect(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, { origin: EXTENSION_ORIGIN });
  await once(socket, "open");
  return socket;
}

async function next(socket) {
  const [raw] = await once(socket, "message");
  return JSON.parse(String(raw));
}

function v2Hello(clientNonce) {
  return { type: "hello", handshake: 2, client: "margin-extension", version: "1.8.0", nonce: clientNonce };
}

function markedNonce() {
  return crypto.randomBytes(32).toString("hex") + V2_NONCE_MARK;
}

test("a v2 hello gets a proof over the listening port and both nonces, and a v2 register is accepted", async (t) => {
  const { server, port } = await startTestServer();
  t.after(() => stopTestServer(server));

  const socket = await connect(port);
  const clientNonce = markedNonce();
  socket.send(JSON.stringify(v2Hello(clientNonce)));
  const hello = await next(socket);
  assert.equal(hello.type, "hello/proof");
  assert.equal(hello.handshake, 2);
  assert.match(hello.nonce, /^[0-9a-f]{64}$/);
  assert.equal(hello.proof, hmac(v2ProofPayload("server", port, clientNonce, hello.nonce)));
  assert.notEqual(hello.proof, hmac(`margin-bridge-server:${clientNonce}`));

  socket.send(JSON.stringify({
    type: "register",
    proof: hmac(v2ProofPayload("client", port, clientNonce, hello.nonce))
  }));
  const ok = await next(socket);
  assert.equal(ok.type, "register/ok");
  socket.close();
});

test("a v2 register that names another port, or a v1 proof after a v2 hello, is refused", async (t) => {
  const { server, port } = await startTestServer();
  t.after(() => stopTestServer(server));

  for (const proofFor of [
    (clientNonce, serverNonce) => hmac(v2ProofPayload("client", port + 1, clientNonce, serverNonce)),
    (_clientNonce, serverNonce) => hmac(`margin-bridge-client:${serverNonce}`),
    (clientNonce, serverNonce) => hmac(v2ProofPayload("server", port, clientNonce, serverNonce))
  ]) {
    const socket = await connect(port);
    const closed = once(socket, "close");
    const clientNonce = markedNonce();
    socket.send(JSON.stringify(v2Hello(clientNonce)));
    const hello = await next(socket);
    socket.send(JSON.stringify({ type: "register", proof: proofFor(clientNonce, hello.nonce) }));
    assert.equal((await next(socket)).error, "Authentication failed");
    assert.equal((await closed)[0], 1008);
  }
});

test("a v1 hello carrying a v2 client's nonce mark is a stripped request and is refused", async (t) => {
  const { server, port } = await startTestServer();
  t.after(() => stopTestServer(server));

  const socket = await connect(port);
  const closed = once(socket, "close");
  socket.send(JSON.stringify({ type: "hello", nonce: markedNonce() }));
  assert.deepEqual(await next(socket), { type: "register/error", error: "Handshake downgrade refused" });
  assert.equal((await closed)[0], 1008);
});

test("a relay on the port the extension dials cannot pass v2 proofs to the real server on another port", async (t) => {
  const { server, port: realPort } = await startTestServer();
  t.after(() => stopTestServer(server));

  // The squatter: listens where the extension dials and forwards each frame to the real server and back.
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(relay, "listening");
  t.after(() => new Promise((resolve) => {
    for (const client of relay.clients) client.terminate();
    relay.close(resolve);
  }));
  const dialledPort = relay.address().port;
  relay.on("connection", (fromExtension) => {
    const upstream = connect(realPort).then((socket) => {
      socket.on("message", (raw) => fromExtension.send(String(raw)));
      socket.on("close", () => fromExtension.close());
      return socket;
    });
    fromExtension.on("message", async (raw) => (await upstream).send(String(raw)));
  });

  // The real extension, holding the token, on the port it dialled.
  const extension = new WebSocket(`ws://127.0.0.1:${dialledPort}`, { origin: EXTENSION_ORIGIN });
  await once(extension, "open");
  const clientNonce = markedNonce();
  extension.send(JSON.stringify(v2Hello(clientNonce)));
  const hello = await next(extension);
  assert.equal(hello.handshake, 2);
  assert.notEqual(hello.proof, hmac(v2ProofPayload("server", dialledPort, clientNonce, hello.nonce)),
    "the extension refuses the relayed server proof: it names the real port, not the one dialled");

  // Even an extension that went on would sign for the port it dialled, which the real server refuses.
  extension.send(JSON.stringify({
    type: "register",
    proof: hmac(v2ProofPayload("client", dialledPort, clientNonce, hello.nonce))
  }));
  assert.equal((await next(extension)).error, "Authentication failed");
  extension.close();
});

test("an old v1 extension still registers", async (t) => {
  const { server, port } = await startTestServer();
  t.after(() => stopTestServer(server));

  const socket = await connect(port);
  const clientNonce = crypto.randomBytes(32).toString("hex");
  socket.send(JSON.stringify({ type: "hello", nonce: clientNonce }));
  const hello = await next(socket);
  assert.equal(hello.handshake, undefined);
  assert.equal(hello.proof, hmac(`margin-bridge-server:${clientNonce}`));
  socket.send(JSON.stringify({ type: "register", proof: hmac(`margin-bridge-client:${hello.nonce}`) }));
  assert.equal((await next(socket)).type, "register/ok");
  socket.close();
});
