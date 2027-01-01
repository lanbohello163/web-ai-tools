import http from "node:http";
import crypto from "node:crypto";
import { launchChromeForUrl } from "../browser-launch.mjs";

export const BRIDGE_HOST = "127.0.0.1";
export const BRIDGE_PORT = Number(process.env.CHATGPT_WEB_TOOL_PORT || 17901);
export const BRIDGE_TOKEN = "chatgpt-web-tool-v1";
export const BRIDGE_VERSION = "0.1.0";
const MAX_BODY = 24 * 1024 * 1024;
const MAX_FRAME = 16 * 1024 * 1024;
const MAX_RECENT_COMPLETIONS = 100;
const WAIT_SEC_DEFAULT = 90;
const WAIT_SEC_MAX = 600;
const EMPTY_COMPLETION_GRACE_MS = 8000;
const BROWSER_SITE_URL = "https://chatgpt.com/";
const BROWSER_EXTENSION_NAME = "ChatGPT";
const EXTENSION_LAUNCH_WAIT_MS = 30000;
const BROWSER_LAUNCH_COOLDOWN_MS = 45000;

function hasCompletionContent(ev) {
  const msg = typeof ev?.message === "string" ? ev.message.trim() : "";
  const files = Array.isArray(ev?.files) ? ev.files : [];
  return Boolean(msg) || files.length > 0;
}

function clampWait(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(WAIT_SEC_MAX, Math.round(n)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/*** Minimal RFC6455 connection: text frames, fragmentation, ping/pong, close. */
class WsConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    this.closed = false;
    this.alive = true;
    this.onmessage = null;
    this.onclose = null;
    socket.setNoDelay(true);
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("close", () => this.markClosed());
    socket.on("error", () => this.markClosed());
  }
  isOpen() {
    return !this.closed && !this.socket.destroyed;
  }
  markClosed() {
    if (this.closed) return;
    this.closed = true;
    if (typeof this.onclose === "function") this.onclose();
  }
  sendFrame(opcode, payload = Buffer.alloc(0)) {
    if (!this.isOpen()) return;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch {
      this.markClosed();
    }
  }
  sendJson(obj) {
    this.sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
  }
  ping() {
    this.sendFrame(0x9, Buffer.from("ping"));
  }
  close(code = 1000, reason = "") {
    if (!this.closed) {
      const b = Buffer.alloc(2 + Buffer.byteLength(reason));
      b.writeUInt16BE(code, 0);
      b.write(reason, 2);
      this.sendFrame(0x8, b);
      try { this.socket.end(); } catch { /* ignore */ }
      this.markClosed();
    }
  }
  terminate() {
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.markClosed();
  }
  onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length > MAX_FRAME) {
      this.close(1009, "message too big");
      return;
    }
    this.parse();
  }
  parse() {
    while (true) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) { this.close(1009, "message too big"); return; }
        len = Number(big);
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + len) return;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + len));
      this.buffer = this.buffer.subarray(offset + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      this.handleFrame(fin, opcode, payload);
      if (!this.isOpen()) return;
    }
  }
  handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      if (this.isOpen()) {
        try { this.sendFrame(0x8, payload.subarray(0, 2)); } catch { /* ignore */ }
        try { this.socket.end(); } catch { /* ignore */ }
      }
      this.markClosed();
      return;
    }
    if (opcode === 0x9) { this.sendFrame(0xa, payload); return; }
    if (opcode === 0xa) { this.alive = true; return; }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.deliver(opcode, payload);
      } else {
        this.fragOpcode = opcode;
        this.fragments = [payload];
      }
      return;
    }
    if (opcode === 0x0) {
      if (!this.fragOpcode) return;
      this.fragments.push(payload);
      if (fin) {
        const data = Buffer.concat(this.fragments);
        const originalOpcode = this.fragOpcode;
        this.fragments = [];
        this.fragOpcode = 0;
        this.deliver(originalOpcode, data);
      }
    }
  }
  deliver(opcode, payload) {
    if (opcode !== 0x1) return;
    const text = payload.toString("utf8");
    if (typeof this.onmessage === "function") this.onmessage(text);
  }
}

class BridgeLeader {
  constructor(server) {
    this.isLeader = true;
    this.server = server;
    this.sockets = new Set();
    this.extension = null;
    this.extensionInfo = null;
    this.commandWaiters = new Map();
    this.sessionHistory = new Map();
    this.asksBySession = new Map();
    this.unkeyedAsks = new Set();
    this.recentCompletions = [];
    this.turnStartTimes = new Map();
    this.knownTurnIds = new Set();
    this.nextId = 1;
    this.heartbeatTimer = setInterval(() => this.heartbeat(), 20000);
    if (typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
  }

  heartbeat() {
    for (const ws of this.sockets) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }

  handleUpgrade(req, socket) {
    let url;
    try { url = new URL(req.url || "/", `http://${BRIDGE_HOST}:${BRIDGE_PORT}`); } catch { socket.destroy(); return; }
    const origin = req.headers.origin;
    const originOk = !origin || origin === "null" || String(origin).startsWith("chrome-extension://");
    if (url.pathname !== "/ws" || url.searchParams.get("token") !== BRIDGE_TOKEN || !originOk) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = crypto.createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"));
    const ws = new WsConnection(socket);
    ws.onmessage = (text) => this.onWsMessage(ws, text);
    ws.onclose = () => {
      this.sockets.delete(ws);
      if (this.extension === ws) {
        this.extension = null;
        this.extensionInfo = null;
        this.rejectCommandWaiters("ChatGPT browser extension disconnected");
      }
    };
    this.sockets.add(ws);
  }

  rejectCommandWaiters(message) {
    for (const [id, waiter] of this.commandWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
      this.commandWaiters.delete(id);
    }
  }

  onWsMessage(ws, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "hello") {
      if (this.extension && this.extension !== ws) {
        try { this.extension.close(1000, "replaced"); } catch { /* ignore */ }
      }
      this.extension = ws;
      this.extensionInfo = {
        agentId: msg.agent_id || "",
        name: msg.name || "ChatGPT",
        browser: msg.browser || "",
        version: msg.version || 0,
        extensionId: msg.extension_id || "",
        extensionVersion: msg.extension_version || "",
        capabilities: msg.capabilities || {},
        connectedAt: Date.now(),
      };
      ws.sendJson({
        type: "hello_ack",
        ok: true,
        enabled: true,
        server: "chatgpt-web-tool",
        features: ["completion-final", "media-updates"],
      });
      return;
    }
    if (msg.type === "ping") {
      ws.sendJson({ type: "pong", ts: Date.now(), id: msg.id || null, hud_connected: true, hudConnected: true, hudEnabled: true, bridge_connected: true, enabled: true });
      return;
    }
    if (msg.type === "command_result") {
      const waiter = this.commandWaiters.get(msg.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.commandWaiters.delete(msg.id);
        waiter.resolve(msg);
      }
      return;
    }
    if (msg.type === "event" && msg.event && typeof msg.event === "object") {
      this.onEvent(msg.event, Date.now());
      return;
    }
    if (msg.type === "hud_call") {
      ws.sendJson({ type: "hud_result", id: msg.id, ok: false, error: "Agent HUD is not used by ChatGPT Web Tool" });
    }
  }

  touchSession(sessionId, patch) {
    if (!sessionId) return;
    const prev = this.sessionHistory.get(sessionId) || { sessionId, title: "", state: "unknown", updatedAt: 0 };
    const next = { ...prev, ...patch, sessionId };
    if (patch.updatedAt) next.updatedAt = patch.updatedAt;
    this.sessionHistory.set(sessionId, next);
  }

  onEvent(ev, at) {
    const sid = ev.session_id ? String(ev.session_id) : "";
    if (ev.type === "session.turn.started") {
      if (ev.turn_id) {
        this.knownTurnIds.add(ev.turn_id);
        this.turnStartTimes.set(ev.turn_id, at);
      }
      this.touchSession(sid, { title: ev.title || "", state: "generating", updatedAt: at });
      return;
    }
    if (ev.type === "session.turn.completed") {
      if (ev.turn_id) this.knownTurnIds.add(ev.turn_id);
      this.touchSession(sid, { title: ev.title || "", state: "idle", updatedAt: at });
      this.recentCompletions.push({ ev, receivedAt: at });
      if (this.recentCompletions.length > MAX_RECENT_COMPLETIONS) {
        this.recentCompletions.splice(0, this.recentCompletions.length - MAX_RECENT_COMPLETIONS);
      }
      this.resolveAsks(ev, at);
      this.upgradeDoneAsks(ev, at);
      return;
    }
    if (ev.type === "session.turn.interrupted") {
      this.touchSession(sid, { state: "idle", updatedAt: at });
      for (const ask of this.allAsks()) {
        if (ask.status !== "pending") continue;
        if (ask.sessionId && sid && ask.sessionId !== sid) continue;
        if (ev.turn_id && ask.turnId && ask.turnId !== ev.turn_id) continue;
        this.failAsk(ask, "ChatGPT 本轮回复被中断");
      }
      return;
    }
    if (ev.type === "session.waiting") {
      this.touchSession(sid, { state: "waiting", updatedAt: at });
      return;
    }
    if (ev.type === "session.created") {
      this.touchSession(sid, { title: ev.title || "", state: "idle", updatedAt: at });
      return;
    }
    if (ev.type === "session.ended") {
      this.touchSession(sid, { state: "ended", updatedAt: at });
    }
  }

  allAsks() {
    const all = [...this.unkeyedAsks];
    for (const list of this.asksBySession.values()) all.push(...list);
    return all;
  }

  completionMatches(ask, ev, at) {
    if (ev.type !== "session.turn.completed") return false;
    if (at < ask.startedAt - 1500) return false;
    if (ask.sessionId && !ask.flexibleSession && String(ev.session_id || "") !== ask.sessionId) return false;
    const turnId = ev.turn_id ? String(ev.turn_id) : "";
    if (turnId) {
      if (ask.knownBefore.has(turnId)) return false;
      const startedAt = this.turnStartTimes.get(turnId);
      if (startedAt !== undefined) return startedAt >= ask.startedAt - 1500;
      return Boolean(ask.ackedAt) && at >= ask.ackedAt + 500;
    }
    return at >= (ask.ackedAt || ask.startedAt) + 500;
  }

  resolveAsks(ev, at) {
    for (const ask of this.allAsks()) {
      if (ask.status !== "pending" && ask.status !== "sending") continue;
      this.handleCompletionForAsk(ask, ev, at);
    }
  }

  handleCompletionForAsk(ask, ev, at) {
    if (ask.status === "done" || ask.status === "error") return;
    if (!this.completionMatches(ask, ev, at)) return;
    if (ev.final === false) {
      if (typeof ev.message === "string" && ev.message) ask.reply = ev.message;
      if (Array.isArray(ev.files) && ev.files.length) ask.files = this.mergeFiles(ask.files, ev.files);
      return;
    }
    if (ev.final === true || hasCompletionContent(ev)) {
      this.resolveAsk(ask, ev, at);
      return;
    }
    ask.pendingEv = ev;
    if (ask.emptyHoldTimer) return;
    ask.emptyHoldTimer = setTimeout(() => {
      ask.emptyHoldTimer = null;
      if (ask.status !== "pending" && ask.status !== "sending") return;
      this.resolveAsk(ask, ask.pendingEv || ev, Date.now());
    }, EMPTY_COMPLETION_GRACE_MS);
    if (typeof ask.emptyHoldTimer.unref === "function") ask.emptyHoldTimer.unref();
  }

  mergeFiles(existing, incoming) {
    const out = [];
    const seen = new Set();
    for (const f of [...(existing || []), ...(incoming || [])]) {
      if (!f) continue;
      const key = f.path || f.name || JSON.stringify(f);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
    return out;
  }

  upgradeDoneAsks(ev, at) {
    if (ev.type !== "session.turn.completed") return;
    const sid = ev.session_id ? String(ev.session_id) : "";
    const turnId = ev.turn_id ? String(ev.turn_id) : "";
    for (const ask of this.allAsks()) {
      if (ask.status !== "done") continue;
      if (ask.sessionId && sid && ask.sessionId !== sid) continue;
      if (turnId && ask.turnId && ask.turnId !== turnId) continue;
      if (!turnId && ask.turnId) continue;
      const newReply = typeof ev.message === "string" ? ev.message : "";
      const newFiles = Array.isArray(ev.files) ? ev.files : [];
      const mergedFiles = this.mergeFiles(ask.files, newFiles);
      const replyChanged = newReply && newReply !== ask.reply;
      const filesChanged = mergedFiles.length !== (ask.files || []).length;
      if (!replyChanged && !filesChanged) continue;
      if (newReply) ask.reply = newReply;
      if (filesChanged) ask.files = mergedFiles;
      if (ev.title) ask.title = ev.title;
      if (at) ask.completedAt = at;
      this.notifyAsk(ask);
    }
  }

  resolveAsk(ask, ev, at) {
    if (ask.status === "done" || ask.status === "error") return;
    if (ask.emptyHoldTimer) {
      clearTimeout(ask.emptyHoldTimer);
      ask.emptyHoldTimer = null;
    }
    ask.pendingEv = null;
    ask.status = "done";
    ask.completedAt = at;
    const nextReply = typeof ev.message === "string" ? ev.message : "";
    const nextFiles = Array.isArray(ev.files) ? ev.files : [];
    ask.reply = nextReply || ask.reply || "";
    ask.files = this.mergeFiles(ask.files, nextFiles);
    ask.title = ev.title || ask.title || null;
    if (ev.turn_id) ask.turnId = String(ev.turn_id);
    if (ev.session_id && String(ev.session_id) !== ask.sessionId) {
      ask.sessionId = String(ev.session_id);
      this.storeAsk(ask);
    }
    this.notifyAsk(ask);
  }

  failAsk(ask, message) {
    if (ask.status === "done" || ask.status === "error") return;
    if (ask.emptyHoldTimer) {
      clearTimeout(ask.emptyHoldTimer);
      ask.emptyHoldTimer = null;
    }
    ask.pendingEv = null;
    ask.status = "error";
    ask.error = message;
    this.notifyAsk(ask);
  }

  notifyAsk(ask) {
    for (const waiter of [...ask.waiters]) waiter.onDone();
  }

  tryResolveRecent(ask) {
    for (let i = this.recentCompletions.length - 1; i >= 0; i--) {
      const item = this.recentCompletions[i];
      if (this.completionMatches(ask, item.ev, item.receivedAt)) {
        this.handleCompletionForAsk(ask, item.ev, item.receivedAt);
        if (ask.status === "done") return true;
      }
    }
    return false;
  }

  storeAsk(ask) {
    if (!ask.sessionId) { this.unkeyedAsks.add(ask); return; }
    const list = this.asksBySession.get(ask.sessionId) || [];
    if (!list.includes(ask)) list.push(ask);
    this.asksBySession.set(ask.sessionId, list);
  }

  pruneAsks() {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [sid, list] of this.asksBySession) {
      const kept = list.filter((a) => {
        const keep = a.status === "pending" || a.status === "sending" || (a.completedAt || 0) >= cutoff;
        if (!keep && a.emptyHoldTimer) { clearTimeout(a.emptyHoldTimer); a.emptyHoldTimer = null; }
        return keep;
      });
      if (kept.length) this.asksBySession.set(sid, kept); else this.asksBySession.delete(sid);
    }
    for (const ask of [...this.unkeyedAsks]) {
      if (ask.status !== "pending" && ask.status !== "sending" && (ask.completedAt || 0) < cutoff) {
        if (ask.emptyHoldTimer) { clearTimeout(ask.emptyHoldTimer); ask.emptyHoldTimer = null; }
        this.unkeyedAsks.delete(ask);
      }
    }
  }

  async waitForExtension(timeoutMs = 8000) {
    if (this.extension && this.extension.isOpen()) return;
    const startedAt = Date.now();
    // An extension that is already reconnecting may connect in a moment.
    const graceUntil = startedAt + Math.min(1500, timeoutMs);
    while (Date.now() < graceUntil) {
      if (this.extension && this.extension.isOpen()) return;
      await sleep(100);
    }
    // No extension yet: ask Chrome to open the site, which either starts Chrome
    // or opens a tab in the running Chrome and wakes the extension's service worker.
    let launch = null;
    if (Date.now() - (this.lastBrowserLaunchAt || 0) >= BROWSER_LAUNCH_COOLDOWN_MS) {
      this.lastBrowserLaunchAt = Date.now();
      try {
        launch = await launchChromeForUrl(BROWSER_SITE_URL);
      } catch (err) {
        launch = { ok: false, error: String(err?.message || err) };
      }
    }
    const waitUntil =
      Date.now() + Math.max(timeoutMs - (Date.now() - startedAt), launch?.ok ? EXTENSION_LAUNCH_WAIT_MS : 0);
    while (Date.now() < waitUntil) {
      if (this.extension && this.extension.isOpen()) return;
      await sleep(120);
    }
    if (launch?.ok) {
      throw new Error(
        `${BROWSER_EXTENSION_NAME} 浏览器扩展尚未连接本机桥接（127.0.0.1:${BRIDGE_PORT}）。已自动打开 Chrome 并访问 ${BROWSER_SITE_URL}，但仍未等到扩展：请在 chrome://extensions 确认对应的 Web AI Tools 扩展已加载并启用，再点扩展图标查看桥接状态（必要时点 Reconnect）。`,
      );
    }
    if (launch && !launch.ok) {
      throw new Error(
        `${BROWSER_EXTENSION_NAME} 浏览器扩展尚未连接本机桥接（127.0.0.1:${BRIDGE_PORT}），自动打开 Chrome 失败：${launch.error || "unknown error"}。${launch.hint || ""} 也可以手动打开 Chrome 并访问 ${BROWSER_SITE_URL}，确认扩展已启用。`,
      );
    }
    throw new Error(
      `${BROWSER_EXTENSION_NAME} 浏览器扩展尚未连接本机桥接（127.0.0.1:${BRIDGE_PORT}）。请确认 Chrome 已加载并启用对应的 Web AI Tools 扩展（chrome://extensions），然后打开或刷新 ${BROWSER_SITE_URL}；再调用一次也可以让助手自动打开浏览器。`,
    );
  }

  sendCommand(action, payload = {}, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.extension || !this.extension.isOpen()) {
        reject(new Error("ChatGPT browser extension is not connected to the bridge"));
        return;
      }
      const id = `cmd_${++this.nextId}_${Date.now()}`;
      const timer = setTimeout(() => {
        this.commandWaiters.delete(id);
        reject(new Error(`ChatGPT extension timed out on ${action}`));
      }, timeoutMs);
      this.commandWaiters.set(id, { resolve, reject, timer });
      try {
        this.extension.sendJson({ type: "command", id, action, ...payload });
      } catch (err) {
        clearTimeout(timer);
        this.commandWaiters.delete(id);
        reject(err);
      }
    });
  }

  async ask(params = {}, structured = false) {
    await this.waitForExtension(8000);
    const prompt = String(params.prompt ?? "").trim();
    const attachments = Array.isArray(params.attachments) ? params.attachments : [];
    if (!prompt && attachments.length === 0) throw new Error("prompt 与附件至少要有一个");
    const requestedSessionId = params.session_id ? String(params.session_id) : "";
    const newChat = Boolean(params.new_chat);
    const timeoutMs = clampWait(params.wait_sec, WAIT_SEC_DEFAULT) * 1000;
    if (!newChat && requestedSessionId) {
      const existingList = this.asksBySession.get(requestedSessionId) || [];
      const pending = existingList.find((a) => a.status === "pending" || a.status === "sending");
      if (pending) {
        throw new Error(`ChatGPT 会话 ${requestedSessionId} 还有一个请求在等待回复。请先调用 chatgpt_reply 取回结果，不要重复发送同一个问题。`);
      }
    }
    this.pruneAsks();
    const ask = {
      id: `ask_${++this.nextId}_${Date.now()}`,
      prompt,
      requestedSessionId,
      sessionId: requestedSessionId || null,
      newChat,
      startedAt: Date.now(),
      ackedAt: null,
      knownBefore: new Set(this.knownTurnIds),
      status: "sending",
      reply: null,
      error: null,
      title: null,
      files: [],
      completedAt: null,
      turnId: null,
      waiters: new Set(),
    };
    const action = newChat ? "start_session" : "send_message";
    let ack;
    try {
      ack = await this.sendCommand(action, {
        session_id: requestedSessionId,
        text: prompt,
        title: newChat ? (prompt || "附件").slice(0, 80) : "",
        attachments,
      });
    } catch (err) {
      throw new Error(`发送到 ChatGPT 失败：${err.message}`);
    }
    if (!ack || !ack.ok) {
      throw new Error(`ChatGPT 扩展未能送达消息：${ack?.error || "unknown error"}`);
    }
    ask.sessionId = String(ack.session_id || requestedSessionId || "") || null;
    ask.title = ack.title || null;
    ask.ackedAt = Date.now();
    ask.status = "pending";
    // A new chat can return a temporary tab-<id> until the SPA URL settles; match the new turn instead.
    ask.flexibleSession = Boolean(newChat && (!requestedSessionId || /^tab-/.test(String(ack.session_id || ""))));
    this.storeAsk(ask);
    this.tryResolveRecent(ask);
    return await (structured
      ? this.waitForAskResult(ask, timeoutMs)
      : this.waitForAsk(ask, timeoutMs));
  }

  async reply(params = {}, structured = false) {
    const sid = String(params.session_id || "").trim();
    if (!sid) throw new Error("session_id 不能为空；请先用 chatgpt_ask 或 chatgpt_sessions 获取");
    this.pruneAsks();
    const list = this.asksBySession.get(sid) || [];
    let ask = [...list].reverse().find((a) => a.status === "pending");
    if (!ask) ask = [...list].reverse()[0];
    if (!ask) {
      throw new Error(`没有找到会话 ${sid} 的 ChatGPT 请求。请先用 chatgpt_ask 发送问题，或用 chatgpt_sessions 查看当前打开的会话。`);
    }
    if (ask.status === "error") throw new Error(ask.error || "ChatGPT 请求失败");
    if (ask.status === "done") {
      return structured ? this.formatDoneResult(ask) : this.formatDone(ask);
    }
    if (ask.status === "sending") throw new Error("ChatGPT 请求仍在发送中，请稍后再试");
    const timeoutMs = clampWait(params.wait_sec, WAIT_SEC_DEFAULT) * 1000;
    return await (structured
      ? this.waitForAskResult(ask, timeoutMs)
      : this.waitForAsk(ask, timeoutMs));
  }

  async sessions() {
    await this.waitForExtension(8000);
    const res = await this.sendCommand("list_sessions", {});
    if (!res || !res.ok) throw new Error(res?.error || "ChatGPT 扩展无法列出会话");
    return Array.isArray(res.sessions) ? res.sessions : [];
  }

  async status() {
    const connected = Boolean(this.extension && this.extension.isOpen());
    let liveSessions = null;
    let liveSessionsError = null;
    if (connected) {
      try {
        const res = await this.sendCommand("list_sessions", {}, 5000);
        if (res?.ok) liveSessions = Array.isArray(res.sessions) ? res.sessions : [];
        else liveSessionsError = res?.error || "list_sessions failed";
      } catch (err) {
        liveSessionsError = String(err?.message || err);
      }
    }
    return {
      service: "chatgpt-web-tool",
      version: BRIDGE_VERSION,
      port: BRIDGE_PORT,
      extensionConnected: connected,
      extension: this.extensionInfo,
      liveSessions,
      liveSessionsError,
      recentSessions: [...this.sessionHistory.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 30),
      pendingAsks: this.allAsks()
        .filter((a) => a.status === "pending" || a.status === "sending")
        .map((a) => ({ id: a.id, sessionId: a.sessionId, title: a.title, prompt: a.prompt.slice(0, 200), startedAt: a.startedAt })),
    };
  }

  formatDone(ask) {
    const lines = [];
    lines.push(ask.title ? `ChatGPT 回复（会话：${ask.title}）` : "ChatGPT 回复");
    lines.push(`session_id: ${ask.sessionId || "unknown"}`);
    if (ask.startedAt && ask.completedAt) lines.push(`用时: ${((ask.completedAt - ask.startedAt) / 1000).toFixed(1)}s`);
    lines.push("");
    lines.push(
      ask.reply ||
        (Array.isArray(ask.files) && ask.files.length > 0
          ? "（ChatGPT 返回了图片/文件，见下方路径）"
          : "（ChatGPT 本轮没有返回文本）"),
    );
    if (Array.isArray(ask.files) && ask.files.length > 0) {
      lines.push("", "生成的文件:");
      for (const f of ask.files) lines.push(`- ${f.path || f.name || "(unknown)"}`);
    }
    return lines.join("\n");
  }

  formatPending(ask, timeoutMs) {
    const waited = Math.max(1, Math.round(timeoutMs / 1000));
    const lines = [];
    lines.push(`已送达 ChatGPT，但等待 ${waited}s 后仍未收到回复。`);
    lines.push(`session_id: ${ask.sessionId || "unknown"}`);
    lines.push(`prompt: ${(ask.prompt || "（仅附件）").slice(0, 200)}`);
    if (ask.sessionId) {
      lines.push("");
      lines.push("不要再发送同一问题。请调用 chatgpt_reply（session_id 用上面的值）继续等待并取回回复。");
    } else {
      lines.push("");
      lines.push("扩展没有返回会话 id，请先调用 chatgpt_sessions 查看当前打开的会话。");
    }
    return lines.join("\n");
  }

  waitForAsk(ask, timeoutMs) {
    if (ask.status === "done") return Promise.resolve(this.formatDone(ask));
    if (ask.status === "error") return Promise.reject(new Error(ask.error || "ChatGPT 请求失败"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        onDone: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ask.waiters.delete(waiter);
          if (ask.status === "done") resolve(this.formatDone(ask));
          else reject(new Error(ask.error || "ChatGPT 请求失败"));
        },
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ask.waiters.delete(waiter);
        resolve(this.formatPending(ask, timeoutMs));
      }, timeoutMs);
      ask.waiters.add(waiter);
    });
  }

  resultFromAsk(ask, kind) {
    return {
      kind,
      session_id: ask.sessionId || "",
      title: ask.title || "",
      elapsed_sec:
        ask.startedAt && ask.completedAt
          ? Number(((ask.completedAt - ask.startedAt) / 1000).toFixed(1))
          : null,
      message: typeof ask.reply === "string" ? ask.reply : "",
      files: Array.isArray(ask.files)
        ? ask.files.map((f) => ({
            path: f.path || "",
            name: f.name || "",
            mime: f.mime || "",
            kind: f.kind || "file",
          }))
        : [],
    };
  }

  formatDoneResult(ask) {
    return { ...this.resultFromAsk(ask, "done"), text: this.formatDone(ask) };
  }

  formatPendingResult(ask, timeoutMs) {
    return { ...this.resultFromAsk(ask, "pending"), text: this.formatPending(ask, timeoutMs) };
  }

  waitForAskResult(ask, timeoutMs) {
    if (ask.status === "done") return Promise.resolve(this.formatDoneResult(ask));
    if (ask.status === "error") return Promise.reject(new Error(ask.error || "ChatGPT 请求失败"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        onDone: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ask.waiters.delete(waiter);
          if (ask.status === "done") resolve(this.formatDoneResult(ask));
          else reject(new Error(ask.error || "ChatGPT 请求失败"));
        },
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ask.waiters.delete(waiter);
        resolve(this.formatPendingResult(ask, timeoutMs));
      }, timeoutMs);
      ask.waiters.add(waiter);
    });
  }

  async rpcLocal(method, params = {}) {
    switch (method) {
      case "ask": return await this.ask(params);
      case "reply": return await this.reply(params);
      case "ask_v2": return await this.ask(params, true);
      case "reply_v2": return await this.reply(params, true);
      case "sessions": return await this.sessions();
      case "status": return await this.status();
      default: throw new Error(`未知方法：${String(method)}`);
    }
  }

  handleRequest(req, res) {
    let url;
    try { url = new URL(req.url || "/", `http://${BRIDGE_HOST}:${BRIDGE_PORT}`); } catch { sendJson(res, 400, { ok: false, error: { message: "bad url" } }); return; }
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, service: "chatgpt-web-tool", extensionConnected: Boolean(this.extension && this.extension.isOpen()) });
      return;
    }
    if (req.method !== "POST" || url.pathname !== "/rpc") {
      sendJson(res, 404, { ok: false, error: { message: "not found" } });
      return;
    }
    let body = "";
    let tooBig = false;
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) { tooBig = true; req.destroy(); }
    });
    req.on("end", () => {
      void (async () => {
        if (tooBig) return;
        let parsed;
        try { parsed = JSON.parse(body); } catch { sendJson(res, 400, { ok: false, error: { message: "invalid json" } }); return; }
        try {
          const result = await this.rpcLocal(parsed?.method, parsed?.params || {});
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: { message: String(err?.message || err) } });
        }
      })();
    });
  }

  close() {
    clearInterval(this.heartbeatTimer);
    for (const ws of this.sockets) ws.close(1001, "shutdown");
    try { this.server.close(); } catch { /* ignore */ }
  }
}

function postRpc(method, params) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ method, params });
    const req = http.request({
      host: BRIDGE_HOST,
      port: BRIDGE_PORT,
      path: "/rpc",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { reject(new Error("bridge returned invalid JSON")); return; }
        if (parsed.ok) resolve(parsed.result);
        else reject(new Error(parsed?.error?.message || "bridge request failed"));
      });
    });
    req.on("error", (err) => reject(err));
    req.setTimeout(15 * 60 * 1000, () => { req.destroy(new Error("bridge request timeout")); });
    req.end(body);
  });
}

class BridgeFollower {
  constructor() { this.isLeader = false; }
  async rpcLocal(method, params = {}) {
    try {
      return await postRpc(method, params);
    } catch (err) {
      const code = err && err.code;
      if (code === "ECONNREFUSED" || code === "ECONNRESET" || /socket hang up/i.test(String(err?.message || ""))) {
        const leader = await tryBecomeLeader();
        if (leader) return await leader.rpcLocal(method, params);
      }
      throw err;
    }
  }
  close() {}
}

async function tryBecomeLeader() {
  let leader = null;
  const server = http.createServer((req, res) => leader.handleRequest(req, res));
  server.on("upgrade", (req, socket) => leader.handleUpgrade(req, socket));
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => { server.removeListener("listening", onListening); reject(err); };
      const onListening = () => { server.removeListener("error", onError); resolve(); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(BRIDGE_PORT, BRIDGE_HOST);
    });
  } catch {
    try { server.close(); } catch { /* ignore */ }
    return null;
  }
  leader = new BridgeLeader(server);
  return leader;
}

export async function startBridge() {
  const leader = await tryBecomeLeader();
  if (leader) return leader;
  return new BridgeFollower();
}
