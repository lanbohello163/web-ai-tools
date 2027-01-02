/**
 * Agent HUD for Meta Muse — Content Script Adapter (`https://muse.ai/*`)
 *
 * Responsibilities:
 * 1. Observe Muse SPA navigation and conversation DOM state (throttled via rAF).
 * 2. Emit standard Agent HUD events:
 *    - session.created
 *    - session.turn.started
 *    - session.turn.completed
 *    - session.waiting
 *    - session.ended
 * 3. Execute incoming commands from Agent HUD:
 *    - send_message
 *    - start_session
 *    - interrupt
 *    - sync_quota (reusing Agent HUD's proven Muse usage DOM reader)
 */

(() => {
  if (window.__agentHudMuseAdapterInstalled) {
    return;
  }
  window.__agentHudMuseAdapterInstalled = true;

  // --- Selector Candidates (multi-fallback for Muse React SPA) ---
  const SELECTORS = {
    composer: [
      'textarea[aria-label="Message"]',
      'textarea[aria-label*="Message" i]',
      'textarea[aria-label*="消息"]',
      'textarea[placeholder*="Message" i]',
      'textarea[placeholder*="Muse" i]',
      'textarea[placeholder*="发消息"]',
      'textarea[placeholder*="输入"]',
      'form textarea:not([disabled])',
      '[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"][aria-label*="Message" i]',
      'div[contenteditable="true"][data-lexical-editor="true"]',
    ],
    sendButton: [
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'button[data-testid*="send" i]',
      'form button[type="submit"]',
      'button[type="submit"]',
    ],
    stopButton: [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button[aria-label*="Cancel" i]',
      'button[aria-label*="取消生成"]',
      'button[data-testid*="stop" i]',
    ],
    newChat: [
      'button[aria-label*="New chat" i]',
      'button[aria-label*="New conversation" i]',
      'button[aria-label*="新对话"]',
      'button[aria-label*="新建对话"]',
      'a[aria-label*="New chat" i]',
      'a[aria-label*="新对话"]',
      '[data-testid*="new-chat" i]',
      'nav a[href="/"]',
    ],
    assistantMessages: [
      '[data-message-author-role="assistant"]',
      '[data-role="assistant"]',
      '[data-message-role="assistant"]',
      '[data-testid*="assistant" i]',
      'main article',
      '[role="log"] > div',
      '[role="feed"] > div',
    ],
    userMessages: [
      '[data-message-author-role="user"]',
      '[data-role="user"]',
      '[data-testid*="user-message" i]',
    ],
    activeNavTitle: [
      'nav a[aria-current="page"]',
      '[role="navigation"] [aria-selected="true"]',
      'aside a[aria-current="page"]',
      'header h1',
      'main h1',
    ],
  };

  const MAX_PREVIEW_CHARS = 800;
  const MAX_REPLY_CHARS = 64000;
  const MAX_BLOB_DOWNLOAD_BYTES = 25 * 1024 * 1024;
  const seenSideChatIds = new Set();
  const downloadedMediaUrls = new Set();

  // --- Local Tab Session State ---
  const tabNonce = Math.random().toString(36).slice(2, 10);
  let currentSessionId = null;
  let currentTitle = "";
  let currentUrl = location.href;
  let isGenerating = false;
  let activeTurnId = null;
  let turnCounter = 0;
  let lastPromptText = "";
  let lastAssistantSnapshot = "";
  let lastWaitingSignal = false;
  let rafScheduled = false;
  let settleTimer = null;
  let backgroundWatchTimer = null;
  let backgroundWatchUntil = 0;
  let lastTurnBeforeSnapshot = null;
  let turnMediaBaseline = null;
  let turnMediaBaselineNodes = new WeakSet();
  let baselineSetAt = 0;
  let activeTurnPromptText = "";
  let lateTurnWatch = null;
  let lateTurnWatchTimer = null;
  // Media is downloaded only for turns this extension was asked to send via the
  // MCP bridge. A turn the person started directly on muse.ai must never cause
  // automatic downloads (previews/live thumbnails in the page are not results).
  let bridgeCapturePending = false;
  let bridgeCaptureDeadline = 0;
  let activeTurnCaptured = false;

  // --- DOM Helpers ---

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest("[inert],[hidden],[aria-hidden='true']")) return false;
    if (el.matches?.(":disabled") || el.closest("[aria-disabled='true']")) {
      return false;
    }
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({ visibilityProperty: true });
    }
    return el.getClientRects().length > 0;
  }

  function queryFirstVisible(selectors, root = document) {
    // Muse's newer UI can host its composer inside an open shadow root, so
    // document-level lookups use the deep-scope helper (which also handles
    // the ordinary light DOM). Scoped lookups (e.g. a known container) stay
    // within that root.
    const scoped = root === document || root === document.body || root === document.documentElement;
    const scopes = scoped ? collectDeepRoots(root) : [root];
    for (const sel of selectors) {
      for (const scope of scopes) {
        let list;
        try {
          list = scope.querySelectorAll(sel);
        } catch {
          continue;
        }
        for (const el of list) {
          if (isVisible(el)) return el;
        }
      }
    }
    return null;
  }

  function sanitizeSessionId(raw) {
    const cleaned = String(raw || "")
      .replace(/[\x00-\x1f\x7f]/g, "")
      .replace(/[^a-zA-Z0-9._:/-]/g, "-")
      .slice(0, 240);
    return cleaned || `muse-home-${tabNonce}`;
  }

  function deriveSessionId(urlString = location.href) {
    try {
      const url = new URL(urlString);
      const path = url.pathname.replace(/\/+$/, "");
      // Match common SPA chat routes: /chat/<id>, /c/<id>, /conversation/<id>, /thread/<id>, /s/<id>
      const routeMatch = path.match(
        /^\/(?:chat|c|conversation|conversations|thread|threads|s)\/([^/?#]+)/i,
      );
      if (routeMatch && routeMatch[1]) {
        return sanitizeSessionId(`muse-${routeMatch[1]}`);
      }
      const queryId =
        url.searchParams.get("conversation") ||
        url.searchParams.get("chat") ||
        url.searchParams.get("thread") ||
        url.searchParams.get("id");
      if (queryId) {
        return sanitizeSessionId(`muse-${queryId}`);
      }
      if (path && path !== "/") {
        const slug = path.replace(/^\/+/, "").replace(/\//g, "-");
        return sanitizeSessionId(`muse-${slug}`);
      }
    } catch {
      // ignore URL parse error
    }
    return sanitizeSessionId(`muse-home-${tabNonce}`);
  }

  function deriveTitle() {
    const el = queryFirstVisible(SELECTORS.activeNavTitle);
    const navText = (el?.innerText || el?.textContent || "").trim();
    if (navText && navText.length <= 120) {
      return navText;
    }
    const docTitle = (document.title || "")
      .replace(/\s*[-|·]\s*(?:Meta\s+)?Muse(?:\s+AI)?\s*$/i, "")
      .trim();
    return docTitle || "Meta Muse";
  }

  function extractCleanNodeText(node) {
    if (!node) return "";
    // Clone and strip any injected Agent HUD confirmation bars before reading text
    const clone = node.cloneNode(true);
    const bars = clone.querySelectorAll("[data-agenthud-cmd-bar='1']");
    for (const bar of bars) {
      bar.remove();
    }
    const raw = (clone.innerText || clone.textContent || "").trim();
    return raw.slice(0, MAX_REPLY_CHARS);
  }

  function getLastAssistantNode() {
    for (const sel of SELECTORS.assistantMessages) {
      let nodes;
      try {
        nodes = [...document.querySelectorAll(sel)].filter(isVisible);
      } catch {
        continue;
      }
      if (nodes.length > 0) {
        return { count: nodes.length, node: nodes[nodes.length - 1] };
      }
    }
    return { count: 0, node: null };
  }

  function getAssistantSnapshot() {
    const { count, node } = getLastAssistantNode();
    if (!node) return { count: 0, text: "" };
    return { count, text: extractCleanNodeText(node) };
  }

  // --- Deep DOM helpers (open shadow roots included), turn-settle and late media support ---

  const LATE_NO_MEDIA_WATCH_MS = 2500;
  const LATE_MEDIA_WATCH_MS = 10000;

  function collectDeepRoots(root, roots = [], seen = new Set()) {
    if (!root || seen.has(root)) return roots;
    seen.add(root);
    roots.push(root);
    let nodes = [];
    try {
      nodes = root.querySelectorAll ? root.querySelectorAll("*") : [];
    } catch {
      nodes = [];
    }
    for (const el of nodes) {
      if (el && el.shadowRoot) collectDeepRoots(el.shadowRoot, roots, seen);
    }
    return roots;
  }

  function queryAllDeep(root, selector) {
    const out = [];
    const seen = new Set();
    for (const scope of collectDeepRoots(root || document)) {
      let list = [];
      try {
        list = scope.querySelectorAll(selector);
      } catch {
        list = [];
      }
      for (const el of list) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
    }
    return out;
  }

  function getConversationRoot() {
    return (
      document.querySelector("[role='log'], [role='feed'], main, [role='main']") ||
      document.body
    );
  }

  function backgroundImageUrl(el) {
    try {
      const bg = getComputedStyle(el).backgroundImage || "";
      const m = bg.match(/url\((?:"|')?(.*?)(?:"|')?\)/);
      return m && m[1] ? m[1] : "";
    } catch {
      return "";
    }
  }

  function elementMediaKey(el) {
    if (!el) return "";
    if (el.tagName === "IMG") return el.currentSrc || el.src || "";
    if (el.tagName === "VIDEO") {
      const sourceEl = el.querySelector && el.querySelector("source[src]");
      return el.currentSrc || el.src || sourceEl?.src || "";
    }
    if (el.tagName === "A") return el.href || "";
    return "";
  }

  function isInsideUserMessage(el) {
    if (!el || !el.closest) return false;
    return Boolean(
      el.closest(
        '[data-message-author-role="user"], [data-role="user"], [data-message-role="user"], [data-testid*="user-message" i]',
      ),
    );
  }

  function snapshotMediaBaseline() {
    const keys = new Set();
    turnMediaBaselineNodes = new WeakSet();
    const root = getConversationRoot();
    if (!root) return keys;
    for (const el of queryAllDeep(root, "img, video, a[download]")) {
      turnMediaBaselineNodes.add(el);
      if (isInsideUserMessage(el)) continue;
      const key = elementMediaKey(el);
      if (key) keys.add(key);
    }
    for (const el of queryAllDeep(root, "*")) {
      const bg = backgroundImageUrl(el);
      if (bg) turnMediaBaselineNodes.add(el);
      if (isInsideUserMessage(el)) continue;
      if (bg && /^(?:https?:|blob:|data:)/i.test(bg)) keys.add(bg);
    }
    return keys;
  }

  function extractFallbackReplyText() {
    const root = getConversationRoot();
    if (!root) return "";
    const full = (root.innerText || "").trim();
    if (!full) return "";
    const probes = [];
    const prompt = String(activeTurnPromptText || "").trim();
    if (prompt) probes.push(prompt, prompt.slice(0, 80));
    const lastUser = getLastUserText();
    if (lastUser) probes.push(lastUser, lastUser.slice(0, 80));
    for (const probe of probes) {
      if (!probe) continue;
      const idx = full.lastIndexOf(probe);
      if (idx >= 0) {
        const tail = full.slice(idx + probe.length).trim();
        if (tail) return tail.slice(0, MAX_REPLY_CHARS);
      }
    }
    return "";
  }

  function getAssistantReplyText() {
    const { node } = getLastAssistantNode();
    let text = node ? extractCleanNodeText(node) : "";
    if (!text || !text.trim()) text = extractFallbackReplyText();
    return String(text || "").trim();
  }

  function getDeepImageStats() {
    const root = getConversationRoot();
    let total = 0;
    let loading = 0;
    for (const img of queryAllDeep(root, "img")) {
      if (img.closest && img.closest("[data-agenthud-cmd-bar='1']")) continue;
      const src = img.currentSrc || img.src || "";
      if (!src) continue;
      const rect = img.getBoundingClientRect();
      const bigEnough =
        (img.naturalWidth >= 64 && img.naturalHeight >= 64) ||
        img.width >= 64 ||
        (rect.width >= 64 && rect.height >= 64);
      if (!bigEnough) continue;
      const meta = `${img.alt || ""} ${img.className || ""} ${src}`;
      if (/\b(?:avatar|favicon|emoji|profile-pic|user-icon)\b/i.test(meta)) continue;
      total += 1;
      if (!img.complete || !img.naturalWidth) loading += 1;
    }
    return { total, loading };
  }

  function peekNewMediaCount() {
    const root = getConversationRoot();
    if (!root) return 0;
    let count = 0;
    for (const el of queryAllDeep(root, "img, video, a[download]")) {
      if (turnMediaBaselineNodes.has(el)) continue;
      if (isInsideUserMessage(el)) continue;
      const key = elementMediaKey(el);
      if (!key) continue;
      if (turnMediaBaseline && turnMediaBaseline.has(key)) continue;
      if (downloadedMediaUrls.has(key)) continue;
      count += 1;
    }
    return count;
  }

  async function settleTurnOutput(maxWaitMs = 7000) {
    const started = Date.now();
    let lastSig = "";
    let stableSince = 0;
    while (Date.now() - started < maxWaitMs) {
      const text = getAssistantReplyText();
      const stats = getDeepImageStats();
      const sig = `${text.length}:${text.slice(-80)}|${stats.total}:${stats.loading}|${peekNewMediaCount()}`;
      if (sig === lastSig) {
        if (!stableSince) stableSince = Date.now();
        if (stats.loading === 0 && Date.now() - stableSince >= 700) break;
      } else {
        lastSig = sig;
        stableSince = Date.now();
      }
      await sleep(180);
    }
  }

  async function collectTurnMedia() {
    const out = [];
    const seen = new Set();
    const pushNew = (items) => {
      for (const item of items || []) {
        if (!item || !item.url || seen.has(item.url)) continue;
        seen.add(item.url);
        out.push(item);
      }
    };
    const skip = new Set(turnMediaBaseline || []);
    const { node } = getLastAssistantNode();
    if (node) {
      pushNew(await collectGeneratedMedia(node, { dedupe: true, skipUrls: skip }));
    }
    const root = getConversationRoot();
    if (root) {
      pushNew(
        await scanNodeForMedia(root, {
          dedupe: true,
          skipUrls: skip,
          skipNodes: turnMediaBaselineNodes,
          mark: true,
          scanLazyVideos: false,
        }),
      );
    }
    return out;
  }

  async function requestMediaDownload(media) {
    if (!Array.isArray(media) || media.length === 0) return [];
    try {
      const dlResp = await chrome.runtime.sendMessage({
        type: "muse_download_media",
        session_id: currentSessionId,
        media,
      });
      if (dlResp?.ok && Array.isArray(dlResp.files)) return dlResp.files;
    } catch {
      // ignore; retried by the late-turn watcher
    }
    return [];
  }

  function stopLateTurnWatch() {
    if (lateTurnWatchTimer) {
      clearTimeout(lateTurnWatchTimer);
      lateTurnWatchTimer = null;
    }
    lateTurnWatch = null;
  }

  function startLateTurnWatch(turnState) {
    if (lateTurnWatchTimer) clearTimeout(lateTurnWatchTimer);
    lateTurnWatchTimer = null;
    lateTurnWatch = turnState;
    const tick = async () => {
      lateTurnWatchTimer = null;
      const st = lateTurnWatch;
      if (!st) return;
      if (currentSessionId !== st.sessionId || isGenerating) {
        lateTurnWatch = null;
        return;
      }
      let text = "";
      try {
        text = getAssistantReplyText();
      } catch {
        text = st.emittedText || "";
      }
      let newFiles = [];
      try {
        const media = await collectTurnMedia();
        if (media.length > 0) newFiles = await requestMediaDownload(media);
      } catch {
        newFiles = [];
      }
      const existing = new Set(st.files.map((f) => f.path || f.name));
      for (const f of newFiles) {
        const key = f.path || f.name;
        if (key && !existing.has(key)) {
          existing.add(key);
          st.files.push(f);
        }
      }
      const now = Date.now();
      const textChanged = String(text || "") !== String(st.emittedText || "");
      const newContent = newFiles.length > 0 || (textChanged && Boolean(text));
      if (newContent) {
        st.emittedText = text || st.emittedText;
        const messageText = text || (st.files.length > 0 ? "(Generated media)" : "");
        await emitEvent(
          {
            type: "session.turn.completed",
            session_id: st.sessionId,
            turn_id: st.turnId,
            ...(messageText ? { message: messageText } : {}),
            ...(st.files.length > 0 ? { files: [...st.files] } : {}),
            title: st.title,
            final: true,
            update: true,
          },
          "idle",
        );
        st.finalEmitted = true;
        if (newFiles.length > 0) {
          st.deadline = Math.max(st.deadline, now + LATE_MEDIA_WATCH_MS);
        }
      } else if (!st.finalEmitted && now >= st.deadline) {
        const messageText = st.emittedText || (st.files.length > 0 ? "(Generated media)" : "");
        await emitEvent(
          {
            type: "session.turn.completed",
            session_id: st.sessionId,
            turn_id: st.turnId,
            ...(messageText ? { message: messageText } : {}),
            ...(st.files.length > 0 ? { files: [...st.files] } : {}),
            title: st.title,
            final: true,
            update: true,
          },
          "idle",
        );
        st.finalEmitted = true;
      }
      if (now >= st.deadline && st.finalEmitted) {
        lateTurnWatch = null;
        return;
      }
      lateTurnWatchTimer = setTimeout(() => {
        void tick();
      }, 800);
    };
    lateTurnWatchTimer = setTimeout(() => {
      void tick();
    }, 600);
  }

  function inferExtensionFromMime(mime, fallback) {
    const map = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "image/gif": "gif",
      "video/mp4": "mp4",
      "video/webm": "webm",
      "application/pdf": "pdf",
    };
    return map[(mime || "").toLowerCase()] || fallback;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
      reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
      reader.readAsDataURL(blob);
    });
  }

  async function resolveDownloadableUrl(rawUrl, fallbackMime, { preferFetch = false } = {}) {
    if (!rawUrl) return null;
    if (/^data:/i.test(rawUrl)) {
      return { url: rawUrl, mime: fallbackMime || "" };
    }
    if (/^blob:/i.test(rawUrl) || (preferFetch && /^https?:/i.test(rawUrl))) {
      try {
        const resp = await fetch(rawUrl, { credentials: "include" });
        if (resp.ok) {
          const blob = await resp.blob();
          if (blob.size > 0 && blob.size <= MAX_BLOB_DOWNLOAD_BYTES) {
            const dataUrl = await blobToDataUrl(blob);
            if (dataUrl) {
              return { url: dataUrl, mime: blob.type || fallbackMime || "" };
            }
          }
        }
      } catch {
        // Fall through to raw https URL if CORS or fetch fails
      }
      if (/^https?:/i.test(rawUrl)) {
        return { url: rawUrl, mime: fallbackMime || "" };
      }
      return null;
    }
    if (/^https?:/i.test(rawUrl)) {
      return { url: rawUrl, mime: fallbackMime || "" };
    }
    return null;
  }

  function resolveTurnMediaContainer(node) {
    if (!node) return null;
    const parentTurn = node.closest?.(
      "article, [data-testid*='turn' i], [data-testid*='message' i], [role='listitem']",
    );
    if (parentTurn && parentTurn !== document.body && parentTurn.tagName !== "MAIN") {
      return parentTurn;
    }
    const p = node.parentElement;
    if (
      p &&
      p !== document.body &&
      p.tagName !== "MAIN" &&
      p.getAttribute("role") !== "log" &&
      p.getAttribute("role") !== "feed"
    ) {
      return p;
    }
    return node;
  }

  function getAllDocumentVideoSrcs() {
    const srcs = new Set();
    for (const v of document.querySelectorAll("video")) {
      const sourceEl = v.querySelector("source[src]");
      const src = v.currentSrc || v.src || sourceEl?.src || "";
      if (src) srcs.add(src);
    }
    return srcs;
  }

  function hasVideoIndicatorInContainer(container) {
    if (!container) return false;
    const aria = container.getAttribute?.("aria-label") || "";
    if (/Video duration:|视频时长|\bplay video\b|\bvideo\b/i.test(aria)) {
      return true;
    }
    const text = (container.innerText || container.textContent || "").trim();
    if (/Video duration:|视频时长/i.test(text)) {
      return true;
    }
    for (const el of container.querySelectorAll("span, div, p, time, button")) {
      const t = (el.innerText || el.textContent || "").trim();
      if (/^\d{1,2}:\d{2}$/.test(t)) {
        return true;
      }
      const elAria = el.getAttribute?.("aria-label") || "";
      if (/Video duration:|视频时长|\bplay video\b/i.test(elAria)) {
        return true;
      }
    }
    return false;
  }

  function findLazyVideoCards(rootNode) {
    const cards = [];
    const seenTriggers = new Set();
    const imgs = [...rootNode.querySelectorAll("img")].filter(
      (img) => !img.closest("[data-agenthud-cmd-bar='1']"),
    );

    for (const img of imgs) {
      const rect = img.getBoundingClientRect();
      const bigEnough =
        (img.naturalWidth >= 64 && img.naturalHeight >= 64) ||
        img.width >= 64 ||
        (rect.width >= 64 && rect.height >= 64);
      if (!bigEnough) continue;

      // Walk up from img (up to 5 ancestors within rootNode) to find the video card & clickable trigger
      let cardEl = null;
      let triggerEl = img.closest("button, a, [role='button'], [tabindex='0']");
      let cur = img.parentElement;
      for (let depth = 0; depth < 5 && cur && rootNode.contains(cur); depth++) {
        if (hasVideoIndicatorInContainer(cur)) {
          cardEl = cur;
          if (!triggerEl) {
            triggerEl =
              cur.matches?.("button, a, [role='button'], [tabindex='0']")
                ? cur
                : cur.querySelector("button, a, [role='button'], [tabindex='0']") || cur;
          }
          break;
        }
        cur = cur.parentElement;
      }

      if (cardEl && triggerEl && !seenTriggers.has(triggerEl)) {
        seenTriggers.add(triggerEl);
        cards.push({ triggerEl, cardEl, imgEl: img });
      }
    }
    return cards;
  }

  function findLazyVideoUrlWithoutClick(cardEl) {
    // 1. Check DOM attributes (href, data-*) inside the card for direct mp4/webm URLs
    const nodes = [cardEl, ...cardEl.querySelectorAll("*")];
    for (const el of nodes) {
      for (const attr of el.attributes || []) {
        if (attr.name === "href" || attr.name.startsWith("data-")) {
          const match = String(attr.value || "").match(
            /https?:\/\/[^\s"'<>]+\.(?:mp4|webm)(?:\?[^\s"'<>]*)?/i,
          );
          if (match && !downloadedMediaUrls.has(match[0])) {
            const mime = /\.webm(?:\?|$)/i.test(match[0]) ? "video/webm" : "video/mp4";
            return { url: match[0], mime };
          }
        }
      }
    }

    // 2. Check recent PerformanceResourceTiming entries for video assets
    try {
      const entries = performance.getEntriesByType?.("resource") || [];
      const now = performance.now();
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (!entry?.name) continue;
        if (now - entry.startTime > 60000) break;
        if (
          /\.(?:mp4|webm)(?:\?|$)/i.test(entry.name) &&
          !downloadedMediaUrls.has(entry.name)
        ) {
          const mime = /\.webm(?:\?|$)/i.test(entry.name) ? "video/webm" : "video/mp4";
          return { url: entry.name, mime };
        }
      }
    } catch {
      // ignore
    }

    return null;
  }

  function closeOpenedVideoOverlay(dialogsBefore) {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );

    const dialogsNow = [
      ...document.querySelectorAll("[role='dialog'], dialog, [aria-modal='true']"),
    ].filter(isVisible);
    if (dialogsNow.length > dialogsBefore) {
      for (const dlg of dialogsNow) {
        const closeBtn = dlg.querySelector(
          'button[aria-label*="close" i], button[aria-label*="关闭"], button[data-testid*="close" i]',
        );
        if (closeBtn && isVisible(closeBtn)) {
          closeBtn.click();
          break;
        }
      }
    }
  }

  async function revealLazyVideoUrl(triggerEl) {
    const existingSrcs = getAllDocumentVideoSrcs();
    const dialogsBefore = [
      ...document.querySelectorAll("[role='dialog'], dialog, [aria-modal='true']"),
    ].filter(isVisible).length;

    try {
      triggerEl.click();
    } catch {
      return null;
    }

    let found = null;
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      await sleep(150);
      for (const v of document.querySelectorAll("video")) {
        const sourceEl = v.querySelector("source[src]");
        const src = v.currentSrc || v.src || sourceEl?.src || "";
        if (!src) continue;
        if (!existingSrcs.has(src) || existingSrcs.size === 0) {
          found = { url: src, mime: sourceEl?.type || "video/mp4" };
          break;
        }
      }
      if (found) break;
    }

    closeOpenedVideoOverlay(dialogsBefore);
    return found;
  }

  async function scanNodeForMedia(
    rootNode,
    { dedupe = true, skipUrls = null, skipNodes = null, mark = true, scanLazyVideos = true } = {},
  ) {
    if (!rootNode) return [];
    const results = [];
    const seenInNode = new Set();
    const skipPosterImgs = new Set();
    let idx = 0;
    const alreadyHandled = (raw) =>
      seenInNode.has(raw) ||
      (skipUrls && skipUrls.has(raw)) ||
      (dedupe && downloadedMediaUrls.has(raw));
    const remember = (raw) => {
      seenInNode.add(raw);
      if (mark) downloadedMediaUrls.add(raw);
    };
    const nameFromUrl = (rawUrl, fallback) => {
      try {
        const u = new URL(rawUrl);
        const base = decodeURIComponent((u.pathname.split("/").pop() || "").trim())
          .replace(/[\\/:*?"<>|]/g, "_")
          .slice(0, 80);
        if (base && /\.[a-zA-Z0-9]{2,6}$/.test(base)) return base;
      } catch {
        // not a URL (data: etc.)
      }
      return fallback;
    };

    // 1. Direct <video> / <video> source[src]
    const videos = queryAllDeep(rootNode, "video").filter(
      (v) =>
        !(skipNodes && skipNodes.has(v)) &&
        !(v.closest && v.closest("[data-agenthud-cmd-bar='1']")) &&
        !isInsideUserMessage(v),
    );
    for (const video of videos) {
      const sourceEl = video.querySelector("source[src]");
      const src = video.currentSrc || video.src || sourceEl?.src || "";
      if (!src || alreadyHandled(src)) continue;

      const resolved = await resolveDownloadableUrl(src, sourceEl?.type || "video/mp4");
      if (!resolved) continue;
      remember(src);
      idx += 1;
      const ext = inferExtensionFromMime(resolved.mime, "mp4");
      results.push({
        url: resolved.url,
        name: nameFromUrl(src, `muse_video_${Date.now()}_${idx}.${ext}`),
        mime: resolved.mime || "video/mp4",
        kind: "video",
      });
    }

    // 1b. Lazy video thumbnail cards (Muse renders poster <img> + "0:03" / "Video duration:" until clicked)
    if (results.length === 0 && scanLazyVideos) {
      const lazyCards = findLazyVideoCards(rootNode);
      for (const card of lazyCards) {
        let videoHit = findLazyVideoUrlWithoutClick(card.cardEl);
        if (!videoHit) {
          videoHit = await revealLazyVideoUrl(card.triggerEl);
        }
        if (!videoHit || !videoHit.url) continue;
        if (alreadyHandled(videoHit.url)) continue;

        const resolved = await resolveDownloadableUrl(
          videoHit.url,
          videoHit.mime || "video/mp4",
        );
        if (!resolved) continue;
        remember(videoHit.url);
        skipPosterImgs.add(card.imgEl);
        idx += 1;
        const ext = inferExtensionFromMime(resolved.mime, "mp4");
        results.push({
          url: resolved.url,
          name: nameFromUrl(videoHit.url, `muse_video_${Date.now()}_${idx}.${ext}`),
          mime: resolved.mime || "video/mp4",
          kind: "video",
        });
      }
    }

    // 2. Generated <img> elements (natural/rendered size >= 64px; also covers images that are still loading)
    const imgs = queryAllDeep(rootNode, "img").filter(
      (img) =>
        !(skipNodes && skipNodes.has(img)) &&
        !(img.closest && img.closest("[data-agenthud-cmd-bar='1']")) &&
        !isInsideUserMessage(img) &&
        !skipPosterImgs.has(img),
    );
    for (const img of imgs) {
      const src = img.currentSrc || img.src || "";
      if (!src || alreadyHandled(src)) continue;
      const rect = img.getBoundingClientRect();
      const bigEnough =
        (img.naturalWidth >= 64 && img.naturalHeight >= 64) ||
        img.width >= 64 ||
        (rect.width >= 64 && rect.height >= 64);
      if (!bigEnough) continue;
      const meta = `${img.alt || ""} ${img.className || ""} ${src}`;
      if (/\b(?:avatar|favicon|emoji|profile-pic|user-icon)\b/i.test(meta)) continue;

      const resolved = await resolveDownloadableUrl(src, "image/png", { preferFetch: true });
      if (!resolved) continue;
      remember(src);
      idx += 1;
      const ext = inferExtensionFromMime(resolved.mime, "png");
      results.push({
        url: resolved.url,
        name: nameFromUrl(src, `muse_image_${Date.now()}_${idx}.${ext}`),
        mime: resolved.mime || "image/png",
        kind: "image",
      });
    }

    // 2b. Generated image previews rendered as CSS background-image
    for (const el of queryAllDeep(rootNode, "*")) {
      if (skipNodes && skipNodes.has(el)) continue;
      if (el.closest && el.closest("[data-agenthud-cmd-bar='1']")) continue;
      if (isInsideUserMessage(el)) continue;
      const raw = backgroundImageUrl(el);
      if (!raw || !/^(?:https?:|blob:|data:)/i.test(raw)) continue;
      if (alreadyHandled(raw)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 128 || rect.height < 128) continue;
      const meta = `${el.className || ""} ${el.id || ""} ${raw}`;
      if (/\b(?:avatar|favicon|emoji|profile-pic|user-icon|logo|icon)\b/i.test(meta)) continue;

      const resolved = await resolveDownloadableUrl(raw, "image/png", { preferFetch: true });
      if (!resolved) continue;
      remember(raw);
      idx += 1;
      const ext = inferExtensionFromMime(resolved.mime, "png");
      results.push({
        url: resolved.url,
        name: nameFromUrl(raw, `muse_image_${Date.now()}_${idx}.${ext}`),
        mime: resolved.mime || "image/png",
        kind: "image",
      });
    }

    // 3. Explicit <a download> file links
    const links = queryAllDeep(rootNode, "a[download][href]").filter(
      (a) =>
        !(skipNodes && skipNodes.has(a)) &&
        !(a.closest && a.closest("[data-agenthud-cmd-bar='1']")) &&
        !isInsideUserMessage(a),
    );
    for (const a of links) {
      const href = a.href || "";
      if (!href || alreadyHandled(href)) continue;

      const resolved = await resolveDownloadableUrl(href, "application/octet-stream");
      if (!resolved) continue;
      remember(href);
      idx += 1;
      const dlName = (a.getAttribute("download") || "").trim() || `muse_file_${Date.now()}_${idx}`;
      results.push({
        url: resolved.url,
        name: dlName,
        mime: resolved.mime || "application/octet-stream",
        kind: "file",
      });
    }

    return results;
  }

  async function collectGeneratedMedia(node, { dedupe = true, skipUrls = null } = {}) {
    if (!node) return [];
    const direct = await scanNodeForMedia(node, { dedupe, skipUrls });
    if (direct.length > 0) return direct;
    const container = resolveTurnMediaContainer(node);
    if (container && container !== node) {
      return await scanNodeForMedia(container, { dedupe, skipUrls });
    }
    return [];
  }

  async function scanSideChats() {
    const panel = document.querySelector('[data-testid="hatch-side-chats-panel-shell"]');
    if (!panel || !isVisible(panel)) return;

    const candidates = [
      ...panel.querySelectorAll('a[href], button, [role="listitem"], [role="button"]'),
    ].filter(isVisible);

    let emitted = 0;
    for (const el of candidates) {
      if (emitted >= 20) break;
      const title = (
        el.getAttribute("aria-label") ||
        el.innerText ||
        el.textContent ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim();
      if (!title || title.length < 2 || title.length > 140) continue;
      if (/^(?:new chat|close|collapse|expand|settings|新对话|关闭|收起|展开|设置)$/i.test(title)) {
        continue;
      }

      const href = el.tagName === "A" ? el.getAttribute("href") || "" : "";
      const dataId =
        el.getAttribute("data-chat-id") ||
        el.getAttribute("data-id") ||
        el.getAttribute("data-testid") ||
        "";

      let sid;
      if (href && href !== "/") {
        sid = deriveSessionId(new URL(href, location.origin).href);
      } else if (dataId && !/^hatch-side-chats/i.test(dataId)) {
        sid = sanitizeSessionId(`muse-side-${dataId}`);
      } else {
        const slug = title
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 48);
        if (!slug) continue;
        sid = sanitizeSessionId(`muse-side-${slug}`);
      }

      if (sid === currentSessionId || seenSideChatIds.has(sid)) continue;
      seenSideChatIds.add(sid);
      emitted += 1;
      await emitEvent(
        {
          type: "session.created",
          session_id: sid,
          title: title.slice(0, 120),
        },
        "idle",
      );
    }
  }

  async function attachFilesToPage(attachments, composer) {
    if (!Array.isArray(attachments) || attachments.length === 0) {
      return { ok: true, count: 0 };
    }

    const dt = new DataTransfer();
    for (const att of attachments) {
      if (!att || typeof att.base64 !== "string") continue;
      const binary = atob(att.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const file = new File([bytes], att.name || "attachment", {
        type: att.mime || "application/octet-stream",
      });
      dt.items.add(file);
    }

    if (dt.files.length === 0) {
      return { ok: true, count: 0 };
    }

    const form = composer?.closest("form") || document;
    let fileInput = form.querySelector('input[type="file"]');
    if (!fileInput && form !== document) {
      fileInput = document.querySelector('input[type="file"]');
    }

    if (fileInput) {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event("input", { bubbles: true }));
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (composer) {
      composer.focus({ preventScroll: false });
      try {
        composer.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          }),
        );
      } catch {
        // fallback to drop
      }
      try {
        composer.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        );
      } catch {
        // ignore if DragEvent constructor restricts dataTransfer
      }
    }

    // Wait via setTimeout (never rAF) so the UI registers the uploaded file(s) before submit.
    await sleep(400);
    return { ok: true, count: dt.files.length };
  }

  function getLastAssistantText() {
    const snap = getAssistantSnapshot();
    if (!snap.text) return "";
    return snap.text.replace(/\s+/g, " ").trim().slice(0, MAX_PREVIEW_CHARS);
  }

  function getLastUserText() {
    for (const sel of SELECTORS.userMessages) {
      let nodes;
      try {
        nodes = [...document.querySelectorAll(sel)].filter(isVisible);
      } catch {
        continue;
      }
      if (nodes.length > 0) {
        const last = nodes[nodes.length - 1];
        const text = (last.innerText || last.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        if (text) {
          return text.slice(0, MAX_PREVIEW_CHARS);
        }
      }
    }
    return "";
  }

  function detectGenerating() {
    const stopBtn = queryFirstVisible(SELECTORS.stopButton);
    if (stopBtn) return true;
    const busy = document.querySelector(
      'main [aria-busy="true"], [role="log"] [aria-busy="true"], [role="feed"] [aria-busy="true"]',
    );
    return Boolean(busy && isVisible(busy));
  }

  function detectWaitingPrompt() {
    // Look for explicit confirmation/action prompts inside the main chat area
    const main = document.querySelector("main, [role='main']");
    if (!main) return false;
    const buttons = [...main.querySelectorAll("button")].filter(isVisible);
    return buttons.some((btn) => {
      const label = (
        btn.getAttribute("aria-label") ||
        btn.innerText ||
        ""
      ).trim();
      return /^(?:Approve|Allow|Confirm|Continue|确认|允许|继续)$/i.test(label);
    });
  }

  // --- Messaging to Service Worker ---

  async function emitEvent(event, state) {
    try {
      await chrome.runtime.sendMessage({
        type: "muse_event",
        event,
        state: state || event.type,
      });
    } catch {
      // Extension context may be reloading
    }
  }

  async function syncSessionMetadata(state = "idle") {
    if (!currentSessionId) return;
    try {
      await chrome.runtime.sendMessage({
        type: "muse_session_sync",
        session_id: currentSessionId,
        title: currentTitle,
        url: location.href,
        state,
      });
    } catch {
      // ignore
    }
  }

  // --- State Machine ---

  async function ensureSessionInitialized() {
    const nextId = deriveSessionId(location.href);
    const nextTitle = deriveTitle();

    if (currentSessionId && currentSessionId !== nextId) {
      // Previous conversation ended/switched
      if (isGenerating && activeTurnId) {
        await emitEvent(
          {
            type: "session.turn.completed",
            session_id: currentSessionId,
            turn_id: activeTurnId,
            message: getLastAssistantText(),
          },
          "idle",
        );
      }
      await emitEvent(
        {
          type: "session.ended",
          session_id: currentSessionId,
          reason: "navigated",
        },
        "ended",
      );
      isGenerating = false;
      activeTurnId = null;
      lastWaitingSignal = false;
    }

    if (currentSessionId !== nextId) {
      currentSessionId = nextId;
      currentTitle = nextTitle;
      currentUrl = location.href;
      lastAssistantSnapshot = getLastAssistantText();
      await emitEvent(
        {
          type: "session.created",
          session_id: currentSessionId,
          title: currentTitle,
        },
        "idle",
      );
    } else if (nextTitle !== currentTitle || location.href !== currentUrl) {
      currentTitle = nextTitle;
      currentUrl = location.href;
      await syncSessionMetadata(isGenerating ? "generating" : "idle");
    }
  }

  async function evaluateDomState() {
    await ensureSessionInitialized();

    const generatingNow = detectGenerating();

    if (generatingNow && !isGenerating) {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      isGenerating = true;
      activeTurnCaptured = bridgeCapturePending && Date.now() <= bridgeCaptureDeadline;
      bridgeCapturePending = false;
      if (!turnMediaBaseline || Date.now() - baselineSetAt > 10000) {
        turnMediaBaseline = snapshotMediaBaseline();
        baselineSetAt = Date.now();
      }
      if (!activeTurnPromptText) {
        activeTurnPromptText = (lastPromptText || getLastUserText() || "").slice(
          0,
          MAX_PREVIEW_CHARS,
        );
      }
      turnCounter += 1;
      activeTurnId = `turn_${Date.now()}_${turnCounter}`;
      const promptText = lastPromptText || getLastUserText();
      lastPromptText = "";
      await emitEvent(
        {
          type: "session.turn.started",
          session_id: currentSessionId,
          turn_id: activeTurnId,
          ...(promptText ? { prompt: promptText } : {}),
          title: currentTitle,
        },
        "generating",
      );
      ensureBackgroundTurnWatch(300000);
    } else if (!generatingNow && isGenerating) {
      // Debounce brief UI flickers before emitting turn.completed
      if (!settleTimer) {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          void (async () => {
            if (detectGenerating()) return;
            await finishActiveTurn();
          })();
        }, 650);
      }
    } else if (
      !generatingNow &&
      !isGenerating &&
      lastTurnBeforeSnapshot &&
      Date.now() < backgroundWatchUntil
    ) {
      // Fallback for fast turns that finished before a stop button was observed
      const snap = getAssistantSnapshot();
      const hasNew =
        snap.text.length > 0 &&
        (snap.count > lastTurnBeforeSnapshot.count ||
          snap.text !== lastTurnBeforeSnapshot.text);
      if (hasNew && !settleTimer) {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          void (async () => {
            if (detectGenerating() || isGenerating) return;
            if (!lastTurnBeforeSnapshot) return;
            const latest = getAssistantSnapshot();
            if (
              latest.text.length > 0 &&
              (latest.count > lastTurnBeforeSnapshot.count ||
                latest.text !== lastTurnBeforeSnapshot.text)
            ) {
              turnCounter += 1;
              activeTurnId = activeTurnId || `turn_${Date.now()}_${turnCounter}`;
              activeTurnCaptured = bridgeCapturePending && Date.now() <= bridgeCaptureDeadline;
              bridgeCapturePending = false;
              await finishActiveTurn();
            }
          })();
        }, 1200);
      }
    }

    const waitingNow = !generatingNow && detectWaitingPrompt();
    if (waitingNow && !lastWaitingSignal) {
      lastWaitingSignal = true;
      await emitEvent(
        {
          type: "session.waiting",
          session_id: currentSessionId,
          message: "Muse is waiting for user confirmation",
        },
        "waiting",
      );
    } else if (!waitingNow && lastWaitingSignal) {
      lastWaitingSignal = false;
    }

    scanForAgentHudCommandBlocks();
    await scanSideChats();
  }

  async function finishActiveTurn() {
    isGenerating = false;
    const captureMedia = activeTurnCaptured;
    activeTurnCaptured = false;
    const assistantBefore = lastTurnBeforeSnapshot;
    lastTurnBeforeSnapshot = null;
    stopBackgroundTurnWatch();

    const tid = activeTurnId || `turn_${Date.now()}`;
    activeTurnId = null;

    // Muse may keep rendering the final bubbles and loading generated media
    // after the stop button disappears. Wait for the output to settle first.
    await settleTurnOutput(7000);

    let fullReply = getAssistantReplyText();
    if (assistantBefore && fullReply && fullReply === assistantBefore.text) {
      // The selector still points at the previous turn; fall back to the text
      // after the prompt instead of returning a stale reply.
      const fallback = extractFallbackReplyText();
      if (fallback) fullReply = fallback;
    }
    lastAssistantSnapshot = fullReply
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_PREVIEW_CHARS);

    let files = [];
    if (captureMedia) {
      try {
        const media = await collectTurnMedia();
        if (media.length > 0) files = await requestMediaDownload(media);
      } catch {
        files = [];
      }
    }

    const base = {
      type: "session.turn.completed",
      session_id: currentSessionId,
      turn_id: tid,
      title: currentTitle,
    };
    const messageText = fullReply || (files.length > 0 ? "(Generated media)" : "");

    if (!captureMedia) {
      // A turn started directly on the Muse page (not through the bridge):
      // report the turn but never download its images/videos.
      await emitEvent(
        {
          ...base,
          ...(messageText ? { message: messageText } : {}),
          final: true,
        },
        "idle",
      );
    } else if (files.length > 0) {
      await emitEvent(
        {
          ...base,
          ...(messageText ? { message: messageText } : {}),
          files,
          final: true,
        },
        "idle",
      );
      startLateTurnWatch({
        turnId: tid,
        sessionId: currentSessionId,
        title: currentTitle,
        emittedText: fullReply,
        files: [...files],
        finalEmitted: true,
        deadline: Date.now() + LATE_MEDIA_WATCH_MS,
      });
    } else {
      // Media sometimes mounts a little after the text. Send a provisional
      // completion and confirm (or enrich) it once the short watch window ends.
      await emitEvent(
        {
          ...base,
          ...(messageText ? { message: messageText } : {}),
          final: false,
        },
        "idle",
      );
      startLateTurnWatch({
        turnId: tid,
        sessionId: currentSessionId,
        title: currentTitle,
        emittedText: fullReply,
        files: [],
        finalEmitted: false,
        deadline: Date.now() + LATE_NO_MEDIA_WATCH_MS,
      });
    }
    lastPromptText = "";
  }

  function stopBackgroundTurnWatch() {
    if (backgroundWatchTimer) {
      clearTimeout(backgroundWatchTimer);
      backgroundWatchTimer = null;
    }
    backgroundWatchUntil = 0;
  }

  function ensureBackgroundTurnWatch(durationMs = 180000) {
    // setTimeout-based watcher ensures background tabs still emit session.turn.completed
    // even when Chrome throttles requestAnimationFrame.
    backgroundWatchUntil = Math.max(backgroundWatchUntil, Date.now() + durationMs);
    if (backgroundWatchTimer) return;

    const tick = () => {
      backgroundWatchTimer = null;
      if (!isGenerating && !lastTurnBeforeSnapshot) {
        backgroundWatchUntil = 0;
        return;
      }
      if (!isGenerating && Date.now() >= backgroundWatchUntil) {
        lastTurnBeforeSnapshot = null;
        return;
      }
      void evaluateDomState();
      backgroundWatchTimer = setTimeout(tick, 500);
    };
    backgroundWatchTimer = setTimeout(tick, 500);
  }

  function scheduleEvaluation() {
    if (rafScheduled) return;
    rafScheduled = true;
    if (document.hidden) {
      setTimeout(() => {
        rafScheduled = false;
        void evaluateDomState();
      }, 120);
      return;
    }
    requestAnimationFrame(() => {
      rafScheduled = false;
      void evaluateDomState();
    });
  }

  // --- React-safe Composer Input & Commands ---

  function setNativeInputValue(el, value) {
    el.focus({ preventScroll: false });

    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto =
        el.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      if (descriptor && typeof descriptor.set === "function") {
        descriptor.set.call(el, value);
      } else {
        el.value = value;
      }
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: value,
        }),
      );
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    if (el.isContentEditable) {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection?.removeAllRanges();
      selection?.addRange(range);
      const inserted = document.execCommand?.("insertText", false, value);
      if (!inserted) {
        el.textContent = value;
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            inputType: "insertText",
            data: value,
          }),
        );
      }
      return true;
    }

    return false;
  }

  async function sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForComposer(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const el = queryFirstVisible(SELECTORS.composer);
      if (el) return el;
      await sleep(150);
    }
    return null;
  }

  // --- Reverse Control: Inject Context & `agenthud` Command Block Confirmation Bar ---

  const SUPPORTED_HUD_METHODS = new Set([
    "list_sessions",
    "send_message",
    "start_session",
    "get_message",
    "list_models",
  ]);

  function parseAgentHudCommandBlock(preEl) {
    const codeEl = preEl.querySelector("code") || preEl;
    const raw = (codeEl.innerText || codeEl.textContent || "").trim();
    if (!raw || raw.length > 32768) return null;

    const cls = `${preEl.className || ""} ${codeEl.className || ""}`;
    const isTaggedLang = /(?:^|\s)(?:language-|lang-)agenthud(?:\s|$)/i.test(cls);

    // Strip optional leading "agenthud" header line if Muse renders language label inside <pre>
    let jsonText = raw;
    if (/^agenthud\s*\n/i.test(jsonText)) {
      jsonText = jsonText.replace(/^agenthud\s*\n/i, "").trim();
    }
    if (!jsonText.startsWith("{") || !jsonText.endsWith("}")) {
      return null;
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    if (typeof parsed.method !== "string" || !SUPPORTED_HUD_METHODS.has(parsed.method)) {
      return null;
    }
    if (!isTaggedLang && parsed.arguments !== undefined && typeof parsed.arguments !== "object") {
      return null;
    }

    return {
      method: parsed.method,
      arguments:
        parsed.arguments && typeof parsed.arguments === "object"
          ? parsed.arguments
          : {},
    };
  }

  function summarizeHudCommand(cmd) {
    const args = cmd.arguments || {};
    if (cmd.method === "send_message" && args.to) {
      return `send_message -> ${String(args.to).slice(0, 48)}`;
    }
    if (cmd.method === "start_session" && args.agent) {
      return `start_session -> ${String(args.agent).slice(0, 32)}`;
    }
    return cmd.method;
  }

  function formatHudResultForChat(method, res) {
    const payload = res?.ok ? res.result : { error: res?.error || "Unknown error" };
    let serialized = "";
    try {
      serialized = JSON.stringify(payload, null, 2);
    } catch {
      serialized = String(payload);
    }
    if (serialized.length > 3500) {
      serialized = `${serialized.slice(0, 3500)}\n... (truncated)`;
    }
    const status = res?.ok ? "ok" : "error";
    return `[Agent HUD ${method} (${status})]\n\`\`\`json\n${serialized}\n\`\`\``;
  }

  function attachAgentHudBar(preEl, cmd) {
    preEl.setAttribute("data-agenthud-cmd-attached", "1");

    const bar = document.createElement("div");
    bar.setAttribute("data-agenthud-cmd-bar", "1");
    Object.assign(bar.style, {
      marginTop: "6px",
      marginBottom: "8px",
      padding: "8px 10px",
      borderRadius: "8px",
      border: "1px solid rgba(56, 189, 248, 0.35)",
      background: "rgba(15, 23, 42, 0.88)",
      color: "#e2e8f0",
      fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      fontSize: "12px",
      display: "flex",
      flexDirection: "column",
      gap: "6px",
    });

    const row = document.createElement("div");
    Object.assign(row.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      flexWrap: "wrap",
    });

    const label = document.createElement("span");
    label.textContent = `Agent HUD · ${summarizeHudCommand(cmd)}`;
    Object.assign(label.style, {
      fontWeight: "600",
      color: "#7dd3fc",
    });

    const controls = document.createElement("div");
    Object.assign(controls.style, {
      display: "flex",
      alignItems: "center",
      gap: "6px",
    });

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.textContent = "Run in Agent HUD";
    Object.assign(runBtn.style, {
      padding: "4px 10px",
      borderRadius: "6px",
      border: "1px solid rgba(56, 189, 248, 0.55)",
      background: "rgba(56, 189, 248, 0.18)",
      color: "#e0f2fe",
      fontSize: "12px",
      fontWeight: "600",
      cursor: "pointer",
    });

    const sendBackBtn = document.createElement("button");
    sendBackBtn.type = "button";
    sendBackBtn.textContent = "Resend";
    sendBackBtn.hidden = true;
    Object.assign(sendBackBtn.style, {
      padding: "4px 10px",
      borderRadius: "6px",
      border: "1px solid rgba(16, 185, 129, 0.55)",
      background: "rgba(16, 185, 129, 0.18)",
      color: "#d1fae5",
      fontSize: "12px",
      fontWeight: "600",
      cursor: "pointer",
    });

    const statusEl = document.createElement("div");
    statusEl.hidden = true;
    Object.assign(statusEl.style, {
      fontSize: "11px",
      color: "#94a3b8",
    });

    const resultPre = document.createElement("pre");
    resultPre.hidden = true;
    Object.assign(resultPre.style, {
      margin: "0",
      padding: "6px 8px",
      borderRadius: "6px",
      background: "rgba(2, 6, 23, 0.72)",
      color: "#cbd5e1",
      fontSize: "11px",
      maxHeight: "160px",
      overflow: "auto",
      whiteSpace: "pre-wrap",
      wordBreak: "break-word",
    });

    let lastFormattedResult = "";

    runBtn.addEventListener("click", () => {
      void (async () => {
        runBtn.disabled = true;
        runBtn.textContent = "Running…";
        statusEl.hidden = false;
        statusEl.style.color = "#94a3b8";
        statusEl.textContent = `Calling Agent HUD (${cmd.method})…`;
        try {
          const res = await chrome.runtime.sendMessage({
            type: "muse_hud_call",
            method: cmd.method,
            arguments: cmd.arguments,
          });
          lastFormattedResult = formatHudResultForChat(cmd.method, res);
          resultPre.textContent = JSON.stringify(
            res?.ok ? res.result : { error: res?.error || "Unknown error" },
            null,
            2,
          ).slice(0, 2000);
          resultPre.hidden = false;
          sendBackBtn.hidden = false;
          sendBackBtn.disabled = false;
          sendBackBtn.textContent = "Resend";

          const sendResp = await handleSendMessage(lastFormattedResult);
          if (sendResp?.ok) {
            if (res?.ok) {
              statusEl.textContent = "Completed & sent to Muse";
              statusEl.style.color = "#34d399";
            } else {
              statusEl.textContent = `Failed (sent error to Muse): ${res?.error || "Unknown error"}`;
              statusEl.style.color = "#fbbf24";
            }
          } else {
            const prefix = res?.ok
              ? "Completed"
              : `Failed (${res?.error || "Unknown error"})`;
            statusEl.textContent = `${prefix} — auto-send failed: ${sendResp?.error || "could not submit"}`;
            statusEl.style.color = "#f87171";
          }
          runBtn.textContent = "Run again";
        } catch (err) {
          statusEl.textContent = `Error: ${err?.message || err}`;
          statusEl.style.color = "#f87171";
          runBtn.textContent = "Retry";
        } finally {
          runBtn.disabled = false;
        }
      })();
    });

    sendBackBtn.addEventListener("click", () => {
      void (async () => {
        if (!lastFormattedResult) return;
        sendBackBtn.disabled = true;
        const resp = await handleSendMessage(lastFormattedResult);
        if (resp?.ok) {
          sendBackBtn.textContent = "Resent";
          statusEl.textContent = "Resent result to Muse";
          statusEl.style.color = "#34d399";
        } else {
          statusEl.textContent = resp?.error || "Could not send to Muse";
          statusEl.style.color = "#f87171";
        }
        sendBackBtn.disabled = false;
      })();
    });

    controls.appendChild(runBtn);
    controls.appendChild(sendBackBtn);
    row.appendChild(label);
    row.appendChild(controls);
    bar.appendChild(row);
    bar.appendChild(statusEl);
    bar.appendChild(resultPre);

    preEl.insertAdjacentElement("afterend", bar);
  }

  function scanForAgentHudCommandBlocks() {
    const root = document.querySelector("main, [role='main']") || document.body;
    if (!root) return;
    const blocks = root.querySelectorAll("pre:not([data-agenthud-cmd-attached='1'])");
    for (const preEl of blocks) {
      if (preEl.closest("form, [contenteditable='true']")) continue;
      if (!isVisible(preEl)) continue;
      const cmd = parseAgentHudCommandBlock(preEl);
      if (cmd) {
        attachAgentHudBar(preEl, cmd);
      }
    }
  }

  async function handleInjectContext(text) {
    const contextText = String(text || "").trim();
    if (!contextText) {
      return { ok: false, session_id: currentSessionId || "", error: "Empty context text" };
    }
    const composer = await waitForComposer(12000);
    if (!composer) {
      let debug = "";
      try {
        const roots = collectDeepRoots(document);
        const textareas = queryAllDeep(document, "textarea");
        const editables = queryAllDeep(document, "[contenteditable='true']");
        const visibleTextareas = textareas.filter((el) => isVisible(el)).length;
        const visibleEditables = editables.filter((el) => isVisible(el)).length;
        const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 160);
        debug =
          ` [ready=${document.readyState} roots=${roots.length} textareas=${textareas.length}/${visibleTextareas}visible editables=${editables.length}/${visibleEditables}visible title=${JSON.stringify(document.title)} url=${location.href} text=${JSON.stringify(bodyText)}]`;
      } catch (err) {
        debug = ` [debug failed: ${String(err?.message || err).slice(0, 120)}]`;
      }
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "Could not find visible Muse message composer" + debug,
      };
    }
    const existing =
      composer.tagName === "TEXTAREA" || composer.tagName === "INPUT"
        ? composer.value || ""
        : composer.innerText || composer.textContent || "";
    const combined = existing.trim()
      ? `${contextText}\n\n${existing}`
      : `${contextText}\n`;
    setNativeInputValue(composer, combined);
    return {
      ok: true,
      session_id: currentSessionId || "",
    };
  }

  async function handleSendMessage(text, options = {}) {
    const messageText = String(text || "").trim();
    const attachments = Array.isArray(options.attachments) ? options.attachments : [];
    if (!messageText && attachments.length === 0) {
      return { ok: false, session_id: currentSessionId || "", error: "Empty message text" };
    }

    const composer = await waitForComposer(12000);
    if (!composer) {
      let debug = "";
      try {
        const roots = collectDeepRoots(document);
        const textareas = queryAllDeep(document, "textarea");
        const editables = queryAllDeep(document, "[contenteditable='true']");
        const visibleTextareas = textareas.filter((el) => isVisible(el)).length;
        const visibleEditables = editables.filter((el) => isVisible(el)).length;
        const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 160);
        debug =
          ` [ready=${document.readyState} roots=${roots.length} textareas=${textareas.length}/${visibleTextareas}visible editables=${editables.length}/${visibleEditables}visible title=${JSON.stringify(document.title)} url=${location.href} text=${JSON.stringify(bodyText)}]`;
      } catch (err) {
        debug = ` [debug failed: ${String(err?.message || err).slice(0, 120)}]`;
      }
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "Could not find visible Muse message composer" + debug,
      };
    }

    lastTurnBeforeSnapshot = getAssistantSnapshot();
    activeTurnPromptText = messageText
      ? messageText.slice(0, MAX_PREVIEW_CHARS)
      : "";

    if (attachments.length > 0) {
      await attachFilesToPage(attachments, composer);
    }

    stopLateTurnWatch();
    turnMediaBaseline = snapshotMediaBaseline();
    baselineSetAt = Date.now();
    bridgeCapturePending = true;
    bridgeCaptureDeadline = Date.now() + 30000;

    if (messageText) {
      lastPromptText = messageText.slice(0, MAX_PREVIEW_CHARS);
      setNativeInputValue(composer, messageText);
      await sleep(120);
    }

    // Prefer clicking the enabled Send button within the composer's form first
    const form = composer.closest("form") || document;
    let sendBtn = queryFirstVisible(SELECTORS.sendButton, form);
    if (!sendBtn && form !== document) {
      sendBtn = queryFirstVisible(SELECTORS.sendButton, document);
    }

    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
    } else {
      // Fallback: press Enter in composer
      for (const type of ["keydown", "keypress", "keyup"]) {
        composer.dispatchEvent(
          new KeyboardEvent(type, {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    }

    // Start background-safe turn watcher so session.turn.completed (with reply & files)
    // fires asynchronously even in background tabs, while returning delivery ack immediately.
    ensureBackgroundTurnWatch(300000);
    setTimeout(() => {
      void evaluateDomState();
    }, 250);

    await ensureSessionInitialized();

    return {
      ok: true,
      session_id: currentSessionId,
      title: currentTitle,
      url: location.href,
    };
  }

  async function handleStartSession(text, freshTab, options = {}) {
    if (!freshTab) {
      const newChatBtn = queryFirstVisible(SELECTORS.newChat);
      if (newChatBtn) {
        newChatBtn.click();
        await sleep(500);
      } else if (location.pathname !== "/") {
        history.pushState({}, "", "/");
        window.dispatchEvent(new PopStateEvent("popstate"));
        await sleep(400);
      }
    }

    await ensureSessionInitialized();

    if (
      (text && String(text).trim()) ||
      (Array.isArray(options.attachments) && options.attachments.length > 0)
    ) {
      return await handleSendMessage(text, options);
    }

    return {
      ok: true,
      session_id: currentSessionId,
      title: currentTitle,
      url: location.href,
    };
  }

  async function handleInterrupt() {
    const stopBtn = queryFirstVisible(SELECTORS.stopButton);
    if (!stopBtn) {
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "No active generation / stop button found",
      };
    }
    stopBtn.click();
    if (isGenerating && activeTurnId) {
      isGenerating = false;
      const tid = activeTurnId;
      activeTurnId = null;
      await emitEvent(
        {
          type: "session.turn.interrupted",
          session_id: currentSessionId,
          turn_id: tid,
        },
        "idle",
      );
    }
    return {
      ok: true,
      session_id: currentSessionId || "",
    };
  }

  // --- Proven Muse Usage / Quota DOM Reader (adapted from agent-hud-open/src/crates/agents/src/muse/usage.js) ---

  function museReset(text, today) {
    const s = text
      .normalize("NFKC")
      .replace(/\s+/g, " ")
      .split(/额外|額外|additional|extra/i)[0];
    if (!/周限额|周额度|週限額|weekly limit/i.test(s) || !/重置|reset/i.test(s)) {
      return undefined;
    }
    const dates = [
      ...s.matchAll(
        /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*[(（]?(?:周|星期|週)[一二三四五六日天][)）]?)?[\s,、]*(上午|下午|晚上|凌晨|中午)?\s*(\d{1,2}):(\d{2})(?![:\d])/g,
      ),
    ];
    if (dates.length !== 1) return undefined;
    const now = today ?? new Date();
    const [, yr, mo, dy, ap, hr, mm] = dates[0];
    const month = +mo - 1;
    const day = +dy;
    const m = +mm;
    let h = +hr;
    if (ap) {
      if (h < 1 || h > 12 || (ap === "中午" && h !== 12)) return undefined;
      h = (h % 12) + (/下午|晚上|中午/.test(ap) ? 12 : 0);
    }
    const year = yr
      ? +yr
      : now.getFullYear() + (month < now.getMonth() ? 1 : 0);
    const d = new Date(year, month, day, h, m);
    if (
      month === d.getMonth() &&
      day === d.getDate() &&
      h === d.getHours() &&
      m === d.getMinutes() &&
      d > now &&
      d - now <= 8 * 86400000
    ) {
      return +d;
    }
    return undefined;
  }

  function stepReadMuseUsage(state) {
    if (
      document.querySelector(
        "input[type=password],input[autocomplete=one-time-code]",
      )
    ) {
      return { phase: "signed-out" };
    }

    const heading =
      /^(?:使用情况|用量|使用狀況|使用量|用量情况|Usage|利用状況|使用状況)$/i;
    const named = /^(?:设置|設定|Settings)(?:…|\.\.\.)?$/i;
    const menuName =
      /^(?:设置|設定|Settings)(?:…|\.\.\.)?\s*(?:(?:Ctrl|Control|⌘)\s*\+?\s*)?[,，]$/i;
    const label = (el) =>
      (el.getAttribute("aria-label") || el.innerText || "").trim();
    const skip =
      "[contenteditable=true],article,form,[role=log],[role=feed],[role=textbox]";

    function blocked(el) {
      if (el.closest("[inert]")) return "inert";
      if (el.closest("[hidden],[aria-hidden=true]")) return "hidden";
      if (el.matches?.(":disabled") || el.closest("[aria-disabled=true]")) {
        return "disabled";
      }
      if (
        el.checkVisibility
          ? !el.checkVisibility({ visibilityProperty: true })
          : !el.getClientRects().length
      ) {
        return "layout";
      }
      return null;
    }

    const visible = (el) => !el.closest(skip) && !blocked(el);
    const dialogs = [
      ...document.querySelectorAll("[role=dialog],dialog,[aria-modal=true]"),
    ].filter(
      (el) => visible(el) && !el.matches?.("[role=menu],[role=listbox]"),
    );
    if (dialogs.length > 1) return { phase: "ambiguous" };
    const root = dialogs[0] || document;

    function openMenu(button) {
      if (button.getAttribute("aria-expanded") === "true") return;
      if (
        button.getAttribute("aria-haspopup") === "menu" &&
        typeof PointerEvent === "function"
      ) {
        button.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerType: "mouse",
            button: 0,
            buttons: 1,
            isPrimary: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        state.pointerAt = Date.now();
        return;
      }
      button.click();
    }

    const heads = [
      ...root.querySelectorAll(
        "h1,h2,h3,h4,h5,h6,[role=heading]" +
          (dialogs.length ? ",strong,span,p,div" : ""),
      ),
    ].filter(
      (el) =>
        visible(el) &&
        (el.children.length === 0 ||
          el.matches?.("h1,h2,h3,h4,h5,h6,[role=heading]")) &&
        (dialogs.length ||
          state.trigger ||
          el.closest("aside,[role=region]")) &&
        heading.test((el.innerText || "").trim()),
    );

    let scope = null;
    for (const h of heads) {
      let p = h.parentElement;
      while (
        p &&
        p !== document.body &&
        p !== document.documentElement &&
        root.contains(p)
      ) {
        if (
          p.querySelector("[role=progressbar]") &&
          !p.querySelector(
            "[role=log],article,[role=feed],[contenteditable=true]",
          ) &&
          /周限额|周额度|週限額|weekly limit/i.test(p.innerText || "")
        ) {
          scope = p;
          break;
        }
        p = p.parentElement;
      }
      if (scope) break;
    }

    if (!scope) {
      if (heads.length) return { phase: "heading" };
      if (dialogs.length) {
        if (state.menu && !state.general) {
          const general = [
            ...root.querySelectorAll("[role=tab],nav button"),
          ].filter(
            (el) =>
              visible(el) &&
              /^(?:General|通用|一般)$/i.test(label(el)) &&
              el.getAttribute("aria-selected") === "false",
          );
          if (general.length === 1) {
            state.general = true;
            general[0].click();
          }
        }
        return { phase: state.trigger ? "dialog" : "overlay" };
      }

      const all = [
        ...document.querySelectorAll("button,a,[role=button],[role=menuitem]"),
      ].filter((el) => !el.closest(skip + ",main,[role=main]"));

      const exact = all.filter((el) => {
        if (el.tagName === "A") {
          if (
            !state.trigger ||
            el.hasAttribute("download") ||
            (el.target && el.target !== "_self") ||
            (el.href && el.origin !== location.origin)
          ) {
            return false;
          }
        }
        const name =
          el.getAttribute("aria-label") ||
          el.innerText ||
          el.getAttribute("title") ||
          el.getAttribute("data-tooltip");
        if (!name) return false;
        const title = name.replace(/\s+/g, " ").trim();
        if (named.test(title)) return true;
        const inMenu =
          el.getAttribute("role") === "menuitem" || el.closest("[role=menu]");
        return state.trigger && inMenu && menuName.test(title);
      });

      const ready = exact.filter(visible);
      if (!ready.length && !state.trigger) {
        if (
          all.some(
            (el) =>
              visible(el) &&
              /^(Sign in|Log in|登录|登入|使用 Meta 账号登录|继续使用 Meta 帐户)$/i.test(
                label(el),
              ),
          )
        ) {
          return { phase: "signed-out" };
        }
        if (exact.length) return { phase: blocked(exact[0]) || "start" };
        return { phase: "start" };
      }

      if (!state.trigger) {
        const open = ready.filter((el) => el.hasAttribute("aria-haspopup"));
        const trigger =
          open.length === 1 ? open[0] : ready.length === 1 ? ready[0] : null;
        if (!trigger) return { phase: "ambiguous" };
        state.trigger = trigger;
        state.openedByAdapter = true;
        state.clicked = Date.now();
        openMenu(trigger);
      } else if (!state.menu) {
        const items = ready.filter(
          (el) => el.getAttribute("role") === "menuitem",
        );
        const menu = items.length
          ? items
          : ready.filter(
              (el) =>
                el !== state.trigger &&
                (el.closest("[role=menu]") ||
                  !el.hasAttribute("aria-haspopup")),
            );
        if (menu.length > 1) return { phase: "ambiguous" };
        if (menu.length === 1) {
          state.menu = menu[0];
          if (
            menu[0].getAttribute("role") === "menuitem" &&
            typeof menu[0].click === "function"
          ) {
            state.itemClicked = Date.now();
            menu[0].click();
            return { phase: "menu" };
          }
          menu[0].focus({ preventScroll: true });
          for (const type of ["keydown", "keyup"]) {
            menu[0].dispatchEvent(
              new KeyboardEvent(type, {
                key: "Enter",
                code: "Enter",
                bubbles: true,
                cancelable: true,
              }),
            );
          }
        } else {
          const trigger = ready.length === 1 ? ready[0] : null;
          if (
            trigger &&
            state.pointerAt !== undefined &&
            Date.now() - state.pointerAt >= 900 &&
            trigger === state.trigger &&
            trigger.getAttribute("aria-expanded") !== "true" &&
            ![...document.querySelectorAll("[role=menu]")].some(visible)
          ) {
            delete state.pointerAt;
            state.retried = true;
            trigger.click();
          }
        }
      }
      return { phase: state.menu ? "menu" : "trigger" };
    }

    const bars = [...scope.querySelectorAll("[role=progressbar]")].filter(
      visible,
    );
    function value(bar) {
      const raw = bar.getAttribute("aria-valuenow");
      if (raw === null || !/^\d{1,3}(?:\.\d+)?$/.test(raw)) return null;
      const min = Number(bar.getAttribute("aria-valuemin") || 0);
      const max = Number(bar.getAttribute("aria-valuemax") || 100);
      return min === 0 && max === 100 && Number(raw) <= 100
        ? Number(raw)
        : null;
    }

    const weekly = bars.filter((el) =>
      /^(?:免费版|免费方案|免費版|Free plan|Free|Pro|Plus|Max|Premium|Pro plan|Plus plan)$/i.test(
        label(el),
      ),
    );
    const first = weekly.length === 1 ? weekly[0] : null;
    if (!first) return { phase: "progress" };

    const s = (scope.innerText || "").normalize("NFKC").replace(/\s+/g, " ");
    const pct = [
      ...s.matchAll(
        /(?:已(?:使用|用)\s*(\d{1,3}(?:\.\d+)?)\s*%|(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|已使用|已用))/gi,
      ),
    ].map((m) => Number(m[1] || m[2]));
    const week = value(first);
    if (
      week == null ||
      (pct.length && Math.abs(week - pct[0]) > 0.51) ||
      !/重置|reset/i.test(s)
    ) {
      return { phase: "percent" };
    }

    const result = { week, at: Date.now() };
    const reset = museReset(s);
    if (reset) {
      result.weekReset = reset;
    } else {
      const times = new Set();
      for (const el of scope.querySelectorAll("[aria-label],[title]")) {
        if (!visible(el)) continue;
        for (const attr of ["aria-label", "title"]) {
          const attrLabel = el.getAttribute(attr);
          if (!attrLabel || attrLabel.length > 100 || !/重置|reset/i.test(attrLabel)) {
            continue;
          }
          const t = museReset(attrLabel);
          if (t) times.add(t);
        }
      }
      if (times.size === 1) result.weekReset = [...times][0];
    }

    if (bars.length === 2 && /额外|額外|additional|extra/i.test(s)) {
      const extra = value(bars.find((el) => el !== first));
      if (
        extra != null &&
        (pct.length < 2 || Math.abs(extra - pct[1]) <= 0.51)
      ) {
        result.extra = extra;
        const coarse = s.match(
          /剩余\s*(\d+(?:\.\d+)?)\s*(亿|万)\s*(?:个)?词元|(\d+(?:\.\d+)?)\s*([BMK])\s*tokens?\s*left/i,
        );
        if (coarse) {
          result.amount = coarse[1] || coarse[3];
          result.unit = (coarse[2] || coarse[4]).toUpperCase();
        }
      }
    }

    return result;
  }

  async function handleSyncQuota() {
    const state = { trigger: false, menu: false, openedByAdapter: false };
    const deadline = Date.now() + 6500;
    let lastPhase = "start";

    while (Date.now() < deadline) {
      const r = stepReadMuseUsage(state);
      if (r && typeof r.week === "number") {
        // Close settings dialog if we opened it ourselves
        if (state.openedByAdapter) {
          document.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Escape",
              code: "Escape",
              bubbles: true,
              cancelable: true,
            }),
          );
        }
        return {
          ok: true,
          session_id: currentSessionId || "",
          quota: r,
        };
      }
      if (r?.phase) {
        lastPhase = r.phase;
        if (["signed-out", "ambiguous", "disabled"].includes(r.phase)) {
          break;
        }
      }
      await sleep(300);
    }

    return {
      ok: false,
      session_id: currentSessionId || "",
      error: `Could not read Muse quota (phase: ${lastPhase})`,
    };
  }

  // --- Chrome Runtime Command Listener ---

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "muse_command") {
      return false;
    }

    (async () => {
      try {
        switch (message.action) {
          case "inject_context": {
            const res = await handleInjectContext(message.text);
            sendResponse(res);
            return;
          }
          case "send_message": {
            const res = await handleSendMessage(message.text, {
              attachments: Array.isArray(message.attachments) ? message.attachments : [],
            });
            sendResponse(res);
            return;
          }
          case "start_session": {
            const res = await handleStartSession(message.text, message.freshTab, {
              attachments: Array.isArray(message.attachments) ? message.attachments : [],
            });
            sendResponse(res);
            return;
          }
          case "interrupt": {
            const res = await handleInterrupt();
            sendResponse(res);
            return;
          }
          case "sync_quota": {
            const res = await handleSyncQuota();
            sendResponse(res);
            return;
          }
          default: {
            sendResponse({
              ok: false,
              session_id: currentSessionId || "",
              error: `Unknown Muse command: ${message.action}`,
            });
          }
        }
      } catch (err) {
        sendResponse({
          ok: false,
          session_id: currentSessionId || "",
          error: String(err?.message || err),
        });
      }
    })();

    return true;
  });

  // --- SPA Navigation & Mutation Observer Setup ---

  const origPushState = history.pushState;
  history.pushState = function (...args) {
    const ret = origPushState.apply(this, args);
    scheduleEvaluation();
    return ret;
  };

  const origReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    const ret = origReplaceState.apply(this, args);
    scheduleEvaluation();
    return ret;
  };

  window.addEventListener("popstate", scheduleEvaluation);

  window.addEventListener("pagehide", () => {
    if (currentSessionId) {
      void emitEvent(
        {
          type: "session.ended",
          session_id: currentSessionId,
          reason: "pagehide",
        },
        "ended",
      );
    }
  });

  const observer = new MutationObserver(() => {
    scheduleEvaluation();
  });

  if (document.body) {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-busy", "aria-label", "aria-current"],
    });
  }

  // Initial session sync
  scheduleEvaluation();
})();
