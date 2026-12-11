# 原生 Codex CLI（DeepSeek Harness）

独立路由 `codex-cli-native`。DSH 通过标准输入输出调用本机官方 `codex app-server`，把对话、图片/附件与 DSH 工具调用交给本机 Codex CLI 处理；鉴权、配置与模型请求完全由 Codex CLI 自身完成（支持 ChatGPT 订阅、官方 API Key 及第三方 `sub2api` 等自定义 `model_provider`）。

## 支持的能力

- **对话与多模态**：文本流式输出、取消、图片与附件输入。
- **DSH 工具调用与反向 MCP 桥接**：默认启用本地回环 Streamable HTTP MCP 桥（`dsh_tools`，仿 `dsh-agy-link`），将整个工具循环留在 Codex 单次 turn 内完成并通过 `notifications/tools/list_changed` 动态同步 `dsh-ops` 激活的工具，不再因步间宿主注入消息或工具集变更销毁线程；关闭 `mcpBridge` 时仍保留 `dynamicTools` 兼容路径，并在 `canResume` 中通过 `turn/steer` 容忍工具结果后的宿主注入消息。`ops_discover_tools` 仍受宿主 step/toolSet 门控：被发现不等于当前 MCP 轮次立即可用，也不承诺对所有未来插件生效。桥发布的工具面**不覆盖**宿主下发的模型面（请求 `tools`）：`ops-ptc` 等 PTC 预置下模型面只含 `run_code` 传输工具（其余工具由程序体内经 `tools.<name>` 调用），而该名字被工具注册表保留、永远不会出现在注册表投影里，因此授权面含传输名时桥原样发布授权面；带 `step.toolSet` 门控的轮次，注册表投影一旦与授权面出现过交集，就只在交集内发布（授权工具全部撤销时发布空集，不回退到实时列表）；只有绑定后从未与授权面相交的 stale-bind 才保留实时列表。无门控轮次以实时注册表投影为准，保证 turn 内热加载/插件更新的工具仍能被按名解析。
- **`billion-context` 统计与无损压缩中继**：默认自动发现本机运行中的 `billion-context`（`~/.local/state/billion-context/proxy-origin`），通过本地回环中继将 Codex CLI 的 Responses API 流量经 `bili-proxy` 转发并注入 `x-bili-plugin: dsh` / `x-bili-plugin-conversation` / 模型与窗口头（同时关闭 provider WebSocket 以保证完整历史压缩兼容）；代理未运行时自动降级直连。
- **模型与控制项**：自动发现 CLI 模型目录与 `config.toml` 默认模型，支持推理档位（effort）与推理摘要、加速模式（`fast` / `priority`，含输入框闪电快捷按钮）、输出详略度、图片细节度、空闲超时，以及 `/codex-cli-status` 状态/额度检查与模型刷新。
- **跨轮线程复用**：同一 DSH 会话在同一 CLI 子进程内复用同一个 `thread/start` 的 ephemeral 线程（`ephemeral: true`），后续轮只发送新增消息而不重放整段历史；模型/速度档/详略度/推理摘要/系统提示/工具集（`dynamicTools` 模式）/历史前缀发生变化，或线程失效时，回退到新线程并重放完整历史。推理档位（effort）随 `turn/start` 逐轮覆盖，不因此重建线程。线程闲置超时或被淘汰（最多 8 个）后不再复用，需新开；插件不发送 `thread/delete`。

## 使用与配置

1. 在 DSH 左侧栏 **插件** → **添加插件** 加载本 bundle 目录（面向 DSH `>=0.2.2-rc.5 <0.3.0-0`，无安装脚本）。
2. 打开 **插件** → **原生 Codex CLI** 配置页（均支持保存后立即生效，无需重启）：
   - `executable`：Codex CLI 路径（留空在 macOS 优先用 `ChatGPT.app` 内置 CLI，否则找 PATH 中的 `codex`）。
   - `codexHome`：`CODEX_HOME` 绝对路径（留空用 `~/.codex`，不可写 `~`）。
   - `speedMode`：速度模式（`standard` / `fast`，选中模型后也可点输入框旁闪电按钮切换）。这是配置偏好，仅对之后新发起的 stream/新 turn 生效，不回溯活跃 turn；Fast 会为所有 Codex CLI 模型请求 `priority` serviceTier，后端实际是否采用取决于该服务端。
   - `outputVerbosity`：输出详略度（`default` / `low` / `medium` / `high`）。
   - `reasoningSummary`：推理摘要模式（`auto` / `concise` / `detailed` / `none`）。
   - `imageDetail`：图片细节度（`auto` / `low` / `high` / `original`）。
   - `idleTimeoutSec`：空闲超时秒数（`30`–`3600` 整数，默认 `600`）。
   - `toolUsageWaitMs`：工具调用步骤等待 Codex 用量回执的毫秒数（`300`–`1500` 整数，默认 `1500`，可下调回 `300`）。Codex 的用量通知可能晚于工具调用返回；等待越久越能把用量归属到正确的步骤，但最坏情况下工具调用会延迟该时长（默认 1.5 秒）。启用 `mcpBridge` 后整轮在 turn 内完成，不再逐拍等待。
   - `mcpBridge`：是否启用反向 Streamable HTTP MCP 桥接整轮托管（默认 `true`），同时屏蔽用户 `config.toml` 中其他第三方 MCP 服务以避免冲突与额外进程开销。
   - `billionContext`：是否自动经本机 `billion-context` 代理中继模型请求并注入 DSH 会话头（默认 `true`）。
   - `billionContextOrigin`：可选手动指定 `billion-context` 代理地址（如 `http://127.0.0.1:18787`），留空自动发现；仅接受本机回环 `http://` / `https://` 源（`127.0.0.1`、`localhost`、`[::1]`），以防鉴权头外泄。
3. 在对话中输入 `/codex-cli-status` 检查鉴权/Provider/额度并刷新模型列表，然后在模型选择器中选择 **Codex CLI Native**。

## 安全边界

- 启动参数禁用原生 shell/文件/web_search；仅当本地 bridge 启用且事件 server 精确为 `dsh_tools` 时接受 MCP，其余 native 动作通知会中止本轮。通知不能证明此前未发生执行。插件不改用户 `config.toml` 中的 `mcp_servers` 配置，并在启动时校验 `config/read` 返回的 `mcp_servers`（无本地 bridge 时同样禁用 `dsh_tools`），发现未屏蔽服务时自动重试禁用一次否则 fail-closed 拒绝启动；本插件提供的 DSH 工具仍由宿主权限与审批管理。
- 插件生成的模型目录补丁除了改用直连工具面（`tool_mode: direct`）外，还会清除每个模型上的 `multi_agent_version`：CLI 0.176+ 起 `multi_agent` 已是 deprecated 且仍默认开启，单靠 `features.multi_agent=false` 已移不掉 `spawn_agent` / `followup_task` / `wait_agent` / `list_agents` 等协作工具，模型可能中途派生子代理，随后 app-server 回传的 `subAgentActivity` 项会被适配器判为越界动作而中止整轮。清除后子代理工具与其派发指令一并消失，工具调用仍只走 `dsh_tools` 桥；若补丁无法写入（目录只读、CLI 不兼容等）则保持原工具面，此时仍以阻塞 `subAgentActivity` 的 fail-closed 行为为准。
- 插件不读取 App Cookie 或账号令牌；仅在启动时读取 `auth.json` 判断是否存在 API Key（只保留布尔值，不保存、不外传凭据）。模型请求由本机 `codex app-server` 发起；可选本机回环中继只转发到本机 `billion-context` 或用户在 `config.toml` 中原配置的上游。插件不干扰 `dsh-codex-subscription`。请仅使用信任的官方 Codex CLI 二进制及配置。
- 图片输入会内联进模型请求：本地附件由 DSH 缩放后转成 base64 data URL；DSH 侧若传入 `https://` 远程图片 URL，该 URL 会原样转发给 Codex 后端（可能包含带签名的私有链接）。敏感图片请以本地附件方式发送。
- 单轮内联图片总量上限 16.1 MB（按字节计，约等于 12 MB 原始图片字节；单条 `https://` URL 上限 8 MiB 字符、其字节数同样计入该预算），超出时本轮以 `CODEX_REQUEST_REJECTED` 中止，不会触发传输层上限。
- Codex 子进程只继承白名单环境变量（`HOME`、`PATH`、`LANG`、`TMPDIR` 等），其余（含 `HTTPS_PROXY`/`HTTP_PROXY`、`OPENAI_*`、各类 API key 覆盖变量）一律清除，避免泄漏与注入；因此依赖代理或环境变量注入才能连通 OpenAI 的环境不适用，请改用系统级代理。

## 与 `dsh-codex-subscription` 对比

| 能力 | `dsh-codex-cli-native` | `dsh-codex-subscription` |
| --- | --- | --- |
| 请求链路 | 调用本机官方 `codex app-server`；可选本机回环中继仅转发至本机 `billion-context` 或用户原配置的上游 | 直连 ChatGPT / Codex 后端 |
| 鉴权与 Provider | ChatGPT 订阅、官方 API Key、`sub2api` / 自定义 Provider | ChatGPT 订阅（含多账号 OAuth 凭证库） |
| 聊天 / 图片附件 / DSH 工具（含子代理与插件工具） | 支持（工具步骤间复用线程） | 支持 |
| Fast 加速 / 推理档位与摘要 / 详略度 / 图片细节 | 支持（含闪电快捷按钮） | 支持 |
| 独立 ChatGPT 生态功能（画板、WebRTC 语音、手机远程、多账号凭证库、Connectors 等） | 不在范围内 | 支持 |

## 运行时错误码

DSH 界面里的失败提示会带上稳定的 `code`，便于区分「Codex 越界动作」与「传输/服务端故障」：

| code | 含义 | 是否可重试 |
| --- | --- | --- |
| `CODEX_NATIVE_ACTION` | Codex 试图执行文本聊天之外的越界动作（diff、hook、审批、sandbox、Codex 子代理活动 `subAgentActivity` 等），本轮已中止 | 否，需重启对话 |
| `CODEX_PROTOCOL_MISMATCH` | app-server 返回了插件未识别的数据结构，或 config/read、thread 等返回值与请求不符（通常是 CLI 版本不兼容） | 否，检查 CLI 版本 |
| `CODEX_MODEL_REROUTED` | Codex 服务端中途改派了模型 | 否 |
| `SERVER` | Codex 服务端过载或内部错误 | 否 |
| `TRANSPORT` | 与 app-server 的连接中断或本地传输异常（含请求/通知上限） | 是 |
| `STREAM_CLOSED` | Codex 进程在完成前退出 | 否 |
| `EMPTY_RESPONSE` | 本轮结束但没有产生回答文本 | 否 |
| `CODEX_TURN_FAILED` | Codex 返回未识别的回合失败原因 | 否 |
| `CODEX_MODEL_NOT_FOUND` | 选择的模型或推理档位在本机 Codex CLI 上不可用 | 否，刷新模型列表后重选 |
| `CODEX_TURN_INTERRUPTED` | 本轮被取消或中断 | 否 |
| `CODEX_IDLE_TIMEOUT` | 本轮超过空闲超时（默认 600 秒）未产生进展，已中止 | 否，可重新发送 |
| `CODEX_STREAM_LIMIT` | 单轮事件缓冲或回答文本超出插件上限 | 否 |
| `CODEX_THREAD_CLOSED` | Codex 线程在本轮完成前被关闭 | 否 |
| `CODEX_THREAD_ROLLBACK` | Codex 线程回滚失败，需新开一轮 | 否 |
| `CODEX_UNAVAILABLE` | Codex 服务暂时不可用（过载、容量或 flex 档不可用） | 是，稍后重试 |
| `CODEX_HOOK_DENIED` | Codex inference hook 拒绝了本轮 | 否 |
| `CODEX_POLICY_VIOLATION` | Codex 策略（网络安全/生物/对齐）拒绝了本轮 | 否 |
| `CODEX_TURN_NOT_STEERABLE` | 当前轮次已不可再注入输入，需新开一轮 | 否 |
| `CODEX_CLI_NOT_FOUND` | 本机找不到 Codex CLI 可执行文件 | 否，检查 executable 设置 |
| `CODEX_CONFIG_INVALID` | codexHome 等插件配置非法或目录不存在 | 否，修正配置后重试 |
| `TIMEOUT` | Codex 在约定时间内没有响应 | 是 |
| `CODEX_REQUEST_REJECTED` | 请求参数/附件不可用（DSH 侧输入不合法或附件读取失败）或 Codex 服务端拒绝 | 否，按消息修正后重试 |
| `RATE_LIMIT` / `AUTH` / `CONTEXT_WINDOW_EXCEEDED` | 额度、鉴权、上下文窗口问题 | 否 |

## 测试

在包目录执行 `node --test`，或使用 DSH 内置运行时：

```bash
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --test
```

测试不读取用户账号，不发送真实模型请求。
