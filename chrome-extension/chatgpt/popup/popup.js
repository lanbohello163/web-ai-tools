const $ = (id) => document.getElementById(id);
let currentTabs = [];
function setText(id, text) { $(id).textContent = text; }
function showToast(text) { setText("toast", text || ""); }
function render(st) {
  const connected = Boolean(st.nativeState === "connected" && st.hudConnected && st.hudEnabled);
  const badge = $("badge");
  if (connected) { badge.textContent = "Connected"; badge.className = "badge ok"; }
  else if (st.nativeState === "connected") { badge.textContent = "Waiting for plugin"; badge.className = "badge warn"; }
  else { badge.textContent = "Disconnected"; badge.className = "badge"; }
  setText("bridge", st.nativeState === "connected" ? "WebSocket 127.0.0.1:17901" : "Offline");
  setText("status", connected ? "已连接，ChatGPT / Dot 工具可用" : st.nativeState === "connected" ? "等待握手" : "启动一个启用了插件的 Mira 助手会话");
  if (st.lastError) { $("error-row").hidden = false; setText("error", st.lastError); } else { $("error-row").hidden = true; }
  const tabs = Object.values(st.sessions || {}).filter((t) => t && typeof t.tabId === "number");
  currentTabs = tabs;
  setText("count", String(tabs.length));
  const list = $("sessions");
  list.textContent = "";
  if (!tabs.length) { const li = document.createElement("li"); li.className = "empty"; li.textContent = "没有打开的 ChatGPT 标签页"; list.appendChild(li); return; }
  for (const t of tabs) {
    const li = document.createElement("li");
    const title = document.createElement("div"); title.className = "s-title"; title.textContent = t.title || "ChatGPT";
    const meta = document.createElement("div"); meta.className = "s-meta"; meta.textContent = (t.sessionId || "(未识别)") + " · " + (t.state || "idle");
    li.appendChild(title); li.appendChild(meta);
    li.addEventListener("click", () => { void chrome.runtime.sendMessage({ type: "popup.focus", tabId: t.tabId }); });
    list.appendChild(li);
  }
}
async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup.get_status" });
    render(res?.state || res || {});
  } catch (err) { showToast(String(err?.message || err)); }
}
$("ping").addEventListener("click", () => { void refresh(); });
$("reconnect").addEventListener("click", () => {
  void (async () => {
    $("reconnect").disabled = true; showToast("正在重连…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "popup.reconnect" });
      showToast(res?.ok ? "已重连" : "尚未连上，请确认 Mira 助手会话已启用插件");
      await refresh();
    } catch (err) { showToast(String(err?.message || err)); }
    finally { $("reconnect").disabled = false; }
  })();
});
void refresh();
setInterval(() => { void refresh(); }, 3000);
