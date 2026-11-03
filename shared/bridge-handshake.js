// The bridge handshake, as the extension speaks it to margin-mcp-server and to
// Loom for Windows' bridge. The token is never sent: each side proves it with
// an HMAC-SHA256 over values of this connection.
//
// v1: the server proves HMAC(token, "margin-bridge-server:" + clientNonce) and
// the client HMAC(token, "margin-bridge-client:" + serverNonce). Neither proof
// names the port, so a program on the port the extension dials could pass the
// extension's hello and register to a real server on another port and back:
// both proofs check out and it sits in the middle without the token.
//
// v2: both proofs cover the port and both nonces,
//   HMAC(token, "margin-v2|" + side + "|" + port + "|" + clientNonce + "|" + serverNonce)
// with side "server" or "client". The extension signs and checks with the port
// it dialled, the server with the port it listens on, so a proof made on one
// port fails on any other. The hello asks for v2 with `handshake: 2`; a server
// that knows v2 answers with `handshake: 2` on its hello/proof, an older one
// answers v1 and is still accepted.
//
// A relay could strip `handshake: 2` from the hello to fall back to v1. The
// client nonce therefore ends with V2_NONCE_MARK: the v1 server proof covers
// that nonce, so the relay cannot change it, and a server that knows v2 refuses
// a v1 hello whose nonce carries the mark.

export const HANDSHAKE_V2 = 2;
// "margin-v2" as hex, so the nonce stays the 32-128 hex digits every server takes.
export const V2_NONCE_MARK = "6d617267696e2d7632";
export const SERVER_PROOF_PREFIX = "margin-bridge-server:";
export const CLIENT_PROOF_PREFIX = "margin-bridge-client:";
const NONCE_PATTERN = /^[0-9a-f]{32,128}$/;

export function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function newClientNonce() {
  return randomHex(32) + V2_NONCE_MARK;
}

export function helloMessage(clientNonce, version) {
  return {
    type: "hello",
    handshake: HANDSHAKE_V2,
    client: "margin-extension",
    version,
    nonce: clientNonce
  };
}

export function v2ProofPayload(side, port, clientNonce, serverNonce) {
  return ["margin-v2", side, String(port), clientNonce, serverNonce].join("|");
}

export async function bridgeProof(token, payload) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function bridgeProofsMatch(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") return false;
  if (expected.length !== provided.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i += 1) {
    mismatch |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  }
  return mismatch === 0;
}

// The server's hello/proof, checked against the token, the port the extension
// dialled and its own nonce. Resolves to { ok: true, handshake, proof } with
// the proof for the register message, or { ok: false, handshake }.
export async function answerHelloProof({ token, port, clientNonce, message }) {
  const serverNonce = String(message?.nonce || "");
  if (message?.handshake === HANDSHAKE_V2) {
    if (!Number.isInteger(port) || !NONCE_PATTERN.test(serverNonce)) {
      return { ok: false, handshake: HANDSHAKE_V2 };
    }
    const [expected, proof] = await Promise.all([
      bridgeProof(token, v2ProofPayload("server", port, clientNonce, serverNonce)),
      bridgeProof(token, v2ProofPayload("client", port, clientNonce, serverNonce))
    ]);
    return bridgeProofsMatch(expected, message.proof)
      ? { ok: true, handshake: HANDSHAKE_V2, proof }
      : { ok: false, handshake: HANDSHAKE_V2 };
  }
  const [expected, proof] = await Promise.all([
    bridgeProof(token, `${SERVER_PROOF_PREFIX}${clientNonce}`),
    bridgeProof(token, `${CLIENT_PROOF_PREFIX}${serverNonce}`)
  ]);
  return bridgeProofsMatch(expected, message?.proof)
    ? { ok: true, handshake: 1, proof }
    : { ok: false, handshake: 1 };
}
