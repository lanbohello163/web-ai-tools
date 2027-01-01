#!/usr/bin/env node
/**
 * Gemini Web Tool — MCP server for Mira / Claude / Codex / DSH assistants.
 *
 * This process is started by a Mira agent session from the plugin .mcp.json.
 * It exposes gemini_ask / gemini_reply / gemini_sessions / gemini_status over stdio,
 * and hosts (or forwards to) the local WebSocket bridge on 127.0.0.1:17900
 * that the bundled Chrome extension connects to.
 */
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import { startBridge, BRIDGE_PORT, BRIDGE_VERSION } from "./bridge.mjs";

const bridge = await startBridge();

function shutdown() {
  try { bridge.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);


const MIME_BY_EXT = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".xml": "application/xml", ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".py": "text/x-python", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation", ".zip": "application/zip", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".mov": "video/quicktime" };
function mimeForFile(name) { return MIME_BY_EXT[path.extname(name).toLowerCase()] || "application/octet-stream"; }
function loadAttachments(files) {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) throw new Error("files 必须是本地文件绝对路径数组");
  if (files.length > 5) throw new Error("一次最多上传 5 个文件");
  let total = 0;
  const out = [];
  for (const entry of files) {
    const raw = String(entry || "").trim();
    if (!raw) continue;
    if (!path.isAbsolute(raw)) throw new Error("files 需要本地绝对路径：" + raw);
    let st;
    try { st = fs.statSync(raw); } catch { throw new Error("找不到文件：" + raw); }
    if (!st.isFile()) throw new Error("不是普通文件：" + raw);
    if (st.size > 8 * 1024 * 1024) throw new Error("文件超过单文件 8 MB 限制：" + path.basename(raw) + "。大文件请在浏览器页面里手动附加，再用文字追问。");
    total += st.size;
    if (total > 8 * 1024 * 1024) throw new Error("附件总大小超过 8 MB；请减少文件，或在浏览器页面里手动附加。");
    out.push({ name: path.basename(raw), mime: mimeForFile(raw), base64: fs.readFileSync(raw).toString("base64") });
  }
  return out;
}

const TOOLS = [
  {
    name: "gemini_ask",
    description: "把问题发给用户已登录的 Google Gemini 网页（gemini.google.com，经 Chrome 标签页），等待并取回它的回复。Gemini 是网页 AI：适合需要 Gemini 做研究、问答、写作、生成图片或第二意见的任务。回复中的文本会返回；Gemini 生成的图片/文件会被下载到本地并返回绝对路径，其中图片还会作为图片内容块直接返回（调用方应把图片或本地文件路径原样转发给用户）。默认在当前/最佳 Gemini 标签页发送；可用 session_id 指定会话，new_chat=true 新开一个 Gemini 对话。可通过 files 参数上传本地文件。如果 wait_sec 秒内还没回复，会返回 pending 与 session_id；此时不要重发，改用 gemini_reply 取回。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "要发给 Gemini 的完整问题或任务。" },
        session_id: { type: "string", description: "可选：目标 Gemini 会话 id（来自 gemini_sessions 或上一次 gemini_ask/gemini_reply 的结果）。" },
        new_chat: { type: "boolean", description: "可选：true 时新开一个 Gemini 对话再发送；默认 false，发送到当前/指定会话。" },
        wait_sec: { type: "integer", minimum: 1, maximum: 600, description: "可选：等待 Gemini 回复的最长秒数，默认 90，最大 600。" },
        files: { type: "array", items: { type: "string" }, description: "可选：要上传给 Gemini 的本地文件绝对路径列表（最多 5 个，总计不超过 8 MB）。大文件请在浏览器页面里手动附加后再用文字追问。" },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "gemini_reply",
    description: "取回某个 Gemini 会话尚未完成的回复。若 Gemini 还在生成，会最多等待 wait_sec 秒；返回已完成的文本回复、生成图片/文件的本地路径（图片同时作为图片内容块返回）或 pending 提示。调用方应把图片/文件原样转发给用户。session_id 来自 gemini_ask 的 pending 结果或 gemini_sessions。",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "gemini_ask 返回或 gemini_sessions 列出的会话 id。" },
        wait_sec: { type: "integer", minimum: 1, maximum: 600, description: "可选：等待回复的最长秒数，默认 90，最大 600。" },
      },
      required: ["session_id"],
      additionalProperties: false,
    },
  },
  {
    name: "gemini_sessions",
    description: "列出 Chrome 中当前打开的 gemini.google.com 会话/标签页（session_id、标题、状态、URL）。当需要指定会话，或确认 Gemini 标签页是否打开时使用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "gemini_status",
    description: "检查 Gemini Web Tool 的本机桥接与 Chrome 扩展连接状态、当前打开的 Gemini 会话以及等待回复的请求。Gemini 工具报连接错误时先调用它。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

function formatSessions(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return "当前没有打开的 Gemini 标签页。请先在 Chrome 中打开 https://gemini.google.com/ 并登录，然后重试。";
  }
  const lines = ["Gemini 当前打开的会话："];
  rows.forEach((row, index) => {
    lines.push(`${index + 1}. ${row.title || "Chat"}${row.active ? " [当前标签页]" : ""}${row.active ? "（不指定 session_id 时优先使用）" : ""}`);
    lines.push(`   session_id: ${row.session_id || "(尚未识别，刷新 gemini.google.com 页面后重试)"}`);
    lines.push(`   状态: ${row.state || "unknown"} | URL: ${row.url || ""}`);
  });
  return lines.join("\n");
}

function formatStatus(st) {
  const lines = [];
  lines.push("Gemini Web Tool 状态");
  lines.push(`本机桥接: 127.0.0.1:${st.port}（版本 ${st.version || BRIDGE_VERSION}）`);
  lines.push(`Chrome 扩展: ${st.extensionConnected ? "已连接" : "未连接"}`);
  if (st.extension) {
    lines.push(`扩展信息: ${st.extension.browser || "Chrome"} · Gemini · v${st.extension.version || "?"}`);
  }
  if (st.liveSessionsError) lines.push(`会话列表读取失败: ${st.liveSessionsError}`);
  if (Array.isArray(st.liveSessions)) {
    lines.push(`打开中的 Gemini 标签页: ${st.liveSessions.length}`);
    for (const row of st.liveSessions) {
      lines.push(`- ${row.title || "Google Gemini"} | session_id=${row.session_id || "(未识别)"} | ${row.state || "unknown"}${row.active ? " | 当前标签页" : ""}`);
    }
  }
  if (Array.isArray(st.pendingAsks) && st.pendingAsks.length) {
    lines.push("等待回复的请求:");
    for (const ask of st.pendingAsks) {
      lines.push(`- session_id=${ask.sessionId || "(unknown)"} | ${ask.title || ""} | ${String(ask.prompt || "").slice(0, 80)}`);
    }
  }
  if (!st.extensionConnected) {
    lines.push("", "排查：确认 Chrome 已加载并启用插件目录下的 chrome-extension，且已打开/刷新 gemini.google.com 标签页。若插件刚安装，先打开/刷新 Gemini 页面。");
  }
  return lines.join("\n");
}

const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_INLINE_IMAGES = 8;

function buildToolContent(result) {
  if (typeof result === "string") {
    return [{ type: "text", text: result }];
  }
  if (!result || typeof result !== "object") {
    return [{ type: "text", text: String(result) }];
  }
  const content = [];
  const text = typeof result.text === "string" ? result.text : "";
  if (text) content.push({ type: "text", text });
  const files = Array.isArray(result.files) ? result.files : [];
  let attached = 0;
  for (const file of files) {
    if (attached >= MAX_INLINE_IMAGES) break;
    const filePath = file && typeof file.path === "string" ? file.path : "";
    if (!filePath) continue;
    const declaredMime = String(file.mime || "").toLowerCase();
    const mime = declaredMime.startsWith("image/")
      ? declaredMime
      : mimeForFile(filePath).toLowerCase();
    if (!mime.startsWith("image/")) continue;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) continue;
      content.push({ type: "image", data: fs.readFileSync(filePath).toString("base64"), mimeType: mime });
      attached += 1;
    } catch {
      // The path stays in the text; the file may have been moved.
    }
  }
  if (attached > 0) {
    content.unshift({ type: "text", text: `已将 ${attached} 张生成图片作为图片内容块返回；下方本地文件路径可直接作为附件转发。` });
  }
  if (content.length === 0) content.push({ type: "text", text: "" });
  return content;
}

function isUnknownMethodError(err) {
  return /未知方法|unknown method/i.test(String(err?.message || err));
}

async function askOrReply(method, params) {
  try {
    return await bridge.rpcLocal(`${method}_v2`, params);
  } catch (err) {
    if (!isUnknownMethodError(err)) throw err;
    return await bridge.rpcLocal(method, params);
  }
}

async function callTool(name, args) {
  try {
    if (name === "gemini_ask") {
      const attachments = loadAttachments(args?.files);
      const result = await askOrReply("ask", {
        prompt: args?.prompt,
        session_id: args?.session_id,
        new_chat: args?.new_chat,
        wait_sec: args?.wait_sec,
        attachments,
      });
      return { content: buildToolContent(result) };
    }
    if (name === "gemini_reply") {
      const result = await askOrReply("reply", {
        session_id: args?.session_id,
        wait_sec: args?.wait_sec,
      });
      return { content: buildToolContent(result) };
    }
    if (name === "gemini_sessions") {
      const rows = await bridge.rpcLocal("sessions", {});
      return { content: [{ type: "text", text: formatSessions(rows) }] };
    }
    if (name === "gemini_status") {
      const st = await bridge.rpcLocal("status", {});
      return { content: [{ type: "text", text: formatStatus(st) }] };
    }
    return { content: [{ type: "text", text: `未知工具：${name}` }], isError: true };
  } catch (err) {
    const message = String(err?.message || err);
    return { content: [{ type: "text", text: `Gemini 工具错误：${message}` }], isError: true };
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handleRequest(msg) {
  if (msg.method === "initialize") {
    return {
      protocolVersion: msg.params?.protocolVersion || "2024-11-05",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "gemini-web-tool", version: BRIDGE_VERSION },
      instructions: "Use gemini_ask to ask Google Gemini (gemini.google.com) through the user's logged-in Chrome tab. If gemini_ask returns pending with a session_id, do not resend; call gemini_reply later with that session_id. Use gemini_sessions to see open Gemini tabs and gemini_status to diagnose the bridge.",
    };
  }
  if (msg.method === "ping") return {};
  if (msg.method === "tools/list") return { tools: TOOLS };
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    return await callTool(name, args);
  }
  const err = new Error(`Method not found: ${String(msg.method)}`);
  err.jsonrpcCode = -32601;
  throw err;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  void (async () => {
    if (!line || !line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.id === undefined || msg.id === null) return; // notification
    try {
      const result = await handleRequest(msg);
      send({ jsonrpc: "2.0", id: msg.id, result });
    } catch (err) {
      const code = err?.jsonrpcCode || -32603;
      send({ jsonrpc: "2.0", id: msg.id, error: { code, message: String(err?.message || err) } });
    }
  })();
});

process.on("uncaughtException", (err) => {
  process.stderr.write(`[gemini-web-tool] uncaught: ${err?.stack || err}\n`);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`[gemini-web-tool] unhandled rejection: ${err?.stack || err}\n`);
});
