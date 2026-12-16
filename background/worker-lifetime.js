// An extension API call refreshes the MV3 idle timer while work is pending.
const WORKER_KEEPALIVE_INTERVAL_MS = 20 * 1000;

export function startWorkerKeepalive() {
  return setInterval(() => {
    try {
      const result = chrome.runtime.getPlatformInfo();
      result?.catch?.(() => {});
    } catch {}
  }, WORKER_KEEPALIVE_INTERVAL_MS);
}

// Registration belongs to each socket. Only active work on either bridge
// needs this shared interval. Call objects are unique even if IDs overlap.
export function createBridgeLifetime() {
  const active = new Set();
  let timer = null;
  return {
    begin(call) {
      active.add(call);
      if (timer === null) timer = startWorkerKeepalive();
    },
    end(call) {
      if (!active.delete(call) || active.size) return;
      clearInterval(timer);
      timer = null;
    }
  };
}
