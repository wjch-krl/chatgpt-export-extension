(() => {
  if (globalThis.__chatgptExporterContentInstalled) {
    return;
  }
  globalThis.__chatgptExporterContentInstalled = true;

  const PAGE_TO_CONTENT = "CHATGPT_EXPORTER_PAGE";
  const CONTENT_TO_PAGE = "CHATGPT_EXPORTER_EXTENSION";
  const LARGE_EXPORT_WARNING_BYTES = 250 * 1024 * 1024;

  let builder = null;
  let exportBuilderModule = null;
  let zipBytes = null;
  let zipUrl = null;
  let fileName = null;
  let retryFailures = [];
  let state = {
    status: "idle",
    message: "Ready.",
    counts: emptyCounts(),
    log: [],
    canDownload: false,
    canRetry: false,
    fileName: null
  };

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    handleRuntimeMessage(message)
      .then(sendResponse)
      .catch((error) => {
        setState({
          status: "error",
          message: error.message,
          counts: countBuilder()
        });
        sendResponse({ ok: false, error: error.message });
      });
    return true;
  });

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.channel !== PAGE_TO_CONTENT) {
      return;
    }

    handlePageMessage(event.data).catch((error) => {
      addError({ phase: "content", message: error.message });
      setState({
        status: "error",
        message: error.message,
        counts: countBuilder()
      });
    });
  });

  async function handleRuntimeMessage(message) {
    switch (message?.type) {
      case "PING":
        return { ok: true };
      case "GET_EXPORT_STATE":
        return { ok: true, state };
      case "START_EXPORT":
        await startExport();
        return { ok: true };
      case "CANCEL_EXPORT":
        window.postMessage({ channel: CONTENT_TO_PAGE, type: "CANCEL" }, window.location.origin);
        setState({ status: "canceling", message: "Canceling export..." });
        return { ok: true };
      case "RETRY_FAILED":
        await retryFailedConversations();
        return { ok: true };
      case "DOWNLOAD_EXPORT":
        downloadZip();
        return { ok: true };
      default:
        return { ok: false, error: "Unknown content message type" };
    }
  }

  async function startExport() {
    await loadCore();
    revokeZipUrl();
    builder = new exportBuilderModule.ExportBuilder(new Date());
    zipBytes = null;
    fileName = null;
    retryFailures = [];
    setState({
      status: "running",
      message: "Preparing page extractor...",
      counts: emptyCounts(),
      log: ["Preparing page extractor..."],
      canDownload: false,
      canRetry: false,
      fileName: null
    });

    await injectPageExtractor();
    window.postMessage({ channel: CONTENT_TO_PAGE, type: "START" }, window.location.origin);
  }

  async function handlePageMessage(message) {
    if (!builder && !["LOG", "PROGRESS"].includes(message.type)) {
      await loadCore();
      builder = new exportBuilderModule.ExportBuilder(new Date());
    }

    switch (message.type) {
      case "LOG":
        appendLog(message.message);
        break;
      case "PROGRESS":
        setState({
          status: "running",
          message: message.message ?? state.message,
          counts: {
            ...state.counts,
            ...message.counts
          }
        });
        if (message.message) {
          appendLog(message.message);
        }
        break;
      case "CONVERSATION":
        builder.addConversation(message.conversation);
        setState({ counts: { ...state.counts, fetched: builder.getCounts().conversations } });
        break;
      case "IMAGE":
        builder.addImage({
          fileId: message.fileId,
          fileName: message.fileName,
          mimeType: message.mimeType,
          data: message.data
        });
        warnIfLarge();
        setState({ counts: { ...state.counts, images: builder.getCounts().images } });
        break;
      case "ERROR":
        addError(message.error);
        break;
      case "FATAL":
        addError(message.error);
        setState({
          status: "error",
          message: message.error?.message ?? "Export failed.",
          counts: countBuilder(),
          canDownload: false,
          canRetry: retryFailures.length > 0,
          fileName: null
        });
        break;
      case "DONE":
        await finishExport();
        break;
      case "CANCELED":
        resetAfterCancel();
        break;
      default:
        appendLog(`Ignored unknown page message: ${message.type}`);
    }
  }

  async function finishExport() {
    try {
      zipBytes = builder.buildZip();
      fileName = exportBuilderModule.exportFileName(new Date());
      const blob = new Blob([zipBytes], { type: "application/zip" });
      zipUrl = URL.createObjectURL(blob);
      setState({
        status: "completed",
        message: "Export ready.",
        counts: {
          ...state.counts,
          fetched: builder.getCounts().conversations,
          images: builder.getCounts().images,
          errors: builder.getCounts().errors
        },
        canDownload: true,
        canRetry: retryFailures.length > 0,
        fileName
      });
      appendLog(`Export ready: ${fileName}`);
    } catch (error) {
      addError({ phase: "zip", message: error.message });
      setState({
        status: "error",
        message: error.message,
        counts: countBuilder()
      });
    }
  }

  function downloadZip() {
    if (!zipUrl || !fileName) {
      throw new Error("No completed export is available for download.");
    }

    const anchor = document.createElement("a");
    anchor.href = zipUrl;
    anchor.download = fileName;
    anchor.style.display = "none";
    document.documentElement.append(anchor);
    anchor.click();
    anchor.remove();
    appendLog(`Download started: ${fileName}`);
  }

  async function retryFailedConversations() {
    if (!builder) {
      throw new Error("Run an export before retrying failed conversations.");
    }

    if (retryFailures.length === 0) {
      throw new Error("There are no failed conversations to retry.");
    }

    await injectPageExtractor();
    revokeZipUrl();
    zipBytes = null;
    fileName = null;
    builder.errors = builder.errors.filter((error) => error.phase !== "conversation");
    const failures = retryFailures;
    retryFailures = [];
    setState({
      status: "running",
      message: `Retrying ${failures.length} failed conversation(s)...`,
      counts: countBuilder(),
      canDownload: false,
      canRetry: false,
      fileName: null
    });
    appendLog(`Retrying ${failures.length} failed conversation(s)...`);
    window.postMessage({ channel: CONTENT_TO_PAGE, type: "RETRY_FAILED", failures }, window.location.origin);
  }

  async function loadCore() {
    if (!exportBuilderModule) {
      exportBuilderModule = await import(chrome.runtime.getURL("src/core/export-builder.js"));
    }
  }

  async function injectPageExtractor() {
    if (document.getElementById("chatgpt-exporter-page-script")) {
      return;
    }

    const script = document.createElement("script");
    script.id = "chatgpt-exporter-page-script";
    script.src = chrome.runtime.getURL("src/page-extractor.js");
    script.async = false;
    await new Promise((resolve, reject) => {
      script.addEventListener("load", resolve, { once: true });
      script.addEventListener("error", () => reject(new Error("Unable to inject page extractor.")), { once: true });
      (document.head || document.documentElement).append(script);
    });
  }

  function addError(error) {
    if (!builder) {
      return;
    }

    if (error?.phase === "conversation" && Array.isArray(error.failures)) {
      retryFailures = error.failures;
    }

    builder.addError(error);
    setState({
      counts: {
        ...state.counts,
        errors: builder.getCounts().errors
      },
      canRetry: retryFailures.length > 0
    });
    appendLog(`Error: ${error?.message ?? "Unknown error"}`);
  }

  function appendLog(line) {
    if (!line) {
      return;
    }

    setState({
      log: [...state.log, String(line)].slice(-200)
    });
  }

  function setState(nextState) {
    state = {
      ...state,
      ...nextState,
      counts: {
        ...emptyCounts(),
        ...state.counts,
        ...nextState.counts
      },
      log: nextState.log ?? state.log
    };

    chrome.runtime.sendMessage({ type: "EXPORT_STATE", state }).catch(() => {});
  }

  function countBuilder() {
    const counts = builder?.getCounts() ?? {};
    return {
      ...state.counts,
      fetched: counts.conversations ?? state.counts.fetched,
      images: counts.images ?? state.counts.images,
      errors: counts.errors ?? state.counts.errors
    };
  }

  function warnIfLarge() {
    if (!builder) {
      return;
    }

    const imageBytes = [...builder.images.values()].reduce((sum, data) => sum + data.byteLength, 0);
    if (imageBytes > LARGE_EXPORT_WARNING_BYTES && !state.warnedLargeExport) {
      setState({ warnedLargeExport: true });
      appendLog("Warning: downloaded images exceed 250 MB; keep this tab open until the zip is ready.");
    }
  }

  function resetAfterCancel() {
    builder = null;
    zipBytes = null;
    fileName = null;
    retryFailures = [];
    revokeZipUrl();
    setState({
      status: "idle",
      message: "Export canceled.",
      counts: emptyCounts(),
      canDownload: false,
      canRetry: false,
      fileName: null
    });
    appendLog("Export canceled.");
  }

  function revokeZipUrl() {
    if (zipUrl) {
      URL.revokeObjectURL(zipUrl);
      zipUrl = null;
    }
  }

  function emptyCounts() {
    return {
      listed: 0,
      fetched: 0,
      images: 0,
      errors: 0
    };
  }
})();
