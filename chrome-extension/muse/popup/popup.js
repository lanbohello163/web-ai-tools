/**
 * Muse Web Tool Bridge — popup controller.
 */
const overallBadge = document.getElementById("overall-badge");
const nativeStatusEl = document.getElementById("native-status");
const hudStatusEl = document.getElementById("hud-status");
const errorRowEl = document.getElementById("error-row");
const errorTextEl = document.getElementById("error-text");
const tabCountEl = document.getElementById("tab-count");
const sessionsListEl = document.getElementById("sessions-list");
const toastEl = document.getElementById("toast");
const btnPing = document.getElementById("btn-ping");
const btnFocus = document.getElementById("btn-focus");
const btnReconnect = document.getElementById("btn-reconnect");

function showToast(text) {
  toastEl.textContent = text;
}

function renderStatus(data) {
  const status = data?.status || {};
  const tabs = data?.tabs || [];
  const connected = Boolean(status.nativeConnected && status.hudConnected && status.enabled);

  if (connected) {
    overallBadge.textContent = "Connected";
    overallBadge.className = "pill pill-ok";
  } else if (status.nativeConnected) {
    overallBadge.textContent = "Waiting for plugin";
    overallBadge.className = "pill pill-warn";
  } else {
    overallBadge.textContent = "Disconnected";
    overallBadge.className = "pill pill-muted";
  }

  nativeStatusEl.textContent = status.nativeConnected ? "WebSocket 127.0.0.1:17899" : "Offline";
  if (connected) {
    hudStatusEl.textContent = "Connected — ready for Muse tools";
  } else if (status.nativeConnected) {
    hudStatusEl.textContent = "Handshake pending";
  } else {
    hudStatusEl.textContent = "Start a Mira assistant session with the plugin enabled";
  }

  if (status.lastError) {
    errorRowEl.hidden = false;
    errorTextEl.textContent = status.lastError;
  } else {
    errorRowEl.hidden = true;
    errorTextEl.textContent = "";
  }

  tabCountEl.textContent = String(tabs.length);
  sessionsListEl.textContent = "";
  if (!tabs.length) {
    const li = document.createElement("li");
    li.className = "empty";
    li.textContent = "No open muse.ai tabs";
    sessionsListEl.appendChild(li);
    return;
  }
  for (const tab of tabs) {
    const li = document.createElement("li");
    li.className = "session-item";
    const meta = document.createElement("div");
    meta.className = "session-meta";
    const title = document.createElement("div");
    title.className = "session-title";
    title.textContent = tab.title || "Meta Muse";
    const sid = document.createElement("div");
    sid.className = "session-id";
    sid.textContent = tab.sessionId || tab.url;
    const state = document.createElement("span");
    state.className = "session-state";
    state.textContent = tab.active ? `${tab.state} · active` : tab.state;
    meta.appendChild(title);
    meta.appendChild(sid);
    li.appendChild(meta);
    li.appendChild(state);
    li.addEventListener("click", () => {
      void focusTab(tab.tabId);
    });
    sessionsListEl.appendChild(li);
  }
}

async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_get_status" });
    if (res?.ok) renderStatus(res);
    else showToast(res?.error || "Failed to load status");
  } catch (err) {
    showToast(String(err?.message || err));
  }
}

async function focusTab(tabId) {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_focus_tab", tabId });
    showToast(res?.ok ? "Focused Muse tab" : res?.error || "Focus failed");
  } catch (err) {
    showToast(String(err?.message || err));
  }
}

btnPing.addEventListener("click", () => {
  void (async () => {
    btnPing.disabled = true;
    showToast("Testing connection…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "popup_ping" });
      showToast(res?.ok ? "Ping sent" : res?.error || "Bridge offline");
      await new Promise((r) => setTimeout(r, 250));
      await refresh();
    } catch (err) {
      showToast(String(err?.message || err));
    } finally {
      btnPing.disabled = false;
    }
  })();
});

btnFocus.addEventListener("click", () => {
  void focusTab(undefined);
});

btnReconnect.addEventListener("click", () => {
  void (async () => {
    btnReconnect.disabled = true;
    showToast("Reconnecting…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "popup_reconnect" });
      showToast(res?.ok ? "Reconnected" : res?.status?.lastError || "Reconnect failed");
      await refresh();
    } catch (err) {
      showToast(String(err?.message || err));
    } finally {
      btnReconnect.disabled = false;
    }
  })();
});

void refresh();
setInterval(() => { void refresh(); }, 3000);
