const statusEl = document.getElementById("status");
const startButton = document.getElementById("start");
const cancelButton = document.getElementById("cancel");
const retryButton = document.getElementById("retry");
const downloadButton = document.getElementById("download");
const logEl = document.getElementById("log");
const countEls = {
  listed: document.getElementById("listed"),
  fetched: document.getElementById("fetched"),
  images: document.getElementById("images"),
  errors: document.getElementById("errors")
};

startButton.addEventListener("click", () => send("START_EXPORT"));
cancelButton.addEventListener("click", () => send("CANCEL_EXPORT"));
retryButton.addEventListener("click", () => send("RETRY_FAILED"));
downloadButton.addEventListener("click", () => send("DOWNLOAD_EXPORT"));

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "STATE_CHANGED") {
    render(message.state);
  }
});

send("GET_STATE").then((response) => {
  if (response?.state) {
    render(response.state);
  }
});

async function send(type) {
  try {
    const response = await chrome.runtime.sendMessage({ type });
    if (response && response.ok === false) {
      statusEl.textContent = response.error ?? "Command failed.";
    }
    return response;
  } catch (error) {
    statusEl.textContent = error.message;
    return { ok: false, error: error.message };
  }
}

function render(state) {
  statusEl.textContent = state.message ?? state.status ?? "Ready.";

  for (const [key, el] of Object.entries(countEls)) {
    el.textContent = String(state.counts?.[key] ?? 0);
  }

  const isRunning = ["starting", "running", "canceling"].includes(state.status);
  startButton.disabled = isRunning;
  cancelButton.disabled = !isRunning;
  retryButton.disabled = isRunning || !state.canRetry;
  downloadButton.disabled = !state.canDownload;
  downloadButton.textContent = state.fileName ? "Download zip" : "Download zip";
  logEl.textContent = (state.log ?? []).join("\n");
}
