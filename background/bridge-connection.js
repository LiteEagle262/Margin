// One outbound bridge connection: socket, mutual HMAC handshake, ping replies,
// reconnect backoff, the feature-flags push and tool calls. background.js runs
// one per target (the manual MCP bridge and Loom). The handshake (v2, with v1
// for older servers) is shared/bridge-handshake.js.

import { answerHelloProof, helloMessage, newClientNonce } from "../shared/bridge-handshake.js";

// Servers older than 2.3.0 enforce 1 MiB and do not advertise it, so that is
// the safe default until a register/ok says otherwise.
const LEGACY_BRIDGE_MAX_PAYLOAD_BYTES = 1024 * 1024;

// getTarget() returns { enabled, port, token } and is read live, so a settings
// change is picked up on the next connect. refreshTarget, when given, runs
// before every reconnect and returns false to stop retrying.
export function createBridgeConnection({
  getTarget,
  handleToolCall,
  buildFeatureFlags,
  fitResult,
  getVersion,
  refreshTarget = null,
  baseDelayMs = 750,
  maxDelayMs = 5000
}) {
  let socket = null;
  let registered = false;
  let reconnectTimer = null;
  let reconnectDelayMs = baseDelayMs;
  let maxPayloadBytes = LEGACY_BRIDGE_MAX_PAYLOAD_BYTES;
  const status = { connected: false, lastError: "" };

  function isOpen() {
    return Boolean(socket) && socket.readyState === WebSocket.OPEN;
  }

  function isActive() {
    return Boolean(socket) &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING);
  }

  function hasPendingRetry() {
    return reconnectTimer !== null;
  }

  function schedule(force = false) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (force) {
      disconnect();
    }

    if (!getTarget().enabled) {
      disconnect();
      status.connected = false;
      status.lastError = "";
      return;
    }

    connect();
  }

  // For the keepalive alarm: reconnect only when idle with no retry queued.
  function ensureConnected() {
    if (getTarget().enabled && !reconnectTimer && !isOpen()) {
      schedule();
    }
  }

  function disconnect() {
    if (socket) {
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      try {
        socket.close();
      } catch {}
      socket = null;
    }
    registered = false;
    status.connected = false;
  }

  function sendFeatureFlags() {
    if (!isOpen()) return;
    try {
      socket.send(JSON.stringify({ type: "feature-flags/set", flags: buildFeatureFlags() }));
    } catch {}
  }

  function sendToolResult(ws, id, name, result) {
    ws.send(fitResult({ type: "tool/result", id, result }, maxPayloadBytes, name).json);
  }

  function connect() {
    const target = getTarget();
    if (!target.enabled) return;
    if (isActive()) return;

    // The port this socket dials, fixed now: the v2 proofs name it.
    const dialledPort = Number(target.port);
    const url = `ws://127.0.0.1:${dialledPort}`;
    let ws;

    try {
      ws = new WebSocket(url);
    } catch (err) {
      status.lastError = err.message;
      queueReconnect();
      return;
    }

    socket = ws;
    registered = false;
    const clientNonce = newClientNonce();

    ws.onopen = () => {
      ws.send(JSON.stringify(helloMessage(clientNonce, getVersion())));
    };

    ws.onmessage = async (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }

      if (message.type === "hello/proof") {
        const answer = await answerHelloProof({
          token: getTarget().token || "",
          port: dialledPort,
          clientNonce,
          message
        });
        if (socket !== ws) return;
        if (!answer.ok) {
          status.lastError = "Bridge server failed authentication";
          disconnect();
          queueReconnect();
          return;
        }
        ws.send(JSON.stringify({
          type: "register",
          proof: answer.proof,
          client: "margin-extension",
          version: getVersion()
        }));
        return;
      }

      if (message.type === "register/ok") {
        registered = true;
        // A reconnect can land on an older copy of the server, so an unadvertised
        // cap falls back rather than keeping the last one seen.
        maxPayloadBytes = Number.isFinite(message.maxPayloadBytes) && message.maxPayloadBytes > 0
          ? message.maxPayloadBytes
          : LEGACY_BRIDGE_MAX_PAYLOAD_BYTES;
        status.connected = true;
        status.lastError = "";
        reconnectDelayMs = baseDelayMs;
        sendFeatureFlags();
        return;
      }

      if (message.type === "register/error") {
        status.connected = false;
        status.lastError = message.error || "Registration failed";
        disconnect();
        queueReconnect();
        return;
      }

      if (message.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }

      if (message.type === "tool/call" && message.id && message.name) {
        if (!registered) return;
        let result;
        try {
          result = await handleToolCall(message);
        } catch (err) {
          result = { content: [{ type: "text", text: err.message || String(err) }], isError: true };
        }
        sendToolResult(ws, message.id, message.name, result);
      }
    };

    ws.onclose = () => {
      if (socket === ws) {
        socket = null;
      }
      status.connected = false;
      if (getTarget().enabled) {
        queueReconnect();
      }
    };

    ws.onerror = () => {
      status.lastError = "WebSocket connection failed";
    };
  }

  function queueReconnect() {
    if (!getTarget().enabled || reconnectTimer) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, maxDelayMs);
    // The timer stays set while refreshTarget runs, so nothing else starts a
    // second retry; a schedule() in that window supersedes this one.
    const timer = setTimeout(async () => {
      const keepGoing = !refreshTarget || await refreshTarget();
      if (reconnectTimer !== timer) return;
      reconnectTimer = null;
      if (keepGoing) connect();
    }, delay);
    reconnectTimer = timer;
  }

  return {
    status,
    schedule,
    ensureConnected,
    disconnect,
    sendFeatureFlags,
    isOpen,
    isActive,
    hasPendingRetry
  };
}
