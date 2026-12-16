// One outbound bridge connection: socket, mutual HMAC handshake, ping replies,
// reconnect backoff, the feature-flags push and tool calls. background.js runs
// one per target (the manual MCP bridge and Loom). The handshake (v2, with v1
// for older servers) is shared/bridge-handshake.js.

import { answerHelloProof, helloMessage, newClientNonce } from "../shared/bridge-handshake.js";

// Leave five seconds for delivery before the peer times out.
const CALL_TIMEOUT_MS = 115000;
const HEARTBEAT_MS = 25000;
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
  trace = null,
  lifetime = null,
  refreshTarget = null,
  baseDelayMs = 750,
  maxDelayMs = 5000
}) {
  let current = null;
  let generation = 0;
  let reconnectTimer = null;
  let reconnectDelayMs = baseDelayMs;
  const status = { connected: false, lastError: "" };

  function owns(connection) {
    return connection != null && current === connection &&
      connection.generation === generation && current.socket === connection.socket;
  }

  function isOpen(connection = current) {
    return owns(connection) && connection.socket.readyState === WebSocket.OPEN;
  }

  function isActive() {
    return isOpen() || current?.socket.readyState === WebSocket.CONNECTING;
  }

  function hasPendingRetry() {
    return reconnectTimer !== null;
  }

  function schedule(force = false) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (!getTarget().enabled) {
      disconnect();
      status.lastError = "";
      return;
    }
    if (force) disconnect();
    connect();
  }

  function ensureConnected() {
    if (getTarget().enabled && !hasPendingRetry() && !isActive()) schedule();
  }

  function release(connection, call) {
    connection.pending.delete(call.id);
    clearTimeout(call.timer);
    lifetime?.end(call);
    call.controller.abort();
  }

  function disconnect() {
    const connection = current;
    if (!connection) return;
    trace?.socket(connection.generation, "disconnect", connection.socket);
    current = null;
    status.connected = false;
    connection.registered = false;
    clearInterval(connection.heartbeat);
    for (const call of connection.pending.values()) {
      call.trace?.mark("cancelled");
      release(connection, call);
    }
    const ws = connection.socket;
    ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
    try { ws.close(); } catch {}
  }

  function fail(connection, reason) {
    if (!owns(connection)) return;
    status.lastError = reason;
    disconnect();
    queueReconnect();
  }

  function send(connection, json, callTrace) {
    if (!isOpen(connection)) return;
    try {
      callTrace?.send("send.before", connection.socket);
      connection.socket.send(json);
      callTrace?.send("send.after", connection.socket);
      return true;
    } catch {
      callTrace?.send("send.failed", connection.socket);
      // No retry: the peer may have received the frame.
      fail(connection, "Bridge send failed. Pending actions have unknown outcomes.");
    }
  }

  function sendFeatureFlags() {
    if (!current?.registered || !isOpen()) return;
    try {
      const flags = buildFeatureFlags();
      if (current.heartbeatAck) {
        flags.capabilities = { ...flags.capabilities, heartbeatAck: true };
      }
      send(current, JSON.stringify({ type: "feature-flags/set", flags }));
    } catch {
      fail(current, "Could not serialize bridge tool catalog");
    }
  }

  // A peer offers heartbeatAck in register/ok and sees our acceptance in
  // feature-flags/set. Legacy peers keep their original server-driven ping.
  function startHeartbeat(connection) {
    let sequence = 0;
    connection.heartbeat = setInterval(() => {
      if (!owns(connection)) return;
      if (!isOpen(connection) || connection.awaitingPong != null) {
        trace?.socket(connection.generation, "pong.timeout", connection.socket);
        fail(connection, "Bridge heartbeat timed out. Pending actions have unknown outcomes.");
        return;
      }
      connection.awaitingPong = ++sequence;
      if (send(connection, JSON.stringify({ type: "ping", id: sequence }))) {
        trace?.socket(connection.generation, "ping.sent", connection.socket);
      }
    }, HEARTBEAT_MS);
  }

  function errorResult(text) {
    return { content: [{ type: "text", text }], isError: true };
  }

  function finish(connection, call, result) {
    if (connection.pending.get(call.id) !== call) return;
    release(connection, call);
    if (!isOpen(connection) || !connection.registered) return;
    const frame = { type: "tool/result", id: call.id, result };
    let json;
    let byteLength;
    call.trace?.mark("serialize.start");
    try {
      ({ json, byteLength } = fitResult(frame, connection.maxPayloadBytes, call.name));
    } catch {
      call.trace?.mark("serialize.failed");
      frame.result = errorResult("Could not serialize tool result. Action outcome unknown. Check before retrying.");
      json = JSON.stringify(frame);
    }
    call.trace?.serialized(byteLength ?? new TextEncoder().encode(json).length);
    send(connection, json, call.trace);
  }

  async function dispatch(connection, message, receivedAt) {
    const { id, name } = message;
    if (connection.pending.has(id)) {
      connection.pending.get(id).trace?.mark("duplicate");
      return;
    }
    const startedAt = performance.now();
    const controller = new AbortController();
    const call = {
      id, name, startedAt, deadline: startedAt + CALL_TIMEOUT_MS,
      controller, signal: controller.signal,
      trace: trace?.start(connection.generation, id, name, receivedAt),
      check() {
        if (performance.now() >= call.deadline) expire();
        if (!isOpen(connection) && !controller.signal.aborted) release(connection, call);
        controller.signal.throwIfAborted();
      }
    };
    function expire() {
      if (connection.pending.get(id) !== call) return;
      call.trace?.mark("timeout");
      finish(connection, call, errorResult("Bridge call timed out. Action outcome unknown. Check before retrying."));
    }
    connection.pending.set(id, call);
    call.timer = setTimeout(expire, CALL_TIMEOUT_MS);
    lifetime?.begin(call);
    let result;
    try {
      result = await handleToolCall(message, call);
    } catch (err) {
      result = errorResult(err?.message || String(err));
    }
    if (performance.now() >= call.deadline) expire();
    else finish(connection, call, result);
  }

  function connect() {
    const target = getTarget();
    if (!target.enabled || isActive()) return;
    disconnect();
    // The port this socket dials, fixed now: the v2 proofs name it.
    const dialledPort = Number(target.port);
    let ws;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${dialledPort}`);
    } catch (err) {
      status.lastError = err.message;
      queueReconnect();
      return;
    }

    const connection = {
      socket: ws, generation: ++generation, registered: false,
      pending: new Map(), maxPayloadBytes: LEGACY_BRIDGE_MAX_PAYLOAD_BYTES
    };
    current = connection;
    const logSocket = (event, at) => trace?.socket(connection.generation, event, ws, at);
    logSocket(generation === 1 ? "connect" : "reconnect");
    const clientNonce = newClientNonce();
    let handshake = "hello";
    ws.onopen = () => {
      send(connection, JSON.stringify(helloMessage(clientNonce, getVersion())));
    };

    ws.onmessage = async (event) => {
      if (!isOpen(connection)) return;
      const receivedAt = performance.now();
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!message) return;

      if (message.type === "hello/proof" && handshake === "hello") {
        handshake = "checking";
        try {
          const answer = await answerHelloProof({
            token: target.token || "",
            port: dialledPort,
            clientNonce,
            message
          });
          if (!isOpen(connection)) return;
          if (!answer.ok) {
            fail(connection, "Bridge server failed authentication");
            return;
          }
          handshake = "register";
          send(connection, JSON.stringify({
            type: "register", proof: answer.proof,
            client: "margin-extension", version: getVersion()
          }));
        } catch {
          fail(connection, "Bridge authentication failed");
        }
        return;
      }

      if (message.type === "register/ok" && handshake === "register") {
        handshake = "done";
        connection.registered = true;
        if (Number.isFinite(message.maxPayloadBytes) && message.maxPayloadBytes > 0) {
          connection.maxPayloadBytes = message.maxPayloadBytes;
        }
        connection.heartbeatAck = message.capabilities?.heartbeatAck === true;
        logSocket("registered");
        status.connected = true;
        status.lastError = "";
        reconnectDelayMs = baseDelayMs;
        sendFeatureFlags();
        if (isOpen(connection) && connection.heartbeatAck) startHeartbeat(connection);
        return;
      }

      if (message.type === "register/error") {
        fail(connection, message.error || "Registration failed");
        return;
      }

      if (message.type === "ping") {
        logSocket("ping.received", receivedAt);
        const pong = { type: "pong" };
        if (connection.heartbeatAck && Number.isSafeInteger(message.id)) pong.id = message.id;
        if (send(connection, JSON.stringify(pong))) logSocket("pong.sent");
        return;
      }

      if (message.type === "pong" && connection.heartbeatAck &&
          connection.awaitingPong != null && message.id === connection.awaitingPong) {
        connection.awaitingPong = null;
        logSocket("pong.received", receivedAt);
        return;
      }

      if (connection.registered && trace && message.type === "diagnostics/get") {
        const json = JSON.stringify({ type: "diagnostics/result", trace: trace.read() });
        if (new TextEncoder().encode(json).length <= connection.maxPayloadBytes) {
          send(connection, json);
        } else {
          send(connection, JSON.stringify({ type: "diagnostics/result", error: "Trace exceeds peer limit" }));
        }
        return;
      }

      if (connection.registered && message.type === "tool/call" &&
          ((typeof message.id === "string" && message.id) || Number.isFinite(message.id)) &&
          typeof message.name === "string" && message.name) {
        await dispatch(connection, message, receivedAt);
      }
    };

    ws.onclose = () => {
      if (!owns(connection)) return;
      disconnect();
      queueReconnect();
    };
    ws.onerror = () => {
      if (owns(connection)) status.lastError = "WebSocket connection failed";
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
