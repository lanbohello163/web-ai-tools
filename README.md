# Web AI Tools

<img src="pro.mira/assets/icon.webp" width="112" alt="Web AI Tools logo" />

一个 Mira 插件，把 **Meta Muse、Google Gemini、ChatGPT（含 Dot）** 三套网页 AI 作为工具提供给现有助手。助手继续使用自己的模型和工具，只在需要时调用网页版 AI。

## 安装插件

在 Mira 的「插件 → Mira 插件」里搜索 **Web AI Tools**（商店条目 `lanbohello163.web-ai-tools@mira`）；也可以从本仓库添加：

```
lanbohello163/web-ai-tools
```

插件包含三个 MCP 服务，安装时请同意「在电脑上运行程序 / host:run」的提示。每个助手会话按需启动对应服务，三个服务也可以先在 Mira 的插件/MCP 列表中分别打开或关闭：

| 平台 | MCP 服务名 | 工具 |
|---|---|---|
| Muse | `muse-web` | `muse_ask / muse_reply / muse_sessions / muse_status` |
| Gemini | `gemini-web` | `gemini_ask / gemini_reply / gemini_sessions / gemini_status` |
| ChatGPT（含 Dot） | `chatgpt-web` | `chatgpt_ask / chatgpt_reply / chatgpt_sessions / chatgpt_status` |

本机需要 `node` 在 PATH 中。安装后**新开一个助手会话**，工具才会加载到这个会话里。

## 安装 Chrome 扩展（按需）

三个 Chrome 扩展是独立的，只需要安装你会用到的平台。Mira 插件设置中有 **「使用说明与 Chrome 扩展」** 页面，里面有三个下载按钮和步骤；也可以直接从这里下载：

 - [Muse 扩展 ZIP](https://github.com/lanbohello163/web-ai-tools/releases/download/v0.2.10/muse-extension.zip)
 - [Gemini 扩展 ZIP](https://github.com/lanbohello163/web-ai-tools/releases/download/v0.2.10/gemini-extension.zip)
 - [ChatGPT 扩展 ZIP](https://github.com/lanbohello163/web-ai-tools/releases/download/v0.2.10/chatgpt-extension.zip)

安装步骤：

1. 下载并解压对应 ZIP，解压目录里应直接能看到 `manifest.json`。
2. 打开 Chrome 的 `chrome://extensions`，开启右上角「开发者模式」。
3. 点「加载已解压的扩展程序」，选择解压后的目录。
4. 确认 Chrome 已登录对应网站。之后调用工具时不用手动提前开标签页：Chrome 没打开会自动启动，缺标签页会自动新建或重开（见下文「自动打开浏览器与标签页」）。
5. 新开一个助手会话，调用对应的 `*_status` 检查是否已连接。

仓库内的 `chrome-extension/muse`、`chrome-extension/gemini`、`chrome-extension/chatgpt` 是三个扩展的源码目录，可以直接加载；Release 里的 ZIP 是同样的源码打包，用于给用户下载。

### 自动打开浏览器与标签页

- **Chrome 没打开**：调用任意网页 AI 工具时，本地桥接会尝试启动系统安装的 Google Chrome 并打开对应网站；需要 Chrome 已安装、对应扩展已加载并启用。可用环境变量 `WEB_AI_TOOLS_CHROME_PATH` 指定 `chrome.exe` 的完整路径，或用 `WEB_AI_TOOLS_CHROME_ARGS`（Windows / Linux，空格分隔，支持双引号）传入额外启动参数（例如另一个 Chrome 配置 `--user-data-dir=...`）。
- **没有对应标签页**：扩展会自动新建并复用标签页；关闭过的旧会话会按本机记录的链接自动重开（ChatGPT（含 Dot）、Gemini（含 Gem）以及带 `/chat/<id>` 这类地址的 Muse 会话，前提是这台电脑上使用过并留下记录；从没在本机打开过的特殊会话链接仍需手动打开一次）。Muse 的 `muse-home-…` 首页会话 id 与标签页绑定、地址不变，无法按 URL 精确重开，会在当前/新标签页里继续。
- **Chrome 已在运行但扩展没连接**：可能是扩展未加载或被禁用。请到 `chrome://extensions` 确认扩展已启用，并在扩展弹窗点 Reconnect / Test Connection；自动启动浏览器无法绕过扩展被禁用的情况。
- 浏览器需要至少登录对应网站一次；网页仍必须真实打开——扩展无法把网站嵌入弹窗，也无法脱离 Chrome 运行。
- 桥接自动拉起的 Chrome 会带上防止后台节流/遮挡冻结的参数（`--disable-backgrounding-occluded-windows` 等），这样锁屏或被其他窗口挡住时网页仍能正常渲染。

## 使用

直接在 Mira 里点名即可，例如：

- “用 Gemini 查一下……，给我结论和来源。”
- “用 ChatGPT 新开一个对话，帮我写……”
- “用 Muse 研究一下……，再让 Gemini 挑错。”
- “用当前这个 ChatGPT Dot 会话，问它……”

回复较慢时，`*_ask` 会返回 pending 和 `session_id`；不要重发，让助手用对应的 `*_reply` 继续取回。Dot 不要用 `new_chat: true`；请传上次结果或 `chatgpt_sessions` 给出的 Dot `session_id`，扩展会按记录的链接自动重开（从没在本机打开过的 Dot 需先手动打开一次 `chatgpt.com/dots/...`）。

## 生成图片与文件

Muse、Gemini、ChatGPT（含 Dot）生成图片或文件后，对应的 `*_ask` / `*_reply` 会把生成结果下载到 Chrome 下载目录的 `web-ai-tools/<agent>/<session>/` 下（Muse 为 `web-ai-tools/muse-web-tool/<session>/`，Gemini 为 `web-ai-tools/custom-gemini/<session>/`，ChatGPT 为 `web-ai-tools/custom-chatgpt/<session>/`），并返回本地绝对路径；图片还会作为 MCP 图片内容块直接返回给调用方。调用方应当把这些图片或文件原样转发给用户，无需再打开网页手工下载。

本版插件 0.2.10 配合 Muse 扩展 0.0.5、Gemini / ChatGPT 扩展 0.0.4：生成文件改存到 `web-ai-tools/...`，自动打开浏览器、自动新建/重开标签页也使用上述版本。请重新下载对应扩展 ZIP 覆盖解压目录，到 `chrome://extensions` 分别点对应扩展的刷新按钮，并新开一个助手会话让 MCP 服务加载新版本。

## 传文件

`*_ask` 支持 `files` 参数：本地文件的绝对路径数组。插件会读取文件并通过 Chrome 页面适配器上传到对应网页。

- 一次最多 5 个文件，单文件及总计不超过 8 MB。
- 支持图片、PDF、Word / Excel / PPT、文本、代码等常见格式；网页是否接受某种格式以各网站为准。
- 超过限制时，请在对应网页的输入框手动附加文件，再用文字追问。

## 目录结构

```
plugin.json
.mcp.json                    # muse-web / gemini-web / chatgpt-web 三个 MCP 服务
pro.mira/ui/install.html     # Mira 里的「安装 Chrome 扩展」页面
server/
  browser-launch.mjs         # 无浏览器连接时尝试启动 Chrome
  muse/                      # 端口 17899
  gemini/                    # 端口 17900
  chatgpt/                   # 端口 17901
chrome-extension/
  muse/                      # 可选扩展源码
  gemini/
  chatgpt/                   # 含 Dot
```

## 说明

- 这是网页 AI 工具插件，不是模型 provider；网页版 AI 不能反过来调用助手/DSH 的本地工具。
- 依赖 Chrome 登录态与网页界面；网站改版、登录失效、验证码、限流或后台标签页冻结都可能导致回复变慢或失败。
- 自动打开浏览器只会在本机启动已安装的 Chrome；不会下载浏览器、绕过登录或绕过扩展启用状态。
- 三个桥接只监听本机 `127.0.0.1`，端口分别是 17899、17900、17901。
