const $ = (id) => document.getElementById(id);
let currentTabs = [];
function setText(id, text) { $(id).textContent = text; }
function showToast(text) { setText("toast", text || ""); }
function render(data) {
  const st = data?.state || {};
  const connected = Boolean(st.nativeConnected && st.bridgeConnected);
  const badge = $("badge");
  if (connected) { badge.textContent = "Connected"; badge.className = "badge ok"; }
  else if (st.nativeConnected) { badge.textContent = "Waiting for plugin"; badge.className = "badge warn"; }
  else { badge.textContent = "Disconnected"; badge.className = "badge"; }
  setText("bridge", st.nativeConnected ? "WebSocket 127.0.0.1:17900" : "Offline");
  setText("status", connected ? "已连接，Gemini 工具可用" : st.nativeConnected ? "等待握手" : "启动一个启用了插件的 Mira 助手会话");
  if (st.lastError) { $("error-row").hidden = false; setText("error", st.lastError); } else { $("error-row").hidden = true; }
  const tabs = Object.values(st.tabs || {}).filter((t) => t && typeof t.tabId === "number");
  currentTabs = tabs;
  setText("count", String(tabs.length));
  const list = $("sessions");
  list.textContent = "";
  if (!tabs.length) { const li = document.createElement("li"); li.className = "empty"; li.textContent = "没有打开的 Gemini 标签页"; list.appendChild(li); return; }
  for (const t of tabs) {
    const li = document.createElement("li");
    const title = document.createElement("div"); title.className = "s-title"; title.textContent = t.title || "Gemini";
    const meta = document.createElement("div"); meta.className = "s-meta"; meta.textContent = (t.sessionId || "(未识别)") + " · " + (t.streaming ? "生成中" : "空闲") + (t.pageType && t.pageType !== "chat" ? " · " + t.pageType : "");
    li.appendChild(title); li.appendChild(meta);
    li.addEventListener("click", () => { void chrome.runtime.sendMessage({ type: "popup:focus_tab", tabId: t.tabId }); });
    list.appendChild(li);
  }
}
async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup:get_status" });
    if (res?.ok) render(res); else showToast(res?.error || "读取状态失败");
  } catch (err) { showToast(String(err?.message || err)); }
}
$("ping").addEventListener("click", () => { void refresh(); });
$("reconnect").addEventListener("click", () => {
  void (async () => {
    $("reconnect").disabled = true; showToast("正在重连…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "popup:reconnect" });
      showToast(res?.ok ? "已重连" : "尚未连上，请确认 Mira 助手会话已启用插件");
      await refresh();
    } catch (err) { showToast(String(err?.message || err)); }
    finally { $("reconnect").disabled = false; }
  })();
});
void refresh();
setInterval(() => { void refresh(); }, 3000);
