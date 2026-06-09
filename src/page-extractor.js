(() => {
  if (globalThis.__chatgptExporterPageInstalled) {
    return;
  }
  globalThis.__chatgptExporterPageInstalled = true;

  const PAGE_TO_CONTENT = "CHATGPT_EXPORTER_PAGE";
  const CONTENT_TO_PAGE = "CHATGPT_EXPORTER_EXTENSION";
  const LIST_LIMIT = 100;
  const DETAIL_CONCURRENCY = 3;
  const IMAGE_CONCURRENCY = 2;
  const MAX_RETRIES = 3;
  const FETCH_TIMEOUT_MS = 20000;
  const IMAGE_FETCH_TIMEOUT_MS = 30000;

  let canceled = false;
  let running = false;
  let accessTokenPromise = null;
  let workingDetailProbe = null;

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.channel !== CONTENT_TO_PAGE) {
      return;
    }

    if (event.data.type === "CANCEL") {
      canceled = true;
      return;
    }

    if (event.data.type === "START" && !running) {
      running = true;
      canceled = false;
      runExport()
        .catch((error) => {
          if (error?.message === "Export canceled.") {
            send("CANCELED", {});
            return;
          }
          send("FATAL", { error: { phase: "fatal", message: error.message } });
        })
        .finally(() => {
          running = false;
        });
    }

    if (event.data.type === "RETRY_FAILED" && !running) {
      running = true;
      canceled = false;
      runRetry(event.data.failures ?? [])
        .catch((error) => {
          if (error?.message === "Export canceled.") {
            send("CANCELED", {});
            return;
          }
          send("FATAL", { error: { phase: "fatal", message: error.message } });
        })
        .finally(() => {
          running = false;
        });
    }
  });

  async function runExport() {
    log("Listing available conversations...");
    const summaries = await listAllConversations();
    if (summaries.length === 0) {
      throw new Error(
        "No conversations found. Tried default and discovered account scopes; check the debug log and reload ChatGPT before retrying."
      );
    }
    progress("Conversation listing complete.", { listed: summaries.length });

    const detailQueue = summaries.filter((summary) => !isClearlyCustomGptConversation(summary));
    if (detailQueue.length !== summaries.length) {
      log(`Skipped ${summaries.length - detailQueue.length} custom GPT conversation(s).`);
    }

    const imageTasks = [];
    const detailFailures = [];
    let fetchedConversationCount = 0;
    let processedConversationCount = 0;
    await runPool(detailQueue, DETAIL_CONCURRENCY, async (summary) => {
      stopIfCanceled();
      const id = summary.id ?? summary.conversation_id;
      try {
        const detail = await fetchConversationDetail(id, summary.__accountId, summary.__accountIds);
        send("CONVERSATION", { conversation: detail ?? summary });
        fetchedConversationCount += 1;
        imageTasks.push(...collectImageTasks(detail ?? summary));
      } catch (error) {
        if (summary.mapping) {
          send("CONVERSATION", { conversation: summary });
          fetchedConversationCount += 1;
          imageTasks.push(...collectImageTasks(summary));
          detailFailures.push({
            id,
            title: summary.title ?? null,
            accountId: summary.__accountId ?? null,
            accountIds: summary.__accountIds ?? [],
            listSource: summary.__listSource ?? null,
            message: `Used listing fallback after detail fetch failed: ${error.message}`
          });
        } else {
          detailFailures.push({
            id,
            title: summary.title ?? null,
            accountId: summary.__accountId ?? null,
            accountIds: summary.__accountIds ?? [],
            listSource: summary.__listSource ?? null,
            message: error.message
          });
        }
      } finally {
        processedConversationCount += 1;
        progress(`Processed conversation ${processedConversationCount}/${detailQueue.length}; fetched ${fetchedConversationCount}.`, {
          fetched: fetchedConversationCount
        });
      }
    });

    if (detailQueue.length > 0 && fetchedConversationCount === 0) {
      throw new Error("Found conversation IDs, but every detail request failed. Check the debug log for endpoint or workspace-scope errors.");
    }

    if (detailFailures.length) {
      sendAggregatedError("conversation", detailFailures, `Could not fetch ${detailFailures.length} conversation detail record(s).`);
    }

    const uniqueImageTasks = dedupeImageTasks(imageTasks);
    progress(`Downloading ${uniqueImageTasks.length} uploaded image asset(s)...`, {});
    const imageFailures = [];
    await runPool(uniqueImageTasks, IMAGE_CONCURRENCY, async (task, index) => {
      stopIfCanceled();
      try {
        const image = await downloadImage(task);
        if (image) {
          send("IMAGE", image, image.data ? [image.data] : undefined);
        }
        progress(`Checked image ${index + 1}/${uniqueImageTasks.length}.`, { imagesChecked: index + 1 });
      } catch (error) {
        imageFailures.push({
          id: task.fileId ?? task.urls?.[0] ?? null,
          message: error.message
        });
      }
    });

    if (imageFailures.length) {
      sendAggregatedError("image", imageFailures, `Could not download ${imageFailures.length} uploaded image asset(s).`);
    }

    stopIfCanceled();
    send("DONE", {});
  }

  async function runRetry(failures) {
    if (!Array.isArray(failures) || failures.length === 0) {
      throw new Error("No failed conversations were provided for retry.");
    }

    progress(`Retrying ${failures.length} failed conversation(s)...`, {});
    const imageTasks = [];
    const retryFailures = [];
    let fetchedConversationCount = 0;
    let processedConversationCount = 0;

    await runPool(failures, DETAIL_CONCURRENCY, async (failure) => {
      stopIfCanceled();
      const id = failure.id ?? failure.conversation_id;
      try {
        const detail = await fetchConversationDetail(id, failure.accountId, failure.accountIds ?? []);
        send("CONVERSATION", { conversation: detail });
        fetchedConversationCount += 1;
        imageTasks.push(...collectImageTasks(detail));
      } catch (error) {
        retryFailures.push({
          ...failure,
          message: error.message
        });
      } finally {
        processedConversationCount += 1;
        progress(`Retried conversation ${processedConversationCount}/${failures.length}; recovered ${fetchedConversationCount}.`, {});
      }
    });

    if (retryFailures.length) {
      sendAggregatedError("conversation", retryFailures, `Could not fetch ${retryFailures.length} conversation detail record(s) after retry.`);
    }

    const uniqueImageTasks = dedupeImageTasks(imageTasks);
    progress(`Downloading ${uniqueImageTasks.length} uploaded image asset(s) from retry...`, {});
    const imageFailures = [];
    await runPool(uniqueImageTasks, IMAGE_CONCURRENCY, async (task) => {
      stopIfCanceled();
      try {
        const image = await downloadImage(task);
        if (image) {
          send("IMAGE", image, image.data ? [image.data] : undefined);
        }
      } catch (error) {
        imageFailures.push({
          id: task.fileId ?? task.urls?.[0] ?? null,
          message: error.message
        });
      }
    });

    if (imageFailures.length) {
      sendAggregatedError("image", imageFailures, `Could not download ${imageFailures.length} uploaded image asset(s) from retry.`);
    }

    send("DONE", {});
  }

  async function discoverAccountIds() {
    const ids = new Set();

    collectAccountIdsFromStorage(localStorage, ids);
    collectAccountIdsFromStorage(sessionStorage, ids);
    collectAccountIdsFromDocument(ids);
    await discoverAccessToken();

    for (const endpoint of [
      "/backend-api/accounts/check",
      "/backend-api/accounts/check/v4-2025-04-10",
      "/backend-api/accounts/check/v4-2024-10-01"
    ]) {
      try {
        const data = await fetchJson(endpoint);
        collectAccountIdsDeep(data, ids);
      } catch (error) {
        log(`Account discovery endpoint failed (${endpoint}): ${error.message}`);
      }
    }

    return [...ids].filter(isLikelyAccountId);
  }

  async function listAllConversations() {
    const accountIds = await discoverAccountIds();
    if (accountIds.length) {
      log(`Discovered ${accountIds.length} account scope candidate(s).`);
      accountIds.forEach((accountId, index) => log(`Scope candidate ${index + 1}: ${redactId(accountId)}`));
    } else {
      log("No account scope candidates discovered; trying default scope only.");
    }

    const listingContexts = createListingContexts(accountIds);
    const primarySources = [
      { name: "main", params: "" },
      { name: "archived:is_archived=true", params: "&is_archived=true" }
    ];
    const byId = new Map();
    let firstError = null;

    for (const context of listingContexts) {
      const before = byId.size;
      await listFromContext(context, primarySources, byId, (error) => {
        firstError ??= error;
      });
      if (byId.size > before) {
        log(`Listing context ${context.name} added ${byId.size - before} unique conversation(s).`);
      }
    }

    if (byId.size === 0) {
      log("Primary listing sources returned no items; trying narrow active fallback.");
      const fallbackSources = [{ name: "active:is_archived=false", params: "&is_archived=false" }];
      for (const context of listingContexts) {
        await listFromContext(context, fallbackSources, byId, (error) => {
          firstError ??= error;
        });
      }
    }

    if (byId.size === 0) {
      const sidebarItems = collectSidebarConversationSummaries().map((item) => ({
        ...item,
        __accountId: accountIds[0] ?? null,
        __accountIds: accountIds
      }));
      for (const item of sidebarItems) {
        const id = item.id ?? item.conversation_id;
        if (id) {
          byId.set(id, item);
        }
      }
      if (sidebarItems.length) {
        log(`Fallback sidebar scan found ${sidebarItems.length} visible conversation link(s).`);
      }
    }

    if (byId.size === 0 && firstError) {
      log(`First listing error was: ${firstError.message}`);
    }

    return [...byId.values()];
  }

  async function listFromContext(context, sources, byId, onError) {
    for (const source of sources) {
      let offset = 0;
      let sourceCount = 0;
      for (;;) {
        stopIfCanceled();
        const url = conversationListUrl(context, offset, source.params);
        let page;
        try {
          page = await fetchJson(url, context);
        } catch (error) {
          onError(error);
          log(`Listing source failed (${context.name}/${source.name}): ${error.message}`);
          break;
        }

        const items = extractListItems(page).map((item) => ({
          ...item,
          __accountId: context.accountId,
          __listSource: `${context.name}/${source.name}`
        }));
        for (const item of items) {
          const id = item.id ?? item.conversation_id;
          if (id) {
            byId.set(id, item);
          }
        }

        sourceCount += items.length;
        progress(`Listed ${byId.size} unique conversation(s).`, { listed: byId.size });
        if (!hasNextPage(page, items, offset)) {
          break;
        }
        offset += items.length || LIST_LIMIT;
      }
      log(`Listing source ${context.name}/${source.name}: ${sourceCount} item(s).`);
    }
  }

  async function fetchConversationDetail(id, accountId = null, fallbackAccountIds = []) {
    if (!id) {
      throw new Error("Conversation has no id.");
    }

    const accountIds = uniqueValues([
      accountId,
      ...fallbackAccountIds,
      null
    ]);
    const contexts = createRequestContexts(accountIds.filter(Boolean));
    if (!accountIds.some((candidate) => candidate == null)) {
      contexts.unshift({ name: "default", accountId: null, headerName: null, queryName: null });
    }
    const urls = conversationDetailUrls(id, accountIds.filter(Boolean));
    let lastError = null;
    let attemptCount = 0;

    if (workingDetailProbe) {
      try {
        const detail = await fetchJson(workingDetailProbe.urlFor(id), workingDetailProbe.context);
        return detail?.mapping ? detail : detail?.conversation ?? detail;
      } catch (error) {
        lastError = error;
        workingDetailProbe = null;
      }
    }

    for (const context of contexts) {
      for (const url of urls) {
        attemptCount += 1;
        try {
          const detail = await fetchJson(url, context);
          log(`Conversation detail worked via ${context.name}/${describeDetailUrl(url)}.`);
          workingDetailProbe = {
            context,
            urlFor: detailUrlTemplate(url)
          };
          return detail?.mapping ? detail : detail?.conversation ?? detail;
        } catch (error) {
          lastError = error;
        }
      }
    }

    throw new Error(`${lastError?.message ?? `Unable to fetch conversation ${id}`} after ${attemptCount} detail attempt(s)`);
  }

  function createRequestContexts(accountIds) {
    const contexts = [{ name: "default", accountId: null, headerName: null, queryName: null }];
    const headerNames = [
      "chatgpt-account-id",
      "x-chatgpt-account-id",
      "openai-account-id",
      "x-openai-account-id"
    ];
    const queryNames = [
      "account_id",
      "current_account_id"
    ];

    accountIds.forEach((accountId, accountIndex) => {
      headerNames.forEach((headerName) => {
        contexts.push({
          name: `account:${accountIndex + 1}/header:${headerName}`,
          accountId,
          headerName,
          queryName: null
        });
      });
      queryNames.forEach((queryName) => {
        contexts.push({
          name: `account:${accountIndex + 1}/query:${queryName}`,
          accountId,
          headerName: null,
          queryName
        });
      });
      contexts.push({
        name: `account:${accountIndex + 1}/path`,
        accountId,
        headerName: null,
        queryName: null,
        pathScoped: true
      });
    });

    return contexts;
  }

  function createListingContexts(accountIds) {
    const contexts = [{ name: "default", accountId: null, headerName: null, queryName: null }];

    accountIds.forEach((accountId, accountIndex) => {
      contexts.push({
        name: `account:${accountIndex + 1}/header:chatgpt-account-id`,
        accountId,
        headerName: "chatgpt-account-id",
        queryName: null
      });
      contexts.push({
        name: `account:${accountIndex + 1}/query:account_id`,
        accountId,
        headerName: null,
        queryName: "account_id"
      });
      contexts.push({
        name: `account:${accountIndex + 1}/path`,
        accountId,
        headerName: null,
        queryName: null,
        pathScoped: true
      });
    });

    return contexts;
  }

  function conversationListUrl(context, offset, sourceParams) {
    if (context.accountId && context.pathScoped) {
      return `/backend-api/accounts/${encodeURIComponent(context.accountId)}/conversations?offset=${offset}&limit=${LIST_LIMIT}&order=updated${sourceParams}`;
    }

    return `/backend-api/conversations?offset=${offset}&limit=${LIST_LIMIT}&order=updated${sourceParams}`;
  }

  function conversationDetailUrls(id, accountIds) {
    const encodedId = encodeURIComponent(id);
    const urls = [
      `/backend-api/conversation/${encodedId}`,
      `/backend-api/conversations/${encodedId}`
    ];

    for (const accountId of accountIds) {
      const encodedAccountId = encodeURIComponent(accountId);
      urls.push(
        `/backend-api/accounts/${encodedAccountId}/conversation/${encodedId}`,
        `/backend-api/accounts/${encodedAccountId}/conversations/${encodedId}`
      );
    }

    return uniqueValues(urls);
  }

  function describeDetailUrl(url) {
    if (url.includes("/backend-api/accounts/")) {
      return url.includes("/conversations/") ? "accounts/conversations/:id" : "accounts/conversation/:id";
    }
    return url.includes("/conversations/") ? "conversations/:id" : "conversation/:id";
  }

  function detailUrlTemplate(url) {
    const accountMatch = url.match(/^(\/backend-api\/accounts\/[^/]+\/conversations?\/)([^/?]+)$/);
    if (accountMatch) {
      const prefix = accountMatch[1];
      return (id) => `${prefix}${encodeURIComponent(id)}`;
    }

    const rootMatch = url.match(/^(\/backend-api\/conversations?\/)([^/?]+)$/);
    if (rootMatch) {
      const prefix = rootMatch[1];
      return (id) => `${prefix}${encodeURIComponent(id)}`;
    }

    return (id) => `/backend-api/conversation/${encodeURIComponent(id)}`;
  }

  function collectSidebarConversationSummaries() {
    const summaries = [];
    const seen = new Set();

    for (const anchor of document.querySelectorAll("a[href]")) {
      const url = new URL(anchor.href, window.location.href);
      const id = conversationIdFromPath(url.pathname);
      if (!id || seen.has(id)) {
        continue;
      }

      seen.add(id);
      summaries.push({
        id,
        conversation_id: id,
        title: anchor.textContent?.trim() || "New chat"
      });
    }

    return summaries;
  }

  function conversationIdFromPath(pathname) {
    const patterns = [
      /\/c\/([a-f0-9-]{20,}|[A-Za-z0-9_-]{20,})/i,
      /\/g\/[^/]+\/c\/([a-f0-9-]{20,}|[A-Za-z0-9_-]{20,})/i
    ];

    for (const pattern of patterns) {
      const match = pathname.match(pattern);
      if (match) {
        return match[1];
      }
    }

    return null;
  }

  function collectAccountIdsFromStorage(storage, ids) {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      collectAccountIdsFromText(key, ids);
      collectAccountIdsFromText(storage.getItem(key), ids);
    }
  }

  function collectAccountIdsFromDocument(ids) {
    for (const script of document.querySelectorAll("script")) {
      const text = script.textContent;
      if (text && /account|workspace|org/i.test(text)) {
        collectAccountIdsFromText(text.slice(0, 250000), ids);
      }
    }
  }

  function collectAccountIdsDeep(value, ids, depth = 0) {
    if (depth > 8 || value == null) {
      return;
    }

    if (typeof value === "string") {
      collectAccountIdsFromText(value, ids);
      return;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        collectAccountIdsDeep(item, ids, depth + 1);
      }
      return;
    }

    if (typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        collectAccountIdsFromText(key, ids);
        collectAccountIdsDeep(nested, ids, depth + 1);
      }
    }
  }

  function collectAccountIdsFromText(text, ids) {
    if (!text) {
      return;
    }

    const matches = String(text).match(/\b(?:account|org|workspace|team)-[A-Za-z0-9_-]{8,}\b/g) ?? [];
    for (const match of matches) {
      ids.add(match);
    }
  }

  function isLikelyAccountId(id) {
    return /^(org|workspace|team)-[A-Za-z0-9_-]{8,}$/.test(id) ||
      (/^account-[A-Za-z0-9_-]{16,}$/.test(id) && /\d/.test(id));
  }

  function uniqueValues(values) {
    const seen = new Set();
    const unique = [];
    for (const value of values) {
      const key = value ?? "";
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(value);
      }
    }
    return unique;
  }

  async function fetchJson(url, context = {}) {
    const scopedUrl = withContextQuery(url, context);
    const accessToken = await discoverAccessToken();
    const response = await retryFetch(scopedUrl, {
      credentials: "include",
      headers: requestHeaders(context, accessToken)
    });

    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText} for ${redactUrl(scopedUrl)}`);
    }

    return response.json();
  }

  async function discoverAccessToken() {
    if (!accessTokenPromise) {
      accessTokenPromise = (async () => {
        try {
          const response = await retryFetch("/api/auth/session", {
            credentials: "include",
            headers: {
              accept: "application/json"
            }
          });
          if (!response.ok) {
            log(`Auth session probe failed: ${response.status} ${response.statusText}`);
            return null;
          }

          const session = await response.json();
          const token = session?.accessToken ?? session?.access_token ?? null;
          if (token) {
            log("Discovered ChatGPT API access token from session.");
          } else {
            log("Auth session probe did not return an access token.");
          }
          return token;
        } catch (error) {
          log(`Auth session probe failed: ${error.message}`);
          return null;
        }
      })();
    }

    return accessTokenPromise;
  }

  function requestHeaders(context = {}, accessToken = null) {
    const headers = {
      accept: "application/json"
    };

    if (accessToken) {
      headers.authorization = `Bearer ${accessToken}`;
    }

    if (context.accountId && context.headerName) {
      headers[context.headerName] = context.accountId;
    }

    return headers;
  }

  function withContextQuery(url, context = {}) {
    if (!context.accountId || !context.queryName) {
      return url;
    }

    const separator = url.includes("?") ? "&" : "?";
    return `${url}${separator}${encodeURIComponent(context.queryName)}=${encodeURIComponent(context.accountId)}`;
  }

  function redactId(id) {
    if (!id || id.length <= 12) {
      return String(id);
    }
    return `${id.slice(0, 8)}...${id.slice(-4)}`;
  }

  function redactUrl(url) {
    return String(url).replace(/\b(?:account|org|workspace|team)-[A-Za-z0-9_-]{8,}\b/g, (match) => redactId(match));
  }

  async function retryFetch(url, init, timeoutMs = FETCH_TIMEOUT_MS) {
    let lastError = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        const response = await fetchWithTimeout(url, init, timeoutMs);
        if (![429, 500, 502, 503, 504].includes(response.status) || attempt === MAX_RETRIES) {
          return response;
        }
        lastError = new Error(`${response.status} ${response.statusText}`);
      } catch (error) {
        lastError = error;
        if (attempt === MAX_RETRIES) {
          throw error;
        }
      }

      await delay(500 * 2 ** attempt);
    }

    throw lastError ?? new Error(`Unable to fetch ${url}`);
  }

  async function fetchWithTimeout(url, init, timeoutMs) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal
      });
      return response;
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(`Timed out after ${timeoutMs} ms for ${redactUrl(url)}`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  function extractListItems(page) {
    if (Array.isArray(page)) {
      return page;
    }

    for (const key of ["items", "conversations", "data"]) {
      if (Array.isArray(page?.[key])) {
        return page[key];
      }
    }

    return [];
  }

  function hasNextPage(page, items, offset) {
    if (typeof page?.has_more === "boolean") {
      return page.has_more;
    }

    if (typeof page?.has_next_page === "boolean") {
      return page.has_next_page;
    }

    if (typeof page?.total === "number") {
      return offset + items.length < page.total;
    }

    return items.length >= LIST_LIMIT;
  }

  function collectImageTasks(conversation) {
    const tasks = [];
    const mapping = conversation?.mapping && typeof conversation.mapping === "object" ? conversation.mapping : {};

    for (const node of Object.values(mapping)) {
      const message = node?.message;
      const attachments = message?.metadata?.attachments;
      if (Array.isArray(attachments)) {
        for (const attachment of attachments) {
          if (String(attachment?.mime_type ?? "").startsWith("image/")) {
            tasks.push({
              fileId: attachment.id,
              fileName: attachment.name,
              mimeType: attachment.mime_type,
              size: attachment.size,
              urls: attachmentUrls(attachment)
            });
          }
        }
      }
    }

    return tasks;
  }

  function attachmentUrls(attachment) {
    const urls = [];
    for (const key of ["url", "download_url", "content_url"]) {
      if (typeof attachment?.[key] === "string") {
        urls.push(attachment[key]);
      }
    }
    if (attachment?.id) {
      urls.push(`/backend-api/files/${encodeURIComponent(attachment.id)}/download`);
      urls.push(`/backend-api/files/${encodeURIComponent(attachment.id)}/content`);
    }
    return urls;
  }

  function dedupeImageTasks(tasks) {
    const byKey = new Map();
    for (const task of tasks) {
      const key = task.fileId ?? task.urls?.[0];
      if (key && !byKey.has(key)) {
        byKey.set(key, task);
      }
    }
    return [...byKey.values()];
  }

  async function downloadImage(task) {
    const urls = task.urls?.length ? task.urls : [];
    let lastError = null;

    for (const url of urls) {
      try {
        const response = await retryFetch(url, { credentials: "include" }, IMAGE_FETCH_TIMEOUT_MS);
        if (!response.ok) {
          throw new Error(`${response.status} ${response.statusText}`);
        }

        let blob = await response.blob();
        if (blob.type === "application/json") {
          const data = JSON.parse(await blob.text());
          const nextUrl = data.download_url ?? data.url ?? data.content_url;
          if (!nextUrl) {
            throw new Error("Download endpoint returned JSON without a URL.");
          }
          const redirected = await retryFetch(nextUrl, { credentials: "include" }, IMAGE_FETCH_TIMEOUT_MS);
          if (!redirected.ok) {
            throw new Error(`${redirected.status} ${redirected.statusText}`);
          }
          blob = await redirected.blob();
        }

        const mimeType = blob.type || task.mimeType || "";
        if (!mimeType.startsWith("image/") && !String(task.mimeType ?? "").startsWith("image/")) {
          return null;
        }

        const data = await blob.arrayBuffer();
        return {
          fileId: task.fileId,
          fileName: task.fileName,
          mimeType: mimeType || task.mimeType,
          data
        };
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError ?? new Error("No image URL candidates were available.");
  }

  async function runPool(items, concurrency, worker) {
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const current = index;
        index += 1;
        if (current >= items.length) {
          return;
        }
        await worker(items[current], current);
      }
    });

    await Promise.all(workers);
  }

  function isClearlyCustomGptConversation(conversation) {
    return Boolean(
      conversation?.gizmo_id ||
      conversation?.gizmo?.id ||
      conversation?.gpt_id ||
      conversation?.custom_gpt_id ||
      conversation?.metadata?.gizmo_id
    );
  }

  function progress(message, counts) {
    send("PROGRESS", { message, counts });
  }

  function log(message) {
    send("LOG", { message });
  }

  function sendError(error) {
    if (error?.message === "Export canceled.") {
      send("CANCELED", {});
      return;
    }
    send("ERROR", { error });
  }

  function sendAggregatedError(phase, failures, message) {
    const sample = failures.slice(0, 12);
    const summary = `${message} First ${sample.length}: ${sample
      .map((failure) => `${failure.id ?? "unknown"}${failure.title ? ` (${failure.title})` : ""}`)
      .join(", ")}`;
    log(summary);
    sendError({
      phase,
      count: failures.length,
      failures,
      message
    });
  }

  function send(type, payload, transfer) {
    window.postMessage({ channel: PAGE_TO_CONTENT, type, ...payload }, window.location.origin, transfer);
  }

  function stopIfCanceled() {
    if (canceled) {
      throw new Error("Export canceled.");
    }
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

})();
