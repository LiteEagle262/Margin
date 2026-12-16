// Keep one bounded history per peer. A peer can only request its own history.
// Fields are constructed here, never copied from a frame, result or exception.
const CALL_LIMIT = 24;
const EVENT_LIMIT = 256;
const SOCKET_LIMIT = 128;

function append(list, item, limit) {
  if (list.length === limit) list.shift();
  list.push(item);
}

function socketState(ws) {
  return { readyState: ws.readyState, bufferedAmount: ws.bufferedAmount ?? 0 };
}

export function createBridgeTrace(workerId, tools) {
  let enabled = false;
  const calls = [];
  const events = [];

  function socket(generation, event, ws, at = performance.now()) {
    if (enabled) append(events, { generation, event, at, ...socketState(ws) }, SOCKET_LIMIT);
  }

  function start(generation, id, name, at) {
    if (!enabled) return null;
    // Only allow protocol identifiers. In particular, never echo arbitrary
    // strings from unknown tools or URL-shaped IDs into the trace.
    const callId = Number.isFinite(id) || /^[a-zA-Z0-9_-]{1,96}$/.test(id) ? id : null;
    const tool = tools.has(name) ? name : "unknown";
    const call = { generation, callId, tool, events: [{ event: "frame.received", at }] };
    append(calls, call, CALL_LIMIT);

    function record(event, fields) {
      if (!enabled || !calls.includes(call)) return;
      append(call.events, { event, at: performance.now(), ...fields }, EVENT_LIMIT);
    }
    return {
      mark: (event) => record(event),
      api: (event, api) => record(event, { api }),
      serialized: (bytes) => record("serialize.end", { bytes }),
      send: (event, ws) => record(event, socketState(ws))
    };
  }

  return {
    socket,
    start,
    setEnabled(value) {
      enabled = value === true;
      if (!enabled) calls.length = events.length = 0;
    },
    read() {
      return { enabled, workerId, callLimit: CALL_LIMIT, calls: structuredClone(calls), events: structuredClone(events) };
    }
  };
}
