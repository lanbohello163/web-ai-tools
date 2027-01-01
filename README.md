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

- [Muse 扩展 ZIP](https://github.com/lanbohello163/web-ai-tools/releases/download/v0.2.9/muse-extension.zip)
- [Gemini 扩展 ZIP](https://github.com/lanbohello163/web-ai-tools/releases/download/v0.2.9/gemini-extension.zip)
- [ChatGPT 扩展 ZIP](https://github.com/lanbohello163/web-ai-tools/releases/download/v0.2.9/chatgpt-extension.zip)

安装步骤：

1. 下载并解压对应 ZIP，解压目录里应直接能看到 `manifest.json`。
2. 打开 Chrome 的 `chrome://extensions`，开启右上角「开发者模式」。
3. 点「加载已解压的扩展程序」，选择解压后的目录。
4. 打开或刷新对应的网站标签页，例如 `gemini.google.com`、`chatgpt.com` 或 `muse.ai`。
5. 新开一个助手会话，调用对应的 `*_status` 检查是否已连接。

仓库内的 `chrome-extension/muse`、`chrome-extension/gemini`、`chrome-extension/chatgpt` 是三个扩展的源码目录，可以直接加载；Release 里的 ZIP 是同样的源码打包，用于给用户下载。

## 使用

直接在 Mira 里点名即可，例如：

- “用 Gemini 查一下……，给我结论和来源。”
- “用 ChatGPT 新开一个对话，帮我写……”
- “用 Muse 研究一下……，再让 Gemini 挑错。”
- “用当前这个 ChatGPT Dot 会话，问它……”

回复较慢时，`*_ask` 会返回 pending 和 `session_id`；不要重发，让助手用对应的 `*_reply` 继续取回。Dot 需要先打开 `chatgpt.com/dots/...` 会话（或传 `chatgpt_sessions` 给出的 Dot `session_id`），不要用 `new_chat: true` 进 Dot。

## 生成图片与文件

Muse 生成图片或文件后，`muse_ask` / `muse_reply` 会把生成结果下载到 Chrome 下载目录的 `agent-hud/muse-web-tool/<session>/` 下，并返回本地绝对路径；图片还会作为 MCP 图片内容块直接返回给调用方。调用方应当把这些图片或文件原样转发给用户，无需再打开网页手工下载。

更新到带修复的 Muse 扩展（0.0.3）以及 Gemini / ChatGPT 扩展（0.0.2）后，请到 `chrome://extensions` 分别点对应扩展的刷新按钮，并新开一个助手会话让 MCP 服务加载新版本。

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
- 三个桥接只监听本机 `127.0.0.1`，端口分别是 17899、17900、17901。
