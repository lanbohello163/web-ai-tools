/**
 * Agent HUD for Gemini — Manifest V3 Service Worker
 *
 * Bridges Google Gemini Web tabs (https://gemini.google.com/*) with Agent HUD:
 * 1. Primary (zero-config): built-in unified host `app.agenthud.bridge`
 *    (sends `hello` immediately for auto-discovery in Agent HUD Settings).
 * 2. Fallback (standalone): legacy Node.js host `app.agenthud.gemini`.
 *
 * MV3 rules followed:
 * - No persistent state in module globals (all state persisted in chrome.storage.session).
 * - All chrome.* API calls use async/await exclusively.
 * - Uses chrome.alarms for periodic reconnects instead of setInterval.
 * - Returns true from chrome.runtime.onMessage for async responses.
 */

const UNIFIED_NATIVE_HOST = "gemini-web-tool";
const FALLBACK_NATIVE_HOST = "gemini-web-tool";
const BRIDGE_WS_URL = "ws://127.0.0.1:17900/ws?token=gemini-web-tool-v1";
const AGENT_ID = "custom-gemini";
const AGENT_NAME = "Gemini";
const PROTOCOL_VERSION = 1;
const RECONNECT_ALARM = "agenthud-gemini-reconnect";
const GEMINI_URL_PATTERNS = ["https://gemini.google.com/*"];

// Non-serializable live runtime handles (cannot be stored in chrome.storage).
let nativePort = null;
let wsSocket = null;
let connectPromise = null;
let bridgeFeatures = new Set();

const DEFAULT_SESSION_STATE = {
  nativeConnected: false,
  nativeHost: null,
  bridgeConnected: false,
  enabled: null,
  receivedAck: false,
  socketPath: null,
  lastError: null,
  lastConnectedAt: null,
  lastPong: null,
  lastQuota: null,
  hudResults: {},
  tabs: {},
};

function detectBrowserName() {
  const ua = globalThis.navigator?.userAgent || "";
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("OPR/")) return "Opera";
  if (ua.includes("Chromium/")) return "Chromium";
  return "Chrome";
}

async function loadIconDataUrl() {
  try {
    const cached = await chrome.storage.session.get("iconDataUrl");
    if (typeof cached.iconDataUrl === "string" && cached.iconDataUrl.startsWith("data:image/png;base64,")) {
      return cached.iconDataUrl;
    }
    const res = await fetch(chrome.runtime.getURL("icons/icon-48.png"));
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const dataUrl = `data:image/png;base64,${btoa(binary)}`;
    if (dataUrl.length <= 32768) {
      await chrome.storage.session.set({ iconDataUrl: dataUrl });
      return dataUrl;
    }
  } catch (err) {
    console.warn("[agent-hud-gemini] loadIconDataUrl failed:", err);
  }
  return null;
}

async function buildHelloMessage() {
  const icon = await loadIconDataUrl();
  return {
    type: "hello",
    agent_id: AGENT_ID,
    name: AGENT_NAME,
    ...(icon ? { icon } : {}),
    version: PROTOCOL_VERSION,
    browser: detectBrowserName(),
    extension_id: chrome.runtime.id,
    extension_version: chrome.runtime.getManifest().version,
    capabilities: {
      send: true,
      start: true,
      interrupt: true,
      focus: true,
      quota: true,
      hud_call: true,
      files: true,
      downloads: true,
      auto_tabs: true,
    },
  };
}

async function readState() {
  const stored = await chrome.storage.session.get(Object.keys(DEFAULT_SESSION_STATE));
  return {
    ...DEFAULT_SESSION_STATE,
    ...stored,
    tabs: stored.tabs && typeof stored.tabs === "object" ? stored.tabs : {},
  };
}

async function patchState(patch) {
  await chrome.storage.session.set(patch);
}

const RECENT_SESSION_LINKS_KEY = "recentSessionLinks";
const MAX_RECENT_SESSION_LINKS = 60;

function isPersistableSessionId(sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return false;
  if (sid === "default" || sid === "new" || sid === "chatgpt-home" || sid === "dots-home") return false;
  if (sid.startsWith("muse-home-") || sid.startsWith("tab-")) return false;
  return true;
}

// Keep a small persistent session_id -> URL map so a session whose tab was
// closed (or after Chrome restarted) can be reopened automatically.
async function rememberSessionLink(sessionId, url, title = "") {
  try {
    if (!isPersistableSessionId(sessionId)) return;
    if (!/^https?:\/\//i.test(String(url || ""))) return;
    const stored = await chrome.storage.local.get(RECENT_SESSION_LINKS_KEY);
    const links = { ...(stored?.[RECENT_SESSION_LINKS_KEY] || {}) };
    links[String(sessionId)] = { url: String(url), title: String(title || ""), updatedAt: Date.now() };
    const kept = Object.entries(links)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, MAX_RECENT_SESSION_LINKS);
    await chrome.storage.local.set({ [RECENT_SESSION_LINKS_KEY]: Object.fromEntries(kept) });
  } catch (err) {
    console.warn("[agent-hud-gemini] rememberSessionLink failed:", err);
  }
}

async function lookupSessionLink(sessionId) {
  try {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const stored = await chrome.storage.local.get(RECENT_SESSION_LINKS_KEY);
    const entry = stored?.[RECENT_SESSION_LINKS_KEY]?.[sid];
    return entry && /^https?:\/\//i.test(String(entry.url || "")) ? String(entry.url) : null;
  } catch {
    return null;
  }
}

async function updateBadge() {
  try {
    const state = await readState();
    const tabEntries = Object.values(state.tabs);
    const streaming = tabEntries.some((t) => t.streaming);
    if (!state.nativeConnected) {
      await chrome.action.setBadgeText({ text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ color: "#6B7280" });
    } else if (state.bridgeConnected && state.enabled === false) {
      await chrome.action.setBadgeText({ text: "NEW" });
      await chrome.action.setBadgeBackgroundColor({ color: "#F59E0B" });
    } else if (streaming) {
      await chrome.action.setBadgeText({ text: "RUN" });
      await chrome.action.setBadgeBackgroundColor({ color: "#2563EB" });
    } else if (state.bridgeConnected) {
      const count = tabEntries.filter((t) => t.pageType === "chat").length;
      await chrome.action.setBadgeText({ text: count > 0 ? String(count) : "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10B981" });
    } else {
      await chrome.action.setBadgeText({ text: "HOOK" });
      await chrome.action.setBadgeBackgroundColor({ color: "#F59E0B" });
    }
  } catch (err) {
    console.warn("[agent-hud-gemini] updateBadge failed:", err);
  }
}

async function scheduleReconnectAlarm(delayInMinutes = 0.5) {
  try {
    await chrome.alarms.create(RECONNECT_ALARM, {
      delayInMinutes,
      periodInMinutes: 1,
    });
  } catch (err) {
    console.warn("[agent-hud-gemini] alarm schedule failed:", err);
  }
}

function sendToNative(message) {
  if (!nativePort) {
    return false;
  }
  try {
    nativePort.postMessage(message);
    return true;
  } catch (err) {
    console.warn("[gemini-web-tool] postMessage failed:", err);
    nativePort = null;
    wsSocket = null;
    void patchState({
      nativeConnected: false,
      bridgeConnected: false,
      lastError: err?.message || String(err),
    });
    void updateBadge();
    void scheduleReconnectAlarm(0.25);
    return false;
  }
}

async function ensureNativeConnected(forceReconnect = false, hostName = UNIFIED_NATIVE_HOST) {
  if (wsSocket && wsSocket.readyState === WebSocket.OPEN && !forceReconnect) {
    return true;
  }
  if (connectPromise) {
    return await connectPromise;
  }
  if (wsSocket && forceReconnect) {
    try {
      wsSocket.close();
    } catch {
      // ignore disconnect errors
    }
    wsSocket = null;
    nativePort = null;
  }

  connectPromise = new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    try {
      ws = new WebSocket(BRIDGE_WS_URL);
    } catch (err) {
      void patchState({
        nativeConnected: false,
        bridgeConnected: false,
        nativeHost: null,
        lastError: err?.message || String(err),
      });
      void updateBadge();
      void scheduleReconnectAlarm(0.5);
      finish(false);
      return;
    }

    wsSocket = ws;
    nativePort = {
      postMessage(message) {
        if (ws.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not open");
        ws.send(JSON.stringify(message));
      },
      disconnect() {
        try { ws.close(); } catch { /* ignore */ }
      },
    };

    timer = setTimeout(() => {
      if (wsSocket === ws && ws.readyState !== WebSocket.OPEN) {
        void patchState({
          nativeConnected: false,
          bridgeConnected: false,
          lastError: "Timed out connecting to Gemini Web Tool bridge (127.0.0.1:17900)",
        });
        void updateBadge();
        finish(false);
      }
    }, 5000);

    ws.addEventListener("open", () => {
      if (wsSocket !== ws) return;
      void (async () => {
        await patchState({
          nativeConnected: true,
          nativeHost: hostName,
          receivedAck: false,
          lastError: null,
          lastConnectedAt: Date.now(),
        });
        await updateBadge();
        try {
          ws.send(JSON.stringify(await buildHelloMessage()));
        } catch (err) {
          console.warn("[gemini-web-tool] hello send failed:", err);
        }
        finish(true);
      })();
    });

    ws.addEventListener("message", (ev) => {
      let message;
      try {
        message = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      void handleNativeMessage(message, hostName);
    });

    ws.addEventListener("error", () => {
      if (wsSocket !== ws) return;
      void patchState({
        nativeConnected: false,
        bridgeConnected: false,
        lastError: "Cannot reach Gemini Web Tool bridge at 127.0.0.1:17900",
      });
      void updateBadge();
    });

    ws.addEventListener("close", () => {
      if (wsSocket !== ws) return;
      wsSocket = null;
      nativePort = null;
      bridgeFeatures = new Set();
      void (async () => {
        await patchState({
          nativeConnected: false,
          bridgeConnected: false,
          nativeHost: null,
          receivedAck: false,
          lastError: "Gemini Web Tool bridge disconnected",
        });
        await updateBadge();
        await scheduleReconnectAlarm(0.25);
        setTimeout(() => { void ensureNativeConnected(false); }, 3000);
      })();
      finish(false);
    });
  }).finally(() => {
    connectPromise = null;
  });

  return await connectPromise;
}

async function handleNativeMessage(message, hostName) {
  if (!message || typeof message !== "object") return;

  if (message.type === "hello_ack") {
    const ok = Boolean(message.ok);
    const enabled = typeof message.enabled === "boolean" ? message.enabled : ok;
    bridgeFeatures = new Set(Array.isArray(message.features) ? message.features.map(String) : []);
    await patchState({
      nativeConnected: true,
      nativeHost: hostName,
      receivedAck: true,
      bridgeConnected: ok,
      enabled,
      socketPath: message.socket_path || "local WebSocket (127.0.0.1:17900)",
      lastError: ok ? null : message.error || "Handshake rejected by Agent HUD",
      lastPong: {
        id: "hello_ack",
        ts: Date.now(),
        bridgeConnected: ok,
        enabled,
        hostName,
      },
    });
    await updateBadge();
    return;
  }

  if (message.type === "pong" || message.type === "bridge_status") {
    await patchState({
      nativeConnected: true,
      nativeHost: hostName,
      receivedAck: true,
      bridgeConnected: Boolean(message.bridge_connected),
      enabled: true,
      socketPath: message.socket_path || null,
      lastError: message.error || null,
      lastPong: {
        id: message.id || null,
        ts: Date.now(),
        bridgeConnected: Boolean(message.bridge_connected),
        enabled: true,
        socketPath: message.socket_path || null,
        hostName,
      },
    });
    await updateBadge();
    return;
  }

  if (message.type === "hud_result" && message.id) {
    const state = await readState();
    const nextResults = { ...(state.hudResults || {}) };
    nextResults[message.id] = {
      ok: Boolean(message.ok),
      ...(message.result !== undefined ? { result: message.result } : {}),
      ...(message.error ? { error: message.error } : {}),
      ts: Date.now(),
    };
    // Keep storage bounded to recent 20 RPC results
    const keys = Object.keys(nextResults);
    if (keys.length > 20) {
      keys
        .sort((a, b) => (nextResults[a]?.ts || 0) - (nextResults[b]?.ts || 0))
        .slice(0, keys.length - 20)
        .forEach((k) => {
          delete nextResults[k];
        });
    }
    await patchState({ hudResults: nextResults });
    return;
  }

  if (message.type === "command") {
    await handleDownstreamCommand(message);
  }
}

async function sendTabMessageSafe(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    const msg = err?.message || String(err);
    if (/Receiving end does not exist|Could not establish connection/i.test(msg)) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content/gemini-adapter.js"],
        });
        await delay(150);
        return await chrome.tabs.sendMessage(tabId, payload);
      } catch (injectErr) {
        return { ok: false, error: injectErr?.message || String(injectErr) };
      }
    }
    return { ok: false, error: msg };
  }
}

async function findGeminiTabs() {
  const tabs = await chrome.tabs.query({ url: GEMINI_URL_PATTERNS });
  return tabs.filter((t) => typeof t.id === "number");
}

async function resolveTargetTab(sessionId, preferStreaming = false) {
  const state = await readState();
  const openTabs = await findGeminiTabs();
  const openById = new Map(openTabs.map((t) => [t.id, t]));

  // Prune stale tab records from session storage
  const cleanedTabs = {};
  for (const [idStr, info] of Object.entries(state.tabs)) {
    const id = Number(idStr);
    if (openById.has(id)) {
      cleanedTabs[idStr] = info;
    }
  }
  if (Object.keys(cleanedTabs).length !== Object.keys(state.tabs).length) {
    await patchState({ tabs: cleanedTabs });
  }

  const entries = Object.values(cleanedTabs);

  // 1. Exact session_id match
  if (sessionId) {
    const match = entries.find((t) => t.sessionId === sessionId);
    if (match && openById.has(match.tabId)) {
      return { tab: openById.get(match.tabId), info: match };
    }
    for (const tab of openTabs) {
      if (tab.url && tab.url.includes(`/app/${sessionId}`)) {
        return { tab, info: cleanedTabs[String(tab.id)] || null };
      }
    }
  }

  // 2. Prefer streaming tab (useful for interrupt without explicit session_id)
  if (preferStreaming) {
    const streamingEntry = entries.find((t) => t.streaming && openById.has(t.tabId));
    if (streamingEntry) {
      return { tab: openById.get(streamingEntry.tabId), info: streamingEntry };
    }
  }

  // 3. Active chat tab, then most recently updated chat tab
  const chatTabs = openTabs.filter((t) => t.url && !/\/usage(?:\/|$|\?)/.test(t.url));
  const activeChat = chatTabs.find((t) => t.active);
  if (activeChat) {
    return { tab: activeChat, info: cleanedTabs[String(activeChat.id)] || null };
  }

  const sortedEntries = entries
    .filter((t) => t.pageType === "chat" && openById.has(t.tabId))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (sortedEntries.length > 0) {
    const best = sortedEntries[0];
    return { tab: openById.get(best.tabId), info: best };
  }

  if (chatTabs.length > 0) {
    return { tab: chatTabs[0], info: cleanedTabs[String(chatTabs[0].id)] || null };
  }
  if (openTabs.length > 0) {
    return { tab: openTabs[0], info: cleanedTabs[String(openTabs[0].id)] || null };
  }
  return null;
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
      resolve(ok);
    };

    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.status === "complete") {
        finish(true);
      }
    };
    const onRemoved = (removedId) => {
      if (removedId === tabId) {
        finish(false);
      }
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    void (async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab?.status === "complete") {
          finish(true);
        }
      } catch {
        finish(false);
      }
    })();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizePathSegment(value, fallback) {
  const cleaned = String(value || "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .replace(/\.{2,}/g, "_")
    .slice(0, 64);
  return cleaned || fallback;
}

function extensionFromMime(mime) {
  const m = String(mime || "").toLowerCase().split(";")[0].trim();
  const map = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/markdown": "md",
    "application/json": "json",
    "text/csv": "csv",
    "text/html": "html",
  };
  return map[m] || "";
}

async function downloadOneMedia(mediaItem, sessionId, index) {
  if (!mediaItem || typeof mediaItem.url !== "string" || !mediaItem.url) return null;

  const safeSession = sanitizePathSegment(sessionId, "default");
  let baseName = sanitizePathSegment(mediaItem.name, `media-${Date.now()}-${index + 1}`);
  if (!/\.[a-zA-Z0-9]{1,6}$/.test(baseName)) {
    const ext = extensionFromMime(mediaItem.mime) || (mediaItem.kind === "video" ? "mp4" : mediaItem.kind === "image" ? "png" : "bin");
    baseName = `${baseName}.${ext}`;
  }
  const filename = `web-ai-tools/${AGENT_ID}/${safeSession}/${baseName}`;

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: mediaItem.url,
      filename,
      saveAs: false,
      conflictAction: "uniquify",
    });
  } catch (err) {
    console.warn("[agent-hud-gemini] chrome.downloads.download failed:", err);
    return null;
  }

  const finished = await new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      resolve(ok);
    };

    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === "complete") {
        done(true);
      } else if (delta.state?.current === "interrupted") {
        done(false);
      }
    };

    const timer = setTimeout(() => done(false), 30000);
    chrome.downloads.onChanged.addListener(onChanged);

    void (async () => {
      try {
        const items = await chrome.downloads.search({ id: downloadId });
        if (items[0]?.state === "complete") done(true);
        else if (items[0]?.state === "interrupted") done(false);
      } catch {
        done(false);
      }
    })();
  });

  if (!finished) return null;

  try {
    const items = await chrome.downloads.search({ id: downloadId });
    const item = items[0];
    if (!item?.filename) return null;
    return {
      path: item.filename,
      name: baseName,
      ...(mediaItem.mime || item.mime ? { mime: mediaItem.mime || item.mime } : {}),
      ...(mediaItem.kind ? { kind: mediaItem.kind } : {}),
    };
  } catch {
    return null;
  }
}

async function downloadMediaList(mediaList, sessionId) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) return [];
  const results = [];
  for (let i = 0; i < Math.min(mediaList.length, 8); i++) {
    const downloaded = await downloadOneMedia(mediaList[i], sessionId, i);
    if (downloaded) results.push(downloaded);
  }
  return results;
}

async function invokeHudCall(method, args = {}, timeoutMs = 15000) {
  const connected = await ensureNativeConnected();
  if (!connected) {
    return { ok: false, error: "Not connected to Agent HUD native bridge" };
  }

  const id = `hud-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const sent = sendToNative({
    type: "hud_call",
    id,
    method,
    arguments: args && typeof args === "object" ? args : {},
  });
  if (!sent) {
    return { ok: false, error: "Failed to send hud_call to Agent HUD" };
  }

  return await new Promise((resolve) => {
    let settled = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      chrome.storage.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      resolve(outcome);
    };

    const consumeIfReady = async (resultsObj) => {
      if (!resultsObj || !(id in resultsObj)) return;
      const entry = resultsObj[id];
      const next = { ...resultsObj };
      delete next[id];
      await patchState({ hudResults: next });
      finish({
        ok: Boolean(entry.ok),
        ...(entry.result !== undefined ? { result: entry.result } : {}),
        ...(entry.error ? { error: entry.error } : {}),
      });
    };

    const onChanged = (changes, areaName) => {
      if (areaName !== "session" || !changes.hudResults) return;
      void consumeIfReady(changes.hudResults.newValue);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: `Agent HUD call '${method}' timed out` });
    }, timeoutMs);

    chrome.storage.onChanged.addListener(onChanged);

    // Check immediately in case hud_result arrived before listener attached
    void (async () => {
      const state = await readState();
      await consumeIfReady(state.hudResults);
    })();
  });
}

function formatHudContextPrompt(listResult) {
  const rawSessions = Array.isArray(listResult?.sessions)
    ? listResult.sessions
    : Array.isArray(listResult)
      ? listResult
      : [];

  const lines = [
    "[Agent HUD Context]",
    "You can control local coding agents in Agent HUD by outputting a fenced `agenthud` JSON block. The user will click 'Run in Agent HUD' to approve and execute it.",
    "",
    "Recent Agent HUD sessions:",
  ];

  if (rawSessions.length === 0) {
    lines.push("- (No recent sessions found; use `start_session` or `list_sessions`.)");
  } else {
    for (const s of rawSessions.slice(0, 12)) {
      const id = s.id || s.sessionId || s.session_id || "unknown";
      const title = (s.title || s.name || "Untitled").replace(/\s+/g, " ").trim().slice(0, 80);
      const status = s.status || s.state || "idle";
      const delivery = s.delivery?.status ? `, delivery=${s.delivery.status}` : "";
      lines.push(`- ${id} | ${title} (${status}${delivery})`);
    }
  }

  lines.push(
    "",
    "Command format (supported methods: list_sessions, send_message, start_session, get_message, list_models):",
    "```agenthud",
    '{"method":"send_message","arguments":{"to":"<session_id>","text":"<your instruction>"}}',
    "```",
  );
  return lines.join("\n");
}

async function focusTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  if (typeof tab.windowId === "number") {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (err) {
      console.warn("[agent-hud-gemini] windows.update failed:", err);
    }
  }
}

async function getPreferredAccountPrefix() {
  const state = await readState();
  const entries = Object.values(state.tabs).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const entry of entries) {
    if (entry.accountPrefix) return entry.accountPrefix;
  }
  const openTabs = await findGeminiTabs();
  for (const tab of openTabs) {
    const match = tab.url?.match(/^https:\/\/gemini\.google\.com(\/u\/\d+)/);
    if (match) return match[1];
  }
  return "";
}

async function syncQuotaFromWeb() {
  const openTabs = await findGeminiTabs();
  let usageTab = openTabs.find((t) =>
    /^https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/usage\/?(?:\?.*)?$/.test(t.url || ""),
  );
  let createdTempTab = false;

  if (!usageTab) {
    const prefix = await getPreferredAccountPrefix();
    const usageUrl = `https://gemini.google.com${prefix}/usage`;
    usageTab = await chrome.tabs.create({ url: usageUrl, active: false });
    createdTempTab = true;
    const loaded = await waitForTabComplete(usageTab.id, 15000);
    if (!loaded) {
      try {
        await chrome.tabs.remove(usageTab.id);
      } catch {
        // ignore
      }
      return { ok: false, error: "Timed out loading Gemini usage page" };
    }
  }

  let result = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    result = await sendTabMessageSafe(usageTab.id, { type: "cmd:read_usage" });
    if (result?.ok && result.quota) {
      break;
    }
    if (result?.signedOut) {
      break;
    }
    await delay(750);
  }

  if (createdTempTab) {
    try {
      await chrome.tabs.remove(usageTab.id);
    } catch {
      // ignore
    }
  }

  if (!result || !result.ok) {
    return {
      ok: false,
      error: result?.error || "Could not read Gemini usage page",
    };
  }

  const quotaPayload = {
    ...result.quota,
    observed_at: new Date().toISOString(),
  };

  await patchState({ lastQuota: quotaPayload });
  await ensureNativeConnected();
  sendToNative({
    type: "quota",
    provider: "gemini",
    quota: quotaPayload,
  });

  return { ok: true, quota: quotaPayload };
}

async function handleDownstreamCommand(cmd) {
  const cmdId = cmd.id || `cmd-${Date.now()}`;
  const action = cmd.action;
  const sessionId = cmd.session_id || null;

  const reply = (ok, extra = {}) => {
    const payload = {
      type: "command_result",
      id: cmdId,
      ok: Boolean(ok),
      ...(extra.session_id ? { session_id: extra.session_id } : {}),
      ...(typeof extra.reply === "string" ? { reply: extra.reply } : {}),
      ...(Array.isArray(extra.files) && extra.files.length > 0 ? { files: extra.files } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      ...(extra.quota ? { quota: extra.quota } : {}),
      ...(Array.isArray(extra.sessions) ? { sessions: extra.sessions } : {}),
    };
    sendToNative(payload);
    return payload;
  };

  try {
    if (action === "list_sessions") {
      await refreshAllGeminiTabs();
      const state = await readState();
      const openTabs = await findGeminiTabs();
      const rows = openTabs.map((tab, index) => {
        const rec = state.tabs?.[String(tab.id)] || {};
        return {
          tab_id: tab.id,
          session_id: rec.sessionId || "",
          title: rec.title || tab.title || "Gemini",
          url: rec.url || tab.url || "",
          state: rec.streaming ? "generating" : "idle",
          active: Boolean(tab.active),
          rank: index,
        };
      });
      rows.sort((a, b) => Number(b.active) - Number(a.active));
      rows.forEach((row, index) => { row.rank = index; });
      return reply(true, { sessions: rows });
    }

    if (action === "focus") {
      const target = await resolveTargetTab(sessionId, false);
      if (!target) {
        return reply(false, { error: "No open Gemini tab found" });
      }
      await focusTab(target.tab);
      return reply(true, { session_id: target.info?.sessionId || sessionId || undefined });
    }

    if (action === "sync_quota") {
      const res = await syncQuotaFromWeb();
      if (!res.ok) {
        return reply(false, { error: res.error });
      }
      return reply(true, { quota: res.quota });
    }

    if (action === "interrupt") {
      const target = await resolveTargetTab(sessionId, true);
      if (!target) {
        return reply(false, { error: "No open Gemini tab found" });
      }
      const res = await sendTabMessageSafe(target.tab.id, { type: "cmd:interrupt" });
      if (!res?.ok) {
        return reply(false, {
          session_id: target.info?.sessionId || sessionId || undefined,
          error: res?.error || "Failed to interrupt Gemini response",
        });
      }
      return reply(true, { session_id: res.session_id || target.info?.sessionId || undefined });
    }

    if (action === "start_session") {
      const prefix = await getPreferredAccountPrefix();
      const appUrl = `https://gemini.google.com${prefix}/app`;
      const tab = await chrome.tabs.create({ url: appUrl, active: true });
      const loaded = await waitForTabComplete(tab.id, 15000);
      if (!loaded) {
        return reply(false, { error: "Timed out opening new Gemini chat tab" });
      }
      await delay(800);

      if (typeof cmd.text === "string" && cmd.text.trim().length > 0) {
        const res = await sendTabMessageSafe(tab.id, {
          type: "cmd:send_message",
          text: cmd.text,
          title: cmd.title || null,
          attachments: Array.isArray(cmd.attachments) ? cmd.attachments : [],
        });
        if (!res?.ok) {
          return reply(false, { error: res?.error || "Failed to send initial message" });
        }
        return reply(true, {
          session_id: res.session_id || `tab-${tab.id}`,
        });
      }

      const stateRes = await sendTabMessageSafe(tab.id, { type: "cmd:get_state" });
      return reply(true, { session_id: stateRes?.sessionId || `tab-${tab.id}` });
    }

    if (action === "send_message") {
      const text = typeof cmd.text === "string" ? cmd.text : "";
      const attachments = Array.isArray(cmd.attachments) ? cmd.attachments : [];
      if (!text.trim() && attachments.length === 0) {
        return reply(false, { error: "Missing message text" });
      }
      let target = await resolveTargetTab(sessionId, false);
      if (!target) {
        const prefix = await getPreferredAccountPrefix();
        const storedUrl = sessionId ? await lookupSessionLink(sessionId) : null;
        let createUrl = storedUrl || "";
        if (!createUrl) {
          if (sessionId && sessionId.startsWith("gem-")) {
            return reply(false, {
              error: `Gemini 会话 ${sessionId} 的标签页没有打开，也没有记录过它的链接，无法自动重开。请先在 Chrome 打开这个 Gem 会话后再试。`,
            });
          }
          const targetPath =
            sessionId && !sessionId.startsWith("tab-")
              ? `/app/${encodeURIComponent(sessionId)}`
              : "/app";
          createUrl = `https://gemini.google.com${prefix}${targetPath}`;
        }
        const tab = await chrome.tabs.create({ url: createUrl, active: true });
        const loaded = await waitForTabComplete(tab.id, 15000);
        if (!loaded) {
          return reply(false, { error: "Timed out opening Gemini tab" });
        }
        await delay(800);
        target = { tab, info: null };
      } else if (
        sessionId &&
        !sessionId.startsWith("tab-") &&
        !sessionId.startsWith("gem-") &&
        target.info?.sessionId !== sessionId &&
        !(target.tab.url || "").includes(`/app/${sessionId}`)
      ) {
        // Navigate active Gemini tab to the requested sidebar session (SPA click first, else URL update)
        const navRes = await sendTabMessageSafe(target.tab.id, {
          type: "cmd:navigate_session",
          session_id: sessionId,
        });
        if (navRes?.ok) {
          await delay(500);
        } else {
          const prefix = await getPreferredAccountPrefix();
          await chrome.tabs.update(target.tab.id, {
            url: `https://gemini.google.com${prefix}/app/${encodeURIComponent(sessionId)}`,
          });
          await waitForTabComplete(target.tab.id, 15000);
          await delay(700);
        }
      }

      if (target.tab.status && target.tab.status !== "complete") {
        await waitForTabComplete(target.tab.id, 20000);
        await delay(400);
      }
      const res = await sendTabMessageSafe(target.tab.id, {
        type: "cmd:send_message",
        text,
        title: cmd.title || null,
        attachments,
      });
      if (!res?.ok) {
        return reply(false, {
          session_id: target.info?.sessionId || sessionId || undefined,
          error: res?.error || "Failed to send message to Gemini",
        });
      }
      const resolvedSid = res.session_id || target.info?.sessionId || sessionId || undefined;
      if (resolvedSid) {
        let currentUrl = target.info?.url || target.tab.url || "";
        try {
          const live = await chrome.tabs.get(target.tab.id);
          if (live?.url) currentUrl = live.url;
        } catch {
          // Keep the URL we already have.
        }
        await rememberSessionLink(resolvedSid, currentUrl, target.info?.title || res.title);
      }
      return reply(true, {
        session_id: resolvedSid,
      });
    }

    return reply(false, { error: `Unsupported command action: ${String(action)}` });
  } catch (err) {
    return reply(false, { error: err?.message || String(err) });
  }
}

async function upsertTabState(tabId, info) {
  const state = await readState();
  const nextTabs = {
    ...state.tabs,
    [String(tabId)]: {
      tabId,
      sessionId: info.sessionId || null,
      title: info.title || "Gemini",
      url: info.url || "",
      pageType: info.pageType || "chat",
      streaming: Boolean(info.streaming),
      accountPrefix: info.accountPrefix || "",
      updatedAt: Date.now(),
    },
  };
  await patchState({ tabs: nextTabs });
  await updateBadge();
  if (info.sessionId && (!info.pageType || info.pageType === "chat")) {
    await rememberSessionLink(info.sessionId, info.url, info.title);
  }
}

async function removeTabState(tabId, emitEnded = true) {
  const state = await readState();
  const key = String(tabId);
  const existing = state.tabs[key];
  if (!existing) return;

  const nextTabs = { ...state.tabs };
  delete nextTabs[key];
  await patchState({ tabs: nextTabs });
  await updateBadge();

  if (emitEnded && existing.sessionId && existing.pageType === "chat") {
    await ensureNativeConnected();
    sendToNative({
      type: "event",
      event: {
        type: "session.ended",
        session_id: existing.sessionId,
        title: existing.title || "Gemini",
        reason: "tab_closed",
      },
    });
  }
}

async function refreshAllGeminiTabs() {
  const openTabs = await findGeminiTabs();
  const openIds = new Set(openTabs.map((t) => t.id));
  const state = await readState();
  const nextTabs = {};

  for (const [key, val] of Object.entries(state.tabs)) {
    if (openIds.has(Number(key))) {
      nextTabs[key] = val;
    }
  }

  for (const tab of openTabs) {
    const res = await sendTabMessageSafe(tab.id, { type: "cmd:get_state" });
    if (res?.ok) {
      nextTabs[String(tab.id)] = {
        tabId: tab.id,
        sessionId: res.sessionId || null,
        title: res.title || tab.title || "Gemini",
        url: res.url || tab.url || "",
        pageType: res.pageType || "chat",
        streaming: Boolean(res.streaming),
        accountPrefix: res.accountPrefix || "",
        updatedAt: Date.now(),
      };
      if (res.pageType !== "usage") {
        await rememberSessionLink(res.sessionId, res.url || tab.url, res.title || tab.title || "Gemini");
      }
    }
  }

  await patchState({ tabs: nextTabs });
  await updateBadge();
}

// --- Chrome Event Listeners ---

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await scheduleReconnectAlarm(0.1);
    await ensureNativeConnected();
    await refreshAllGeminiTabs();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await scheduleReconnectAlarm(0.1);
    await ensureNativeConnected();
    await refreshAllGeminiTabs();
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== RECONNECT_ALARM) return;
  void (async () => {
    await ensureNativeConnected();
    await refreshAllGeminiTabs();
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void removeTabState(tabId, true);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== "object") {
      sendResponse({ ok: false, error: "Invalid message" });
      return;
    }

    const tabId = sender.tab?.id;

    switch (message.type) {
      case "gemini:state": {
        if (typeof tabId === "number") {
          await upsertTabState(tabId, message.state || {});
        }
        // A page load/state sync also wakes the service worker; make sure the
        // bridge connection is (re)established without waiting for an alarm.
        void ensureNativeConnected();
        sendResponse({ ok: true });
        return;
      }

      case "gemini:event": {
        if (typeof tabId === "number" && message.state) {
          await upsertTabState(tabId, message.state);
        }
        let eventPayload = message.event;
        if (
          eventPayload &&
          eventPayload.type === "session.turn.completed" &&
          Array.isArray(message.media) &&
          message.media.length > 0
        ) {
          const files = await downloadMediaList(
            message.media,
            eventPayload.session_id || "default",
          );
          if (files.length > 0) {
            eventPayload = { ...eventPayload, files };
          }
        }
        if (eventPayload && eventPayload.final === false && !bridgeFeatures.has("completion-final")) {
          sendResponse({ ok: true, skipped: true });
          return;
        }
        await ensureNativeConnected();
        const sent = sendToNative({
          type: "event",
          event: eventPayload,
        });
        sendResponse({ ok: sent });
        return;
      }

      case "gemini:quota": {
        const quotaPayload = {
          ...(message.quota || {}),
          observed_at: new Date().toISOString(),
        };
        await patchState({ lastQuota: quotaPayload });
        await ensureNativeConnected();
        const sent = sendToNative({
          type: "quota",
          provider: "gemini",
          quota: quotaPayload,
        });
        sendResponse({ ok: sent });
        return;
      }

      case "gemini:tab_unloading": {
        if (typeof tabId === "number") {
          await removeTabState(tabId, true);
        }
        sendResponse({ ok: true });
        return;
      }

      case "gemini:download_media": {
        const files = await downloadMediaList(message.media, message.session_id || "default");
        sendResponse({ ok: true, files });
        return;
      }

      case "gemini:hud_call": {
        const res = await invokeHudCall(message.method, message.arguments || {});
        sendResponse(res);
        return;
      }

      case "popup:inject_hud_context": {
        const rpc = await invokeHudCall("list_sessions", { scope: "recent" });
        if (!rpc.ok) {
          sendResponse({ ok: false, error: rpc.error || "Failed to list Agent HUD sessions" });
          return;
        }
        const contextText = formatHudContextPrompt(rpc.result);
        const target = await resolveTargetTab(null, false);
        if (!target) {
          sendResponse({ ok: true, injected: false, text: contextText });
          return;
        }
        const injectRes = await sendTabMessageSafe(target.tab.id, {
          type: "cmd:inject_text",
          text: contextText,
        });
        sendResponse({
          ok: true,
          injected: Boolean(injectRes?.ok),
          text: contextText,
          ...(injectRes?.ok ? {} : { injectError: injectRes?.error }),
        });
        return;
      }

      case "popup:get_status": {
        await ensureNativeConnected();
        await refreshAllGeminiTabs();
        const state = await readState();
        sendResponse({ ok: true, state });
        return;
      }

      case "popup:reconnect": {
        const ok = await ensureNativeConnected(true, UNIFIED_NATIVE_HOST);
        await delay(300);
        const state = await readState();
        sendResponse({ ok, state });
        return;
      }

      case "popup:ping": {
        const connected = await ensureNativeConnected();
        if (!connected) {
          const state = await readState();
          sendResponse({ ok: false, error: state.lastError || "Native host unavailable", state });
          return;
        }
        const before = await readState();
        const startedAt = Date.now();
        if (before.nativeHost === UNIFIED_NATIVE_HOST) {
          sendToNative(await buildHelloMessage());
          for (let i = 0; i < 15; i++) {
            await delay(100);
            const state = await readState();
            if (state.lastPong?.ts && state.lastPong.ts >= startedAt) {
              sendResponse({ ok: true, pong: state.lastPong, state });
              return;
            }
          }
        } else {
          const pingId = `ping-${startedAt}`;
          sendToNative({ type: "ping", id: pingId });
          for (let i = 0; i < 15; i++) {
            await delay(100);
            const state = await readState();
            if (state.lastPong?.id === pingId) {
              sendResponse({ ok: true, pong: state.lastPong, state });
              return;
            }
          }
        }
        const state = await readState();
        sendResponse({ ok: false, error: "Ping timed out", state });
        return;
      }

      case "popup:sync_quota": {
        const res = await syncQuotaFromWeb();
        const state = await readState();
        sendResponse({ ...res, state });
        return;
      }

      case "popup:focus_tab": {
        const targetTabId = message.tabId;
        if (typeof targetTabId === "number") {
          try {
            const tab = await chrome.tabs.get(targetTabId);
            await focusTab(tab);
            sendResponse({ ok: true });
            return;
          } catch (err) {
            sendResponse({ ok: false, error: err?.message || String(err) });
            return;
          }
        }
        const target = await resolveTargetTab(message.sessionId || null, false);
        if (!target) {
          sendResponse({ ok: false, error: "No open Gemini tab found" });
          return;
        }
        await focusTab(target.tab);
        sendResponse({ ok: true });
        return;
      }

      default:
        sendResponse({ ok: false, error: `Unknown message type: ${String(message.type)}` });
    }
  })();

  return true;
});

// Initialize native connection on service worker startup.
void (async () => {
  await scheduleReconnectAlarm(0.5);
  await ensureNativeConnected();
})();
