const CHATGPT_URL_PATTERN = /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//;

let state = idleState();
let activeTabId = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "START_EXPORT":
      return startExport();
    case "CANCEL_EXPORT":
      return forwardToContent("CANCEL_EXPORT");
    case "DOWNLOAD_EXPORT":
      return forwardToContent("DOWNLOAD_EXPORT");
    case "GET_STATE":
      return { ok: true, state };
    case "EXPORT_STATE":
      updateState(message.state, sender.tab?.id);
      return { ok: true };
    default:
      return { ok: false, error: "Unknown message type" };
  }
}

async function startExport() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !CHATGPT_URL_PATTERN.test(tab.url ?? "")) {
    state = {
      ...idleState(),
      status: "error",
      message: "Open chatgpt.com or chat.openai.com in the active tab before starting."
    };
    broadcastState();
    return { ok: false, error: state.message };
  }

  activeTabId = tab.id;
  state = {
    status: "starting",
    message: "Starting export...",
    counts: emptyCounts(),
    log: ["Starting export..."],
    canDownload: false,
    fileName: null
  };
  broadcastState();

  await ensureContentScript(tab.id);
  const response = await chrome.tabs.sendMessage(tab.id, { type: "START_EXPORT" });
  return response ?? { ok: true };
}

async function forwardToContent(type) {
  if (!activeTabId) {
    return { ok: false, error: "No active export tab." };
  }

  return chrome.tabs.sendMessage(activeTabId, { type });
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "PING" });
  } catch (_error) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["src/content.js"]
    });
  }
}

function updateState(nextState, tabId) {
  if (tabId) {
    activeTabId = tabId;
  }

  state = {
    ...state,
    ...nextState,
    counts: {
      ...emptyCounts(),
      ...state.counts,
      ...nextState.counts
    },
    log: [...(nextState.log ?? state.log ?? [])].slice(-200)
  };
  broadcastState();
}

function broadcastState() {
  chrome.runtime.sendMessage({ type: "STATE_CHANGED", state }).catch(() => {});
}

function idleState() {
  return {
    status: "idle",
    message: "Ready.",
    counts: emptyCounts(),
    log: [],
    canDownload: false,
    fileName: null
  };
}

function emptyCounts() {
  return {
    listed: 0,
    fetched: 0,
    images: 0,
    errors: 0
  };
}

