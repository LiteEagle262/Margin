// Pass the bridge call explicitly. Concurrent calls can use the same Chrome
// API, and panel callers run without a bridge owner.
export async function chromeCall(call, api, submit) {
  call?.check();
  try {
    return await submit();
  } catch (err) {
    if (["tabs.update", "tabs.create", "windows.update", "debugger.DOM.setFileInputFiles", "debugger.Runtime.evaluate"].includes(api)) {
      throw new Error(`${err.message} Action outcome unknown. Check before retrying.`);
    }
    throw err;
  }
}

// Unlike attach, a command can be abandoned immediately on abort. Wait for
// attach itself so a late success still reaches the caller's finally block.
export async function debuggerCommand(call, tabId, method, params) {
  return chromeCall(call, `debugger.${method}`, () => new Promise((resolve, reject) => {
    const cancel = () => reject(call.signal.reason);
    call?.signal.addEventListener("abort", cancel, { once: true });
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      call?.signal.removeEventListener("abort", cancel);
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
  }));
}

export function attachDebugger(call, tabId) {
  if (!chrome.debugger?.attach) {
    return Promise.reject(new Error("Chrome debugger access is unavailable. Reload Margin after granting its required permissions."));
  }
  return chromeCall(call, "debugger.attach", () => new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      const err = chrome.runtime.lastError;
      if (err && !/already attached/i.test(err.message)) reject(new Error(err.message));
      else resolve();
    });
  }));
}

export function detachDebugger(tabId) {
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}
