(() => {
  if (globalThis.__agentHudChatgptAdapterInstalled) {
    return;
  }
  globalThis.__agentHudChatgptAdapterInstalled = true;

  const SELECTORS = {
    // Dot-specific selectors (verified on live https://chatgpt.com/dots/<id>)
    dotComposerContainer: "[data-dot-composer]",
    dotComposerInput: [
      '[data-dot-composer] .ProseMirror[contenteditable="true"][role="textbox"]',
      '.ProseMirror[contenteditable="true"][role="textbox"][aria-label="Message"]',
    ],
    dotSendButton: [
      '[data-dot-composer] button[aria-label="Send"]',
      '[data-dot-composer] button[aria-label*="Send" i]',
    ],
    dotStopButton: [
      '[data-dot-composer] button[aria-label*="Stop" i]',
      '[data-dot-composer] button[aria-label*="Cancel" i]',
    ],
    dotTypingIndicator: '.typing-indicator[role="status"]',
    dotWorkingIndicator: ".working-indicator",
    dotMessageArticles: 'article[data-dot-message="true"], article.message-row',
    dotRequestCard: '[data-dot-request-card="true"]',
    dotRequestAction: '[data-dot-request-action="true"]',
    dotHeaderControls: "[data-dot-header-controls]",

    // Standard ChatGPT selectors (/, /c/<id>, /g/<gptId>)
    chatComposerInput: [
      '.ProseMirror[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"][role="textbox"]',
      "#prompt-textarea",
      'div.ProseMirror[contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea[data-id="root"]',
      "textarea",
    ],
    chatSendButton: [
      'button[data-testid="send-button"]',
      'button[aria-label="Send prompt"]',
      'button[aria-label*="Send" i]',
      'form button[type="submit"]',
    ],
    chatStopButton: [
      'button[data-testid="stop-button"]',
      'button[aria-label="Stop streaming"]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Cancel" i]',
    ],
    chatMessageNodes: '[data-message-author-role], article[data-testid^="conversation-turn-"]',
    newChatButton: [
      'a[data-testid="create-new-chat-button"]',
      'button[data-testid="create-new-chat-button"]',
      'header button[aria-label="New chat"]',
      'button[aria-label="New chat"]',
    ],
  };

  let currentSessionId = null;
  let currentTurnId = null;
  let turnCounter = 0;
  let isStreaming = false;
  let lastUserMessageKey = null;
  let lastAssistantMessageKey = null;
  let lastWaitingCardKey = null;
  let lastObservedUrl = location.href;
  let evalScheduled = false;
  let streamingPollTimer = null;
  let awaitingTurnStartUntil = 0;
let sessionBootstrapUntil = 0;
  let observer = null;
  const discoveredSidebarSessions = new Set();
  const downloadedMediaKeys = new Set();
  const CHATGPT_LATE_NO_MEDIA_MS = 2500;
  const CHATGPT_LATE_MEDIA_MS = 10000;
  let chatGptLateWatch = null;
  let chatGptLateTimer = null;
  let turnBaselineAssistantKey = null;
  let turnBaselineAssistantText = "";
  let turnStartedAt = 0;
  let chatGptBaselineNodes = new WeakSet();
  let chatGptBaselineUrls = new Set();
  let chatGptBaselineAt = 0;
  let lastTurnContentSig = "";
  let lastTurnContentSince = 0;
  // Only turns sent through the MCP bridge may auto-download generated media.
  let bridgeCapturePending = false;
  let bridgeCaptureDeadline = 0;
  let activeTurnCaptured = false;

  function isElementVisible(el) {
    if (!el || !el.isConnected) {
      return false;
    }
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryFirst(selectors, root = document) {
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      if (el) {
        return el;
      }
    }
    return null;
  }

  function queryFirstVisible(selectors, root = document) {
    for (const sel of selectors) {
      const els = root.querySelectorAll(sel);
      for (const el of els) {
        if (isElementVisible(el)) {
          return el;
        }
      }
    }
    return null;
  }

  function sanitizeSessionId(raw) {
    if (!raw || typeof raw !== "string") {
      return null;
    }
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!cleaned) {
      return null;
    }
    return cleaned.slice(0, 240);
  }

  function isDotsRoute(pathname = location.pathname) {
    return pathname === "/dots" || pathname.startsWith("/dots/");
  }

  function isSupportedChatGptRoute(pathname = location.pathname) {
    if (isDotsRoute(pathname)) return true;
    if (pathname === "/" || pathname === "") return true;
    if (pathname.startsWith("/c/") || pathname.startsWith("/g/")) return true;
    return false;
  }

  function extractSessionId() {
    const pathname = location.pathname;

    // 1. ChatGPT Dot route: /dots/<id>
    const dotMatch = pathname.match(/^\/dots\/([^/?#]+)/);
    if (dotMatch && dotMatch[1]) {
      return sanitizeSessionId(decodeURIComponent(dotMatch[1]));
    }
    if (isDotsRoute(pathname)) {
      const composer = document.querySelector(SELECTORS.dotComposerContainer);
      const attrVal = composer?.getAttribute("data-dot-composer");
      if (attrVal && attrVal !== "true" && attrVal.length > 4) {
        return sanitizeSessionId(attrVal);
      }
      return "dots-home";
    }

    // 2. Standard ChatGPT conversation: /c/<id> or /g/<gptId>/c/<id>
    const convMatch = pathname.match(/\/c\/([^/?#]+)/);
    if (convMatch && convMatch[1]) {
      return sanitizeSessionId(decodeURIComponent(convMatch[1]));
    }

    // 3. Custom GPT landing page: /g/<gptId>
    const gptMatch = pathname.match(/^\/g\/([^/?#]+)/);
    if (gptMatch && gptMatch[1]) {
      return sanitizeSessionId(`gpt-${decodeURIComponent(gptMatch[1])}`);
    }

    // 4. Root new chat page: /
    if (pathname === "/" || pathname === "") {
      return "chatgpt-home";
    }

    return null;
  }

  function extractTitle(sessionId) {
    const docTitle = (document.title || "").trim();
    if (docTitle && docTitle !== "Dot" && docTitle !== "ChatGPT") {
      return docTitle.slice(0, 120);
    }
    if (isDotsRoute()) {
      const header = document.querySelector(SELECTORS.dotHeaderControls);
      const headerHeading = header?.querySelector("h1, h2, [role='heading']");
      const headerText = (headerHeading?.textContent || "").trim();
      if (headerText && headerText !== "Dot") {
        return headerText.slice(0, 120);
      }
      const shortId = sessionId ? sessionId.slice(0, 8) : "";
      return shortId && sessionId !== "dots-home" ? `ChatGPT Dot (${shortId})` : "ChatGPT Dot";
    }
    const shortId = sessionId ? sessionId.slice(0, 8) : "";
    return shortId && sessionId !== "chatgpt-home" ? `ChatGPT (${shortId})` : "ChatGPT";
  }

  function getComposerInput() {
    const ordered = isDotsRoute()
      ? [...SELECTORS.dotComposerInput, ...SELECTORS.chatComposerInput]
      : [...SELECTORS.chatComposerInput, ...SELECTORS.dotComposerInput];
    return queryFirstVisible(ordered) || queryFirst(ordered);
  }

  function getSendButton() {
    const candidates = isDotsRoute()
      ? [...SELECTORS.dotSendButton, ...SELECTORS.chatSendButton]
      : [...SELECTORS.chatSendButton, ...SELECTORS.dotSendButton];
    return queryFirst(candidates);
  }

  function getStopButton() {
    const candidates = isDotsRoute()
      ? [...SELECTORS.dotStopButton, ...SELECTORS.chatStopButton]
      : [...SELECTORS.chatStopButton, ...SELECTORS.dotStopButton];
    return queryFirst(candidates);
  }

  function getMessageNodes() {
    const main = document.querySelector("main") || document.body;
    if (!main) {
      return [];
    }
    if (isDotsRoute()) {
      const dotNodes = Array.from(main.querySelectorAll(SELECTORS.dotMessageArticles));
      if (dotNodes.length > 0) {
        return dotNodes;
      }
    }
    // New ChatGPT DOM structure
    const primaryNewNodes = Array.from(
      main.querySelectorAll(
        '[data-content-search-unit-key$=":user"], [data-local-conversation-final-assistant="true"]'
      )
    );
    if (primaryNewNodes.length > 0) {
      return primaryNewNodes;
    }
    const secondaryNewNodes = Array.from(
      main.querySelectorAll(
        '[data-content-search-unit-key$=":user"], [data-chatgpt-assistant-response], [data-final-response], [data-content-search-unit-key$=":assistant"]'
      )
    );
    if (secondaryNewNodes.length > 0) {
      return secondaryNewNodes;
    }
    // Legacy ChatGPT DOM fallback
    const roleNodes = Array.from(main.querySelectorAll("[data-message-author-role]"));
    if (roleNodes.length > 0) {
      return roleNodes;
    }
    return Array.from(main.querySelectorAll(SELECTORS.chatMessageNodes));
  }

  function classifyNode(node) {
    const searchKey = (node.getAttribute("data-content-search-unit-key") || "").toLowerCase();
    if (searchKey.endsWith(":user")) return "user";
    if (searchKey.endsWith(":assistant")) return "assistant";

    if (
      node.matches &&
      node.matches(
        "[data-local-conversation-final-assistant], [data-chatgpt-assistant-response], [data-final-response]"
      )
    ) {
      return "assistant";
    }

    const authorRole = (node.getAttribute("data-message-author-role") || "").toLowerCase();
    if (authorRole === "user") return "user";
    if (authorRole === "assistant") return "assistant";

    const quoteAuthor = (node.getAttribute("data-dot-quote-author") || "").toLowerCase();
    if (node.classList.contains("self") || quoteAuthor === "you" || quoteAuthor === "user") {
      return "user";
    }
    if (quoteAuthor === "dot") {
      return "assistant";
    }

    const nestedRole = node.querySelector("[data-message-author-role]")?.getAttribute("data-message-author-role");
    if (nestedRole === "user") return "user";
    return "assistant";
  }

  function getNodeKey(node, index) {
    const msgId =
      node.getAttribute("data-content-search-unit-key") ||
      node.getAttribute("data-response-body") ||
      node.getAttribute("data-chatgpt-selection-message-id") ||
      node.querySelector("[data-response-body]")?.getAttribute("data-response-body") ||
      node.getAttribute("data-message-id") ||
      node.querySelector("[data-message-id]")?.getAttribute("data-message-id") ||
      node.getAttribute("data-testid");
    if (msgId) {
      return msgId;
    }
    const role = classifyNode(node);
    const sample = (node.textContent || "").trim().slice(0, 64);
    return `${role}:${index}:${sample}`;
  }

  function extractNodeText(node) {
    if (!node) {
      return "";
    }
    if (node.querySelector && node.querySelector('[data-agenthud-bar="true"]')) {
      const clone = node.cloneNode(true);
      for (const bar of clone.querySelectorAll('[data-agenthud-bar="true"]')) {
        bar.remove();
      }
      const raw = (clone.textContent || "").trim();
      return raw.slice(0, 8000);
    }
    const raw = (node.innerText || node.textContent || "").trim();
    return raw.slice(0, 8000);
  }

  function getAssistantSnapshot() {
    const nodes = getMessageNodes();
    let count = 0;
    let lastKey = "";
    let lastText = "";
    let lastNode = null;
    for (let i = 0; i < nodes.length; i += 1) {
      if (classifyNode(nodes[i]) === "assistant") {
        count += 1;
        lastKey = getNodeKey(nodes[i], i);
        lastText = extractNodeText(nodes[i]);
        lastNode = nodes[i];
      }
    }
    return { count, lastKey, lastText, lastNode };
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
      reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
      reader.readAsDataURL(blob);
    });
  }

  async function resolveMediaUrl(url) {
    if (!url || typeof url !== "string") {
      return null;
    }
    const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
    if (url.startsWith("blob:")) {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const blob = await res.blob();
        if (blob.size === 0 || blob.size > MAX_MEDIA_BYTES) {
          return null;
        }
        const dataUrl = await blobToDataUrl(blob);
        if (!dataUrl) return null;
        return { url: dataUrl, mime: blob.type || "" };
      } catch {
        return null;
      }
    }
    if (url.startsWith("https://") || url.startsWith("http://")) {
      try {
        const res = await fetch(url, { credentials: "include" });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0 && blob.size <= MAX_MEDIA_BYTES) {
            const dataUrl = await blobToDataUrl(blob);
            if (dataUrl) {
              return { url: dataUrl, mime: blob.type || "" };
            }
          }
        }
      } catch {
        // Fall back to direct URL if CORS or fetch fails.
      }
      return { url, mime: "" };
    }
    if (url.startsWith("data:")) {
      return { url, mime: "" };
    }
    return null;
  }

  function isLikelyAvatarOrIcon(img, src) {
    const alt = (img.getAttribute("alt") || "").toLowerCase();
    const cls = (img.className || "").toString().toLowerCase();
    const lowSrc = src.toLowerCase();
    if (lowSrc.startsWith("data:image/svg+xml")) return true;
    if (/avatar|favicon|profile[-_]?pic|emoji/.test(alt) || /avatar|favicon/.test(cls)) return true;
    if (/\/avatars?\/|gravatar|favicon/.test(lowSrc)) return true;
    return false;
  }

  async function collectGeneratedMedia(node) {
    if (!node || !node.querySelectorAll) {
      return [];
    }
    const results = [];
    const seen = new Set();

    const imgs = Array.from(node.querySelectorAll("img"));
    for (const img of imgs) {
      if (img.closest('[data-agenthud-bar="true"]')) continue;
      const src = img.currentSrc || img.src || "";
      if (!src || seen.has(src) || isLikelyAvatarOrIcon(img, src)) continue;
      const rect = img.getBoundingClientRect();
      const largeNatural = img.naturalWidth >= 128 && img.naturalHeight >= 128;
      const largeRendered = img.width >= 128 && img.height >= 128;
      const largeRect = rect.width >= 128 && rect.height >= 128;
      if (!largeNatural && !largeRendered && !largeRect) continue;
      seen.add(src);
      const resolved = await resolveMediaUrl(src);
      if (resolved) {
        results.push({
          url: resolved.url,
          name: (img.getAttribute("alt") || "").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48) || "",
          mime: resolved.mime || "image/png",
          kind: "image",
        });
      }
    }

    const videos = Array.from(node.querySelectorAll("video"));
    for (const video of videos) {
      if (video.closest('[data-agenthud-bar="true"]')) continue;
      const src = video.currentSrc || video.src || video.querySelector("source[src]")?.src || "";
      if (!src || seen.has(src)) continue;
      seen.add(src);
      const resolved = await resolveMediaUrl(src);
      if (resolved) {
        results.push({
          url: resolved.url,
          name: "",
          mime: resolved.mime || "video/mp4",
          kind: "video",
        });
      }
    }

    const links = Array.from(node.querySelectorAll("a[download][href]"));
    for (const link of links) {
      if (link.closest('[data-agenthud-bar="true"]')) continue;
      const href = link.href || "";
      if (!href || seen.has(href)) continue;
      seen.add(href);
      const resolved = await resolveMediaUrl(href);
      if (resolved) {
        results.push({
          url: resolved.url,
          name: (link.getAttribute("download") || link.textContent || "").trim().slice(0, 80),
          mime: resolved.mime || "application/octet-stream",
          kind: "file",
        });
      }
    }

    return results;
  }

  function decodeBase64ToFile(att) {
    const binary = atob(att.base64 || "");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const safeName = (att.name || "attachment.bin").replace(/[/\\]/g, "_");
    return new File([bytes], safeName, { type: att.mime || "application/octet-stream" });
  }

  async function attachFilesToComposer(attachments, composer) {
    if (!Array.isArray(attachments) || attachments.length === 0) {
      return true;
    }
    const dt = new DataTransfer();
    for (const att of attachments) {
      if (!att || typeof att.base64 !== "string") continue;
      dt.items.add(decodeBase64ToFile(att));
    }
    if (dt.files.length === 0) {
      return false;
    }

    const dotContainer = composer?.closest(SELECTORS.dotComposerContainer);
    const formContainer = composer?.closest("form");
    const fileInput =
      dotContainer?.querySelector('input[type="file"]') ||
      formContainer?.querySelector('input[type="file"]') ||
      document.querySelector('input[type="file"]');

    if (fileInput) {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event("input", { bubbles: true }));
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (composer) {
      composer.focus();
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      composer.dispatchEvent(pasteEvent);
      const dropEvent = new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      composer.dispatchEvent(dropEvent);
    }

    await sleep(400);
    return true;
  }

  function extractSessionIdFromHref(href) {
    if (!href || typeof href !== "string") {
      return null;
    }
    let pathname = href;
    try {
      pathname = new URL(href, location.origin).pathname;
    } catch {
      // Keep raw pathname.
    }
    const dotMatch = pathname.match(/^\/dots\/([^/?#]+)/);
    if (dotMatch && dotMatch[1]) {
      return sanitizeSessionId(decodeURIComponent(dotMatch[1]));
    }
    const convMatch = pathname.match(/\/c\/([^/?#]+)/);
    if (convMatch && convMatch[1]) {
      return sanitizeSessionId(decodeURIComponent(convMatch[1]));
    }
    const gptMatch = pathname.match(/^\/g\/([^/?#]+)/);
    if (gptMatch && gptMatch[1]) {
      return sanitizeSessionId(`gpt-${decodeURIComponent(gptMatch[1])}`);
    }
    return null;
  }

  async function scanSidebarSessions() {
    const links = Array.from(document.querySelectorAll('a[href*="/c/"], a[href*="/g/"], a[href*="/dots/"]'));
    let synced = 0;
    for (const link of links) {
      if (synced >= 20) break;
      const href = link.getAttribute("href") || "";
      const sessionId = extractSessionIdFromHref(href);
      if (!sessionId || sessionId === currentSessionId || discoveredSidebarSessions.has(sessionId)) {
        continue;
      }
      discoveredSidebarSessions.add(sessionId);
      synced += 1;
      const title =
        (link.textContent || link.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 120) ||
        `ChatGPT (${sessionId.slice(0, 8)})`;
      await emitEvent({
        type: "session.created",
        session_id: sessionId,
        title,
      });
    }
  }

  function buildTargetSessionUrl(targetSessionId) {
    if (!targetSessionId || targetSessionId === "new" || targetSessionId === "chatgpt-home") {
      return "https://chatgpt.com/";
    }
    if (targetSessionId === "dots-home") {
      return "https://chatgpt.com/dots";
    }
    if (targetSessionId.includes("~")) {
      return `https://chatgpt.com/dots/${encodeURIComponent(targetSessionId)}`;
    }
    if (targetSessionId.startsWith("gpt-")) {
      return `https://chatgpt.com/g/${encodeURIComponent(targetSessionId.slice(4))}`;
    }
    return `https://chatgpt.com/c/${encodeURIComponent(targetSessionId)}`;
  }

  async function ensureTargetSession(targetSessionId, alreadyNavigated) {
    if (!targetSessionId || targetSessionId === "dots-home") {
      return { ok: true };
    }
    if (targetSessionId === "new" || targetSessionId === "chatgpt-home") {
      if (location.pathname === "/" || location.pathname === "") {
        return { ok: true };
      }
      const newBtn = queryFirst(SELECTORS.newChatButton);
      if (newBtn && !newBtn.disabled) {
        newBtn.click();
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          await sleep(150);
          if (location.pathname === "/" || location.pathname === "") {
            await waitForComposer(2000);
            return { ok: true };
          }
        }
      }
      if (!alreadyNavigated) {
        return {
          ok: false,
          needs_navigation: true,
          target_url: "https://chatgpt.com/",
        };
      }
      return { ok: true };
    }
    if (targetSessionId === currentSessionId) {
      return { ok: true };
    }
    const activeId = extractSessionId();
    if (activeId === targetSessionId) {
      currentSessionId = activeId;
      return { ok: true };
    }

    const links = Array.from(document.querySelectorAll('a[href*="/c/"], a[href*="/g/"], a[href*="/dots/"]'));
    const matchLink = links.find((a) => extractSessionIdFromHref(a.getAttribute("href") || "") === targetSessionId);
    if (matchLink) {
      matchLink.click();
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await sleep(150);
        if (extractSessionId() === targetSessionId) {
          currentSessionId = targetSessionId;
          await waitForComposer(2000);
          return { ok: true };
        }
      }
    }

    if (!alreadyNavigated) {
      return {
        ok: false,
        needs_navigation: true,
        target_url: buildTargetSessionUrl(targetSessionId),
      };
    }

    return { ok: true };
  }

  const TURN_CONTAINER_SELECTOR =
    '[data-turn-transcript], [data-talvt-turn-state], article, [data-testid^="conversation-turn"]';

  function extractPreferredAssistantText(node) {
    if (!node) {
      return "";
    }
    if (node.querySelectorAll) {
      const mdNodes = Array.from(node.querySelectorAll('[data-markdown-text-style="assistant-message"]'));
      if (mdNodes.length > 0) {
        const parts = mdNodes.map((el) => extractNodeText(el)).filter(Boolean);
        if (parts.length > 0) {
          return parts.join("\n\n").slice(0, 8000);
        }
      }
    }
    return extractNodeText(node);
  }

  function getTurnScanContainers(nodes, newestAssistant) {
    const containers = [];
    const seen = new Set();
    const addContainer = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      containers.push(el);
    };

    const addTurnForNode = (n) => {
      if (!n) return;
      const outerState = n.closest("[data-talvt-turn-state]");
      const transcript = n.closest("[data-turn-transcript]");
      const turnEl = n.closest(TURN_CONTAINER_SELECTOR) || n;
      addContainer(outerState);
      addContainer(transcript);
      addContainer(turnEl);
      addContainer(n);
    };

    let lastUserIdx = -1;
    for (let i = 0; i < nodes.length; i += 1) {
      if (classifyNode(nodes[i]) === "user") {
        lastUserIdx = i;
      }
    }

    if (lastUserIdx >= 0 && lastUserIdx < nodes.length - 1) {
      for (let i = lastUserIdx + 1; i < nodes.length; i += 1) {
        addTurnForNode(nodes[i]);
      }
    }

    if (newestAssistant?.node) {
      addTurnForNode(newestAssistant.node);
    }

    return containers;
  }

  function hasPendingImages(containers) {
    for (const container of containers) {
      if (!container?.querySelectorAll) continue;
      const imgs = container.querySelectorAll("img");
      for (const img of imgs) {
        if (img.closest('[data-agenthud-bar="true"]')) continue;
        if (!img.complete) {
          return true;
        }
      }
    }
    return false;
  }

  async function collectTurnReplyAndMedia(nodes, newestAssistant) {
    let containers = getTurnScanContainers(nodes, newestAssistant);

    const scanOnce = async (targets, assistantNode) => {
      const media = [];
      const seenUrls = new Set();
      for (const target of targets) {
        const items = await collectGeneratedMedia(target);
        for (const item of items) {
          if (item.url && !seenUrls.has(item.url)) {
            seenUrls.add(item.url);
            media.push(item);
          }
        }
      }

      let message = assistantNode ? extractPreferredAssistantText(assistantNode) : "";
      if (!message && !assistantNode) {
        const parts = [];
        const seenTexts = new Set();
        for (const target of targets) {
          const md = target.querySelectorAll
            ? Array.from(target.querySelectorAll('[data-markdown-text-style="assistant-message"]'))
            : [];
          if (md.length > 0) {
            for (const el of md) {
              const txt = extractNodeText(el);
              if (txt && !seenTexts.has(txt)) {
                seenTexts.add(txt);
                parts.push(txt);
              }
            }
          }
        }
        if (parts.length === 0) {
          for (const target of targets) {
            if (target.matches && target.matches("[data-turn-transcript], [data-talvt-turn-state]")) {
              continue;
            }
            const txt = extractNodeText(target);
            if (txt && !seenTexts.has(txt)) {
              seenTexts.add(txt);
              parts.push(txt);
            }
          }
        }
        message = parts.join("\n\n").slice(0, 8000);
      }

      return { message, media };
    };

    let result = await scanOnce(containers, newestAssistant?.node);
    if (result.media.length === 0 || hasPendingImages(containers)) {
      await sleep(600);
      const freshNodes = getMessageNodes();
      let freshAssistant = newestAssistant;
      for (let i = freshNodes.length - 1; i >= 0; i -= 1) {
        if (classifyNode(freshNodes[i]) !== "user") {
          freshAssistant = { key: getNodeKey(freshNodes[i], i), node: freshNodes[i] };
          break;
        }
      }
      containers = getTurnScanContainers(freshNodes, freshAssistant);
      const retried = await scanOnce(containers, freshAssistant?.node);
      if (retried.media.length > result.media.length || (!result.message && retried.message)) {
        result = retried;
      }
    }

    if (!result.message && result.media.length > 0) {
      result.message = "(Generated media)";
    }

    return result;
  }

  function chatGptElementMediaKey(el) {
    if (!el) return "";
    if (el.tagName === "IMG") return el.currentSrc || el.src || "";
    if (el.tagName === "VIDEO") {
      const sourceEl = el.querySelector && el.querySelector("source[src]");
      return el.currentSrc || el.src || (sourceEl && sourceEl.src) || "";
    }
    if (el.tagName === "A") return el.href || "";
    return "";
  }

  function chatGptBackgroundImageUrl(el) {
    try {
      const bg = getComputedStyle(el).backgroundImage || "";
      const m = bg.match(/url\((?:"|')?(.*?)(?:"|')?\)/);
      return m && m[1] ? m[1] : "";
    } catch {
      return "";
    }
  }

  function chatGptIsUserSideElement(el) {
    if (!el || !el.closest) return false;
    return Boolean(
      el.closest(
        '[data-message-author-role="user"], [data-content-search-unit-key$=":user"], [data-role="user"], .user-query-container, user-query',
      ),
    );
  }

  function captureChatGptMediaBaseline() {
    chatGptBaselineNodes = new WeakSet();
    const urls = new Set();
    for (const el of document.querySelectorAll("img, video, a[download]")) {
      chatGptBaselineNodes.add(el);
      if (chatGptIsUserSideElement(el)) continue;
      const key = chatGptElementMediaKey(el);
      if (key) urls.add(key);
    }
    for (const el of document.querySelectorAll("*")) {
      const bg = chatGptBackgroundImageUrl(el);
      if (bg) chatGptBaselineNodes.add(el);
      if (chatGptIsUserSideElement(el)) continue;
      if (bg && /^(?:https?:|blob:|data:)/i.test(bg)) urls.add(bg);
    }
    chatGptBaselineUrls = urls;
    chatGptBaselineAt = Date.now();
  }

  function chatGptIsNewMediaElement(el) {
    if (!el || chatGptBaselineNodes.has(el)) return false;
    if (el.closest && el.closest('[data-agenthud-bar="true"]')) return false;
    if (chatGptIsUserSideElement(el)) return false;
    const key = chatGptElementMediaKey(el);
    if (!key || chatGptBaselineUrls.has(key)) return false;
    return true;
  }

  function chatGptHasNewDocumentMedia() {
    for (const el of document.querySelectorAll("img, video, a[download]")) {
      if (!chatGptIsNewMediaElement(el)) continue;
      if (el.tagName === "IMG") {
        const src = el.currentSrc || el.src || "";
        if (!src || isLikelyAvatarOrIcon(el, src)) continue;
        const rect = el.getBoundingClientRect();
        const w = el.naturalWidth || el.width || rect.width || 0;
        const h = el.naturalHeight || el.height || rect.height || 0;
        if (w < 64 || (h > 0 && h < 64)) continue;
        return true;
      }
      if (el.tagName === "VIDEO" && chatGptElementMediaKey(el)) return true;
      if (el.tagName === "A" && el.href) return true;
    }
    return false;
  }

  async function collectChatGptNewDocumentMedia() {
    const results = [];
    const seen = new Set();
    const push = (item) => {
      if (!item || !item.url || seen.has(item.url)) return;
      seen.add(item.url);
      results.push(item);
    };
    for (const el of document.querySelectorAll("img")) {
      if (!chatGptIsNewMediaElement(el)) continue;
      const src = el.currentSrc || el.src || "";
      if (!src || isLikelyAvatarOrIcon(el, src)) continue;
      const rect = el.getBoundingClientRect();
      const w = el.naturalWidth || el.width || rect.width || 0;
      const h = el.naturalHeight || el.height || rect.height || 0;
      if (w < 64 || (h > 0 && h < 64)) continue;
      const resolved = await resolveMediaUrl(src);
      if (!resolved) continue;
      push({
        url: resolved.url,
        name: (el.getAttribute("alt") || "").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48) || "",
        mime: resolved.mime || "image/png",
        kind: "image",
      });
    }
    for (const el of document.querySelectorAll("video")) {
      if (!chatGptIsNewMediaElement(el)) continue;
      const src = chatGptElementMediaKey(el);
      if (!src) continue;
      const resolved = await resolveMediaUrl(src);
      if (!resolved) continue;
      push({ url: resolved.url, name: "", mime: resolved.mime || "video/mp4", kind: "video" });
    }
    for (const el of document.querySelectorAll("a[download][href]")) {
      if (!chatGptIsNewMediaElement(el)) continue;
      const href = el.href || "";
      if (!href) continue;
      const resolved = await resolveMediaUrl(href);
      if (!resolved) continue;
      push({
        url: resolved.url,
        name: (el.getAttribute("download") || el.textContent || "").trim().slice(0, 80),
        mime: resolved.mime || "application/octet-stream",
        kind: "file",
      });
    }
    for (const el of document.querySelectorAll("*")) {
      if (chatGptBaselineNodes.has(el)) continue;
      if (el.closest && el.closest('[data-agenthud-bar="true"]')) continue;
      if (chatGptIsUserSideElement(el)) continue;
      const raw = chatGptBackgroundImageUrl(el);
      if (!raw || !/^(?:https?:|blob:|data:)/i.test(raw)) continue;
      if (chatGptBaselineUrls.has(raw)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 128 || rect.height < 128) continue;
      const meta = `${el.className || ""} ${raw}`;
      if (/\b(?:avatar|favicon|emoji|profile-pic|user-icon|logo|icon)\b/i.test(meta)) continue;
      const resolved = await resolveMediaUrl(raw);
      if (!resolved) continue;
      push({ url: resolved.url, name: "", mime: resolved.mime || "image/png", kind: "image" });
    }
    return results;
  }

  function chatGptContentSignature(assistant) {
    const text = assistant ? extractPreferredAssistantText(assistant.node) : "";
    let raw = "";
    for (const el of document.querySelectorAll("img, video, a[download]")) {
      if (!chatGptIsNewMediaElement(el)) continue;
      raw += "|" + chatGptElementMediaKey(el);
    }
    return `${text.length}:${text.slice(-80)}|${raw.length}:${raw.slice(0, 60)}`;
  }

  function chatGptAssistantHasContent(node) {
    if (!node) return false;
    const text = extractPreferredAssistantText(node);
    if (text && text.trim()) return true;
    if (!node.querySelectorAll) return false;
    for (const img of node.querySelectorAll("img")) {
      if (img.closest && img.closest('[data-agenthud-bar="true"]')) continue;
      const src = img.currentSrc || img.src || "";
      if (!src) continue;
      const rect = img.getBoundingClientRect();
      const w = img.naturalWidth || img.width || rect.width || 0;
      const h = img.naturalHeight || img.height || rect.height || 0;
      if (w >= 64 && h >= 64) return true;
    }
    for (const video of node.querySelectorAll("video")) {
      if (video.closest && video.closest('[data-agenthud-bar="true"]')) continue;
      const src = video.currentSrc || video.src || video.querySelector("source[src]")?.src || "";
      if (src) return true;
    }
    for (const link of node.querySelectorAll("a[download][href]")) {
      if (link.href) return true;
    }
    return false;
  }

  function findNewestAssistant(nodes) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      if (classifyNode(nodes[i]) !== "user") {
        return { key: getNodeKey(nodes[i], i), node: nodes[i] };
      }
    }
    return null;
  }

  function chatGptTurnSignature() {
    const nodes = getMessageNodes();
    const newestAssistant = findNewestAssistant(nodes);
    const containers = getTurnScanContainers(nodes, newestAssistant);
    const text = newestAssistant ? extractPreferredAssistantText(newestAssistant.node) : "";
    let raw = "";
    let loading = 0;
    for (const container of containers) {
      if (!container || !container.querySelectorAll) continue;
      for (const el of container.querySelectorAll("img, video, a[download][href]")) {
        if (el.closest && el.closest('[data-agenthud-bar="true"]')) continue;
        if (el.tagName === "IMG") {
          const src = el.currentSrc || el.src || "";
          if (!src) continue;
          raw += "|" + src;
          if (!el.complete) loading += 1;
        } else if (el.tagName === "VIDEO") {
          const sourceEl = el.querySelector("source[src]");
          const src = el.currentSrc || el.src || (sourceEl && sourceEl.src) || "";
          if (src) raw += "|" + src;
        } else {
          if (el.href) raw += "|" + el.href;
        }
      }
    }
    return { sig: `${text.length}:${text.slice(-80)}|${raw}`, loading };
  }

  async function settleChatGptOutput(maxWaitMs = 7000) {
    const started = Date.now();
    let lastSig = "";
    let stableSince = 0;
    while (Date.now() - started < maxWaitMs) {
      const { sig, loading } = chatGptTurnSignature();
      if (sig === lastSig) {
        if (!stableSince) stableSince = Date.now();
        if (loading === 0 && Date.now() - stableSince >= 700) break;
      } else {
        lastSig = sig;
        stableSince = Date.now();
      }
      await sleep(180);
    }
  }

  function stopChatGptLateWatch() {
    if (chatGptLateTimer) {
      clearTimeout(chatGptLateTimer);
      chatGptLateTimer = null;
    }
    chatGptLateWatch = null;
  }

  function startChatGptLateWatch(turnState) {
    if (chatGptLateTimer) clearTimeout(chatGptLateTimer);
    chatGptLateTimer = null;
    chatGptLateWatch = turnState;
    const tick = async () => {
      chatGptLateTimer = null;
      const st = chatGptLateWatch;
      if (!st) return;
      if (currentSessionId !== st.sessionId || isStreaming) {
        chatGptLateWatch = null;
        return;
      }
      const nodes = getMessageNodes();
      const latestAssistant = findNewestAssistant(nodes);
      const newestAssistant =
        latestAssistant && latestAssistant.key !== st.baselineAssistantKey ? latestAssistant : null;
      let collected = { message: "", media: [] };
      if (newestAssistant) {
        try {
          collected = await collectTurnReplyAndMedia(nodes, newestAssistant);
        } catch {
          collected = { message: "", media: [] };
        }
      }
      let text = collected.message === "(Generated media)" ? "" : collected.message || "";
      if (text && st.baselineAssistantText && text.trim() === st.baselineAssistantText.trim()) text = "";
      let combinedMedia = collected.media || [];
      try {
        const extraMedia = await collectChatGptNewDocumentMedia();
        const known = new Set(combinedMedia.map((m) => m.url));
        combinedMedia = [...combinedMedia, ...extraMedia.filter((m) => !known.has(m.url))];
      } catch {
        // ignore
      }
      const newMedia = combinedMedia.filter((m) => m && m.url && !st.mediaUrls.has(m.url));
      for (const m of newMedia) st.mediaUrls.add(m.url);
      const now = Date.now();
      const textChanged = Boolean(text) && text !== st.emittedText;
      const hasNew = newMedia.length > 0;
      if (hasNew || textChanged) {
        if (text) st.emittedText = text;
        const message = st.emittedText || (st.mediaUrls.size > 0 ? "(Generated media)" : "");
        const isFinal = st.finalEmitted || st.mediaUrls.size > 0;
        await emitEvent(
          {
            type: "session.turn.completed",
            session_id: st.sessionId,
            turn_id: st.turnId,
            ...(message ? { message } : {}),
            final: isFinal,
            update: true,
          },
          hasNew ? newMedia : [],
        );
        if (isFinal) st.finalEmitted = true;
        if (hasNew) st.deadline = Math.max(st.deadline, now + CHATGPT_LATE_MEDIA_MS);
      } else if (!st.finalEmitted && now >= st.deadline) {
        const message = st.emittedText || (st.mediaUrls.size > 0 ? "(Generated media)" : "");
        await emitEvent({
          type: "session.turn.completed",
          session_id: st.sessionId,
          turn_id: st.turnId,
          ...(message ? { message } : {}),
          final: true,
          update: true,
        }, []);
        st.finalEmitted = true;
      }
      if (now >= st.deadline && st.finalEmitted) {
        chatGptLateWatch = null;
        return;
      }
      chatGptLateTimer = setTimeout(() => { void tick(); }, 800);
    };
    chatGptLateTimer = setTimeout(() => { void tick(); }, 600);
  }

  async function finishChatGptTurn({ turnId, sessionId, baselineAssistantKey = null, baselineAssistantText = "" }) {
    const captureMedia = activeTurnCaptured;
    activeTurnCaptured = false;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 30000) {
      const waitNodes = getMessageNodes();
      const waitAssistant = findNewestAssistant(waitNodes);
      if (waitAssistant && waitAssistant.key !== baselineAssistantKey) break;
      if (captureMedia && chatGptHasNewDocumentMedia()) break;
      await sleep(300);
    }
    await settleChatGptOutput(7000);
    const nodes = getMessageNodes();
    let newestAssistant = findNewestAssistant(nodes);
    if (!newestAssistant || newestAssistant.key === baselineAssistantKey) newestAssistant = null;
    let collected = { message: "", media: [] };
    if (newestAssistant) {
      try {
        collected = await collectTurnReplyAndMedia(nodes, newestAssistant);
      } catch {
        collected = { message: "", media: [] };
      }
    }
    const rawMessage = collected.message || "";
    let text = rawMessage === "(Generated media)" ? "" : rawMessage;
    if (text && baselineAssistantText && text.trim() === baselineAssistantText.trim()) text = "";
    let media = collected.media || [];
    if (!captureMedia) media = [];
    if (captureMedia) {
      try {
        const extraMedia = await collectChatGptNewDocumentMedia();
        const known = new Set(media.map((m) => m.url));
        media = [...media, ...extraMedia.filter((m) => !known.has(m.url))];
      } catch {
        // ignore; turn-scoped media is still used
      }
    }
    const message = captureMedia ? (text || (media.length > 0 ? "(Generated media)" : "")) : text;
    const base = {
      type: "session.turn.completed",
      session_id: sessionId,
      turn_id: turnId,
    };
    if (!captureMedia) {
      // A turn started directly on chatgpt.com (not through Mira):
      // report the completed turn but never download page media.
      await emitEvent({ ...base, ...(message ? { message } : {}), final: true }, []);
    } else if (media.length > 0) {
      await emitEvent({ ...base, ...(message ? { message } : {}), final: true }, media);
      startChatGptLateWatch({
        sessionId,
        turnId,
        emittedText: text,
        finalEmitted: true,
        deadline: Date.now() + CHATGPT_LATE_MEDIA_MS,
        mediaUrls: new Set(media.map((m) => m.url)),
        baselineAssistantKey,
        baselineAssistantText,
      });
    } else {
      await emitEvent({ ...base, ...(message ? { message } : {}), final: false }, []);
      startChatGptLateWatch({
        sessionId,
        turnId,
        emittedText: text,
        finalEmitted: false,
        deadline: Date.now() + CHATGPT_LATE_NO_MEDIA_MS,
        mediaUrls: new Set(),
        baselineAssistantKey,
        baselineAssistantText,
      });
    }
  }

  function ensureStreamingPoll() {
    const shouldPoll = isStreaming || Date.now() < awaitingTurnStartUntil;
    if (!shouldPoll) {
      if (streamingPollTimer) {
        clearTimeout(streamingPollTimer);
        streamingPollTimer = null;
      }
      return;
    }
    if (streamingPollTimer) {
      return;
    }
    streamingPollTimer = setTimeout(() => {
      streamingPollTimer = null;
      void evaluateState();
    }, 1000);
  }

  function detectStreaming() {
    if (isDotsRoute()) {
      const typing = document.querySelector(SELECTORS.dotTypingIndicator);
      if (typing && typing.getAttribute("data-visible") === "true") {
        return true;
      }
      const working = document.querySelector(SELECTORS.dotWorkingIndicator);
      if (working && working.getAttribute("data-visible") === "true") {
        return true;
      }
    }
    const stopBtn = getStopButton();
    if (stopBtn && stopBtn.offsetParent !== null && !stopBtn.disabled) {
      return true;
    }
    if (document.querySelector(".result-streaming")) {
      return true;
    }
    return false;
  }

  function detectWaitingCard() {
    if (!isDotsRoute()) {
      return null;
    }
    const cards = Array.from(document.querySelectorAll(SELECTORS.dotRequestCard));
    for (let i = cards.length - 1; i >= 0; i -= 1) {
      const card = cards[i];
      const actions = Array.from(card.querySelectorAll(SELECTORS.dotRequestAction)).filter(
        (btn) => !btn.disabled && btn.offsetParent !== null
      );
      if (actions.length > 0) {
        const labels = actions
          .map((btn) => (btn.textContent || "").trim())
          .filter(Boolean)
          .slice(0, 4);
        const article = card.closest("article");
        const key = `${article?.getAttribute("data-message-id") || "card"}:${labels.join("|")}`;
        return {
          key,
          message:
            labels.length > 0
              ? `Waiting for action: ${labels.join(" / ")}`
              : "Waiting for user action in ChatGPT Dot",
        };
      }
    }
    return null;
  }

  async function emitEvent(event, media = []) {
    try {
      await chrome.runtime.sendMessage({
        type: "chatgpt.event",
        event,
        title: extractTitle(event.session_id),
        url: location.href,
        ...(Array.isArray(media) && media.length > 0 ? { media } : {}),
      });
    } catch {
      // Extension context may be reloading; ignore cleanly.
    }
  }

  async function registerSession(sessionId, state = "idle") {
    try {
      await chrome.runtime.sendMessage({
        type: "chatgpt.register",
        sessionId,
        title: extractTitle(sessionId),
        url: location.href,
        state,
      });
    } catch {
      // Ignore if extension context invalidated.
    }
  }

  function snapshotExistingMessages() {
    const nodes = getMessageNodes();
    lastUserMessageKey = null;
    lastAssistantMessageKey = null;
    for (let i = 0; i < nodes.length; i += 1) {
      const role = classifyNode(nodes[i]);
      const key = getNodeKey(nodes[i], i);
      if (role === "user") {
        lastUserMessageKey = key;
      } else {
        lastAssistantMessageKey = key;
      }
    }
    const waiting = detectWaitingCard();
    lastWaitingCardKey = waiting ? waiting.key : null;
  }

  async function handleSessionTransition(nextSessionId) {
    if (currentSessionId && currentSessionId !== nextSessionId) {
      const endedId = currentSessionId;
      currentSessionId = null;
      currentTurnId = null;
      isStreaming = false;
      await emitEvent({
        type: "session.ended",
        session_id: endedId,
        reason: "navigated",
      });
    }

    if (nextSessionId && nextSessionId !== currentSessionId) {
      currentSessionId = nextSessionId;
      currentTurnId = null;
      turnCounter = 0;
      isStreaming = detectStreaming();
      sessionBootstrapUntil = Date.now() + 5000;
      snapshotExistingMessages();
      await emitEvent({
        type: "session.created",
        session_id: currentSessionId,
        title: extractTitle(currentSessionId),
      });
      await registerSession(currentSessionId, isStreaming ? "running" : "idle");
    }
  }

  async function evaluateState() {
    const urlChanged = location.href !== lastObservedUrl;
    if (urlChanged) {
      lastObservedUrl = location.href;
    }

    if (!isSupportedChatGptRoute()) {
      if (currentSessionId) {
        await handleSessionTransition(null);
      }
      return;
    }

    const sessionId = extractSessionId();
    if (sessionId !== currentSessionId) {
      await handleSessionTransition(sessionId);
    }

    if (!currentSessionId) {
      return;
    }

    const nodes = getMessageNodes();
    let newestUser = null;
    let newestAssistant = null;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const role = classifyNode(node);
      const key = getNodeKey(node, i);
      if (role === "user") {
        newestUser = { key, node };
      } else {
        newestAssistant = { key, node };
      }
    }

    const streamingNow = detectStreaming();

    if (newestUser && newestUser.key !== lastUserMessageKey) {
      lastUserMessageKey = newestUser.key;
      activeTurnCaptured = bridgeCapturePending && Date.now() <= bridgeCaptureDeadline;
      bridgeCapturePending = false;
      awaitingTurnStartUntil = 0;
      if (!chatGptBaselineAt || Date.now() - chatGptBaselineAt > 10000) captureChatGptMediaBaseline();
      turnBaselineAssistantKey = lastAssistantMessageKey;
      turnBaselineAssistantText = newestAssistant ? extractPreferredAssistantText(newestAssistant.node) : "";
      turnStartedAt = Date.now();
      lastTurnContentSig = "";
      lastTurnContentSince = 0;
      turnCounter += 1;
      currentTurnId = `turn_${Date.now()}_${turnCounter}`;
      isStreaming = true;
      ensureStreamingPoll();
      await emitEvent({
        type: "session.turn.started",
        session_id: currentSessionId,
        turn_id: currentTurnId,
        prompt: extractNodeText(newestUser.node),
      });
      return;
    }

    if (streamingNow && !isStreaming) {
      activeTurnCaptured = bridgeCapturePending && Date.now() <= bridgeCaptureDeadline;
      bridgeCapturePending = false;
      awaitingTurnStartUntil = 0;
      if (!turnStartedAt || Date.now() - turnStartedAt > 180000) {
        turnBaselineAssistantKey = lastAssistantMessageKey;
        turnBaselineAssistantText = newestAssistant ? extractPreferredAssistantText(newestAssistant.node) : "";
        turnStartedAt = Date.now();
        lastTurnContentSig = "";
        lastTurnContentSince = 0;
      }
      isStreaming = true;
      if (!currentTurnId) {
        turnCounter += 1;
        currentTurnId = `turn_${Date.now()}_${turnCounter}`;
      }
      ensureStreamingPoll();
      await emitEvent({
        type: "session.turn.started",
        session_id: currentSessionId,
        turn_id: currentTurnId,
      });
      return;
    }

    const newReplyAssistant =
      newestAssistant && newestAssistant.key !== turnBaselineAssistantKey ? newestAssistant : null;
    const hasReplyContent =
      (newReplyAssistant ? chatGptAssistantHasContent(newReplyAssistant.node) : false) ||
      chatGptHasNewDocumentMedia();
    if (isStreaming) {
      if (hasReplyContent) {
        const sig = chatGptContentSignature(newReplyAssistant);
        if (!sig || sig !== lastTurnContentSig) {
          lastTurnContentSig = sig;
          lastTurnContentSince = Date.now();
        }
      } else {
        lastTurnContentSig = "";
        lastTurnContentSince = 0;
      }
    }
    const forcedComplete =
      hasReplyContent && lastTurnContentSince > 0 && Date.now() - lastTurnContentSince >= 8000;
    if (isStreaming && (!streamingNow || forcedComplete)) {
      if ((!newReplyAssistant || !hasReplyContent) && Date.now() - turnStartedAt < 180000) {
        // The user message is in the DOM but no real assistant reply (text, image, video or file) exists yet.
        ensureStreamingPoll();
      } else {
        isStreaming = false;
        ensureStreamingPoll();
        const completedTurnId = currentTurnId || `turn_${Date.now()}`;
        currentTurnId = null;
        const baselineKey = turnBaselineAssistantKey;
        const baselineText = turnBaselineAssistantText;
        if (newestAssistant) {
          lastAssistantMessageKey = newestAssistant.key;
          downloadedMediaKeys.add(newestAssistant.key);
        }
        turnBaselineAssistantKey = null;
        turnBaselineAssistantText = "";
        turnStartedAt = 0;
        lastTurnContentSig = "";
        lastTurnContentSince = 0;
        void finishChatGptTurn({ turnId: completedTurnId, sessionId: currentSessionId, baselineAssistantKey: baselineKey, baselineAssistantText: baselineText });
      }
    } else if (!streamingNow && !isStreaming && newestAssistant && newestAssistant.key !== lastAssistantMessageKey) {
      if (Date.now() < sessionBootstrapUntil) {
        // The page just navigated to an existing conversation and its old
        // messages are still rendering. Absorb them into the baseline instead
        // of reporting an old assistant message as a new proactive update.
        lastAssistantMessageKey = newestAssistant.key;
      } else {
        // Proactive update pushed without a preceding user turn (common in ChatGPT Dot).
        const baselineKey = lastAssistantMessageKey;
        lastAssistantMessageKey = newestAssistant.key;
        turnCounter += 1;
        const proactiveTurnId = `turn_${Date.now()}_${turnCounter}`;
        downloadedMediaKeys.add(newestAssistant.key);
        activeTurnCaptured = bridgeCapturePending && Date.now() <= bridgeCaptureDeadline;
        bridgeCapturePending = false;
        void finishChatGptTurn({ turnId: proactiveTurnId, sessionId: currentSessionId, baselineAssistantKey: baselineKey, baselineAssistantText: "" });
      }
    } else if (isStreaming || Date.now() < awaitingTurnStartUntil) {
      ensureStreamingPoll();
    }

    const waiting = detectWaitingCard();
    if (waiting && waiting.key !== lastWaitingCardKey) {
      lastWaitingCardKey = waiting.key;
      await emitEvent({
        type: "session.waiting",
        session_id: currentSessionId,
        message: waiting.message,
      });
    } else if (!waiting) {
      lastWaitingCardKey = null;
    }

    scanAgentHudBlocks();
    void scanSidebarSessions();
  }

  function scheduleEvaluation() {
    if (evalScheduled) {
      return;
    }
    evalScheduled = true;
    const run = () => {
      evalScheduled = false;
      void evaluateState();
    };
    if (document.hidden) {
      setTimeout(run, 120);
    } else {
      requestAnimationFrame(run);
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForComposer(timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = getComposerInput();
      if (el && isElementVisible(el)) {
        return el;
      }
      await sleep(100);
    }
    return getComposerInput();
  }

  function setComposerValue(el, text) {
    el.focus();

    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto = Object.getPrototypeOf(el);
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      if (descriptor?.set) {
        descriptor.set.call(el, text);
      } else {
        el.value = text;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    // ProseMirror / contenteditable safe insertion
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }

    if (!inserted || (el.textContent || "").trim() !== text.trim()) {
      el.textContent = "";
      const p = document.createElement("p");
      p.textContent = text;
      el.appendChild(p);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text,
        })
      );
    }
  }

  async function executeFillComposer(text) {
    if (!text || typeof text !== "string") {
      return { ok: false, session_id: currentSessionId || "", error: "Text is required" };
    }
    const composer = await waitForComposer(12000);
    if (!composer) {
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "ChatGPT composer not found",
      };
    }
    setComposerValue(composer, text);
    composer.focus();
    return { ok: true, session_id: currentSessionId || extractSessionId() || "" };
  }

  const ALLOWED_HUD_METHODS = new Set([
    "list_sessions",
    "send_message",
    "start_session",
    "get_message",
    "list_models",
  ]);

  function parseAgentHudBlock(pre) {
    const code = pre.querySelector("code");
    if (!code) {
      return null;
    }
    const raw = (code.textContent || "").trim();
    if (!raw || raw.length > 16384 || !raw.startsWith("{")) {
      return null;
    }

    const cls = (code.className || "").toLowerCase();
    const headerText = (pre.querySelector("div, span")?.textContent || "").trim().toLowerCase();
    const isTaggedAgentHud = cls.includes("agenthud") || headerText === "agenthud";

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const method = typeof parsed.method === "string" ? parsed.method.trim() : "";
    if (!ALLOWED_HUD_METHODS.has(method)) {
      return null;
    }
    if (parsed.arguments !== undefined && (typeof parsed.arguments !== "object" || parsed.arguments === null || Array.isArray(parsed.arguments))) {
      return null;
    }
    if (!isTaggedAgentHud && parsed.arguments === undefined && method !== "list_sessions" && method !== "list_models") {
      return null;
    }

    return {
      raw,
      method,
      arguments: parsed.arguments || {},
    };
  }

  function formatHudResultForChat(method, response) {
    const body = response?.ok
      ? JSON.stringify(response.result ?? { ok: true }, null, 2)
      : JSON.stringify({ ok: false, error: response?.error || "Unknown error" }, null, 2);
    const clipped = body.length > 3200 ? `${body.slice(0, 3200)}\n... (truncated)` : body;
    return `Agent HUD result for \`${method}\`:\n\`\`\`json\n${clipped}\n\`\`\``;
  }

  function renderAgentHudBar(pre, cmd) {
    const bar = document.createElement("div");
    bar.dataset.agenthudBar = "true";
    bar.style.display = "flex";
    bar.style.flexDirection = "column";
    bar.style.gap = "6px";
    bar.style.marginTop = "6px";
    bar.style.marginBottom = "10px";
    bar.style.padding = "8px 10px";
    bar.style.borderRadius = "8px";
    bar.style.border = "1px solid rgba(16, 163, 127, 0.35)";
    bar.style.background = "rgba(16, 163, 127, 0.08)";
    bar.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    bar.style.fontSize = "12px";

    const row = document.createElement("div");
    row.style.display = "flex";
    row.style.alignItems = "center";
    row.style.justifyContent = "space-between";
    row.style.gap = "8px";
    row.style.flexWrap = "wrap";

    const label = document.createElement("span");
    label.style.fontWeight = "600";
    label.textContent = `Agent HUD · ${cmd.method}`;

    const controls = document.createElement("div");
    controls.style.display = "flex";
    controls.style.alignItems = "center";
    controls.style.gap = "6px";

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.textContent = "Run in Agent HUD";
    runBtn.style.padding = "4px 10px";
    runBtn.style.borderRadius = "6px";
    runBtn.style.border = "1px solid #10a37f";
    runBtn.style.background = "#10a37f";
    runBtn.style.color = "#ffffff";
    runBtn.style.fontSize = "12px";
    runBtn.style.fontWeight = "500";
    runBtn.style.cursor = "pointer";

    const sendBackBtn = document.createElement("button");
    sendBackBtn.type = "button";
    sendBackBtn.textContent = "Resend";
    sendBackBtn.style.display = "none";
    sendBackBtn.style.padding = "4px 10px";
    sendBackBtn.style.borderRadius = "6px";
    sendBackBtn.style.border = "1px solid rgba(16, 163, 127, 0.5)";
    sendBackBtn.style.background = "transparent";
    sendBackBtn.style.color = "inherit";
    sendBackBtn.style.fontSize = "12px";
    sendBackBtn.style.cursor = "pointer";

    const statusPre = document.createElement("pre");
    statusPre.style.display = "none";
    statusPre.style.margin = "0";
    statusPre.style.padding = "6px 8px";
    statusPre.style.borderRadius = "6px";
    statusPre.style.background = "rgba(0, 0, 0, 0.12)";
    statusPre.style.fontSize = "11px";
    statusPre.style.whiteSpace = "pre-wrap";
    statusPre.style.wordBreak = "break-word";
    statusPre.style.maxHeight = "180px";
    statusPre.style.overflow = "auto";

    let lastResultText = "";

    runBtn.addEventListener("click", async () => {
      const latestCmd = parseAgentHudBlock(pre) || cmd;
      runBtn.disabled = true;
      runBtn.textContent = "Running…";
      statusPre.style.display = "block";
      statusPre.textContent = `Calling ${latestCmd.method}…`;

      try {
        const res = await chrome.runtime.sendMessage({
          type: "chatgpt.hud_call",
          method: latestCmd.method,
          arguments: latestCmd.arguments,
        });
        lastResultText = formatHudResultForChat(latestCmd.method, res);
        const sentRes = await executeSendMessage(lastResultText);
        const sentNote = sentRes?.ok
          ? (res?.ok ? "Completed & sent to ChatGPT" : "Error reported & sent to ChatGPT")
          : `Auto-send failed (${sentRes?.error || "composer unavailable"}) — click Resend`;

        if (res?.ok) {
          const preview = JSON.stringify(res.result ?? { ok: true }, null, 2);
          const clipped = preview.length > 800 ? `${preview.slice(0, 800)}\n…` : preview;
          statusPre.textContent = `${sentNote}\n${clipped}`;
          runBtn.textContent = "Run again";
        } else {
          statusPre.textContent = `${sentNote}\nError: ${res?.error || "Agent HUD call failed"}`;
          runBtn.textContent = "Retry";
        }
        sendBackBtn.style.display = "inline-block";
      } catch (err) {
        const errMsg = err?.message || String(err);
        lastResultText = formatHudResultForChat(latestCmd.method, { ok: false, error: errMsg });
        const sentRes = await executeSendMessage(lastResultText);
        const sentNote = sentRes?.ok
          ? "Error reported & sent to ChatGPT"
          : "Auto-send failed — click Resend";
        statusPre.textContent = `${sentNote}\nError: ${errMsg}`;
        runBtn.textContent = "Retry";
        sendBackBtn.style.display = "inline-block";
      } finally {
        runBtn.disabled = false;
      }
    });

    sendBackBtn.addEventListener("click", async () => {
      if (!lastResultText) {
        return;
      }
      sendBackBtn.disabled = true;
      const resent = await executeSendMessage(lastResultText);
      sendBackBtn.textContent = resent?.ok ? "Sent" : "Composer not found";
      setTimeout(() => {
        sendBackBtn.textContent = "Resend";
        sendBackBtn.disabled = false;
      }, 2000);
    });

    controls.appendChild(runBtn);
    controls.appendChild(sendBackBtn);
    row.appendChild(label);
    row.appendChild(controls);
    bar.appendChild(row);
    bar.appendChild(statusPre);

    pre.insertAdjacentElement("afterend", bar);
  }

  function scanAgentHudBlocks() {
    const nodes = getMessageNodes();
    for (const node of nodes) {
      if (classifyNode(node) !== "assistant") {
        continue;
      }
      const pres = node.querySelectorAll("pre");
      for (const pre of pres) {
        if (pre.dataset.agenthudBarAttached === "true") {
          continue;
        }
        const parsed = parseAgentHudBlock(pre);
        if (!parsed) {
          continue;
        }
        pre.dataset.agenthudBarAttached = "true";
        renderAgentHudBar(pre, parsed);
      }
    }
  }

  async function dismissBenignTipDialog() {
    if (isDotsRoute()) {
      return false;
    }
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    for (const dialog of dialogs) {
      if (dialog.closest('[data-dot-request-card]') || dialog.offsetParent === null) {
        continue;
      }
      const buttons = Array.from(dialog.querySelectorAll("button"));
      const dismissBtn = buttons.find((btn) => {
        if (btn.disabled || btn.offsetParent === null) {
          return false;
        }
        const text = (btn.textContent || "").trim();
        const aria = (btn.getAttribute("aria-label") || "").trim();
        return (
          /^(got it|close dialog|我知道了)$/i.test(text) ||
          /^(got it|close dialog|我知道了)$/i.test(aria)
        );
      });
      if (dismissBtn) {
        dismissBtn.click();
        await sleep(120);
        return true;
      }
    }
    return false;
  }

  // After a navigation (e.g. reopening a closed conversation) the message list
  // renders asynchronously. Wait until its node count settles so the existing
  // assistant reply is recorded as the baseline, not mistaken for the answer
  // to the message we are about to send.
  async function waitForConversationSettle(maxWaitMs = 6000) {
    const started = Date.now();
    let lastCount = getMessageNodes().length;
    let stableSince = Date.now();
    while (Date.now() - started < maxWaitMs) {
      await sleep(150);
      const count = getMessageNodes().length;
      if (count !== lastCount) {
        lastCount = count;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= (lastCount > 0 ? 700 : 500)) {
        break;
      }
    }
    snapshotExistingMessages();
  }

  async function executeSendMessage(text, options = {}) {
    const attachments = Array.isArray(options.attachments) ? options.attachments : [];
    const hasText = typeof text === "string" && text.length > 0;
    if (!hasText && attachments.length === 0) {
      return { ok: false, session_id: currentSessionId || "", error: "Message text or attachments required" };
    }

    if (options.target_session_id) {
      const nav = await ensureTargetSession(options.target_session_id, Boolean(options.already_navigated));
      if (!nav.ok && nav.needs_navigation) {
        return nav;
      }
    }

    await dismissBenignTipDialog();

    const composer = await waitForComposer(12000);
    if (!composer) {
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "ChatGPT composer not found",
      };
    }

    await waitForConversationSettle();

    if (attachments.length > 0) {
      await attachFilesToComposer(attachments, composer);
    }

    if (hasText) {
      setComposerValue(composer, text);
    }

    stopChatGptLateWatch();
    captureChatGptMediaBaseline();
    bridgeCapturePending = true;
    bridgeCaptureDeadline = Date.now() + 30000;
    
    // Wait briefly for ProseMirror/React to enable the Send button.
    let sendBtn = null;
    for (let i = 0; i < 15; i += 1) {
      const candidate = getSendButton();
      if (candidate && !candidate.disabled) {
        sendBtn = candidate;
        break;
      }
      await sleep(60);
    }

    if (sendBtn) {
      sendBtn.click();
    } else {
      composer.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
    }

    awaitingTurnStartUntil = Date.now() + 15000;
    ensureStreamingPoll();
    scheduleEvaluation();
    const sessionId = currentSessionId || extractSessionId() || "";
    return { ok: true, session_id: sessionId };
  }

  async function executeInterrupt() {
    const stopBtn = getStopButton();
    if (stopBtn && !stopBtn.disabled && stopBtn.offsetParent !== null) {
      stopBtn.click();
      scheduleEvaluation();
      return { ok: true, session_id: currentSessionId || "" };
    }

    const composer = getComposerInput();
    if (composer) {
      composer.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          which: 27,
          bubbles: true,
        })
      );
      return { ok: true, session_id: currentSessionId || "" };
    }

    return {
      ok: false,
      session_id: currentSessionId || "",
      error: "No active streaming control found to interrupt",
    };
  }

  async function executeStartSession(cmd) {
    const newBtn = queryFirst(SELECTORS.newChatButton);
    if (newBtn && !newBtn.disabled) {
      newBtn.click();
      await sleep(300);
    } else if (location.pathname !== "/" && location.pathname !== "/dots") {
      location.assign("https://chatgpt.com/");
      return { ok: true, session_id: "" };
    }

    if (cmd?.text || (Array.isArray(cmd?.attachments) && cmd.attachments.length > 0)) {
      return await executeSendMessage(cmd.text || "", {
        require_reply: Boolean(cmd.require_reply),
        timeout_ms: cmd.timeout_ms,
        attachments: cmd.attachments,
      });
    }

    return { ok: true, session_id: extractSessionId() || "" };
  }

  async function handleCommand(cmd) {
    if (!cmd || typeof cmd !== "object") {
      return { ok: false, error: "Invalid command payload" };
    }

    if (cmd.action === "send_message") {
      return await executeSendMessage(cmd.text || "", {
        require_reply: Boolean(cmd.require_reply),
        timeout_ms: cmd.timeout_ms,
        attachments: cmd.attachments,
        target_session_id: cmd.session_id || "",
        already_navigated: Boolean(cmd._navigated),
      });
    }
    if (cmd.action === "fill_composer") {
      return await executeFillComposer(cmd.text);
    }
    if (cmd.action === "interrupt") {
      return await executeInterrupt();
    }
    if (cmd.action === "start_session") {
      return await executeStartSession(cmd);
    }
    if (cmd.action === "focus") {
      window.focus();
      const composer = getComposerInput();
      if (composer) {
        composer.focus();
      }
      return { ok: true, session_id: currentSessionId || extractSessionId() || "" };
    }
    if (cmd.action === "sync_quota") {
      return {
        ok: false,
        session_id: currentSessionId || "",
        error: "ChatGPT does not expose quota telemetry",
      };
    }

    return {
      ok: false,
      session_id: currentSessionId || "",
      error: `Unsupported action: ${cmd.action}`,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "chatgpt.command") {
      return false;
    }
    (async () => {
      try {
        const result = await handleCommand(message.command);
        sendResponse(result);
      } catch (err) {
        sendResponse({
          ok: false,
          session_id: currentSessionId || "",
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  });

  function hookHistory() {
    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;

    history.pushState = function patchedPushState(...args) {
      const ret = origPushState.apply(this, args);
      scheduleEvaluation();
      return ret;
    };

    history.replaceState = function patchedReplaceState(...args) {
      const ret = origReplaceState.apply(this, args);
      scheduleEvaluation();
      return ret;
    };

    window.addEventListener("popstate", scheduleEvaluation);
    window.addEventListener("pagehide", () => {
      if (currentSessionId) {
        void emitEvent({
          type: "session.ended",
          session_id: currentSessionId,
          reason: "page_unloaded",
        });
      }
    });
  }

  function startObserver() {
    if (observer) {
      observer.disconnect();
    }
    observer = new MutationObserver(() => {
      scheduleEvaluation();
    });
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-visible",
        "disabled",
        "data-dot-composer",
        "data-message-id",
        "data-message-author-role",
        "data-talvt-turn-state",
        "data-local-conversation-final-assistant",
        "data-final-response",
      ],
    });
  }

  hookHistory();
  startObserver();
  void evaluateState();
})();
