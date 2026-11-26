# 原生 Codex CLI（DeepSeek Harness）

独立路由 `codex-cli-native`。DSH 通过标准输入输出调用本机官方 `codex app-server`；鉴权、配置和模型请求均由本机 Codex CLI 自己发出（无论底层是 ChatGPT 订阅、官方 API Key，还是第三方 `sub2api` 等自定义 `model_provider`）。插件不读取登录文件或 App Cookie，不发送直连 HTTP 请求，也不改动旧订阅插件。

## 使用

1. 在 DSH 左侧栏 **插件** → **添加插件** 加载本 bundle 目录。已针对 DSH `0.2.2-rc.5`（`>=0.2.2-rc.5 <0.3.0-0`）接口开发；插件没有安装脚本。
2. 打开 **插件** → **原生 Codex CLI** 页面直接配置：
   - **Codex CLI 路径（`executable`）**：留空在 macOS 优先找 `ChatGPT.app` 内置 CLI，否则找 PATH 上的 `codex`；也可填官方 CLI 绝对路径。
   - **Codex 配置目录（`codexHome`）**：留空默认使用 `~/.codex`；如需指定目录，填展开后的绝对路径（不写 `~`）。保存后立即生效，无需重启。
3. 在对话中输入 `/codex-cli-status` 检查当前 `CODEX_HOME` 的 Provider、鉴权/额度状态并刷新模型目录。然后在模型选择器中选 **Codex CLI Native**。

## 边界

只支持文字聊天、CLI 模型目录（及 `config.toml` 配置的默认模型）和支持的推理档位、流式输出和取消。DSH 保存对话，按轮把文字上下文交给新的临时 Codex 线程。不支持附件、DSH 工具/审批、生图、语音、连接器或旧插件的额度仪表盘。插件关闭常见 Codex 原生工具入口并使用无工作区的只读线程；请仅使用信任的官方二进制及 Codex 配置。旧插件独立可选，各自请求路径互不干扰。

测试：在包目录执行 `node --test`（若本地未安装 `@deepseek-ai/*` peer 依赖，可用 DSH 内置运行时 `ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --test`）。测试不读取用户账号，不发送真实模型请求。
