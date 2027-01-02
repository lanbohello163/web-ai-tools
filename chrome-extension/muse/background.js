/**
 * Muse Web Tool Bridge — MV3 Service Worker
 *
 * Drives Meta Muse tabs (muse.ai) for the Muse Web Tool Mira plugin.
 * The plugin's MCP server listens on 127.0.0.1:17899 and exposes
 * muse_ask / muse_reply / muse_sessions / muse_status to Mira assistants.
 * Protocol v1 JSON messages are exchanged over a local WebSocket.
 */

const PRIMARY_HOST_NAME = "muse-web-tool";
const FALLBACK_HOST_NAME = "muse-web-tool";
const BRIDGE_WS_URL = "ws://127.0.0.1:17899/ws?token=muse-web-tool-v1";
const ALARM_RECONNECT = "muse-native-reconnect";
const ALARM_HEALTH = "muse-native-health";
const MUSE_ORIGIN = "https://muse.ai/";
const MUSE_URL_PATTERN = "https://muse.ai/*";

const AGENT_ID = "muse-web-tool";
const AGENT_NAME = "Muse";
const PROTOCOL_VERSION = 1;
const CAPABILITIES = {
  send: true,
  start: true,
  interrupt: true,
  focus: true,
  quota: true,
  hud_call: true,
  files: true,
  downloads: true,
  auto_tabs: true,
};

const HUD_CALL_TIMEOUT_MS = 20000;

const STORAGE_KEYS = {
  STATUS: "bridgeStatus",
  SESSIONS: "museSessions",
  LAST_QUOTA: "lastQuota",
  ICON_DATA_URL: "iconDataUrl",
};

/** Small wrapper so the existing sendToNative() code can talk over WebSocket. */
let nativePort = null;
let wsSocket = null;
let connectPromise = null;
let bridgeFeatures = new Set();

/** Ephemeral in-flight hud_call promise resolvers (cleared on disconnect/timeout). */
const pendingHudCalls = new Map();

function rejectAllPendingHudCalls(reason) {
  for (const [id, entry] of pendingHudCalls) {
    clearTimeout(entry.timer);
    entry.resolve({
      type: "hud_result",
      id,
      ok: false,
      error: reason,
    });
  }
  pendingHudCalls.clear();
}

async function sendHudCall(method, args = {}) {
  const connected = await ensureNativeConnection(false);
  const id = `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (!connected || !nativePort) {
    return {
      type: "hud_result",
      id,
      ok: false,
      error: "Agent HUD bridge is not connected",
    };
  }

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingHudCalls.delete(id);
      resolve({
        type: "hud_result",
        id,
        ok: false,
        error: `Timed out waiting for Agent HUD response to ${method}`,
      });
    }, HUD_CALL_TIMEOUT_MS);

    pendingHudCalls.set(id, { resolve, timer });
    const sent = sendToNative({
      type: "hud_call",
      id,
      method,
      arguments: args && typeof args === "object" ? args : {},
    });
    if (!sent) {
      clearTimeout(timer);
      pendingHudCalls.delete(id);
      resolve({
        type: "hud_result",
        id,
        ok: false,
        error: "Failed to send hud_call to Agent HUD",
      });
    }
  });
}

function formatHudContextPrompt(listResult) {
  const sessions = Array.isArray(listResult?.sessions)
    ? listResult.sessions
    : Array.isArray(listResult)
      ? listResult
      : [];
  const lines = [
    "[Agent HUD Context]",
    "You can control local AI agents via Agent HUD by outputting a fenced ```agenthud JSON block. The user will click 'Run in Agent HUD' to approve and execute it.",
    "",
    "Supported methods:",
    '- `list_sessions`: `{"method":"list_sessions","arguments":{"scope":"recent"}}`',
    '- `send_message`: `{"method":"send_message","arguments":{"to":"<session_id>","text":"..."}}`',
    '- `start_session`: `{"method":"start_session","arguments":{"agent":"<agent>","cwd":"<path>","text":"..."}}`',
    '- `get_message`: `{"method":"get_message","arguments":{"id":"<message_id>"}}`',
    '- `list_models`: `{"method":"list_models","arguments":{}}`',
    "",
  ];
  if (sessions.length > 0) {
    lines.push("Active / recent Agent HUD sessions:");
    for (const s of sessions.slice(0, 12)) {
      const id = s.id || s.session_id || s.sessionId || "unknown";
      const agent = s.agent?.name || s.agent?.id || s.agent || "";
      const title = (s.title || s.name || "").replace(/\s+/g, " ").trim();
      const status = s.delivery?.status || s.status || "";
      const parts = [id, agent, title, status ? `(${status})` : ""].filter(Boolean);
      lines.push(`- ${parts.join(" · ")}`);
    }
  } else {
    lines.push("No recent Agent HUD sessions reported yet (you can run `list_sessions` or `start_session`).");
  }
  lines.push("");
  return lines.join("\n");
}

function detectBrowserName() {
  const ua = globalThis.navigator?.userAgent || "";
  if (/Edg\//i.test(ua)) return "Edge";
  if (/OPR\//i.test(ua)) return "Opera";
  if (/Brave/i.test(ua)) return "Brave";
  if (/Chrome\//i.test(ua)) return "Chrome";
  return "Chromium";
}

async function loadIconDataUrl() {
  const cached = await readSessionStorage(STORAGE_KEYS.ICON_DATA_URL, null);
  if (typeof cached === "string" && cached.startsWith("data:image/png;base64,")) {
    return cached;
  }
  try {
    const resp = await fetch(chrome.runtime.getURL("icons/icon-48.png"));
    if (!resp.ok) return undefined;
    const buf = new Uint8Array(await resp.arrayBuffer());
    let binary = "";
    for (let i = 0; i < buf.length; i++) {
      binary += String.fromCharCode(buf[i]);
    }
    const dataUrl = `data:image/png;base64,${btoa(binary)}`;
    await writeSessionStorage({ [STORAGE_KEYS.ICON_DATA_URL]: dataUrl });
    return dataUrl;
  } catch (err) {
    console.warn("[agent-hud-muse] failed to load icon-48.png:", err);
    return undefined;
  }
}

async function buildHelloPayload() {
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
    capabilities: CAPABILITIES,
  };
}

async function readSessionStorage(key, fallback) {
  try {
    const res = await chrome.storage.session.get(key);
    return res[key] !== undefined ? res[key] : fallback;
  } catch (err) {
    console.warn("[agent-hud-muse] storage.session.get failed:", err);
    return fallback;
  }
}

async function writeSessionStorage(patch) {
  try {
    await chrome.storage.session.set(patch);
  } catch (err) {
    console.warn("[agent-hud-muse] storage.session.set failed:", err);
  }
}

async function getBridgeStatus() {
  return await readSessionStorage(STORAGE_KEYS.STATUS, {
    nativeConnected: false,
    hudConnected: false,
    enabled: false,
    hostName: null,
    fallbackMode: false,
    socketPath: null,
    lastError: null,
    lastPingAt: null,
    updatedAt: null,
  });
}

async function updateBridgeStatus(partial) {
  const current = await getBridgeStatus();
  const next = {
    ...current,
    ...partial,
    updatedAt: Date.now(),
  };
  await writeSessionStorage({ [STORAGE_KEYS.STATUS]: next });
  await refreshBadge(next);
  return next;
}

async function refreshBadge(status) {
  try {
    if (status.nativeConnected && status.hudConnected && status.enabled) {
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
    } else if (status.nativeConnected && status.hudConnected && !status.enabled) {
      await chrome.action.setBadgeText({ text: "NEW" });
      await chrome.action.setBadgeBackgroundColor({ color: "#38bdf8" });
    } else if (status.nativeConnected) {
      await chrome.action.setBadgeText({ text: "HK" });
      await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
    } else {
      await chrome.action.setBadgeText({ text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
    }
  } catch (err) {
    console.warn("[agent-hud-muse] badge update failed:", err);
  }
}

async function getSessionsMap() {
  return await readSessionStorage(STORAGE_KEYS.SESSIONS, {});
}

async function upsertSession(tabId, info) {
  const sessions = await getSessionsMap();
  const key = String(tabId);
  sessions[key] = {
    ...(sessions[key] || {}),
    ...info,
    tabId,
    updatedAt: Date.now(),
  };
  await writeSessionStorage({ [STORAGE_KEYS.SESSIONS]: sessions });
  if (info && info.sessionId) {
    await rememberSessionLink(info.sessionId, info.url || sessions[key].url, info.title || sessions[key].title);
  }
  return sessions[key];
}

async function removeSession(tabId) {
  const sessions = await getSessionsMap();
  const key = String(tabId);
  const removed = sessions[key] || null;
  if (removed) {
    delete sessions[key];
    await writeSessionStorage({ [STORAGE_KEYS.SESSIONS]: sessions });
  }
  return removed;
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
    console.warn("[agent-hud-muse] rememberSessionLink failed:", err);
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

async function scheduleReconnect(delayMinutes = 0.25) {
  try {
    await chrome.alarms.create(ALARM_RECONNECT, { delayInMinutes: delayMinutes });
  } catch (err) {
    console.warn("[agent-hud-muse] alarm create failed:", err);
  }
}

async function ensureHealthAlarm() {
  try {
    const existing = await chrome.alarms.get(ALARM_HEALTH);
    if (!existing) {
      await chrome.alarms.create(ALARM_HEALTH, { periodInMinutes: 1 });
    }
  } catch (err) {
    console.warn("[agent-hud-muse] health alarm setup failed:", err);
  }
}

async function connectToHost(hostName, _allowFallback) {
  if (wsSocket) {
    if (wsSocket.readyState === WebSocket.OPEN) return true;
    if (wsSocket.readyState === WebSocket.CONNECTING && connectPromise) return await connectPromise;
  }
  if (connectPromise) return await connectPromise;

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
      void updateBridgeStatus({
        nativeConnected: false,
        hudConnected: false,
        enabled: false,
        hostName: null,
        lastError: String(err?.message || err),
      });
      void scheduleReconnect(0.25);
      finish(false);
      return;
    }

    wsSocket = ws;
    nativePort = {
      postMessage(payload) {
        if (ws.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not open");
        ws.send(JSON.stringify(payload));
      },
      disconnect() {
        try { ws.close(); } catch { /* ignore */ }
      },
    };

    timer = setTimeout(() => {
      if (wsSocket === ws && ws.readyState !== WebSocket.OPEN) {
        void updateBridgeStatus({
          nativeConnected: false,
          hudConnected: false,
          enabled: false,
          hostName: null,
          lastError: "Timed out connecting to Muse Web Tool bridge (127.0.0.1:17899)",
        });
        finish(false);
      }
    }, 5000);

    ws.addEventListener("open", () => {
      if (wsSocket !== ws) return;
      void (async () => {
        await chrome.alarms.clear(ALARM_RECONNECT);
        await updateBridgeStatus({
          nativeConnected: true,
          hudConnected: false,
          enabled: false,
          hostName,
          lastError: null,
        });
        try {
          ws.send(JSON.stringify(await buildHelloPayload()));
        } catch (err) {
          console.warn("[muse-web-tool] hello send failed:", err);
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
      void updateBridgeStatus({
        nativeConnected: false,
        hudConnected: false,
        enabled: false,
        hostName: null,
        lastError: "Cannot reach Muse Web Tool bridge at 127.0.0.1:17899 (start a Mira assistant session with the plugin enabled)",
      });
    });

    ws.addEventListener("close", () => {
      if (wsSocket !== ws) return;
      wsSocket = null;
      nativePort = null;
      bridgeFeatures = new Set();
      rejectAllPendingHudCalls("Muse Web Tool bridge disconnected");
      void updateBridgeStatus({
        nativeConnected: false,
        hudConnected: false,
        enabled: false,
        hostName: null,
        lastError: "Muse Web Tool bridge disconnected",
      });
      void scheduleReconnect(0.25);
      // Fast retry while the service worker is still alive; the alarm is the durable fallback.
      setTimeout(() => { void ensureNativeConnection(false); }, 3000);
      finish(false);
    });
  }).finally(() => {
    connectPromise = null;
  });

  return await connectPromise;
}

async function ensureNativeConnection(force = false) {
  if (wsSocket && wsSocket.readyState === WebSocket.OPEN) {
    return true;
  }
  if (wsSocket && wsSocket.readyState === WebSocket.CONNECTING) {
    return connectPromise ? await connectPromise : true;
  }
  if (wsSocket && force) {
    try {
      wsSocket.close();
    } catch {
      // ignore
    }
    wsSocket = null;
    nativePort = null;
  }
  return await connectToHost(PRIMARY_HOST_NAME, true);
}

function sendToNative(payload) {
  if (!nativePort) {
    return false;
  }
  try {
    nativePort.postMessage(payload);
    return true;
  } catch (err) {
    console.warn("[muse-web-tool] postMessage to local bridge failed:", err);
    nativePort = null;
    wsSocket = null;
    void (async () => {
      await updateBridgeStatus({
        nativeConnected: false,
        hudConnected: false,
        enabled: false,
        hostName: null,
        lastError: String(err?.message || err),
      });
      await scheduleReconnect(0.25);
    })();
    return false;
  }
}

async function sendUpstream(payload) {
  const connected = await ensureNativeConnection(false);
  if (!connected) {
    return false;
  }
  return sendToNative(payload);
}

async function handleNativeMessage(message, hostName) {
  if (!message || typeof message !== "object") return;

  switch (message.type) {
    case "hello_ack": {
      const ok = Boolean(message.ok);
      const enabled = message.enabled !== undefined ? Boolean(message.enabled) : ok;
      bridgeFeatures = new Set(
        Array.isArray(message.features) ? message.features.map(String) : [],
      );
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected: ok,
        enabled,
        hostName,
        fallbackMode: false,
        lastPingAt: Date.now(),
        lastError: ok ? null : message.error || "Handshake rejected by Agent HUD",
      });
      break;
    }
    case "status": {
      if (message.enabled !== undefined) {
        await updateBridgeStatus({
          nativeConnected: true,
          hudConnected: true,
          enabled: Boolean(message.enabled),
          hostName,
          lastError: null,
        });
      }
      break;
    }
    case "bridge_status": {
      const hudConnected = Boolean(message.hud_connected);
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected,
        enabled: message.enabled !== undefined ? Boolean(message.enabled) : hudConnected,
        hostName,
        fallbackMode: Boolean(message.fallback_mode),
        socketPath: message.socket_path || null,
        lastError: message.error || null,
      });
      break;
    }
    case "pong": {
      const hudConnected = Boolean(message.hud_connected);
      await updateBridgeStatus({
        nativeConnected: true,
        hudConnected,
        enabled: message.enabled !== undefined ? Boolean(message.enabled) : hudConnected,
        hostName,
        fallbackMode: Boolean(message.fallback_mode),
        socketPath: message.socket_path || null,
        lastPingAt: Date.now(),
        lastError: null,
      });
      break;
    }
    case "hud_result": {
      const id = message.id;
      const pending = id ? pendingHudCalls.get(id) : null;
      if (pending) {
        pendingHudCalls.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(message);
      }
      break;
    }
    case "command": {
      const result = await executeDownstreamCommand(message);
      await sendUpstream(result);
      break;
    }
    default:
      break;
  }
}

async function findMuseTabs() {
  try {
    return await chrome.tabs.query({ url: MUSE_URL_PATTERN });
  } catch (err) {
    console.warn("[agent-hud-muse] tabs.query failed:", err);
    return [];
  }
}

function isLikelyLandingPage(tab, rec) {
  const title = (rec?.title || tab?.title || "").trim();
  return /Your Personal AI Agent from Meta|Sign in|Log in|登录|登入/i.test(title);
}

async function rankMuseTabs(sessionId) {
  const tabs = await findMuseTabs();
  if (!tabs.length) return [];

  const sessions = await getSessionsMap();
  const specificId = sessionId && sessionId !== "default" ? sessionId : "";

  const scored = tabs.map((tab) => {
    const rec = sessions[String(tab.id)] || null;
    let score = 0;

    if (specificId) {
      if (rec && rec.sessionId === specificId) score += 1000;
      else if (tab.url && tab.url.includes(specificId)) score += 900;
    }

    if (isLikelyLandingPage(tab, rec)) {
      score -= 500;
    } else {
      score += 200;
    }

    const title = (rec?.title || tab.title || "").trim();
    if (/^Chat\b|Muse/i.test(title) && !isLikelyLandingPage(tab, rec)) {
      score += 100;
    }
    if (rec?.sessionId) score += 50;
    if (tab.active) score += 25;

    return { tab, score, updatedAt: rec?.updatedAt || 0 };
  });

  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return scored.map((entry) => entry.tab);
}

async function resolveTargetTab(sessionId) {
  const ranked = await rankMuseTabs(sessionId);
  return ranked[0] || null;
}

function isRetryableTabError(errorText) {
  return /Could not find visible Muse message composer|Failed to (?:inject\/)?reach Muse tab|Empty response from Muse tab|No active generation/i.test(
    String(errorText || ""),
  );
}

async function dispatchAcrossMuseTabs(sessionId, payload, activate = false) {
  const ranked = await rankMuseTabs(sessionId);
  if (!ranked.length) {
    return {
      tab: null,
      resp: { ok: false, error: "No open Meta Muse tab found" },
    };
  }

  let lastResult = { tab: ranked[0], resp: { ok: false, error: "No open Meta Muse tab found" } };
  for (const tab of ranked) {
    if (activate) {
      try {
        await chrome.tabs.update(tab.id, { active: true });
      } catch {
        // ignore tab activation failure; sending can still work
      }
    }
    if (tab.status && tab.status !== "complete") {
      await waitForTabComplete(tab.id, 15000);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const resp = await sendTabCommand(tab.id, payload);
    lastResult = { tab, resp };
    if (resp?.ok) {
      return lastResult;
    }
    if (!isRetryableTabError(resp?.error)) {
      return lastResult;
    }
  }
  return lastResult;
}

async function waitForTabComplete(tabId, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") {
        return tab;
      }
    } catch {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

async function sendTabCommand(tabId, payload) {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, payload);
    return resp || { ok: false, error: "Empty response from Muse tab" };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/Receiving end does not exist|Could not establish connection/i.test(msg)) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content/muse-adapter.js"],
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const retryResp = await chrome.tabs.sendMessage(tabId, payload);
        return retryResp || { ok: false, error: "Empty response from Muse tab after inject" };
      } catch (injectErr) {
        return {
          ok: false,
          error: `Failed to inject/reach Muse tab ${tabId}: ${injectErr?.message || injectErr}`,
        };
      }
    }
    return {
      ok: false,
      error: `Failed to reach Muse tab ${tabId}: ${msg}`,
    };
  }
}

async function findOpenMuseTabForSession(sessionId) {
  const tabs = await findMuseTabs();
  if (tabs.length === 0) return null;
  const sessions = await getSessionsMap();
  const rawId = sessionId.startsWith("muse-") ? sessionId.slice(5) : sessionId;
  for (const tab of tabs) {
    const rec = sessions[String(tab.id)];
    if (rec && rec.sessionId === sessionId) return tab;
    const url = String(tab.url || "");
    if (url.includes(sessionId) || (rawId && rawId.length >= 4 && url.includes(rawId))) return tab;
  }
  return null;
}

async function openMuseTabForUrl(url) {
  try {
    const tab = await chrome.tabs.create({ url: url || MUSE_ORIGIN, active: true });
    if (!tab || tab.id === undefined) return null;
    await waitForTabComplete(tab.id, 20000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return tab;
  } catch (err) {
    console.warn("[agent-hud-muse] openMuseTabForUrl failed:", err);
    return null;
  }
}

function sanitizePathSegment(raw, fallback) {
  const cleaned = String(raw || "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .replace(/_{2,}/g, "_")
    .slice(0, 80);
  return cleaned || fallback;
}

function waitForDownloadComplete(downloadId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve({ ok, error: err });
    };

    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === "complete") {
        finish(true, null);
      } else if (delta.state?.current === "interrupted") {
        finish(false, delta.error?.current || "Download interrupted");
      }
    };

    const timer = setTimeout(() => {
      finish(false, "Download timed out");
    }, timeoutMs);

    chrome.downloads.onChanged.addListener(onChanged);

    void (async () => {
      try {
        const [item] = await chrome.downloads.search({ id: downloadId });
        if (item?.state === "complete") {
          finish(true, null);
        } else if (item?.state === "interrupted") {
          finish(false, item.error || "Download interrupted");
        }
      } catch {
        // ignore; wait for onChanged or timeout
      }
    })();
  });
}

function inferFileExtension(mime, kind) {
  const map = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "application/pdf": "pdf",
  };
  const fromMime = map[(mime || "").toLowerCase().split(";")[0].trim()];
  if (fromMime) return fromMime;
  if (kind === "image") return "png";
  if (kind === "video") return "mp4";
  return "bin";
}

async function downloadMediaDescriptors(mediaList, sessionId) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) {
    return [];
  }
  const safeSession = sanitizePathSegment(sessionId, "default");
  const downloaded = [];

  for (const entry of mediaList.slice(0, 8)) {
    if (!entry || typeof entry.url !== "string") continue;
    if (!/^(?:https?:|data:)/i.test(entry.url)) continue;

    let safeName = sanitizePathSegment(entry.name, `media_${Date.now()}`);
    if (!/\.[a-zA-Z0-9]{1,6}$/.test(safeName)) {
      safeName = `${safeName}.${inferFileExtension(entry.mime, entry.kind)}`;
    }
    const relPath = `web-ai-tools/${AGENT_ID}/${safeSession}/${safeName}`;

    try {
      const downloadId = await chrome.downloads.download({
        url: entry.url,
        filename: relPath,
        saveAs: false,
        conflictAction: "uniquify",
      });
      if (typeof downloadId !== "number") {
        console.warn("[agent-hud-muse] chrome.downloads.download returned no id for:", relPath);
        continue;
      }

      const outcome = await waitForDownloadComplete(downloadId, 30000);
      if (!outcome.ok) {
        console.warn("[agent-hud-muse] media download did not complete:", relPath, outcome.error);
        continue;
      }

      const [item] = await chrome.downloads.search({ id: downloadId });
      if (item?.filename) {
        downloaded.push({
          path: item.filename,
          name: safeName,
          mime: item.mime || entry.mime || undefined,
          kind: entry.kind || "file",
        });
      }
    } catch (err) {
      console.warn("[agent-hud-muse] media download failed:", relPath, err);
    }
  }

  return downloaded;
}

async function executeDownstreamCommand(cmd) {
  const id = cmd.id || `cmd_${Date.now()}`;
  const action = cmd.action;

  try {
    if (action === "focus") {
      const tab = await resolveTargetTab(cmd.session_id);
      if (!tab) {
        return {
          type: "command_result",
          id,
          ok: false,
          session_id: cmd.session_id || "",
          error: "No open Meta Muse tab found",
        };
      }
      await chrome.tabs.update(tab.id, { active: true });
      if (typeof tab.windowId === "number") {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      const sessions = await getSessionsMap();
      const sid = sessions[String(tab.id)]?.sessionId || cmd.session_id || "";
      return {
        type: "command_result",
        id,
        ok: true,
        session_id: sid,
      };
    }

    if (action === "list_sessions") {
      const tabs = await findMuseTabs();
      const sessions = await getSessionsMap();
      const ranked = await rankMuseTabs("");
      const rankIndex = new Map(ranked.map((t, i) => [t.id, i]));
      const rows = tabs
        .map((tab) => {
          const rec = sessions[String(tab.id)] || {};
          return {
            tab_id: tab.id,
            session_id: rec.sessionId || "",
            title: rec.title || tab.title || "Meta Muse",
            url: rec.url || tab.url || MUSE_ORIGIN,
            state: rec.state || "ready",
            active: Boolean(tab.active),
            rank: rankIndex.get(tab.id) ?? 999,
          };
        })
        .sort((a, b) => a.rank - b.rank);
      return {
        type: "command_result",
        id,
        ok: true,
        session_id: "",
        sessions: rows,
      };
    }

    if (action === "start_session") {
      const ranked = await rankMuseTabs(cmd.session_id);
      let tab = null;
      let resp = null;
      const startPayload = {
        type: "muse_command",
        action: "start_session",
        text: cmd.text || "",
        title: cmd.title || "",
        freshTab: false,
        attachments: Array.isArray(cmd.attachments) ? cmd.attachments : [],
      };

      if (ranked.length === 0) {
        tab = await chrome.tabs.create({ url: MUSE_ORIGIN, active: true });
        await waitForTabComplete(tab.id);
        resp = await sendTabCommand(tab.id, { ...startPayload, freshTab: true });
      } else {
        const res = await dispatchAcrossMuseTabs(cmd.session_id, startPayload, true);
        tab = res.tab;
        resp = res.resp;
      }

      if (tab && resp.ok && resp.session_id) {
        await upsertSession(tab.id, {
          sessionId: resp.session_id,
          title: resp.title || cmd.title || tab.title || "Muse",
          url: resp.url || tab.url || MUSE_ORIGIN,
        });
      }

      return {
        type: "command_result",
        id,
        ok: Boolean(resp.ok),
        session_id: resp.session_id || "",
        error: resp.ok ? undefined : resp.error || "start_session failed",
      };
    }

    if (
      action === "send_message" ||
      action === "interrupt" ||
      action === "sync_quota"
    ) {
      const payload = {
        type: "muse_command",
        action,
        session_id: cmd.session_id || "",
        text: cmd.text || "",
        title: cmd.title || "",
        attachments: Array.isArray(cmd.attachments) ? cmd.attachments : [],
      };
      const requestedSid =
        action === "send_message" && cmd.session_id && cmd.session_id !== "default" && cmd.session_id !== "new"
          ? String(cmd.session_id)
          : "";
      let directTab = null;
      if (action === "send_message") {
        const openTabs = await findMuseTabs();
        if (openTabs.length === 0) {
          const storedUrl = requestedSid ? await lookupSessionLink(requestedSid) : null;
          if (requestedSid && !storedUrl) {
            return {
              type: "command_result",
              id,
              ok: false,
              session_id: requestedSid,
              error: `Muse 会话 ${requestedSid} 的标签页没有打开，也没有记录过它的链接，无法自动重开。请先在 Chrome 打开这个会话，或改用 new_chat:true 新建对话。`,
            };
          }
          directTab = await openMuseTabForUrl(storedUrl || MUSE_ORIGIN);
          if (!directTab) {
            return {
              type: "command_result",
              id,
              ok: false,
              session_id: requestedSid,
              error: "Timed out opening Muse tab",
            };
          }
        } else if (requestedSid) {
          const openMatch = await findOpenMuseTabForSession(requestedSid);
          if (!openMatch) {
            const storedUrl = await lookupSessionLink(requestedSid);
            if (storedUrl) {
              directTab = await openMuseTabForUrl(storedUrl);
              if (!directTab) {
                return {
                  type: "command_result",
                  id,
                  ok: false,
                  session_id: requestedSid,
                  error: "Timed out opening Muse tab",
                };
              }
            }
          }
        }
      }

      let tab = null;
      let resp = null;
      if (directTab) {
        tab = directTab;
        resp = await sendTabCommand(tab.id, payload);
      } else {
        ({ tab, resp } = await dispatchAcrossMuseTabs(cmd.session_id, payload, action === "send_message"));
      }

      if (!tab) {
        return {
          type: "command_result",
          id,
          ok: false,
          session_id: cmd.session_id || "",
          error: "No open Meta Muse tab found",
        };
      }

      if (action === "send_message" && resp?.ok) {
        await upsertSession(tab.id, {
          sessionId: resp.session_id || cmd.session_id || "",
          title: resp.title || tab.title || "Muse",
          url: resp.url || tab.url || MUSE_ORIGIN,
        });
      }

      if (action === "sync_quota" && resp.ok && resp.quota) {
        await writeSessionStorage({ [STORAGE_KEYS.LAST_QUOTA]: resp.quota });
        await sendUpstream({
          type: "quota",
          provider: "muse",
          quota: resp.quota,
        });
      }

      return {
        type: "command_result",
        id,
        ok: Boolean(resp.ok),
        session_id: resp.session_id || cmd.session_id || "",
        error: resp.ok ? undefined : resp.error || `${action} failed`,
      };
    }

    return {
      type: "command_result",
      id,
      ok: false,
      session_id: cmd.session_id || "",
      error: `Unsupported action: ${String(action)}`,
    };
  } catch (err) {
    return {
      type: "command_result",
      id,
      ok: false,
      session_id: cmd.session_id || "",
      error: String(err?.message || err),
    };
  }
}

// --- Chrome Event Listeners ---

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await ensureHealthAlarm();
    await ensureNativeConnection(false);
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await ensureHealthAlarm();
    await ensureNativeConnection(false);
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    if (alarm.name === ALARM_RECONNECT || alarm.name === ALARM_HEALTH) {
      const status = await getBridgeStatus();
      await ensureNativeConnection(false);
      if (nativePort && status.hostName === FALLBACK_HOST_NAME) {
        sendToNative({ type: "ping", ts: Date.now() });
      }
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const removed = await removeSession(tabId);
    if (removed && removed.sessionId) {
      await sendUpstream({
        type: "event",
        event: {
          type: "session.ended",
          session_id: removed.sessionId,
          reason: "tab_closed",
        },
      });
    }
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (!message || typeof message !== "object") {
        sendResponse({ ok: false, error: "Invalid message" });
        return;
      }

      // Messages from content script
      if (message.type === "muse_event" && message.event) {
        // Older bridges resolve every completion they see. Do not forward a
        // provisional completion to them; they only understand the final one.
        if (message.event.final === false && !bridgeFeatures.has("completion-final")) {
          sendResponse({ ok: true, skipped: true });
          return;
        }
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") {
          await upsertSession(tabId, {
            sessionId: message.event.session_id || "",
            title: message.event.title || sender.tab?.title || "Muse",
            url: sender.tab?.url || MUSE_ORIGIN,
            state: message.state || message.event.type,
          });
        }
        const forwarded = await sendUpstream({
          type: "event",
          event: message.event,
        });
        sendResponse({ ok: forwarded });
        return;
      }

      if (message.type === "muse_session_sync") {
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") {
          await upsertSession(tabId, {
            sessionId: message.session_id || "",
            title: message.title || sender.tab?.title || "Muse",
            url: message.url || sender.tab?.url || MUSE_ORIGIN,
            state: message.state || "idle",
          });
        }
        // A page load/state sync also wakes the service worker; make sure the
        // bridge connection is (re)established without waiting for an alarm.
        void ensureNativeConnection(false);
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "muse_quota" && message.quota) {
        await writeSessionStorage({ [STORAGE_KEYS.LAST_QUOTA]: message.quota });
        const forwarded = await sendUpstream({
          type: "quota",
          provider: "muse",
          quota: message.quota,
        });
        sendResponse({ ok: forwarded });
        return;
      }

      if (message.type === "muse_download_media" && Array.isArray(message.media)) {
        const files = await downloadMediaDescriptors(
          message.media,
          message.session_id || "default",
        );
        sendResponse({ ok: true, files });
        return;
      }

      if (message.type === "muse_hud_call") {
        const res = await sendHudCall(message.method, message.arguments || {});
        sendResponse(res);
        return;
      }

      // Messages from popup UI
      if (message.type === "popup_inject_hud_context") {
        const res = await sendHudCall("list_sessions", { scope: "recent" });
        if (!res.ok) {
          sendResponse({
            ok: false,
            error: res.error || "Failed to list Agent HUD sessions",
          });
          return;
        }
        const text = formatHudContextPrompt(res.result);
        const { tab, resp: tabResp } = await dispatchAcrossMuseTabs(
          message.sessionId || "",
          {
            type: "muse_command",
            action: "inject_context",
            text,
          },
        );
        if (!tab) {
          sendResponse({
            ok: true,
            injected: false,
            text,
            error: "No open Meta Muse tab found",
          });
          return;
        }
        sendResponse({
          ok: true,
          injected: Boolean(tabResp?.ok),
          text,
          error: tabResp?.ok ? undefined : tabResp?.error,
        });
        return;
      }

      if (message.type === "popup_get_status") {
        await ensureNativeConnection(false);
        const [status, sessions, lastQuota, tabs] = await Promise.all([
          getBridgeStatus(),
          getSessionsMap(),
          readSessionStorage(STORAGE_KEYS.LAST_QUOTA, null),
          findMuseTabs(),
        ]);

        // Reconcile open Muse tabs with tracked sessions
        const activeTabs = tabs.map((tab) => {
          const rec = sessions[String(tab.id)] || {};
          return {
            tabId: tab.id,
            windowId: tab.windowId,
            active: Boolean(tab.active),
            url: tab.url || MUSE_ORIGIN,
            title: rec.title || tab.title || "Meta Muse",
            sessionId: rec.sessionId || "",
            state: rec.state || "ready",
            updatedAt: rec.updatedAt || null,
          };
        });

        sendResponse({
          ok: true,
          status,
          tabs: activeTabs,
          lastQuota,
        });
        return;
      }

      if (message.type === "popup_reconnect") {
        const ok = await ensureNativeConnection(true);
        const status = await getBridgeStatus();
        sendResponse({ ok, status });
        return;
      }

      if (message.type === "popup_ping") {
        const ok = await ensureNativeConnection(false);
        const current = await getBridgeStatus();
        if (ok) {
          if (current.hostName === PRIMARY_HOST_NAME) {
            sendToNative(await buildHelloPayload());
          } else {
            sendToNative({ type: "ping", ts: Date.now() });
          }
        }
        const status = await getBridgeStatus();
        sendResponse({ ok, status });
        return;
      }

      if (message.type === "popup_focus_tab") {
        const tabId = message.tabId;
        if (typeof tabId === "number") {
          const tab = await chrome.tabs.update(tabId, { active: true });
          if (tab && typeof tab.windowId === "number") {
            await chrome.windows.update(tab.windowId, { focused: true });
          }
          sendResponse({ ok: true });
          return;
        }
        const res = await executeDownstreamCommand({
          id: `popup_focus_${Date.now()}`,
          action: "focus",
        });
        sendResponse(res);
        return;
      }

      if (message.type === "popup_sync_quota") {
        const res = await executeDownstreamCommand({
          id: `popup_quota_${Date.now()}`,
          action: "sync_quota",
          session_id: message.sessionId || "",
        });
        const lastQuota = await readSessionStorage(STORAGE_KEYS.LAST_QUOTA, null);
        sendResponse({ ...res, quota: lastQuota });
        return;
      }

      sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});

// Attempt initial connection when SW boots
void (async () => {
  await ensureHealthAlarm();
  await ensureNativeConnection(false);
})();
