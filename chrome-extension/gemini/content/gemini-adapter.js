/**
 * Agent HUD for Gemini — Content Script Adapter
 *
 * Runs on https://gemini.google.com/*
 * - Observes conversation URL/DOM transitions (MutationObserver throttled via rAF)
 * - Emits Agent HUD standard events:
 *     session.created, session.turn.started, session.turn.completed,
 *     session.waiting, session.ended
 * - Executes incoming commands:
 *     cmd:send_message, cmd:start_session, cmd:interrupt, cmd:read_usage, cmd:get_state
 * - Reuses Agent HUD's proven Gemini Web usage parser on /usage pages.
 */

(() => {
  if (window !== window.top) return;
  if (globalThis.__AGENT_HUD_GEMINI_ADAPTER__) return;
  globalThis.__AGENT_HUD_GEMINI_ADAPTER__ = true;

  const SELECTORS = {
    composer: [
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"][role="textbox"]',
      'rich-textarea [contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]',
      'textarea[aria-label*="Gemini" i]',
      'textarea[aria-label*="prompt" i]',
    ],
    sendButton: [
      'button.send-button:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button[data-test-id="send-button"]:not([disabled])',
      'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="发送" i]:not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Submit" i]:not([disabled]):not([aria-disabled="true"])',
      '.send-button-container button:not([disabled]):not([aria-disabled="true"])',
    ],
    stopButton: [
      'button.stop-button',
      'button.send-button.stop',
      'button[data-test-id="stop-button"]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止" i]',
    ],
    streamingIndicators: [
      'model-response[aria-busy="true"]',
      'response-container[aria-busy="true"]',
      '.response-container[aria-busy="true"]',
      'message-content[aria-busy="true"]',
      'bard-avatar[aria-busy="true"]',
      '.avatar_spinner_animation',
      '.loading-content-spinner-container',
      '[data-is-streaming="true"]',
    ],
    userTurns: [
      'user-query',
      '[data-test-id="user-query"]',
      '.user-query-container',
      'user-query-content',
    ],
    modelTurns: [
      'model-response',
      '[data-test-id="model-response"]',
      'response-container',
    ],
    title: [
      '.conversation-title',
      '[data-test-id="conversation-title"]',
      'conversations-list .conversation.selected .conversation-title',
      '.selected .conversation-title',
    ],
    newChat: [
      '[data-test-id="new-chat-button"] button',
      'button[data-test-id="new-chat-button"]',
      'a[data-test-id="new-chat-button"]',
      'button[aria-label*="New chat" i]',
      'button[aria-label*="新对话" i]',
      'button[aria-label*="发起新对话" i]',
      'a[href="/app"]',
      'a[href$="/app"]',
    ],
  };

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    if (el.closest('[hidden], [aria-hidden="true"]')) return false;
    const rects = el.getClientRects();
    if (!rects || rects.length === 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  }

  function queryFirst(selectorList, requireVisible = true) {
    for (const sel of selectorList) {
      const nodes = document.querySelectorAll(sel);
      for (const node of nodes) {
        if (!requireVisible || isVisible(node)) {
          return node;
        }
      }
    }
    return null;
  }

  function queryAllFirstMatching(selectorList) {
    for (const sel of selectorList) {
      const nodes = document.querySelectorAll(sel);
      if (nodes.length > 0) return Array.from(nodes);
    }
    return [];
  }

  function getAccountPrefix(pathname = location.pathname) {
    const match = pathname.match(/^(\/u\/\d+)(?:\/|$)/);
    return match ? match[1] : "";
  }

  function getPageType(pathname = location.pathname) {
    if (/^(?:\/u\/\d+)?\/usage\/?$/.test(pathname)) return "usage";
    return "chat";
  }

  function extractConversationId(pathname = location.pathname) {
    // Standard chat: /app/<id> or /u/0/app/<id>
    const appMatch = pathname.match(/^(?:\/u\/\d+)?\/app\/([a-zA-Z0-9_-]+)/);
    if (appMatch) return appMatch[1];

    // Gem chat: /gem/<gemId>/<chatId> or /u/0/gem/<gemId>/<chatId>
    const gemMatch = pathname.match(/^(?:\/u\/\d+)?\/gem\/[^/]+\/([a-zA-Z0-9_-]+)/);
    if (gemMatch) return `gem-${gemMatch[1]}`;

    return null;
  }

  function extractTitle() {
    const titleEl = queryFirst(SELECTORS.title, true);
    const elText = titleEl?.textContent?.replace(/\s+/g, " ").trim();
    if (elText && elText.length > 0 && !/^(?:Gemini|Google Gemini)$/i.test(elText)) {
      return elText.slice(0, 120);
    }

    const docTitle = (document.title || "")
      .replace(/\s*[-–—|]\s*(?:Google\s+)?Gemini\s*$/i, "")
      .replace(/^Google\s+Gemini$/i, "")
      .replace(/^Gemini$/i, "")
      .trim();
    if (docTitle) {
      return docTitle.slice(0, 120);
    }

    const userTurns = queryAllFirstMatching(SELECTORS.userTurns);
    if (userTurns.length > 0) {
      const firstPrompt = userTurns[0].textContent?.replace(/\s+/g, " ").trim();
      if (firstPrompt) return firstPrompt.slice(0, 80);
    }

    return "Gemini";
  }

  function findStopButton() {
    const direct = queryFirst(SELECTORS.stopButton, true);
    if (direct) return direct;

    // Fallback: icon-based stop button inside composer bar
    const stopIcons = document.querySelectorAll(
      'mat-icon[data-mat-icon-name="stop"], mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop_circle"]',
    );
    for (const icon of stopIcons) {
      const btn = icon.closest("button");
      if (btn && isVisible(btn)) return btn;
    }
    return null;
  }

  function findSendButton() {
    const direct = queryFirst(SELECTORS.sendButton, true);
    if (direct) return direct;

    const sendIcons = document.querySelectorAll(
      'mat-icon[data-mat-icon-name="send"], mat-icon[fonticon="send"]',
    );
    for (const icon of sendIcons) {
      const btn = icon.closest("button");
      if (btn && isVisible(btn) && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
        return btn;
      }
    }
    return null;
  }

  function isStreamingNow() {
    if (findStopButton()) return true;
    for (const sel of SELECTORS.streamingIndicators) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) return true;
    }
    return false;
  }

  function getLatestUserText() {
    const turns = queryAllFirstMatching(SELECTORS.userTurns);
    if (turns.length === 0) return "";
    return (turns[turns.length - 1].innerText || turns[turns.length - 1].textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1000);
  }

  function extractCleanModelText(turnEl, maxLen = 16000) {
    if (!turnEl) return "";
    const target = turnEl.querySelector(".markdown, message-content") || turnEl;
    const clone = target.cloneNode(true);
    for (const unwanted of clone.querySelectorAll(
      '[data-agenthud-bar="1"], message-actions, .response-footer, feedback-buttons',
    )) {
      unwanted.remove();
    }
    return (clone.innerText || clone.textContent || "")
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, maxLen);
  }

  function getLatestModelText() {
    const turns = queryAllFirstMatching(SELECTORS.modelTurns);
    if (turns.length === 0) return "";
    return extractCleanModelText(turns[turns.length - 1], 16000);
  }

  function hasWaitingPrompt() {
    // Detect explicit continue / confirm prompts rendered by Gemini
    const buttons = document.querySelectorAll(
      'model-response button, response-container button, [role="dialog"] button',
    );
    for (const btn of buttons) {
      if (!isVisible(btn)) continue;
      const label = (btn.textContent || btn.getAttribute("aria-label") || "").trim();
      if (/^(?:Continue|Continue generating|Confirm|Allow|继续|继续生成|确认)$/i.test(label)) {
        return label;
      }
    }
    return null;
  }

  /**
   * Proven Gemini Web Usage DOM parser (adapted from agent-hud-open gemini_web/usage.js).
   * Extracts current usage %, weekly limit %, optional reset timestamps (ms), and update age (min).
   */
  function parseGeminiUsagePage() {
    if (
      location.origin !== "https://gemini.google.com" ||
      !/^\/(?:u\/\d+\/)?usage\/?$/.test(location.pathname) ||
      window !== window.top ||
      document.readyState !== "complete"
    ) {
      return null;
    }

    if (
      document.querySelector(
        "input[type=password],input[autocomplete=one-time-code]",
      )
    ) {
      return { phase: "signed-out" };
    }

    const visible = (el) =>
      !el.closest(
        "nav,aside,[role=log],[role=feed],form,textarea,[contenteditable=true],[hidden],[aria-hidden=true]",
      ) &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== "hidden";

    const currentRe = /^(?:当前用量|当前使用量|当前用量限额|Current usage)$/i;
    const weeklyRe = /^(?:每周限额|每周用量限额|每周上限|Weekly limit)$/i;

    const labels = [
      ...document.querySelectorAll(
        "h1,h2,h3,h4,[role=heading],span,div,p,strong,li,label",
      ),
    ].filter(
      (el) =>
        el.childElementCount === 0 &&
        visible(el) &&
        (currentRe.test(el.textContent.trim()) ||
          weeklyRe.test(el.textContent.trim())),
    );

    const one = labels.filter((el) => currentRe.test(el.textContent.trim()));
    const two = labels.filter((el) => weeklyRe.test(el.textContent.trim()));
    if (one.length !== 1 || two.length !== 1) return null;

    function readRow(label, other, week) {
      let el = label;
      for (let i = 0; i < 6; i++) {
        el = el.parentElement;
        if (
          !el ||
          el === document.body ||
          el.contains(other) ||
          el.querySelector("nav,aside,form,textarea,[contenteditable=true]")
        ) {
          break;
        }
        const str = el.innerText.replace(/\s+/g, " ").normalize("NFKC");
        if (str.length > 450) break;

        const hits = [
          ...str.matchAll(
            /(?:已(?:使用|用)\s*(\d{1,3})\s*%|(\d{1,3})\s*%\s*(?:used|已使用|已用))/gi,
          ),
        ];
        if (hits.length !== 1) continue;
        const n = Number(hits[0][1] ?? hits[0][2]);
        if (n > 100 || /[.,+-]\s*\d+\s*%|\d{4,}\s*%/.test(str)) return null;

        const clocks = [
          ...str.matchAll(/(?:上午|下午)?\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/gi),
        ];
        const clock = clocks.length === 1 ? clocks[0] : null;
        let time = null;

        if (
          clock &&
          /重置|resets?/i.test(str) &&
          !/凌晨|清晨|早上|中午|傍晚|晚上|夜间|夜里/.test(str)
        ) {
          let h = Number(clock[1]);
          const m = Number(clock[2]);
          if (/AM|PM|上午|下午/i.test(clock[0])) {
            if (h < 1 || h > 12) return { n, time, row: el };
            h = (h % 12) + (/PM|下午/i.test(clock[0]) ? 12 : 0);
          }
          const today = new Date();
          if (h < 24 && m < 60) {
            const d = new Date(
              today.getFullYear(),
              today.getMonth(),
              today.getDate(),
              h,
              m,
            );
            if (!week) {
              if (d <= today) d.setDate(d.getDate() + 1);
              if (
                d.getHours() === h &&
                d.getMinutes() === m &&
                d - today <= 6 * 3600000
              ) {
                time = +d;
              }
            } else {
              const md = str.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
              const en = str.match(
                /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})\b/i,
              );
              if (md || en) {
                const mo = md
                  ? Number(md[1]) - 1
                  : "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(
                      en[1].toLowerCase(),
                    ) / 3;
                const day = Number((md || en)[2]);
                const yr = today.getFullYear() + (mo < today.getMonth() ? 1 : 0);
                const w = new Date(yr, mo, day, h, m);
                if (
                  w.getHours() === h &&
                  w.getMinutes() === m &&
                  w.getMonth() === mo &&
                  w.getDate() === day &&
                  w > today &&
                  w - today <= 8 * 86400000
                ) {
                  time = +w;
                }
              }
            }
          }
        }
        return { n, time, row: el };
      }
      return null;
    }

    const a = readRow(one[0], two[0], false);
    const b = readRow(two[0], one[0], true);
    if (!a || !b) return null;

    let group = one[0].parentElement;
    while (group && group !== document.body && !group.contains(two[0])) {
      group = group.parentElement;
    }
    if (!group || group === document.body) return null;

    const regions = [];
    const block =
      /^(?:H[1-6]|DIV|P|SECTION|ARTICLE|HEADER|FOOTER|MAIN|UL|OL|LI|DL|DT|DD|BLOCKQUOTE|TABLE|TR|BR)$/;
    const ignore = /^(?:BUTTON|SVG|SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i;
    let line = "";
    const flush = () => {
      if (line) regions.push(line);
      line = "";
    };
    function collect(parent) {
      for (const node of parent.childNodes || []) {
        if (node.nodeType === 3) {
          line += node.data;
        } else if (node.nodeType === 1 && !ignore.test(node.tagName || "")) {
          if (node === a.row || node === b.row) {
            flush();
          } else if (node.contains(one[0]) || node.contains(two[0])) {
            flush();
            if (node !== one[0] && node !== two[0]) collect(node);
            flush();
          } else if (visible(node)) {
            const isBlock =
              block.test(node.tagName || "") ||
              node.getAttribute?.("role") === "heading";
            if (isBlock) flush();
            else line += " ";
            if (node.childNodes?.length) collect(node);
            else line += node.innerText ?? "";
            if (isBlock) flush();
            else line += " ";
          }
        }
      }
    }
    collect(group.parentElement || group);
    flush();

    const marker =
      /^(?:上次\s*更\s*新|最后\s*更\s*新|更\s*新\s*于|更\s*新\s*时间|(?:Last\s+)?Updated\b)|(?:秒\s*钟?|分\s*钟|小\s*时|天|周|个?\s*月|年)\s*[前后]|\bago\b|刚\s*刚\s*更\s*新|\bjust\s+now\b|^(?:\d|昨天|昨日|前天).*更\s*新$|^\d+\s*(?:秒\s*钟?|分\s*钟|小\s*时|天|周|个?\s*月|年|sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|weeks?|months?|years?)\s*(?:零|前|后|ago)?$/i;
    let age = null;
    for (const raw of regions) {
      const s = raw
        .normalize("NFKC")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^(?:Help|帮助)\s*|\s*(?:Help|帮助)$/gi, "");
      if (!s || !marker.test(s)) continue;
      if (age !== null) return null;
      const m = s.match(
        /^(?:(?:(?:上次|最后)\s*更\s*新\s*:?\s*)?(\d{1,3})\s*分\s*钟\s*前(?:\s*更\s*新)?|(?:(?:Last\s+)?Updated\s*:?\s*)?(\d{1,3})\s+min(?:ute)?s?\s+ago)$/i,
      );
      if (m) age = Number(m[1] || m[2]);
      else if (
        /^(?:刚\s*刚\s*更\s*新|(?:(?:Last\s+)?Updated\s*:?\s*)?just\s+now)$/i.test(
          s,
        )
      ) {
        age = 0;
      } else {
        return null;
      }
    }

    return {
      current: a.n,
      week: b.n,
      reset: a.time,
      weekReset: b.time,
      age,
    };
  }

  // --- Content-script local session state machine ---
  const state = {
    pageType: getPageType(),
    sessionId: extractConversationId(),
    title: extractTitle(),
    streaming: false,
    turnSeq: 0,
    activeTurnId: null,
    lastUserTurnCount: 0,
    lastWaitingLabel: null,
    lastReportedUsageSig: null,
    lastUrl: location.href,
    rafPending: false,
    evaluating: false,
    activeWatchUntil: 0,
    activeWatchTimer: null,
    reportedSidebarIds: new Set(),
    downloadedMediaUrls: new Set(),
    baselineNodes: new WeakSet(),
    baselineUrls: new Set(),
    baselineAt: 0,
    turnPromptText: "",
    // Only turns sent through the MCP bridge may auto-download generated media.
    bridgeCapturePending: false,
    bridgeCaptureDeadline: 0,
    activeTurnCaptured: false,
  };

  function currentSnapshot() {
    return {
      pageType: state.pageType,
      sessionId: state.sessionId,
      title: state.title,
      streaming: state.streaming,
      url: location.href,
      accountPrefix: getAccountPrefix(),
    };
  }

  async function notifyBackground(type, payload = {}) {
    try {
      await chrome.runtime.sendMessage({
        type,
        state: currentSnapshot(),
        ...payload,
      });
    } catch {
      // Service worker may be restarting; ignore transient disconnect
    }
  }

  async function emitEvent(event, extra = {}) {
    if (!event.session_id) return;
    await notifyBackground("gemini:event", { event, ...extra });
  }

  function nextTurnId() {
    state.turnSeq += 1;
    return `t-${Date.now()}-${state.turnSeq}`;
  }

  async function evaluatePage() {
    if (state.evaluating) return;
    state.evaluating = true;
    try {
      await evaluatePageInner();
    } finally {
      state.evaluating = false;
    }
  }

  async function evaluatePageInner() {
    const prevUrl = state.lastUrl;
    const nowUrl = location.href;
    state.lastUrl = nowUrl;

    const pageType = getPageType();
    const convId = extractConversationId();
    const title = extractTitle();
    const streaming = pageType === "chat" ? isStreamingNow() : false;

    const sessionChanged = pageType === "chat" && convId && convId !== state.sessionId;
    const prevSessionId = state.sessionId;

    state.pageType = pageType;
    state.title = title;

    if (pageType === "usage") {
      state.streaming = false;
      const usage = parseGeminiUsagePage();
      if (usage && !usage.phase) {
        const sig = JSON.stringify(usage);
        if (sig !== state.lastReportedUsageSig) {
          state.lastReportedUsageSig = sig;
          await notifyBackground("gemini:quota", { quota: usage });
        }
      }
      if (prevUrl !== nowUrl) {
        await notifyBackground("gemini:state");
      }
      return;
    }

    // Chat page handling
    if (sessionChanged) {
      if (prevSessionId && state.streaming && state.activeTurnId) {
        await emitEvent({
          type: "session.turn.completed",
          session_id: prevSessionId,
          turn_id: state.activeTurnId,
          title: state.title,
        });
      }
      state.sessionId = convId;
      state.activeTurnId = null;
      state.lastWaitingLabel = null;
      state.lastUserTurnCount = queryAllFirstMatching(SELECTORS.userTurns).length;

      await emitEvent({
        type: "session.created",
        session_id: convId,
        title,
      });
    } else if (!convId && prevSessionId) {
      // Navigated back to /app new-chat screen
      state.sessionId = null;
      state.activeTurnId = null;
      state.streaming = false;
      state.lastUserTurnCount = 0;
      await notifyBackground("gemini:state");
      return;
    }

    const userTurns = queryAllFirstMatching(SELECTORS.userTurns);
    const activeSessionId = state.sessionId || extractConversationId();
    if (activeSessionId && !state.sessionId) {
      state.sessionId = activeSessionId;
    }

    // Detect turn start: transition into streaming
    if (streaming && !state.streaming) {
      state.streaming = true;
      state.activeTurnCaptured =
        state.bridgeCapturePending && Date.now() <= state.bridgeCaptureDeadline;
      state.bridgeCapturePending = false;
      if (!state.baselineAt || Date.now() - state.baselineAt > 10000) captureGeminiMediaBaseline();
      if (!state.turnPromptText) state.turnPromptText = getLatestUserText() || "";
      state.lastWaitingLabel = null;
      state.lastUserTurnCount = userTurns.length;
      startActiveTurnWatcher(30000);
      if (activeSessionId) {
        state.activeTurnId = nextTurnId();
        await emitEvent({
          type: "session.turn.started",
          session_id: activeSessionId,
          turn_id: state.activeTurnId,
          title,
          prompt: getLatestUserText() || undefined,
        });
      } else {
        await notifyBackground("gemini:state");
      }
      return;
    }

    // Detect turn completion: streaming transitioned from true -> false
    if (!streaming && state.streaming) {
      state.streaming = false;
      const completedSessionId = activeSessionId || extractConversationId();
      if (completedSessionId) {
        state.sessionId = completedSessionId;
        const turnId = state.activeTurnId || nextTurnId();
        state.activeTurnId = null;
        void finishGeminiTurn({ completedSessionId, turnId, title });
      } else {
        await notifyBackground("gemini:state");
      }
      return;
    }

    // Detect fast non-streaming turn (user query increased while not observed streaming)
    if (!streaming && activeSessionId && userTurns.length > state.lastUserTurnCount) {
      state.lastUserTurnCount = userTurns.length;
      state.activeTurnCaptured =
        state.bridgeCapturePending && Date.now() <= state.bridgeCaptureDeadline;
      state.bridgeCapturePending = false;
      const turnId = nextTurnId();
      await emitEvent({
        type: "session.turn.started",
        session_id: activeSessionId,
        turn_id: turnId,
        title,
        prompt: getLatestUserText() || undefined,
      });
      if (!state.sessionId) state.sessionId = activeSessionId;
      void finishGeminiTurn({ completedSessionId: activeSessionId, turnId, title });
      return;
    }

    // Detect waiting prompt (e.g. "Continue generating" / confirmation button)
    const waitingLabel = activeSessionId && !streaming ? hasWaitingPrompt() : null;
    if (waitingLabel && waitingLabel !== state.lastWaitingLabel) {
      state.lastWaitingLabel = waitingLabel;
      await emitEvent({
        type: "session.waiting",
        session_id: activeSessionId,
        title,
        message: waitingLabel,
      });
      return;
    }
    if (!waitingLabel) {
      state.lastWaitingLabel = null;
    }

    if (prevUrl !== nowUrl) {
      await notifyBackground("gemini:state");
    }

    // Scan assistant messages for fenced `agenthud` command blocks & sidebar sessions
    scanAgentHudCommandBlocks();
    await scanSidebarSessions();
  }

  async function scanSidebarSessions() {
    if (getPageType() !== "chat") return;
    const links = document.querySelectorAll('conversations-list a[href*="/app/"], nav a[href*="/app/"], a[href*="/app/"]');
    let count = 0;
    for (const a of links) {
      if (count >= 20) break;
      const href = a.getAttribute("href") || "";
      const match = href.match(/(?:\/u\/\d+)?\/app\/([a-zA-Z0-9_-]+)/);
      if (!match) continue;
      const id = match[1];
      if (!id || id === "new") continue;
      count += 1;
      if (id === state.sessionId || state.reportedSidebarIds.has(id)) continue;
      state.reportedSidebarIds.add(id);
      const rawTitle = (a.textContent || a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      const title = rawTitle ? rawTitle.slice(0, 120) : `Gemini · ${id.slice(0, 8)}`;
      await emitEvent({
        type: "session.created",
        session_id: id,
        title,
      });
    }
  }

  async function executeNavigateSession(sessionId) {
    if (!sessionId) return { ok: false, error: "Missing session_id" };
    const links = document.querySelectorAll('conversations-list a[href*="/app/"], nav a[href*="/app/"], a[href*="/app/"]');
    for (const a of links) {
      const href = a.getAttribute("href") || "";
      if (href.includes(`/app/${sessionId}`)) {
        a.click();
        return { ok: true, session_id: sessionId };
      }
    }
    return { ok: false, error: "Sidebar link not found" };
  }

  const MAX_BLOB_MEDIA_BYTES = 25 * 1024 * 1024;

  function readBlobAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
      reader.readAsDataURL(blob);
    });
  }

  function guessNameFromUrl(url, fallback) {
    try {
      const u = new URL(url, location.href);
      const seg = u.pathname.split("/").filter(Boolean).pop();
      if (seg && seg.length <= 80 && !seg.startsWith("blob:")) {
        return seg;
      }
    } catch {
      // ignore
    }
    return fallback;
  }

  async function resolveDownloadableUrl(rawUrl) {
    if (!rawUrl) return null;
    if (rawUrl.startsWith("blob:")) {
      try {
        const res = await fetch(rawUrl);
        if (!res.ok) return null;
        const blob = await res.blob();
        if (blob.size === 0 || blob.size > MAX_BLOB_MEDIA_BYTES) return null;
        const dataUrl = await readBlobAsDataUrl(blob);
        if (!dataUrl) return null;
        return { url: dataUrl, mime: blob.type || "" };
      } catch {
        return null;
      }
    }
    if (/^https?:/i.test(rawUrl)) {
      // Try authenticated in-page fetch -> data URL first so chrome.downloads never hits 403/auth issues
      try {
        const res = await fetch(rawUrl, { credentials: "include" });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0 && blob.size <= MAX_BLOB_MEDIA_BYTES) {
            const dataUrl = await readBlobAsDataUrl(blob);
            if (dataUrl) {
              return { url: dataUrl, mime: blob.type || "" };
            }
          }
        }
      } catch {
        // CORS or network restriction — fall back to raw URL for chrome.downloads
      }
      return { url: rawUrl, mime: "" };
    }
    if (/^data:/i.test(rawUrl)) {
      return { url: rawUrl, mime: "" };
    }
    return null;
  }

  function querySelectorAllDeep(root, selector) {
    const out = [];
    if (!root) return out;
    const visit = (node) => {
      if (typeof node.querySelectorAll === "function") {
        for (const el of node.querySelectorAll(selector)) {
          out.push(el);
        }
        for (const child of node.querySelectorAll("*")) {
          if (child.shadowRoot) {
            visit(child.shadowRoot);
          }
        }
      }
    };
    visit(root);
    return out;
  }

  async function collectGeneratedMedia(turnEl, deduplicateAcrossTurns = false) {
    if (!turnEl) return [];
    const scopeRoot =
      turnEl.closest(".conversation-container, model-response, response-container") || turnEl;
    const seen = new Set();
    const candidates = [];

    // 1. Generated images (>= 128px or inside generated-image/single-image, including shadow roots)
    for (const img of querySelectorAllDeep(scopeRoot, "img")) {
      if (img.closest('[data-agenthud-bar="1"], bard-avatar, .avatar, .user-avatar, user-query')) continue;
      const alt = (img.getAttribute("alt") || "").toLowerCase();
      if (/\b(?:avatar|profile|icon|logo)\b/.test(alt)) continue;
      const src = img.currentSrc || img.src || "";
      if (!src || src.startsWith("data:image/svg+xml")) continue;
      const rect = img.getBoundingClientRect();
      const w = img.naturalWidth || img.width || rect.width || 0;
      const h = img.naturalHeight || img.height || rect.height || 0;
      const isGeneratedContainer = Boolean(
        img.closest("generated-image, single-image, .generated-image, .image-container"),
      );
      if (!isGeneratedContainer && (w < 128 || (h > 0 && h < 128))) continue;
      if (seen.has(src)) continue;
      seen.add(src);
      candidates.push({
        rawUrl: src,
        name: guessNameFromUrl(src, `gemini-image-${candidates.length + 1}.png`),
        mime: "image/png",
        kind: "image",
      });
    }

    // 2. Generated videos
    for (const video of querySelectorAllDeep(scopeRoot, "video")) {
      if (video.closest('[data-agenthud-bar="1"], user-query')) continue;
      const src =
        video.currentSrc ||
        video.src ||
        video.querySelector("source[src]")?.getAttribute("src") ||
        "";
      if (!src || seen.has(src)) continue;
      seen.add(src);
      candidates.push({
        rawUrl: src,
        name: guessNameFromUrl(src, `gemini-video-${candidates.length + 1}.mp4`),
        mime: "video/mp4",
        kind: "video",
      });
    }

    // 3. Explicit <a download> file links
    for (const a of querySelectorAllDeep(scopeRoot, "a[download]")) {
      if (a.closest('[data-agenthud-bar="1"], user-query')) continue;
      const href = a.href || "";
      if (!href || seen.has(href)) continue;
      seen.add(href);
      const downloadAttr = (a.getAttribute("download") || "").trim();
      candidates.push({
        rawUrl: href,
        name: downloadAttr || guessNameFromUrl(href, `gemini-file-${candidates.length + 1}`),
        mime: "",
        kind: "file",
      });
    }

    const media = [];
    for (const c of candidates.slice(0, 8)) {
      if (deduplicateAcrossTurns && state.downloadedMediaUrls.has(c.rawUrl)) continue;
      const resolved = await resolveDownloadableUrl(c.rawUrl);
      if (!resolved) continue;
      state.downloadedMediaUrls.add(c.rawUrl);
      media.push({
        url: resolved.url,
        name: c.name,
        mime: resolved.mime || c.mime,
        kind: c.kind,
      });
    }
    return media;
  }

  // --- Turn settling, late media and baseline helpers ---
  const GEMINI_LATE_NO_MEDIA_MS = 2500;
  const GEMINI_LATE_MEDIA_MS = 10000;
  let geminiLateWatch = null;
  let geminiLateWatchTimer = null;

  function geminiElementMediaKey(el) {
    if (!el) return "";
    if (el.tagName === "IMG") return el.currentSrc || el.src || "";
    if (el.tagName === "VIDEO") {
      const sourceEl = el.querySelector && el.querySelector("source[src]");
      return el.currentSrc || el.src || (sourceEl && sourceEl.src) || "";
    }
    if (el.tagName === "A") return el.href || "";
    return "";
  }

  function geminiBackgroundImageUrl(el) {
    try {
      const bg = getComputedStyle(el).backgroundImage || "";
      const m = bg.match(/url\((?:"|')?(.*?)(?:"|')?\)/);
      return m && m[1] ? m[1] : "";
    } catch {
      return "";
    }
  }

  function geminiIsUserElement(el) {
    if (!el || !el.closest) return false;
    return Boolean(
      el.closest("user-query, [data-test-id='user-query'], .user-query-container, user-query-content"),
    );
  }

  function captureGeminiMediaBaseline() {
    state.baselineNodes = new WeakSet();
    const urls = new Set();
    for (const el of querySelectorAllDeep(document, "img, video, a[download]")) {
      state.baselineNodes.add(el);
      if (geminiIsUserElement(el)) continue;
      const key = geminiElementMediaKey(el);
      if (key) urls.add(key);
    }
    for (const el of querySelectorAllDeep(document, "*")) {
      const bg = geminiBackgroundImageUrl(el);
      if (bg) state.baselineNodes.add(el);
      if (geminiIsUserElement(el)) continue;
      if (bg && /^(?:https?:|blob:|data:)/i.test(bg)) urls.add(bg);
    }
    state.baselineUrls = urls;
    state.baselineAt = Date.now();
  }

  function geminiNewMediaCount() {
    let count = 0;
    const baseline = state.baselineNodes || new WeakSet();
    for (const el of querySelectorAllDeep(document, "img, video, a[download]")) {
      if (baseline.has(el) || geminiIsUserElement(el)) continue;
      if (el.closest && el.closest('[data-agenthud-bar="1"]')) continue;
      const key = geminiElementMediaKey(el);
      if (!key) continue;
      if (state.baselineUrls && state.baselineUrls.has(key)) continue;
      if (state.downloadedMediaUrls.has(key)) continue;
      if (el.tagName === "IMG" && el.closest && el.closest("bard-avatar, .avatar, .user-avatar")) continue;
      count += 1;
    }
    return count;
  }

  function geminiLastModelTurn() {
    const turns = queryAllFirstMatching(SELECTORS.modelTurns);
    return turns.length ? turns[turns.length - 1] : null;
  }

  function geminiTurnSignature() {
    const lastTurn = geminiLastModelTurn();
    const text = lastTurn ? extractCleanModelText(lastTurn, 16000) : "";
    let total = 0;
    let loading = 0;
    if (lastTurn) {
      for (const img of querySelectorAllDeep(lastTurn, "img")) {
        if (img.closest('[data-agenthud-bar="1"], bard-avatar, .avatar, .user-avatar, user-query')) continue;
        const src = img.currentSrc || img.src || "";
        if (!src) continue;
        const rect = img.getBoundingClientRect();
        const w = img.naturalWidth || img.width || rect.width || 0;
        const h = img.naturalHeight || img.height || rect.height || 0;
        if (w < 64 || (h > 0 && h < 64)) continue;
        total += 1;
        if (!img.complete || !img.naturalWidth) loading += 1;
      }
    }
    return {
      sig: `${text.length}:${text.slice(-80)}|${total}:${loading}|${geminiNewMediaCount()}`,
      loading: loading + geminiNewMediaCount(),
    };
  }

  async function settleGeminiOutput(maxWaitMs = 7000) {
    const started = Date.now();
    let lastSig = "";
    let stableSince = 0;
    let waited = false;
    while (Date.now() - started < maxWaitMs) {
      const { sig, loading } = geminiTurnSignature();
      if (sig === lastSig) {
        if (!stableSince) stableSince = Date.now();
        if (loading === 0 && Date.now() - stableSince >= 700) break;
      } else {
        lastSig = sig;
        stableSince = Date.now();
      }
      waited = true;
      await delay(180);
    }
    if (waited) await delay(120);
  }

  async function collectGeminiNewDocumentMedia() {
    const results = [];
    const seen = new Set();
    const skipEl = (el) =>
      !el ||
      (state.baselineNodes && state.baselineNodes.has(el)) ||
      geminiIsUserElement(el) ||
      (el.closest && el.closest('[data-agenthud-bar="1"]'));

    for (const img of querySelectorAllDeep(document, "img")) {
      if (skipEl(img)) continue;
      const raw = img.currentSrc || img.src || "";
      if (!raw || raw.startsWith("data:image/svg+xml")) continue;
      if ((state.baselineUrls && state.baselineUrls.has(raw)) || state.downloadedMediaUrls.has(raw) || seen.has(raw)) continue;
      if (img.closest && img.closest("bard-avatar, .avatar, .user-avatar")) continue;
      const alt = (img.getAttribute("alt") || "").toLowerCase();
      if (/\b(?:avatar|profile|icon|logo)\b/.test(alt)) continue;
      const rect = img.getBoundingClientRect();
      const w = img.naturalWidth || img.width || rect.width || 0;
      const h = img.naturalHeight || img.height || rect.height || 0;
      if (w < 64 || (h > 0 && h < 64)) continue;
      const resolved = await resolveDownloadableUrl(raw);
      if (!resolved) continue;
      seen.add(raw);
      state.downloadedMediaUrls.add(raw);
      results.push({
        url: resolved.url,
        name: guessNameFromUrl(raw, `gemini-image-${results.length + 1}.png`),
        mime: resolved.mime || "image/png",
        kind: "image",
      });
    }

    for (const video of querySelectorAllDeep(document, "video")) {
      if (skipEl(video)) continue;
      const sourceEl = video.querySelector("source[src]");
      const raw = video.currentSrc || video.src || (sourceEl && sourceEl.src) || "";
      if (!raw || (state.baselineUrls && state.baselineUrls.has(raw)) || state.downloadedMediaUrls.has(raw) || seen.has(raw)) continue;
      const resolved = await resolveDownloadableUrl(raw);
      if (!resolved) continue;
      seen.add(raw);
      state.downloadedMediaUrls.add(raw);
      results.push({
        url: resolved.url,
        name: guessNameFromUrl(raw, `gemini-video-${results.length + 1}.mp4`),
        mime: resolved.mime || "video/mp4",
        kind: "video",
      });
    }

    for (const a of querySelectorAllDeep(document, "a[download]")) {
      if (skipEl(a)) continue;
      const raw = a.href || "";
      if (!raw || (state.baselineUrls && state.baselineUrls.has(raw)) || state.downloadedMediaUrls.has(raw) || seen.has(raw)) continue;
      const resolved = await resolveDownloadableUrl(raw);
      if (!resolved) continue;
      seen.add(raw);
      state.downloadedMediaUrls.add(raw);
      results.push({
        url: resolved.url,
        name: (a.getAttribute("download") || "").trim() || guessNameFromUrl(raw, `gemini-file-${results.length + 1}`),
        mime: resolved.mime || "application/octet-stream",
        kind: "file",
      });
    }

    for (const el of querySelectorAllDeep(document, "*")) {
      if (skipEl(el)) continue;
      const raw = geminiBackgroundImageUrl(el);
      if (!raw || !/^(?:https?:|blob:|data:)/i.test(raw)) continue;
      if ((state.baselineUrls && state.baselineUrls.has(raw)) || state.downloadedMediaUrls.has(raw) || seen.has(raw)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 128 || rect.height < 128) continue;
      const meta = `${el.className || ""} ${el.id || ""} ${raw}`;
      if (/\b(?:avatar|favicon|emoji|profile-pic|user-icon|logo|icon)\b/i.test(meta)) continue;
      const resolved = await resolveDownloadableUrl(raw);
      if (!resolved) continue;
      seen.add(raw);
      state.downloadedMediaUrls.add(raw);
      results.push({
        url: resolved.url,
        name: guessNameFromUrl(raw, `gemini-image-${results.length + 1}.png`),
        mime: resolved.mime || "image/png",
        kind: "image",
      });
    }

    return results;
  }

  async function collectGeminiTurnMedia() {
    const out = [];
    const seen = new Set();
    const push = (items) => {
      for (const item of items || []) {
        if (!item || !item.url || seen.has(item.url)) continue;
        seen.add(item.url);
        out.push(item);
      }
    };
    const lastTurn = geminiLastModelTurn();
    if (lastTurn) push(await collectGeneratedMedia(lastTurn, true));
    push(await collectGeminiNewDocumentMedia());
    return out;
  }

  function stopGeminiLateWatch() {
    if (geminiLateWatchTimer) {
      clearTimeout(geminiLateWatchTimer);
      geminiLateWatchTimer = null;
    }
    geminiLateWatch = null;
  }

  function startGeminiLateWatch(turnState) {
    if (geminiLateWatchTimer) clearTimeout(geminiLateWatchTimer);
    geminiLateWatchTimer = null;
    geminiLateWatch = turnState;
    const tick = async () => {
      geminiLateWatchTimer = null;
      const st = geminiLateWatch;
      if (!st) return;
      if (state.sessionId !== st.sessionId || state.streaming) {
        geminiLateWatch = null;
        return;
      }
      let text = "";
      const lastTurn = geminiLastModelTurn();
      if (lastTurn) text = extractCleanModelText(lastTurn, 16000);
      let newMedia = [];
      try {
        const media = await collectGeminiTurnMedia();
        newMedia = media.filter((m) => !st.mediaUrls.has(m.url));
        for (const m of newMedia) st.mediaUrls.add(m.url);
      } catch {
        newMedia = [];
      }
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
            title: st.title,
            ...(message ? { message } : {}),
            final: isFinal,
            update: true,
          },
          hasNew ? { media: newMedia } : {},
        );
        if (isFinal) st.finalEmitted = true;
        if (hasNew) st.deadline = Math.max(st.deadline, now + GEMINI_LATE_MEDIA_MS);
      } else if (!st.finalEmitted && now >= st.deadline) {
        const message = st.emittedText || (st.mediaUrls.size > 0 ? "(Generated media)" : "");
        await emitEvent({
          type: "session.turn.completed",
          session_id: st.sessionId,
          turn_id: st.turnId,
          title: st.title,
          ...(message ? { message } : {}),
          final: true,
          update: true,
        }, {});
        st.finalEmitted = true;
      }
      if (now >= st.deadline && st.finalEmitted) {
        geminiLateWatch = null;
        return;
      }
      geminiLateWatchTimer = setTimeout(() => { void tick(); }, 800);
    };
    geminiLateWatchTimer = setTimeout(() => { void tick(); }, 600);
  }

  async function finishGeminiTurn({ completedSessionId, turnId, title }) {
    const captureMedia = state.activeTurnCaptured;
    state.activeTurnCaptured = false;
    await settleGeminiOutput(7000);
    const lastTurn = geminiLastModelTurn();
    const replyText = lastTurn ? extractCleanModelText(lastTurn, 16000) : "";
    let media = [];
    if (captureMedia) {
      try {
        media = await collectGeminiTurnMedia();
      } catch {
        media = [];
      }
    }
    const message = replyText || (media.length > 0 ? "(Generated media)" : "");
    const base = {
      type: "session.turn.completed",
      session_id: completedSessionId,
      turn_id: turnId,
      title,
    };
    if (!captureMedia) {
      // A turn started directly on gemini.google.com (not through Mira):
      // report the completed turn but never download page media.
      await emitEvent(
        { ...base, ...(message ? { message } : {}), final: true },
        {},
      );
    } else if (media.length > 0) {
      await emitEvent(
        { ...base, ...(message ? { message } : {}), final: true },
        { media },
      );
      startGeminiLateWatch({
        sessionId: completedSessionId,
        turnId,
        title,
        emittedText: replyText,
        finalEmitted: true,
        deadline: Date.now() + GEMINI_LATE_MEDIA_MS,
        mediaUrls: new Set(media.map((m) => m.url)),
      });
    } else {
      await emitEvent(
        { ...base, ...(message ? { message } : {}), final: false },
        {},
      );
      startGeminiLateWatch({
        sessionId: completedSessionId,
        turnId,
        title,
        emittedText: replyText,
        finalEmitted: false,
        deadline: Date.now() + GEMINI_LATE_NO_MEDIA_MS,
        mediaUrls: new Set(),
      });
    }
  }

  async function attachFilesToComposer(composer, attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return;

    const dt = new DataTransfer();
    for (const att of attachments) {
      if (!att || typeof att.base64 !== "string") continue;
      const binary = atob(att.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const file = new File([bytes], att.name || "attachment.bin", {
        type: att.mime || "application/octet-stream",
      });
      dt.items.add(file);
    }
    if (dt.files.length === 0) return;

    // Prefer <input type="file"> near the composer, else any file input on the page
    const scope = composer.closest("form, input-container, .input-area-container") || document;
    const fileInput =
      scope.querySelector('input[type="file"]') || document.querySelector('input[type="file"]');

    if (fileInput) {
      try {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("input", { bubbles: true }));
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await delay(400);
        return;
      } catch {
        // Fall through to paste/drop fallback
      }
    }

    // Fallback: paste / drop DataTransfer onto the composer
    composer.focus();
    try {
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      composer.dispatchEvent(pasteEvent);
    } catch {
      // ignore if browser restricts synthetic ClipboardEvent
    }
    try {
      const dropEvent = new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      composer.dispatchEvent(dropEvent);
    } catch {
      // ignore
    }
    await delay(400);
  }

  const ALLOWED_HUD_METHODS = new Set([
    "list_sessions",
    "send_message",
    "start_session",
    "get_message",
    "list_models",
  ]);

  function parseAgentHudBlock(preEl) {
    const codeEl = preEl.querySelector("code") || preEl;
    const raw = (codeEl.textContent || "").trim();
    if (!raw || !raw.startsWith("{") || !raw.endsWith("}")) return null;

    // Check explicit `agenthud` language label or class on surrounding code-block container
    const classStr = `${preEl.className || ""} ${codeEl.className || ""}`;
    const container = preEl.closest(".code-block, code-block") || preEl.parentElement;
    const headerText = container
      ?.querySelector(".code-block-decoration, .code-block-header, [data-test-id='code-block-header']")
      ?.textContent?.trim()
      ?.toLowerCase();
    const isExplicitLang =
      /\blanguage-agenthud\b|\bagenthud\b/i.test(classStr) ||
      (headerText && /\bagenthud\b/.test(headerText));

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (typeof parsed.method !== "string" || !ALLOWED_HUD_METHODS.has(parsed.method)) {
      return null;
    }
    if (parsed.arguments !== undefined && (typeof parsed.arguments !== "object" || parsed.arguments === null || Array.isArray(parsed.arguments))) {
      return null;
    }
    // Require either explicit `agenthud` fence or valid `{ method, arguments }` object
    if (!isExplicitLang && parsed.arguments === undefined && parsed.method !== "list_sessions" && parsed.method !== "list_models") {
      return null;
    }

    return {
      method: parsed.method,
      arguments: parsed.arguments || {},
    };
  }

  function summarizeHudCommand(cmd) {
    const args = cmd.arguments || {};
    if (cmd.method === "send_message") {
      const target = args.to || args.session_id || "session";
      return `send_message -> ${target}`;
    }
    if (cmd.method === "start_session") {
      return `start_session (${args.agent || "default"})`;
    }
    return cmd.method;
  }

  function attachAgentHudBar(preEl, cmd) {
    const hostContainer = preEl.closest(".code-block, code-block") || preEl;
    if (hostContainer.dataset.agenthudBound === "1") return;
    hostContainer.dataset.agenthudBound = "1";

    const bar = document.createElement("div");
    bar.dataset.agenthudBar = "1";
    bar.style.cssText =
      "margin:6px 0 10px;padding:8px 10px;border-radius:10px;border:1px solid rgba(59,130,246,0.35);" +
      "background:rgba(15,23,42,0.06);font:12px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;" +
      "display:flex;flex-direction:column;gap:6px;";

    const topRow = document.createElement("div");
    topRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";

    const label = document.createElement("span");
    label.style.cssText = "font-weight:600;opacity:0.9;";
    label.textContent = `Agent HUD · ${summarizeHudCommand(cmd)}`;

    const btnGroup = document.createElement("div");
    btnGroup.style.cssText = "display:flex;align-items:center;gap:6px;";

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.textContent = "Run in Agent HUD";
    runBtn.style.cssText =
      "cursor:pointer;border:none;border-radius:7px;padding:4px 10px;font-size:12px;font-weight:600;" +
      "background:#2563eb;color:#ffffff;";

    const sendBackBtn = document.createElement("button");
    sendBackBtn.type = "button";
    sendBackBtn.textContent = "Resend";
    sendBackBtn.style.cssText =
      "cursor:pointer;border:1px solid rgba(59,130,246,0.45);border-radius:7px;padding:4px 10px;" +
      "font-size:12px;font-weight:500;background:transparent;color:inherit;display:none;";

    const statusLine = document.createElement("div");
    statusLine.style.cssText = "font-size:11px;opacity:0.8;display:none;";

    const outputPre = document.createElement("pre");
    outputPre.style.cssText =
      "margin:0;padding:6px 8px;border-radius:6px;background:rgba(15,23,42,0.08);" +
      "font:11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;" +
      "word-break:break-word;max-height:180px;overflow:auto;display:none;";

    let lastResultText = "";

    const buildReplyText = (resultJson) =>
      `[Agent HUD Result: ${cmd.method}]\n\`\`\`json\n${resultJson}\n\`\`\``;

    runBtn.addEventListener("click", async () => {
      runBtn.disabled = true;
      runBtn.textContent = "Running…";
      statusLine.style.display = "block";
      statusLine.textContent = `Calling Agent HUD (${cmd.method})…`;
      outputPre.style.display = "none";
      sendBackBtn.style.display = "none";

      let callOk = false;
      let callError = "";
      try {
        const res = await chrome.runtime.sendMessage({
          type: "gemini:hud_call",
          method: cmd.method,
          arguments: cmd.arguments,
        });
        callOk = Boolean(res?.ok);
        callError = res?.error || "Unknown error";
        const formatted = JSON.stringify(
          callOk ? res.result : { ok: false, error: callError },
          null,
          2,
        );
        lastResultText =
          formatted.length > 3000 ? `${formatted.slice(0, 3000)}\n…(truncated)` : formatted;
      } catch (err) {
        callOk = false;
        callError = err?.message || String(err);
        lastResultText = JSON.stringify({ ok: false, error: callError }, null, 2);
      }

      outputPre.textContent = lastResultText;
      outputPre.style.display = "block";
      sendBackBtn.style.display = "inline-block";

      // Automatically send the hud_result back into Gemini chat (no second click required)
      const sendRes = await executeSendMessage(buildReplyText(lastResultText));
      if (sendRes?.ok) {
        statusLine.textContent = callOk
          ? `Completed & sent to Gemini (${cmd.method}).`
          : `Failed (${callError}) & sent to Gemini.`;
      } else {
        const sendErr = sendRes?.error || "Could not submit message";
        statusLine.textContent = callOk
          ? `Completed (${cmd.method}), but auto-send failed (${sendErr}) — click Resend.`
          : `Failed (${callError}); auto-send failed (${sendErr}) — click Resend.`;
      }

      runBtn.disabled = false;
      runBtn.textContent = "Run again";
    });

    sendBackBtn.addEventListener("click", async () => {
      if (!lastResultText) return;
      sendBackBtn.disabled = true;
      const res = await executeSendMessage(buildReplyText(lastResultText));
      statusLine.textContent = res?.ok
        ? `Resent Agent HUD result (${cmd.method}) to Gemini.`
        : `Could not resend result: ${res?.error || "Failed"}`;
      sendBackBtn.disabled = false;
    });

    btnGroup.appendChild(runBtn);
    btnGroup.appendChild(sendBackBtn);
    topRow.appendChild(label);
    topRow.appendChild(btnGroup);
    bar.appendChild(topRow);
    bar.appendChild(statusLine);
    bar.appendChild(outputPre);

    hostContainer.insertAdjacentElement("afterend", bar);
  }

  function scanAgentHudCommandBlocks() {
    if (getPageType() !== "chat") return;
    const modelTurns = queryAllFirstMatching(SELECTORS.modelTurns);
    for (const turn of modelTurns) {
      const pres = turn.querySelectorAll("pre");
      for (const pre of pres) {
        const container = pre.closest(".code-block, code-block") || pre;
        if (container.dataset.agenthudBound === "1") continue;
        const cmd = parseAgentHudBlock(pre);
        if (cmd) {
          attachAgentHudBar(pre, cmd);
        }
      }
    }
  }

  function scheduleEvaluation() {
    if (state.rafPending) return;
    state.rafPending = true;
    const run = () => {
      state.rafPending = false;
      void evaluatePage();
    };
    // Chrome pauses requestAnimationFrame in background tabs; use setTimeout when hidden
    if (document.hidden) {
      setTimeout(run, 120);
    } else {
      requestAnimationFrame(run);
    }
  }

  function startActiveTurnWatcher(durationMs = 25000) {
    state.activeWatchUntil = Math.max(state.activeWatchUntil, Date.now() + durationMs);
    if (state.activeWatchTimer) return;
    const tick = async () => {
      state.activeWatchTimer = null;
      await evaluatePage();
      if (state.streaming || Date.now() < state.activeWatchUntil) {
        state.activeWatchTimer = setTimeout(() => {
          void tick();
        }, 500);
      }
    };
    state.activeWatchTimer = setTimeout(() => {
      void tick();
    }, 500);
  }

  // --- Command Execution ---

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fillComposer(composer, text) {
    composer.focus();
    // Avoid requestAnimationFrame here: Chrome pauses rAF in background tabs!
    await delay(30);

    if (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT") {
      const proto =
        composer.tagName === "TEXTAREA"
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) {
        setter.call(composer, text);
      } else {
        composer.value = text;
      }
      composer.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
      composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    // Quill / rich-textarea contenteditable editor
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(composer);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }

    if (!inserted || !composer.textContent?.includes(text.slice(0, 20))) {
      // Safe DOM fallback for Quill: replace children with <p> elements using DOM nodes
      composer.replaceChildren();
      const lines = text.split("\n");
      for (const line of lines) {
        const p = document.createElement("p");
        if (line.length > 0) {
          p.textContent = line;
        } else {
          p.appendChild(document.createElement("br"));
        }
        composer.appendChild(p);
      }
    }

    composer.classList.remove("ql-blank");
    composer.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: text,
      }),
    );
    composer.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: text,
      }),
    );
    composer.dispatchEvent(new Event("change", { bubbles: true }));
    composer.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true }));
  }

  async function executeInjectText(text) {
    if (getPageType() !== "chat") {
      return { ok: false, error: "Current Gemini tab is not a chat page" };
    }
    const composer = queryFirst(SELECTORS.composer, true) || queryFirst(SELECTORS.composer, false);
    if (!composer) {
      return { ok: false, error: "Gemini composer (rich-textarea / ql-editor) not found" };
    }
    const attachments = Array.isArray(options.attachments) ? options.attachments : [];
    if (attachments.length > 0) {
      await attachFilesToComposer(composer, attachments);
    }

    if (text && text.length > 0) {
      await fillComposer(composer, text);
    }
    return { ok: true, session_id: state.sessionId || extractConversationId() || null };
  }

  async function executeSendMessage(text, options = {}) {
    if (getPageType() !== "chat") {
      return { ok: false, error: "Current Gemini tab is not a chat page" };
    }

    // Wait briefly for composer to mount (works even in background tabs without rAF)
    let composer = null;
    for (let i = 0; i < 12; i++) {
      composer = queryFirst(SELECTORS.composer, true) || queryFirst(SELECTORS.composer, false);
      if (composer) break;
      await delay(150);
    }
    if (!composer) {
      return { ok: false, error: "Gemini composer (rich-textarea / ql-editor) not found" };
    }

    const attachments = Array.isArray(options.attachments) ? options.attachments : [];
    if (attachments.length > 0) {
      await attachFilesToComposer(composer, attachments);
    }

    if (text && text.length > 0) {
      await fillComposer(composer, text);
    }

    // Capture a baseline of media that already existed before this turn.
    stopGeminiLateWatch();
    state.turnPromptText = text || "";
    captureGeminiMediaBaseline();
    state.bridgeCapturePending = true;
    state.bridgeCaptureDeadline = Date.now() + 30000;

    // Wait briefly (100-500ms) for Gemini's Angular send button to appear/enable
    await delay(120);
    let sendBtn = null;
    for (let i = 0; i < 6; i++) {
      sendBtn = findSendButton();
      if (sendBtn) break;
      await delay(80);
    }

    if (sendBtn) {
      sendBtn.click();
    } else {
      // Fallback: submit via real Enter KeyboardEvent on .ql-editor
      composer.focus();
      composer.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
      composer.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
        }),
      );
    }

    // Always return immediately after submitting; start 500ms setTimeout watcher
    // so background tabs reliably detect streaming end, download images, and emit session.turn.completed.
    startActiveTurnWatcher(25000);
    scheduleEvaluation();
    return {
      ok: true,
      session_id: extractConversationId() || state.sessionId || null,
    };
  }

  async function executeInterrupt() {
    const stopBtn = findStopButton();
    if (!stopBtn) {
      return {
        ok: false,
        session_id: state.sessionId,
        error: "No active Gemini response to stop",
      };
    }
    stopBtn.click();
    scheduleEvaluation();
    return { ok: true, session_id: state.sessionId };
  }

  async function executeStartSession() {
    const newChatBtn = queryFirst(SELECTORS.newChat, true);
    if (newChatBtn) {
      newChatBtn.click();
    } else {
      location.href = `https://gemini.google.com${getAccountPrefix()}/app`;
    }
    return { ok: true, session_id: null };
  }

  async function executeReadUsage() {
    if (getPageType() !== "usage") {
      return { ok: false, error: "Tab is not on Gemini usage page" };
    }
    const parsed = parseGeminiUsagePage();
    if (!parsed) {
      return { ok: false, error: "Usage data not ready on page yet" };
    }
    if (parsed.phase === "signed-out") {
      return { ok: false, signedOut: true, error: "Not signed in to Gemini" };
    }
    return { ok: true, quota: parsed };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      if (!message || typeof message !== "object") {
        sendResponse({ ok: false, error: "Invalid message" });
        return;
      }

      switch (message.type) {
        case "cmd:get_state":
          sendResponse({ ok: true, ...currentSnapshot() });
          return;
        case "cmd:send_message":
          sendResponse(
            await executeSendMessage(message.text || "", {
              attachments: Array.isArray(message.attachments) ? message.attachments : [],
            }),
          );
          return;
        case "cmd:navigate_session":
          sendResponse(await executeNavigateSession(message.session_id || ""));
          return;
        case "cmd:inject_text":
          sendResponse(await executeInjectText(message.text || ""));
          return;
        case "cmd:interrupt":
          sendResponse(await executeInterrupt());
          return;
        case "cmd:start_session":
          sendResponse(await executeStartSession());
          return;
        case "cmd:read_usage":
          sendResponse(await executeReadUsage());
          return;
        default:
          sendResponse({ ok: false, error: `Unknown command: ${String(message.type)}` });
      }
    })();

    return true;
  });

  // --- SPA Navigation & DOM Observers ---

  const origPushState = history.pushState;
  history.pushState = function (...args) {
    const res = origPushState.apply(this, args);
    scheduleEvaluation();
    return res;
  };

  const origReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    const res = origReplaceState.apply(this, args);
    scheduleEvaluation();
    return res;
  };

  window.addEventListener("popstate", scheduleEvaluation);
  window.addEventListener("pagehide", () => {
    void notifyBackground("gemini:tab_unloading");
  });

  const observer = new MutationObserver(() => {
    scheduleEvaluation();
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-busy", "aria-label", "class", "disabled"],
  });

  // Lightweight fallback check for SPA transitions & background tabs (never relies on rAF)
  setInterval(() => {
    if (location.href !== state.lastUrl || isStreamingNow() !== state.streaming) {
      void evaluatePage();
    }
  }, 1500);

  // Initial sync
  void (async () => {
    if (state.pageType === "chat" && state.sessionId) {
      state.lastUserTurnCount = queryAllFirstMatching(SELECTORS.userTurns).length;
      await emitEvent({
        type: "session.created",
        session_id: state.sessionId,
        title: state.title,
      });
    } else {
      await notifyBackground("gemini:state");
    }
    scheduleEvaluation();
  })();
})();
