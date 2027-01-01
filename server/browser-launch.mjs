/**
 * Best-effort helper that opens a site URL in the user's installed Chrome.
 *
 * The local bridge calls this when no Chrome extension has connected yet, so
 * that launching Chrome (or opening a tab in an already-running Chrome) also
 * wakes the extension's service worker and lets it reconnect.
 *
 * Everything is platform-local and never downloads anything. Use the
 * WEB_AI_TOOLS_CHROME_PATH environment variable to point at a non-default
 * Chrome/Chromium executable.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const CHROME_PATH_ENV = "WEB_AI_TOOLS_CHROME_PATH";
export const CHROME_ARGS_ENV = "WEB_AI_TOOLS_CHROME_ARGS";
// A Chrome launched by the bridge may start behind other windows or while the
// desktop is locked. Muse (and possibly other SPAs) will not hydrate while the
// page is treated as occluded, so keep renderers and timers from being
// background-throttled for the browser we start.
export const DEFAULT_CHROME_ARGS = [
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

// Split a small command line (double quotes supported) into Chrome arguments.
export function parseChromeArgs(raw) {
  const out = [];
  let current = "";
  let quoted = false;
  for (const ch of String(raw || "")) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

export function chromeExecutableCandidates(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const list = [];
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    const dirs = [
      path.join("Google", "Chrome", "Application"),
      path.join("Google", "Chrome Beta", "Application"),
      path.join("Google", "Chrome SxS", "Application"),
    ];
    for (const root of roots) {
      for (const dir of dirs) {
        list.push(path.join(root, dir, "chrome.exe"));
      }
    }
  } else if (platform === "darwin") {
    list.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    list.push("/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta");
  } else {
    list.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
    );
  }
  return list;
}

export function resolveChromeExecutable(options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const override = env[CHROME_PATH_ENV];
  if (override && existsSync(override)) return override;
  for (const candidate of chromeExecutableCandidates(options)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function buildChromeLaunchCommand(url, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  if (platform === "darwin") {
    const override = env[CHROME_PATH_ENV];
    if (override && existsSync(override)) {
      return { command: override, args: [url] };
    }
    return { command: "open", args: ["-a", "Google Chrome", url] };
  }
  const executable = resolveChromeExecutable(options);
  if (executable) return { command: executable, args: [url] };
  if (platform === "win32") return null;
  return { command: "google-chrome", args: [url] };
}

function spawnDetached(command, args, spawnFn) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(command, args, { detached: true, stdio: "ignore", windowsHide: false });
    } catch (err) {
      resolve({ ok: false, error: String(err?.message || err) });
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.unref?.();
      } catch {
        // ignore
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: true }), 1500);
    try {
      child.once("error", (err) => finish({ ok: false, error: String(err?.message || err) }));
      child.once("spawn", () => finish({ ok: true }));
    } catch {
      // A mock child without events still resolves through the timer.
    }
  });
}

export async function launchChromeForUrl(url, options = {}) {
  const platform = options.platform || process.platform;
  const target = String(url || "https://www.google.com/");
  const spawnFn = options.spawn || spawn;
  const existsSync = options.existsSync || fs.existsSync;
  const candidates = [];
  if (platform === "darwin") {
    const override = (options.env || process.env)[CHROME_PATH_ENV];
    if (override && existsSync(override)) {
      candidates.push({ command: override, args: [target] });
    }
    candidates.push({ command: "open", args: ["-a", "Google Chrome", target] });
    candidates.push({ command: "open", args: ["-a", "Google Chrome Beta", target] });
  } else {
    const extraArgs = parseChromeArgs((options.env || process.env)[CHROME_ARGS_ENV]);
    const args = [...DEFAULT_CHROME_ARGS, ...extraArgs, target];
    const found = resolveChromeExecutable(options);
    if (found) candidates.push({ command: found, args });
    if (platform === "win32") {
      if (!found) {
        return {
          ok: false,
          error: "Chrome executable not found",
          hint:
            "请安装 Google Chrome，或把环境变量 WEB_AI_TOOLS_CHROME_PATH 设为 chrome.exe 的完整路径（该 Chrome 里需要已加载对应扩展）。",
        };
      }
    } else {
      for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
        if (!found || path.basename(found) !== name) {
          candidates.push({ command: name, args });
        }
      }
    }
  }
  let lastError = "";
  for (const candidate of candidates) {
    const res = await spawnDetached(candidate.command, candidate.args, spawnFn);
    if (res.ok) return { ok: true, command: candidate.command };
    lastError = res.error || lastError;
  }
  return {
    ok: false,
    error: lastError || "Failed to start Chrome",
    hint:
      "请手动打开 Chrome 并确认对应的扩展已启用；也可以在 Chrome 扩展弹窗里点 Reconnect 查看桥接状态。",
  };
}
