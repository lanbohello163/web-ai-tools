const PRIMARY_HOST_NAME = "chatgpt-web-tool";
const FALLBACK_HOST_NAME = "chatgpt-web-tool";
const BRIDGE_WS_URL = "ws://127.0.0.1:17901/ws?token=chatgpt-web-tool-v1";
const RECONNECT_ALARM = "chatgpt-native-reconnect";
const CONTENT_SCRIPT_FILE = "content/chatgpt-adapter.js";

const AGENT_ID = "custom-chatgpt";
const AGENT_NAME = "ChatGPT";
const PROTOCOL_VERSION = 1;
const CAPABILITIES = {
  send: true,
  start: true,
  interrupt: true,
  focus: true,
  quota: false,
  hud_call: true,
  files: true,
  downloads: true,
  auto_tabs: true,
};

const DEFAULT_STORAGE = {
  nativeState: "disconnected",
  activeHost: "",
  hudConnected: false,
  hudEnabled: false,
  helloAcked: false,
  iconDataUrl: "",
  lastError: "",
  eventCount: 0,
  sessions: {},
};

// Non-serializable runtime handles; all persistent state lives in chrome.storage.session.
let nativePort = null;
let wsSocket = null;
let connectPromise = null;
let bridgeFeatures = new Set();
const pendingPings = new Map();
const pendingHudCalls = new Map();

function detectBrowserName() {
  const ua = navigator.userAgent || "";
  if (/Edg\//.test(ua)) return "Edge";
  if (/Brave/i.test(ua)) return "Brave";
  if (/Vivaldi/i.test(ua)) return "Vivaldi";
  if (/OPR\//.test(ua)) return "Opera";
  if (/Arc\//.test(ua)) return "Arc";
  if (/Chrome\//.test(ua)) return "Chrome";
  return "Chromium";
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function getIconDataUrl() {
  const { iconDataUrl } = await chrome.storage.session.get("iconDataUrl");
  if (iconDataUrl) {
    return iconDataUrl;
  }
  try {
    const res = await fetch(chrome.runtime.getURL("icons/icon-48.png"));
    if (!res.ok) {
      return "";
    }
    const buf = await res.arrayBuffer();
    const dataUrl = `data:image/png;base64,${arrayBufferToBase64(buf)}`;
    await patchState({ iconDataUrl: dataUrl });
    return dataUrl;
  } catch {
    return "";
  }
}

async function buildHelloPayload() {
  const icon = await getIconDataUrl();
  return {
    type: "hello",
    agent_id: AGENT_ID,
    name: AGENT_NAME,
    ...(icon ? { icon } : {}),
    version: PROTOCOL_VERSION,
    browser: detectBrowserName(),
    extension_id: chrome.runtime.id,
    extension_version: chrome.runtime.getManifest().version,
    capabilities: CAPABILITIES,
  };
}

async function getState() {
  const stored = await chrome.storage.session.get(Object.keys(DEFAULT_STORAGE));
  return { ...DEFAULT_STORAGE, ...stored };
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
    console.warn("[chatgpt-bridge] rememberSessionLink failed:", err);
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

async function updateBadge(nativeState, hudConnected, hudEnabled) {
  try {
    if (nativeState === "connected" && hudConnected && hudEnabled) {
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10a37f" });
    } else if (nativeState === "connected" && hudConnected) {
      await chrome.action.setBadgeText({ text: "NEW" });
      await chrome.action.setBadgeBackgroundColor({ color: "#d29922" });
    } else if (nativeState === "connected") {
      await chrome.action.setBadgeText({ text: "…" });
      await chrome.action.setBadgeBackgroundColor({ color: "#d29922" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // Ignore badge errors if action is unavailable during shutdown.
  }
}

async function scheduleReconnect(delayMinutes = 0.25) {
  try {
    await chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes: delayMinutes });
  } catch {
    // Ignore alarm scheduling errors.
  }
}

function sendToNative(message) {
  if (!nativePort) {
    return false;
  }
  try {
    nativePort.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

function resolvePendingPings(result) {
  for (const [id, resolver] of pendingPings.entries()) {
    pendingPings.delete(id);
    resolver(result);
  }
}

function rejectPendingHudCalls(error) {
  for (const [id, resolver] of pendingHudCalls.entries()) {
    pendingHudCalls.delete(id);
    resolver({ ok: false, id, error });
  }
}

async function connectHost(hostName, _allowFallback) {
  if (connectPromise) {
    return await connectPromise;
  }
  if (wsSocket && wsSocket.readyState === WebSocket.OPEN) {
    return true;
  }
  if (wsSocket && wsSocket.readyState === WebSocket.CONNECTING) {
    return true;
  }
  if (wsSocket) {
    try { wsSocket.close(); } catch { /* ignore */ }
    wsSocket = null;
    nativePort = null;
  }

  await patchState({
    nativeState: "connecting",
    activeHost: hostName,
    helloAcked: false,
    lastError: "",
  });
  await updateBadge("connecting", false, false);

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
      const message = err?.message || String(err);
      void (async () => {
        await patchState({
          nativeState: "disconnected",
          activeHost: "",
          hudConnected: false,
          hudEnabled: false,
          helloAcked: false,
          lastError: message,
        });
        await updateBadge("disconnected", false, false);
        await scheduleReconnect(0.5);
      })();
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
          nativeState: "disconnected",
          lastError: "Timed out connecting to ChatGPT Web Tool bridge (127.0.0.1:17901)",
        });
        void updateBadge("disconnected", false, false);
        finish(false);
      }
    }, 5000);

    ws.addEventListener("open", () => {
      if (wsSocket !== ws) return;
      void (async () => {
        await patchState({
          nativeState: "connected",
          activeHost: hostName,
          lastError: "",
        });
        await updateBadge("connected", false, false);
        try {
          ws.send(JSON.stringify(await buildHelloPayload()));
        } catch (err) {
          console.warn("[chatgpt-web-tool] hello send failed:", err);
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
      void handleNativeMessage(message);
    });

    ws.addEventListener("error", () => {
      if (wsSocket !== ws) return;
      void patchState({
        lastError: "Cannot reach ChatGPT Web Tool bridge at 127.0.0.1:17901",
      });
    });

    ws.addEventListener("close", () => {
      if (wsSocket !== ws) return;
      wsSocket = null;
      nativePort = null;
      bridgeFeatures = new Set();
      const errMsg = "ChatGPT Web Tool bridge disconnected";
      resolvePendingPings({ ok: false, error: errMsg });
      rejectPendingHudCalls(errMsg);
      void (async () => {
        await patchState({
          nativeState: "disconnected",
          activeHost: "",
          hudConnected: false,
          hudEnabled: false,
          helloAcked: false,
          lastError: errMsg,
        });
        await updateBadge("disconnected", false, false);
        await scheduleReconnect(0.25);
        setTimeout(() => { void ensureNativeConnected(); }, 3000);
      })();
      finish(false);
    });
  }).finally(() => {
    connectPromise = null;
  });

  return await connectPromise;
}

async function ensureNativeConnected() {
  if (wsSocket && wsSocket.readyState === WebSocket.OPEN) {
    return true;
  }
  if (connectPromise) {
    return await connectPromise;
  }
  return await connectHost(PRIMARY_HOST_NAME, false);
}

function isMissingReceiverError(err) {
  const msg = String(err?.message || err || "");
  return (
    msg.includes("Receiving end does not exist") ||
    msg.includes("Could not establish connection")
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizePathSegment(raw, fallback) {
  const cleaned = String(raw || "")
    .replace(/[^a-zA-Z0-9._~-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return cleaned || fallback;
}

function guessExtensionFromMime(mime, kind) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("png")) return ".png";
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("webp")) return ".webp";
  if (m.includes("gif")) return ".gif";
  if (m.includes("mp4")) return ".mp4";
  if (m.includes("webm")) return ".webm";
  if (m.includes("pdf")) return ".pdf";
  if (m.includes("json")) return ".json";
  if (m.includes("csv")) return ".csv";
  if (m.includes("markdown")) return ".md";
  if (m.includes("text/plain")) return ".txt";
  if (kind === "image") return ".png";
  if (kind === "video") return ".mp4";
  return ".bin";
}

async function waitForDownloadComplete(downloadId, timeoutMs = 30000) {
  const existing = await chrome.downloads.search({ id: downloadId });
  if (existing[0]?.state === "complete") {
    return existing[0];
  }
  if (existing[0]?.state === "interrupted") {
    return null;
  }

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (item) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(item);
    };

    const onChanged = (delta) => {
      if (delta.id !== downloadId || !delta.state?.current) {
        return;
      }
      if (delta.state.current === "complete") {
        void (async () => {
          try {
            const items = await chrome.downloads.search({ id: downloadId });
            finish(items[0] || null);
          } catch {
            finish(null);
          }
        })();
      } else if (delta.state.current === "interrupted") {
        finish(null);
      }
    };

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const items = await chrome.downloads.search({ id: downloadId });
          finish(items[0]?.state === "complete" ? items[0] : null);
        } catch {
          finish(null);
        }
      })();
    }, timeoutMs);

    chrome.downloads.onChanged.addListener(onChanged);
  });
}

async function downloadMediaItems(sessionId, mediaItems) {
  if (!Array.isArray(mediaItems) || mediaItems.length === 0) {
    return [];
  }
  const safeSession = sanitizePathSegment(sessionId, "session");
  const downloaded = [];

  for (let i = 0; i < mediaItems.length; i += 1) {
    const entry = mediaItems[i];
    if (!entry || typeof entry.url !== "string" || !entry.url) {
      continue;
    }
    const ext = guessExtensionFromMime(entry.mime, entry.kind);
    const rawName = entry.name || `${entry.kind || "file"}_${Date.now()}_${i + 1}${ext}`;
    let safeName = sanitizePathSegment(rawName, `media_${Date.now()}_${i + 1}${ext}`);
    if (!/\.[a-zA-Z0-9]{1,6}$/.test(safeName)) {
      safeName = `${safeName}${ext}`;
    }
    const filename = `web-ai-tools/${AGENT_ID}/${safeSession}/${safeName}`;

    try {
      const downloadId = await chrome.downloads.download({
        url: entry.url,
        filename,
        saveAs: false,
        conflictAction: "uniquify",
      });
      if (typeof downloadId !== "number") {
        continue;
      }
      const item = await waitForDownloadComplete(downloadId, 30000);
      if (item && item.filename) {
        downloaded.push({
          path: item.filename,
          name: item.filename.split(/[\\/]/).pop() || safeName,
          ...(item.mime || entry.mime ? { mime: item.mime || entry.mime } : {}),
          ...(entry.kind ? { kind: entry.kind } : {}),
        });
      }
    } catch (err) {
      console.warn("[chatgpt-bridge] Media download failed:", filename, err?.message || err);
    }
  }

  return downloaded;
}

async function waitForTabComplete(tabId, timeoutMs = 10000) {
  return await new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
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
    // A cached page can finish before the listener is attached; check the
    // current state once so a fast load never waits for the full timeout.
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

async function sendMessageWithAutoInject(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    if (!isMissingReceiverError(err)) {
      throw err;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [CONTENT_SCRIPT_FILE],
    });
    await sleep(100);
    return await chrome.tabs.sendMessage(tabId, payload);
  }
}

async function findTargetTab(sessionId) {
  const isNewSession = sessionId === "new" || sessionId === "chatgpt-home";
  const { sessions } = await getState();
  if (sessionId && !isNewSession) {
    for (const entry of Object.values(sessions)) {
      if (entry.sessionId === sessionId) {
        try {
          const tab = await chrome.tabs.get(entry.tabId);
          if (tab && tab.id !== undefined) {
            return tab;
          }
        } catch {
          // Tab no longer exists.
        }
      }
    }
  }

  const allChatGptTabs = await chrome.tabs.query({ url: ["https://chatgpt.com/*"] });
  if (allChatGptTabs.length === 0) {
    return null;
  }

  if (isNewSession) {
    const homeTab = allChatGptTabs.find((t) => {
      try {
        return new URL(t.url || "").pathname === "/";
      } catch {
        return false;
      }
    });
    if (homeTab) {
      return homeTab;
    }
  } else if (sessionId) {
    const urlMatch = allChatGptTabs.find((t) => (t.url || "").includes(sessionId));
    if (urlMatch) {
      return urlMatch;
    }
  }

  const active = allChatGptTabs.find((t) => t.active);
  if (active) {
    return active;
  }

  const conversationTab = allChatGptTabs.find((t) => /chatgpt\.com\/(dots|c|g)\//.test(t.url || ""));
  return conversationTab || allChatGptTabs[0];
}

async function focusTab(tab) {
  if (!tab || tab.id === undefined) {
    return { ok: false, error: "No ChatGPT tab found" };
  }
  if (tab.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true });
  }
  await chrome.tabs.update(tab.id, { active: true });
  try {
    await sendMessageWithAutoInject(tab.id, {
      type: "chatgpt.command",
      command: { action: "focus" },
    });
  } catch {
    // Content script focus is best-effort after Chrome activates the tab.
  }
  return { ok: true };
}

function buildChatGptSessionUrl(sessionId) {
  const sid = String(sessionId || "");
  if (!sid || sid === "new" || sid === "chatgpt-home") return "https://chatgpt.com/";
  if (sid === "dots-home") return "https://chatgpt.com/dots";
  if (sid.includes("~")) return `https://chatgpt.com/dots/${encodeURIComponent(sid)}`;
  if (sid.startsWith("gpt-")) return `https://chatgpt.com/g/${encodeURIComponent(sid.slice(4))}`;
  return `https://chatgpt.com/c/${encodeURIComponent(sid)}`;
}

// Open (or reopen) a ChatGPT tab for the requested session without requiring the
// user to keep ChatGPT tabs open. Prefers the exact URL remembered for the
// session (this also covers Dot and Gem chats) and falls back to the route.
async function openChatGptTabForSession(sessionId) {
  const storedUrl = sessionId ? await lookupSessionLink(sessionId) : null;
  const url = storedUrl || buildChatGptSessionUrl(sessionId);
  const tab = await chrome.tabs.create({ url, active: true });
  if (tab && tab.id !== undefined) {
    await waitForTabComplete(tab.id, 15000);
    await sleep(500);
  }
  return tab;
}

async function dispatchCommandToTab(cmd) {
  const action = cmd?.action;
  const cmdId = cmd?.id || `cmd_${Date.now()}`;

  if (action === "list_sessions") {
    const state = await getState();
    const openTabs = await chrome.tabs.query({ url: ["https://chatgpt.com/*"] });
    const rows = openTabs.map((tab, index) => {
      const rec = state.sessions?.[String(tab.id)] || {};
      return {
        tab_id: tab.id,
        session_id: rec.sessionId || "",
        title: rec.title || tab.title || "ChatGPT",
        url: rec.url || tab.url || "",
        state: rec.state || "idle",
        active: Boolean(tab.active),
        rank: index,
      };
    });
    rows.sort((a, b) => Number(b.active) - Number(a.active));
    rows.forEach((row, index) => { row.rank = index; });
    return { type: "command_result", id: cmdId, ok: true, session_id: "", sessions: rows };
  }

  if (action === "sync_quota") {
    return {
      type: "command_result",
      id: cmdId,
      ok: false,
      session_id: cmd?.session_id || "",
      error: "ChatGPT does not expose quota telemetry",
    };
  }

  if (action === "start_session") {
    let tab = await findTargetTab(null);
    if (!tab) {
      tab = await chrome.tabs.create({ url: "https://chatgpt.com/", active: true });
      if (tab && tab.id !== undefined) {
        await waitForTabComplete(tab.id, 10000);
        await sleep(500);
      }
    } else if (tab.status && tab.status !== "complete") {
      await waitForTabComplete(tab.id, 15000);
      await sleep(400);
    }

    if (tab.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    await chrome.tabs.update(tab.id, { active: true });

    try {
      const res = await sendMessageWithAutoInject(tab.id, {
        type: "chatgpt.command",
        command: cmd,
      });
      const files =
        Array.isArray(res?.media) && res.media.length > 0
          ? await downloadMediaItems(res.session_id || cmd?.session_id || "default", res.media)
          : [];
      return {
        type: "command_result",
        id: cmdId,
        ok: Boolean(res?.ok),
        session_id: res?.session_id || cmd?.session_id || "",
        ...(res?.reply !== undefined ? { reply: String(res.reply) } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(res?.error ? { error: String(res.error) } : {}),
      };
    } catch {
      await chrome.tabs.update(tab.id, { url: "https://chatgpt.com/" });
      return {
        type: "command_result",
        id: cmdId,
        ok: true,
        session_id: "",
      };
    }
  }

  let targetTab = await findTargetTab(cmd?.session_id);
  if (!targetTab && action === "send_message") {
    targetTab = await openChatGptTabForSession(cmd?.session_id);
  }
  if (!targetTab || targetTab.id === undefined) {
    return {
      type: "command_result",
      id: cmdId,
      ok: false,
      session_id: cmd?.session_id || "",
      error: "No matching ChatGPT tab is open",
    };
  }
  if (targetTab.status && targetTab.status !== "complete") {
    await waitForTabComplete(targetTab.id, 15000);
    await sleep(400);
  }

  if (action === "focus") {
    const focused = await focusTab(targetTab);
    return {
      type: "command_result",
      id: cmdId,
      ok: focused.ok,
      session_id: cmd?.session_id || "",
      ...(focused.error ? { error: focused.error } : {}),
    };
  }

  try {
    let res = await sendMessageWithAutoInject(targetTab.id, {
      type: "chatgpt.command",
      command: cmd,
    });
    if (res?.needs_navigation && res?.target_url) {
      await chrome.tabs.update(targetTab.id, { url: res.target_url });
      await waitForTabComplete(targetTab.id, 10000);
      await sleep(500);
      res = await sendMessageWithAutoInject(targetTab.id, {
        type: "chatgpt.command",
        command: { ...cmd, _navigated: true },
      });
    }
    if (res?.ok) {
      let currentUrl = targetTab.url || "";
      try {
        const live = await chrome.tabs.get(targetTab.id);
        if (live?.url) currentUrl = live.url;
      } catch {
        // Keep the URL we already have.
      }
      await rememberSessionLink(res?.session_id || cmd?.session_id || "", currentUrl, targetTab.title || res?.title);
    }
    const files =
      Array.isArray(res?.media) && res.media.length > 0
        ? await downloadMediaItems(res.session_id || cmd?.session_id || "default", res.media)
        : [];
    return {
      type: "command_result",
      id: cmdId,
      ok: Boolean(res?.ok),
      session_id: res?.session_id || cmd?.session_id || "",
      ...(res?.reply !== undefined ? { reply: String(res.reply) } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(res?.error ? { error: String(res.error) } : {}),
    };
  } catch (err) {
    return {
      type: "command_result",
      id: cmdId,
      ok: false,
      session_id: cmd?.session_id || "",
      error: err?.message || "Failed to reach ChatGPT content script",
    };
  }
}

async function handleNativeMessage(msg) {
  if (!msg || typeof msg !== "object") {
    return;
  }

  if (msg.type === "hello_ack") {
    const hudConnected = Boolean(msg.ok);
    const hudEnabled = Boolean(msg.enabled ?? msg.ok);
    bridgeFeatures = new Set(Array.isArray(msg.features) ? msg.features.map(String) : []);
    await patchState({
      nativeState: "connected",
      hudConnected,
      hudEnabled,
      helloAcked: true,
      lastError: hudConnected ? "" : (msg.error || "Agent HUD rejected bridge hello"),
    });
    await updateBadge("connected", hudConnected, hudEnabled);
    resolvePendingPings({ ok: hudConnected, hudConnected, hudEnabled });
    return;
  }

  if (msg.type === "status") {
    const hudEnabled = Boolean(msg.enabled);
    await patchState({
      nativeState: "connected",
      hudConnected: true,
      hudEnabled,
      helloAcked: true,
      lastError: "",
    });
    await updateBadge("connected", true, hudEnabled);
    return;
  }

  if (msg.type === "bridge.status") {
    const hudConnected = Boolean(msg.hudConnected);
    const hudEnabled = Boolean(msg.hudEnabled ?? hudConnected);
    await patchState({
      nativeState: "connected",
      hudConnected,
      hudEnabled,
      helloAcked: true,
      lastError: msg.error || "",
    });
    await updateBadge("connected", hudConnected, hudEnabled);
    return;
  }

  if (msg.type === "bridge.pong") {
    const hudConnected = Boolean(msg.hudConnected);
    const hudEnabled = Boolean(msg.hudEnabled ?? hudConnected);
    await patchState({
      nativeState: "connected",
      hudConnected,
      hudEnabled,
      helloAcked: true,
      lastError: "",
    });
    await updateBadge("connected", hudConnected, hudEnabled);
    const resolver = pendingPings.get(msg.id);
    if (resolver) {
      pendingPings.delete(msg.id);
      resolver({ ok: true, hudConnected, hudEnabled });
    }
    return;
  }

  if (msg.type === "hud_result") {
    const resolver = pendingHudCalls.get(msg.id);
    if (resolver) {
      pendingHudCalls.delete(msg.id);
      resolver({
        ok: Boolean(msg.ok),
        id: msg.id,
        ...(msg.result !== undefined ? { result: msg.result } : {}),
        ...(msg.error ? { error: String(msg.error) } : {}),
      });
    }
    return;
  }

  if (msg.type === "command") {
    const result = await dispatchCommandToTab(msg);
    sendToNative(result);
  }
}

async function recordAndForwardEvent(tabId, event, meta = {}) {
  if (!event || typeof event !== "object" || !event.type || !event.session_id) {
    return;
  }

  let outgoingEvent = event;
  if (Array.isArray(meta.media) && meta.media.length > 0) {
    const files = await downloadMediaItems(event.session_id, meta.media);
    if (files.length > 0) {
      outgoingEvent = { ...event, files };
    }
  }

  if (outgoingEvent.final === false && !bridgeFeatures.has("completion-final")) {
    return;
  }

  const state = await getState();
  const sessions = { ...(state.sessions || {}) };
  const tabKey = String(tabId);

  if (outgoingEvent.type === "session.ended") {
    delete sessions[tabKey];
  } else {
    const prev = sessions[tabKey] || {};
    let sessionState = prev.state || "idle";
    if (outgoingEvent.type === "session.turn.started") sessionState = "running";
    else if (outgoingEvent.type === "session.turn.completed") sessionState = "idle";
    else if (outgoingEvent.type === "session.waiting") sessionState = "waiting";

    sessions[tabKey] = {
      tabId,
      sessionId: outgoingEvent.session_id,
      title: outgoingEvent.title || meta.title || prev.title || AGENT_NAME,
      url: meta.url || prev.url || "",
      state: sessionState,
      updatedAt: Date.now(),
    };
  }

  await ensureNativeConnected();
  const sent = sendToNative({ type: "event", event: outgoingEvent });
  await patchState({
    sessions,
    eventCount: sent ? (state.eventCount || 0) + 1 : state.eventCount || 0,
  });
  const updated = sessions[tabKey];
  if (updated && updated.sessionId) {
    await rememberSessionLink(updated.sessionId, updated.url, updated.title);
  }
}

async function callHud(method, args = {}) {
  const ok = await ensureNativeConnected();
  if (!ok) {
    const state = await getState();
    return { ok: false, error: state.lastError || "Agent HUD bridge unavailable" };
  }

  const id = `hud_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingHudCalls.has(id)) {
        pendingHudCalls.delete(id);
        resolve({ ok: false, id, error: "Agent HUD call timed out" });
      }
    }, 20000);

    pendingHudCalls.set(id, (result) => {
      clearTimeout(timer);
      resolve(result);
    });

    const sent = sendToNative({
      type: "hud_call",
      id,
      method,
      arguments: args && typeof args === "object" ? args : {},
    });
    if (!sent) {
      clearTimeout(timer);
      pendingHudCalls.delete(id);
      resolve({ ok: false, id, error: "Failed to post hud_call to native host" });
    }
  });
}

function formatHudContextPrompt(listResult) {
  const rawSessions = Array.isArray(listResult?.sessions)
    ? listResult.sessions
    : Array.isArray(listResult)
      ? listResult
      : [];
  const lines = [
    "[Agent HUD Local Sessions]",
  ];
  if (rawSessions.length === 0) {
    lines.push("- (No recent local sessions found)");
  } else {
    for (const s of rawSessions.slice(0, 12)) {
      const id = s.session_id || s.sessionId || s.id || "unknown";
      const agent = s.agent?.name || s.agent_name || s.agent || "agent";
      const title = (s.title || s.name || "").replace(/\s+/g, " ").trim().slice(0, 60);
      const status = s.status || s.delivery?.status || "";
      lines.push(`- ${id} [${agent}]${title ? ` ${title}` : ""}${status ? ` (${status})` : ""}`);
    }
  }
  lines.push(
    "",
    "When you want to control a local agent via Agent HUD, output a fenced `agenthud` JSON block (the user will confirm before running):",
    "```agenthud",
    '{"method":"send_message","arguments":{"session_id":"<id>","text":"<message>"}}',
    "```",
    'Supported methods: "list_sessions", "send_message", "start_session", "get_message", "list_models".'
  );
  return lines.join("\n");
}

async function pingNativeHost() {
  const ok = await ensureNativeConnected();
  if (!ok) {
    const state = await getState();
    return { ok: false, error: state.lastError || "Native host unavailable" };
  }

  const state = await getState();
  const id = `ping_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const payload =
    state.activeHost === PRIMARY_HOST_NAME
      ? await buildHelloPayload()
      : { type: "bridge.ping", id };

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingPings.has(id)) {
        pendingPings.delete(id);
        resolve({ ok: false, error: "Ping timed out" });
      }
    }, 3000);

    pendingPings.set(id, (result) => {
      clearTimeout(timer);
      resolve(result);
    });

    if (!sendToNative(payload)) {
      clearTimeout(timer);
      pendingPings.delete(id);
      resolve({ ok: false, error: "Failed to post ping to native host" });
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await ensureNativeConnected();
    await scheduleReconnect(1);
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await ensureNativeConnected();
    await scheduleReconnect(1);
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    void (async () => {
      await ensureNativeConnected();
      await scheduleReconnect(1);
    })();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const state = await getState();
    const tabKey = String(tabId);
    const existing = state.sessions?.[tabKey];
    if (!existing) {
      return;
    }
    const nextSessions = { ...(state.sessions || {}) };
    delete nextSessions[tabKey];
    await patchState({ sessions: nextSessions });
    await ensureNativeConnected();
    sendToNative({
      type: "event",
      event: {
        type: "session.ended",
        session_id: existing.sessionId,
        reason: "tab_closed",
      },
    });
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== "object") {
      sendResponse({ ok: false, error: "Invalid message" });
      return;
    }

    if (message.type === "chatgpt.event") {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) {
        await recordAndForwardEvent(tabId, message.event, {
          title: message.title || sender.tab?.title,
          url: message.url || sender.tab?.url,
          media: message.media,
        });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "chatgpt.register") {
      const tabId = sender.tab?.id;
      if (tabId !== undefined && message.sessionId) {
        const state = await getState();
        const sessions = { ...(state.sessions || {}) };
        sessions[String(tabId)] = {
          tabId,
          sessionId: message.sessionId,
          title: message.title || sender.tab?.title || AGENT_NAME,
          url: message.url || sender.tab?.url || "",
          state: message.state || "idle",
          updatedAt: Date.now(),
        };
        await patchState({ sessions });
        await rememberSessionLink(message.sessionId, message.url || sender.tab?.url, message.title || sender.tab?.title || AGENT_NAME);
      }
      // A page load/state sync also wakes the service worker; make sure the
      // bridge connection is (re)established without waiting for an alarm.
      void ensureNativeConnected();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "chatgpt.download_media") {
      const files = await downloadMediaItems(message.sessionId || "default", message.media || []);
      sendResponse({ ok: true, files });
      return;
    }

    if (message.type === "chatgpt.hud_call") {
      const res = await callHud(message.method, message.arguments || {});
      sendResponse(res);
      return;
    }

    if (message.type === "popup.inject_hud_context") {
      const hudRes = await callHud("list_sessions", { scope: "recent" });
      if (!hudRes.ok) {
        sendResponse({ ok: false, error: hudRes.error || "Failed to fetch Agent HUD sessions" });
        return;
      }
      const text = formatHudContextPrompt(hudRes.result);
      const sessions = Array.isArray(hudRes.result?.sessions)
        ? hudRes.result.sessions
        : Array.isArray(hudRes.result)
          ? hudRes.result
          : [];
      const tab = await findTargetTab(message.sessionId);
      if (tab && tab.id !== undefined) {
        try {
          const fillRes = await sendMessageWithAutoInject(tab.id, {
            type: "chatgpt.command",
            command: { action: "fill_composer", text },
          });
          if (fillRes?.ok) {
            sendResponse({ ok: true, injected: true, text, sessionCount: sessions.length });
            return;
          }
        } catch {
          // Fall through so popup can copy to clipboard.
        }
      }
      sendResponse({ ok: true, injected: false, text, sessionCount: sessions.length });
      return;
    }

    if (message.type === "popup.get_status") {
      await ensureNativeConnected();
      const state = await getState();
      sendResponse(state);
      return;
    }

    if (message.type === "popup.ping") {
      const res = await pingNativeHost();
      sendResponse(res);
      return;
    }

    if (message.type === "popup.reconnect") {
      if (nativePort) {
        try {
          nativePort.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        nativePort = null;
      }
      const ok = await ensureNativeConnected();
      sendResponse({ ok });
      return;
    }

    if (message.type === "popup.focus") {
      let tab = null;
      if (message.tabId !== undefined) {
        try {
          tab = await chrome.tabs.get(message.tabId);
        } catch {
          tab = null;
        }
      }
      if (!tab) {
        tab = await findTargetTab(message.sessionId);
      }
      const res = await focusTab(tab);
      sendResponse(res);
      return;
    }

    sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
  })();
  return true;
});

void ensureNativeConnected();
