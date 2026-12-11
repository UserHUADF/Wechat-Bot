# Wechat-Bot · 微信陪聊

让你的微信小助手陪你聊天吧。Wechat-Bot 在电脑上运行，通过微信 ClawBot 和你私聊。手机微信是聊天入口，电脑面板用来查看回复、编辑角色和管理记忆。支持 Mac 独立窗口和 Windows 本机网页。

## 能做什么

- **微信私聊自动回复**。扫码绑定 ClawBot 后，给它发送文字。面板会显示原消息、生成的回复、发送状态、耗时、当时使用的角色和失败原因。
- **一键暂停**。暂停期间继续收消息并记录，恢复后只回复新收到的消息。
- **编辑角色和试聊**。设置角色身份与语气，用草稿先试聊，再决定是否保存。试聊的回复只显示在面板里。
- **手动管理记忆**。从消息中标记要记住的事，或直接新增一条。可以编辑、停用或删除记忆。发送「新对话」可以重开近期上下文。
- **选择服务商和模型**。支持 OpenAI，以及兼容 OpenAI Responses 或 Chat Completions 的服务商。填入 API 地址和密钥后，可以查询模型、从结果中选择，也可以手动输入模型 ID。

当前支持已绑定用户和 ClawBot 之间的文字私聊。运行陪聊的电脑需要保持唤醒并联网，关机或退出应用后会停止收发。同一微信绑定请在 Mac 和 Windows 之间轮流使用，两台电脑各自保存数据。

## 开始使用

在 Mac 或 Windows 安装 Node.js 24，然后在项目目录运行以下命令。

```sh
npm ci
npm start
```

默认面板地址是 `http://127.0.0.1:43721`。想先体验界面，可以运行 `npm run preview`。演示模式使用独立的临时数据、模拟消息和模拟回复。

1. 打开「接入设置」，在微信 ClawBot 区域点「绑定微信」，用手机扫码。若手机显示配对码，在面板输入。
2. 填写服务商和密钥。使用 OpenAI 时，默认地址为 `https://api.openai.com/v1`、接口类型为 Responses、模型为 `gpt-6.2-sol`。使用其他服务时，按服务商文档填写 API 基础地址和接口类型。 [创建 OpenAI API 密钥](https://platform.openai.com/api-keys)
3. 点「查询模型」，选择服务商返回的模型 ID，再点「保存服务商」。列表取决于服务商和密钥权限，能否生成文本可在「角色」页试聊验证。服务商没有提供模型列表时，可以直接填写模型 ID。 [OpenAI 模型列表接口](https://developers.openai.com/api/reference/resources/models/methods/list)
4. 在手机微信的 ClawBot 私聊中发一句「你好」，回到电脑面板查看处理结果。

### 打包版本

| 平台 | 如何打开 | 如何停止 |
| --- | --- | --- |
| Mac（Apple 芯片） | 解压 `微信陪聊-macOS-arm64.zip`，把 `微信陪聊.app` 放到「应用程序」后打开。点红色按钮可关闭窗口，在 Dock 点图标可重新打开。 | 按 `⌘Q` |
| Windows x64 | 解压 `微信陪聊-Windows-x64.zip`，双击 `Start-Wechat-Companion.cmd`。默认浏览器会打开面板，关闭网页后后台继续运行。 | 在「接入设置」点击「停止运行」 |

源码仓库提供打包脚本。在装有 Node.js 24 和 Xcode 命令行工具的 Mac 上，分别运行 `./packaging/build.sh mac` 和 `./packaging/build.sh win`，产物在 `发布/`。启动包已包含 Node.js 运行时。

## 架构

Mac 用 Swift、AppKit 和 WKWebView 承载面板。Windows 启动同一个 Node.js 后端，并用浏览器打开同一套 HTML、CSS 和 JavaScript。两个平台的面板都通过本机 HTTP API 读写状态。

```mermaid
flowchart LR
    W["手机微信 · ClawBot"] <-->|"接收和发送文字"| I["微信 iLink"]
    I <-->|"长轮询与发送"| S["本机陪聊后台 · Node.js"]
    A["Mac 窗口 / Windows 浏览器"] <-->|"本机 HTTP API"| S
    S <-->|"聊天、状态、角色、记忆"| D[("本机 SQLite")]
    S <-->|"查询模型与生成回复"| M["模型服务商 API"]
```

| 模块 | 职责 |
| --- | --- |
| `web/` | 对话时间线、角色试聊、记忆和接入设置 |
| `server.mjs` | 监听本机回环地址，提供面板页面和管理 API |
| `wechat.mjs` | 微信扫码绑定、长轮询接收和原会话发送 |
| `companion-service.mjs` | 过滤并记录私聊消息，管理回复队列与暂停，组装聊天上下文 |
| `model.mjs` | 查询模型列表，调用 Responses 或 Chat Completions |
| `history-store.mjs` | 在 SQLite 保存消息、回复状态、微信游标、角色和手动记忆 |
| `packaging/` | Mac 原生窗口、Windows 启动脚本和两端打包脚本 |

后台收到消息后，将消息和微信游标一起写入 SQLite，并按消息标识去重。开启自动回复时，后台用当前角色、近期对话和已启用的记忆请求模型，再把生成结果发回原会话。「微信接口已接收」表示微信接口确认收到发送请求。发送结果无法确认时，后台会标记「发送结果未知」，避免自动重发。

[微信 iLink 协议文档](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md)

## 数据和密钥

- Mac 数据目录为 `~/Library/Application Support/微信陪聊/`。Windows 数据目录为 `%LOCALAPPDATA%\微信陪聊\`。
- 聊天历史、角色和手动记忆保存在本机 SQLite。微信绑定与服务商密钥保存在本机数据目录。首次保存服务商之前，默认 OpenAI 配置可使用 `OPENAI_API_KEY` 环境变量或旧版保存的密钥。
- 生成回复时，当前消息、用于回复的近期对话和启用的记忆会发送给所选模型服务商。Responses 请求设置 `store: false`。查询模型时，服务商密钥用于模型列表请求的身份验证。
- 在面板清空本机聊天记录后，手机微信中的记录仍可查看。

## 验证和开发

运行 `npm test` 可验证私聊过滤、暂停与重启、消息去重、模型查询和服务商配置等行为。测试使用模拟数据和接口。
