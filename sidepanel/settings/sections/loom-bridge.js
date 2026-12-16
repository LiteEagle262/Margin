import { settings } from "../../state/store.js";
import { normalizeLoomBridgeSettings } from "../../../shared/settings-schema.js";

let statusPollTimer = null;

// state -> [badge, sentence, badge style]
const LOOM_STATUS_LABELS = {
  off: ["Off", "Off", ""],
  checking: ["Looking", "Looking for Loom", "pending"],
  missing: ["Not found", "Loom not found on this computer", ""],
  "not-running": ["Not running", "Loom isn't running", "pending"],
  connecting: ["Connecting", "Connecting to Loom", "pending"],
  connected: ["Connected", "Connected to Loom", "connected"]
};

export function describeLoomStatus(response) {
  if (response?.enabled === false) return LOOM_STATUS_LABELS.off;
  const state = response?.status?.state;
  const labels = LOOM_STATUS_LABELS[state] || LOOM_STATUS_LABELS.checking;
  const detail = String(response?.status?.detail || "").trim();
  return detail && (state === "not-running" || state === "connecting")
    ? [labels[0], `${labels[1]}: ${detail}`, labels[2]]
    : labels;
}

async function refreshLoomBridgeStatus() {
  const badge = document.getElementById("loom-bridge-status-badge");
  const line = document.getElementById("loom-bridge-status-text");
  if (!badge && !line) return;

  let labels;
  try {
    labels = describeLoomStatus(await chrome.runtime.sendMessage({ type: "loom-bridge/get-status" }));
  } catch {
    labels = ["Unavailable", "Status unavailable", "error"];
  }
  const [badgeText, sentence, style] = labels;
  if (badge) {
    badge.textContent = badgeText;
    badge.className = style ? `mcp-bridge-badge ${style}` : "mcp-bridge-badge";
  }
  if (line) line.textContent = sentence;
}

// Each poll wakes the MV3 service worker, so only poll while Settings is open.
export function syncLoomBridgeStatusPolling() {
  const settingsVisible = document.getElementById("settings-view")?.classList.contains("active") === true;
  const shouldPoll = settingsVisible && settings.loomBridge?.enabled === true;

  if (shouldPoll && !statusPollTimer) {
    statusPollTimer = setInterval(refreshLoomBridgeStatus, 4000);
  } else if (!shouldPoll && statusPollTimer) {
    clearInterval(statusPollTimer);
    statusPollTimer = null;
  }
}

function collectLoomBridgeFromUI() {
  const enabledInput = document.getElementById("loom-bridge-enabled");
  return normalizeLoomBridgeSettings({
    enabled: enabledInput ? enabledInput.checked : settings.loomBridge?.enabled
  });
}

function renderLoomBridgeSettings() {
  const enabledInput = document.getElementById("loom-bridge-enabled");
  const loom = normalizeLoomBridgeSettings(settings.loomBridge);
  if (enabledInput) enabledInput.checked = loom.enabled;
  refreshLoomBridgeStatus();
  syncLoomBridgeStatusPolling();
}

export function formatBridgeTrace(traces) {
  const rows = [];
  for (const [bridge, trace] of Object.entries(traces)) {
    for (const event of trace.events) rows.push({ bridge, ...event });
    for (const { generation, callId, tool, events } of trace.calls) {
      for (const event of events) rows.push({ bridge, generation, callId, tool, ...event });
    }
  }
  const lines = [`Worker ${traces.loom.workerId}`, "Elapsed ms since worker start"];
  for (const row of rows.sort((a, b) => a.at - b.at)) {
    const { at, bridge, generation, callId, tool, event, ...fields } = row;
    const extras = Object.entries(fields).map(([key, value]) => `${key}=${value}`);
    lines.push([`${at.toFixed(2)} ${bridge} #${generation}`, callId, tool, event, ...extras]
      .filter((value) => value != null).join(" "));
  }
  if (!rows.length) lines.push("No events recorded in this worker.");
  return lines.join("\n");
}

async function initBridgeTrace() {
  const toggle = document.getElementById("bridge-tracing");
  if (!toggle) return;
  const view = document.getElementById("bridge-trace");
  const output = document.getElementById("bridge-trace-output");
  const status = document.getElementById("bridge-trace-status");
  const help = status.textContent;
  function render(enabled) {
    toggle.checked = enabled;
    view.hidden = !enabled;
    if (!enabled) {
      view.open = false;
      output.textContent = "";
    }
  }
  async function refresh() {
    if (!view.open || !toggle.checked) return;
    try {
      const traces = await chrome.runtime.sendMessage({ type: "bridge/get-trace" });
      if (toggle.checked) output.textContent = formatBridgeTrace(traces);
    } catch {
      output.textContent = "Trace unavailable. Try refreshing.";
    }
  }
  view.addEventListener("toggle", refresh);
  document.getElementById("bridge-trace-refresh").addEventListener("click", refresh);
  toggle.addEventListener("change", async (event) => {
    event.stopPropagation();
    toggle.disabled = true;
    try {
      await chrome.storage.local.set({ bridgeTracing: toggle.checked });
      render(toggle.checked);
      status.textContent = help;
    } catch {
      render(!toggle.checked);
      status.textContent = "Could not save the diagnostic setting.";
    } finally {
      toggle.disabled = false;
    }
  });
  try {
    const stored = await chrome.storage.local.get(["bridgeTracing"]);
    render(stored.bridgeTracing === true);
    toggle.disabled = false;
  } catch {
    status.textContent = "Diagnostic setting unavailable.";
  }
}

function initLoomBridgeSettings() {
  initBridgeTrace();
  const enabledInput = document.getElementById("loom-bridge-enabled");
  enabledInput?.addEventListener("change", () => {
    settings.loomBridge = collectLoomBridgeFromUI();
    syncLoomBridgeStatusPolling();
    // The background reacts once autosave has written the switch.
    setTimeout(refreshLoomBridgeStatus, 600);
  });
}

export const loomBridgeSection = {
  key: "loomBridge",
  normalize: normalizeLoomBridgeSettings,
  render: renderLoomBridgeSettings,
  collect: collectLoomBridgeFromUI,
  init: initLoomBridgeSettings
};
