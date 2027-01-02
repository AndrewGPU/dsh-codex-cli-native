# 原生 Codex CLI（DeepSeek Harness）

独立路由 `codex-cli-native`。DSH 通过标准输入输出调用本机官方 `codex app-server`（非 `codex exec`），把对话、图片/附件与 DSH 工具调用交给本机 Codex CLI 处理；鉴权、配置与模型请求由 Codex CLI 自身完成（支持 ChatGPT 订阅、官方 API Key 及第三方 `sub2api` 等自定义 `model_provider`）。每次启动时，插件使用 `Codex Desktop` 客户端标识并设置 `CODEX_INTERNAL_ORIGINATOR_OVERRIDE`；若所选为官方桌面包内置 CLI（默认 wrapper 或同包直接二进制），握手版本从外层 `/Applications/ChatGPT.app/Contents/Info.plist` 的 `CFBundleShortVersionString` 动态读取并仅在标识为 `com.openai.codex` 且版本合法时采用，否则仍由所选 CLI 的 `--version` 结果动态读取，由 CLI 生成 `User-Agent` 和来源字段。

当前路由通过宿主装配钩子仅中性化段名及完整原文匹配的默认品牌句（`You are an AI agent powered by DeepSeek Harness.` → `You are an AI agent.`）；不改用户正文、其他宿主指令、工具定义或结果，也不改已有历史，这些内容仍可能包含 DSH。

## 公开发布信息

- **维护者**：andrew <freegpu1@gmail.com>；包名 `dsh-codex-cli-native`，当前版本 `0.3.7`；`v0.2.6` 保留为首个正式 GitHub Release。
- **分发方式**：npm registry + GitHub 源码 / Release 归档 + awesome-dsh-plugin 社区收录。公开包名为 `dsh-codex-cli-native`，npm 是否已可用以 registry 的实际版本为准；npm / GitHub 发布不会自动通过社区审核。
- **许可证**：本插件自有代码采用 [MIT](LICENSE)，允许使用、修改及分发，须保留版权和许可声明。参考来源、宿主依赖与外部程序的边界见 [第三方声明](THIRD_PARTY_NOTICES.md) 和 [依赖许可审计](docs/licensing.md)；根许可证不重新授权 DSH、React、Codex、ChatGPT.app 或其他外部软件，也不授予账号、服务或商标使用权。
- **仓库信息**：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)、[Issues](https://github.com/AndrewGPU/dsh-codex-cli-native/issues)；正式版本、固定源码及归档摘要见 [GitHub Releases](https://github.com/AndrewGPU/dsh-codex-cli-native/releases)。
- **作者发布材料**：[发布与收录指南](docs/releasing.md)、[社区投稿 YAML 模板](docs/market-entry.yml.example)、[0.3.7 发布说明](docs/release-notes-0.3.7.md)、[0.3.6 发布说明](docs/release-notes-0.3.6.md)、[0.3.5 发布说明](docs/release-notes-0.3.5.md)、[0.3.4 发布说明](docs/release-notes-0.3.4.md)、[0.3.3 发布说明](docs/release-notes-0.3.3.md)、[0.3.2 发布说明](docs/release-notes-0.3.2.md)、[0.3.1 发布说明](docs/release-notes-0.3.1.md)、[0.3.0 发布说明](docs/release-notes-0.3.0.md)、[0.2.54 发布说明](docs/release-notes-0.2.54.md)、[0.2.53 发布说明](docs/release-notes-0.2.53.md)、[0.2.52 发布说明](docs/release-notes-0.2.52.md)、[0.2.51 发布说明](docs/release-notes-0.2.51.md)、[0.2.50 发布说明](docs/release-notes-0.2.50.md)、[0.2.49 发布说明](docs/release-notes-0.2.49.md)、[0.2.48 发布说明](docs/release-notes-0.2.48.md)、[0.2.47 发布说明](docs/release-notes-0.2.47.md)、[0.2.46 发布说明](docs/release-notes-0.2.46.md)、[0.2.45 发布说明](docs/release-notes-0.2.45.md)、[0.2.44 发布说明](docs/release-notes-0.2.44.md)、[0.2.43 发布说明](docs/release-notes-0.2.43.md)、[0.2.42 发布说明](docs/release-notes-0.2.42.md)、[0.2.41 发布说明](docs/release-notes-0.2.41.md)、[0.2.40 发布说明](docs/release-notes-0.2.40.md)、[0.2.39 发布说明](docs/release-notes-0.2.39.md)、[0.2.38 发布说明](docs/release-notes-0.2.38.md)、[0.2.37 发布说明](docs/release-notes-0.2.37.md)、[0.2.36 发布说明](docs/release-notes-0.2.36.md)、[0.2.35 发布说明](docs/release-notes-0.2.35.md)、[0.2.34 发布说明](docs/release-notes-0.2.34.md)、[0.2.33 发布说明](docs/release-notes-0.2.33.md)、[0.2.32 发布说明](docs/release-notes-0.2.32.md)、[0.2.31 发布说明](docs/release-notes-0.2.31.md)、[0.2.30 发布说明](docs/release-notes-0.2.30.md)、[0.2.29 发布说明](docs/release-notes-0.2.29.md)、[0.2.28 发布说明](docs/release-notes-0.2.28.md)、[0.2.27 发布说明](docs/release-notes-0.2.27.md)、[0.2.26 发布说明](docs/release-notes-0.2.26.md)、[0.2.25 发布说明](docs/release-notes-0.2.25.md)、[0.2.24 发布说明](docs/release-notes-0.2.24.md)、[0.2.23 发布说明](docs/release-notes-0.2.23.md)、[0.2.22 发布说明](docs/release-notes-0.2.22.md)、[0.2.21 发布说明](docs/release-notes-0.2.21.md)、[0.2.20 发布说明](docs/release-notes-0.2.20.md)、[0.2.19 发布说明](docs/release-notes-0.2.19.md)、[0.2.18 发布说明](docs/release-notes-0.2.18.md)、[0.2.17 发布说明](docs/release-notes-0.2.17.md)、[0.2.16 发布说明](docs/release-notes-0.2.16.md)、[0.2.15 发布说明](docs/release-notes-0.2.15.md)、[0.2.14 发布说明](docs/release-notes-0.2.14.md)、[0.2.13 发布说明](docs/release-notes-0.2.13.md)、[0.2.12 发布说明](docs/release-notes-0.2.12.md)、[0.2.11 发布说明](docs/release-notes-0.2.11.md)、[0.2.9 发布说明](docs/release-notes-0.2.9.md)、[0.2.8 发布说明](docs/release-notes-0.2.8.md)、[0.2.7 发布说明](docs/release-notes-0.2.7.md)、[0.2.6 首发说明](docs/release-notes-0.2.6.md)。插件自有代码为 MIT；第三方声明随归档保留。Release 与社区收录相互独立，审核和市场同步状态须另行核对。

## 可选集成出处

本插件启用可选上下文压缩中继时使用 [billion-context](https://github.com/ranxianglei/billion-context)；相关压缩内核的出处为 [acp-kernel](https://github.com/ranxianglei/acp-kernel)。两者均为独立的外部软件，不随本插件分发。已核对 `billion-context` `0.1.219` 的实际许可为 **MIT 正文 + 产品可见出处附加条款**，不是纯标准 MIT；本处显著致谢并链接来源，完整条款见 [第三方声明](THIRD_PARTY_NOTICES.md)。

## 支持的能力

- **对话与多模态**：文本流式输出、取消、图片与附件输入。
- **DSH 工具调用与反向 MCP 桥接**：默认启用本地回环 Streamable HTTP MCP 桥（`host_tools`，仿 `dsh-agy-link`），将整个工具循环留在 Codex 单次 turn 内完成并通过 `notifications/tools/list_changed` 动态同步 `dsh-ops` 激活的工具，不再因步间宿主注入消息或工具集变更销毁线程；关闭 `mcpBridge` 时仍保留 `dynamicTools` 兼容路径，并在 `canResume` 中通过 `turn/steer` 容忍工具结果后的宿主注入消息。`ops_discover_tools` 仍受宿主 step/toolSet 门控：被发现不等于当前 MCP 轮次立即可用，也不承诺对所有未来插件生效。已列入下表的 DSH 0.4 预发布版本的 MCP 只发布已请求授权、本步已声明且仍为原定义的工具；本步新加或替换的待下一步。PTC 不展开底层工具。旧版仍走原有 `schemas` / `toolSet` 路径。
- **`billion-context` 统计与无损压缩中继**：默认自动发现本机运行中的 `billion-context`（`~/.local/state/billion-context/proxy-origin`），通过本地回环中继将 Codex CLI 的 Responses API 流量经 `bili-proxy` 转发，并附带中继会话、压缩、模型和窗口参数（同时关闭 provider WebSocket 以保证完整历史压缩兼容；`transport=websocket` 时不经过本中继）；代理未运行时自动降级直连。中继来源标记同步为 `Codex Desktop`（`x-bili-plugin`），`billion-context` 0.1.219 部分依赖原宿主名的压缩后状态恢复、辅助请求识别和输出预算处理可能不同。
- **模型与控制项**：自动发现 CLI 模型目录与 `config.toml` 默认模型，支持推理档位（effort）与推理摘要、加速模式（`fast` / `priority`，含输入框闪电快捷按钮）、输出详略度、图片细节度、空闲超时，以及 `/codex-cli-status` 状态/额度检查与模型刷新。
- **跨轮线程复用**：同一 DSH 会话在同一 CLI 子进程内复用同一个 `thread/start` 的 ephemeral 线程（`ephemeral: true`），后续轮只发送新增消息而不重放整段历史；模型/速度档/详略度/系统提示/工具集（`dynamicTools` 模式）/历史前缀发生变化，或发前已确认线程不可用时，回退到新线程并按已有预算重放：直连重建且整段可容纳时保留完整工具文本，超预算历史仍可能摘要或截短，历史图片按引用回看；当前轮不为节省 token 主动裁掉，实际传输上限仍生效。尝试投递后回执不明则只报错、不自动重发。推理档位（effort）随 `turn/start` 逐轮覆盖，不因此重建线程；推理摘要在已结束上一轮、下轮明确指定非 auto 时允许增量复用，显式改回 auto 及工具续步中更改仍按旧规则重建。线程闲置超时或被淘汰（最多 8 个）后不再复用，需新开；插件不发送 `thread/delete`。观察到 Codex 原生 `contextCompaction` 或 `thread/compacted` 后不再复用该线程。启动参数把 `model_auto_compact_token_limit` 抬到 9007199254740991，避免原生自动压缩。上游 provider、地址、MCP 服务或工具超时变化后也不再复用该线程。`purpose === 'compaction'` 的摘要请求不附带工具。带 `options.purpose` 的辅助调用（如 DSH 0.3 的 session-title / compaction）不读取或改写主会话 parked 线程，仍可复用 warm pool，并且不会把辅助请求绑定到主会话的 billion-context 会话头。

## 安装前置

- **先准备 DSH 和 Codex CLI**：本插件是适配器，不附带 Codex 可执行文件，也不会替你下载 CLI、登录 ChatGPT 或配置 API Key。请先通过可信官方渠道安装 Codex CLI，并在其自身环境中完成鉴权或自定义 Provider 配置，确认 `codex app-server` 可启动。此前已对 macOS `ChatGPT.app` 内 `codex-cli 0.177.4` 完成隔离初始化 / 无登录验收（临时 `CODEX_HOME`、文件凭据存储），未读取现有账号、未发模型请求；这不等于实际账户聊天或所有模型均已实测，也不承诺 Windows 支持。

### DSH 支持版本

`@deepseek-ai/dsh-llm` peer 与 `engines.dsh` 同范围；以下范围以 `package.json` 为准。

| DSH 版本 | 声明与验证边界 |
| --- | --- |
| `0.4.1-alpha.2` | 精确声明；配套 `@deepseek-ai/schemastery` `3.21.1-alpha.3`。真实 Cordis + LlmRuntime 隔离注册、卸载及重载冒烟通过；未启动 CLI。 |
| `0.4.1-alpha.1` | 精确声明；配套 `@deepseek-ai/schemastery` `3.21.1-alpha.1`。真实 Cordis + LlmRuntime 隔离注册、卸载及重载冒烟通过；未启动 CLI。 |
| `0.4.0-rc.2` | 精确声明；配套 `@deepseek-ai/schemastery` `3.21.0`。真实 Cordis + LlmRuntime 隔离注册、卸载及重载冒烟通过；未启动 CLI。 |
| `0.4.0-rc.1` | 精确声明；配套 `@deepseek-ai/schemastery` `3.21.0`。真实 Cordis + LlmRuntime 本地离线注册与卸载冒烟已通过（非桌面或实账聊天）。 |
| `0.4.0-alpha.3` | 精确声明；配套 `@deepseek-ai/schemastery` `3.20.2-alpha.4`。真实 Cordis + LlmRuntime 本地离线注册与卸载冒烟已通过（非桌面或实账聊天）。 |
| `0.4.0-alpha.2` | 精确声明；配套 `@deepseek-ai/schemastery` `3.20.2-alpha.4`。历史验证真实安装版 LLM/Cordis/工具服务、合成搜索数据与官方 CLI `0.180.0-alpha.5.1` 空账户握手；新版直接利用卸载清理与按实际预览的截图坐标提示。仅 macOS 验证，不扩大 Linux/Windows 边界，不承诺登录聊天或未来版本。 |
| `0.4.0-alpha.1` | 精确声明；配套 `@deepseek-ai/schemastery` `3.20.2-alpha.3`。不扩成 `0.4.x`；工具授权过滤适用于 `.1` / `.2` / `.3` / `rc.1`。 |
| `0.3.x` | 声明范围 `>=0.3.0-rc.1 <0.4.0-0`。历史基线 `0.3.0-rc.2`（macOS arm64，真宿主 peers，接口与全套回归；schemastery `3.20.0`）。 |
| `0.2.x` | 声明范围 `>=0.2.2-rc.5 <0.3.0-0` 或 `>=0.2.3-alpha.4 <0.2.3`。历史基线 `0.2.3-alpha.4`（macOS arm64；旧代际走缺失能力回退）。 |

`@deepseek-ai/schemastery` 范围为 `~3.19.0 || ~3.20.0-alpha.3 || 3.20.2-alpha.3 || 3.20.2-alpha.4 || 3.21.0 || 3.21.1-alpha.1 || 3.21.1-alpha.3`。**声明范围不等于每个版本均已实测**；仅验证旧版依赖不代表整版验收。升级时先比对宿主源码差异，再校验实际安装包并做兼容回归；旧版只有确有实际冲突，才与清单一起收窄。

- **依赖边界**：插件没有 npm runtime `dependencies`，官方 host peers 由 DSH 提供；安装器将这两项 peer 标为 optional，避免 npm 在空目录自动复制宿主，但不表示运行时可缺少 DSH / peer API。`billion-context` 是可选增强，不是安装前置，未运行时自动直连。

## 安装入口（终端用户）

### npm 安装

npm registry 出现该版本后，可用公开包名安装（不是 GitHub 仓库地址）：

```bash
npm install dsh-codex-cli-native@0.3.7
```

包页面：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)。也可用 `npm view dsh-codex-cli-native version` 查询 registry 当前版本。包中只有插件代码、声明和资源，不安装 CLI、宿主或用户配置。

注意：在任意项目目录运行 `npm install` 只下载包，不会自动向正在运行的 DSH 登记插件。推荐通过下述市场入口安装；若自行用 npm 下载，请在 DSH **插件 → 添加插件** 加载对应的 `node_modules/dsh-codex-cli-native` bundle 目录，并按宿主提示重载。不要使用全局安装，也不要混用 npm 去改写 DSH 由 pnpm 管理的日常 profile / 锁文件。

### 市场一键安装（收录、npm 映射并同步后）

若你的 DSH 已启用 **dshmarket / dsh-m**，在其社区目录搜索 `dsh-codex-cli-native`，核对仓库、版本及兼容性后点击安装，并按宿主提示重新加载或重启。**dsh-m 市场已有该社区条目**；市场同步可能晚于 npm 发布，以客户端实际显示的条目与版本为准；搜索不到不代表本版不可通过 npm 安装，也不要安装名字相近但来源不同的条目。

两个市场共用社区收录，但安装器不同：dshmarket 在有效 npm 映射存在时优先用 npm，否则可使用 Release tarball；dsh-m 的 npm 安装路径依赖社区生成目录中的 npm 包名与版本映射，单纯合并 GitHub-only 条目不够。本仓库 GitHub 使用 64 位 SHA-256，而旧版 dsh-m 的 GitHub 安装路径只接受 40 位 SHA；应选择已关联的 **npm 版本**，不能截断提交号或强行改用 GitHub 安装。npm 关联、目录发布和客户端缓存刷新均须另行验证；作者须按 [npm 关联与同步流程](docs/releasing.md#npm-关联及目录发布必须另行验收) 完成探测、目录新版本发布和实际 npm 字段核对，不能只改社区源 YAML。

「一键安装」只负责安装 DSH 插件，不包含安装 Codex CLI、账号登录或模型额度。市场可能使用缓存，社区 PR 合并也不等于立即出现在所有客户端。DSH 原生 **插件 → 发现 → 索引源** 与社区市场是不同入口；有 npm 分发也不代表未经收录和生成便自动出现在 Discover。

### 自定义原生索引（备用）

DSH 原生 **插件 → 发现 → 索引源** 与社区市场是不同入口。本仓库在 `main` 分支根目录维护一份 npm 型的 `index.json`，可添加以下任一地址：

- https://raw.githubusercontent.com/AndrewGPU/dsh-codex-cli-native/main/index.json
- https://cdn.jsdelivr.net/gh/AndrewGPU/dsh-codex-cli-native@main/index.json

此前订阅旧索引地址的客户端需切换到上述任一地址，再重新搜索并核对插件与版本。后续发版只更新 `main` 根目录的这一份 `index.json`，不再维护其他副本；该索引独立于 npm 包，不加入 npm 白名单。jsDelivr 镜像可能有缓存延迟，实际可用版本以客户端显示为准。

### 本地目录安装（未收录时）

在 DSH 左侧栏 **插件 → 添加插件** 加载本 bundle 目录；从可信 GitHub 源码取得目录时，本项目的 JavaScript 源码可直接运行，无需构建、无需安装脚本。请使用作者给出的已核验提交，不要把自己的 Codex 账户目录放入插件目录。

作者如何发布 GitHub 源码 / `.tgz`、申请社区收录及提供自定义索引，见 [发布与收录指南](docs/releasing.md)。这些是作者步骤，不是终端用户的一键安装前置。

## 使用与配置

1. 安装完成后，打开 **插件** → **原生 Codex CLI** 配置页（保存后无需重启，插话偏好在每次请求准备时读取）：
   - `executable`：Codex CLI 路径（留空在 macOS 先尝试 `ChatGPT.app` 内置 CLI，再找 PATH 中的 `codex`；两者都不可用时才检查两处固定 Homebrew 目录 `/opt/homebrew/bin/codex` 与 `/usr/local/bin/codex`；显式路径不回退）。
   - `codexHome`：`CODEX_HOME` 绝对路径（留空用 `~/.codex`，不可写 `~`）。
   - `speedMode`：速度模式（`standard` / `fast`，默认 `fast`）。选中模型后可点输入框旁的闪电按钮切换；会话运行时等到空闲再保存，等待期间再点可撤销。这是配置偏好，仅对之后新发起的 stream/新 turn 生效，不回溯活跃 turn；Fast 会为所有 Codex CLI 模型请求 `priority` serviceTier，后端实际是否采用取决于该服务端。
   - `outputVerbosity`：输出详略度（`default` / `low` / `medium` / `high`）。
   - `reasoningSummary`：推理摘要模式（`auto` / `concise` / `detailed` / `none`）。
   - `imageDetail`：图片细节度（`auto` / `low` / `high` / `original`）。
   - `transport`：传输协议（`auto` / `sse` / `websocket`，默认 `auto`）。`auto` 走 CLI 和既有中继；显式 `websocket` 直连、失败不回退 SSE，不经过 `billion-context` 及需 HTTP 请求体改写的自定义 Fast 中继，仍请求原生 `priority` 并保留反向 MCP。
   - `followUpMode`：后续消息处理默认偏好（`queue` / `steer`，默认 `queue`）。运行中 Enter/发送键按 DSH「繁忙时的发送行为」，有草稿时 Cmd/Ctrl+Enter 用相反方式，已排队消息点输入框上方队列的「插话发送」；DSH 的逐条选择优先，此设置只作默认值。`steer` 在本步首个推理、正文或工具输出前尝试，不打断正在执行的工具；之后等下一步，MCP 桥接时可能等到本轮结束。队列条目消失不等于已确认送达；回执缺失/不匹配、传输中断或已确认插话后本地队列/历史写入失败时，本轮以 `CODEX_STEER_UNCONFIRMED` 停止且不自动重发。请先核对队列和待处理输入，处理方法见下方错误表。
   - `idleTimeoutSec`：空闲超时秒数（`30`–`3600` 整数，默认 `600`）。
   - `toolUsageWaitMs`：关闭 `mcpBridge` 时，工具调用步骤等待 Codex 用量回执的最长毫秒数（`300`–`1500` 整数，默认 `1500`，可下调回 `300`）。回执可能晚于工具结果到达，延长等待不保证提前收到，但可提高归属到本步的机会；最坏情况下工具调用会延迟该时长（默认 1.5 秒）。启用 `mcpBridge` 后整轮在 turn 内完成，不逐拍等待。
   - `mcpBridge`：是否启用反向 Streamable HTTP MCP 桥接整轮托管（默认 `true`），同时屏蔽用户 `config.toml` 中其他第三方 MCP 服务以避免冲突与额外进程开销。DSH 与 Token Monitor 主面板读取已结算用量；ephemeral 不另写 Codex 桌面日志。开启时可能整轮才结算（含工具等待）；关闭时按 DSH 步骤结算，迟到的回执可能并入下一步，tok/s 可能偏高。
   - `billionContext`：是否自动经本机 `billion-context` 代理中继模型请求，并附带中继会话、压缩、模型和窗口参数（默认 `true`）。开启且请求实际经此中继时，本机代理可见请求正文、随请求携带的认证信息和会话归属；请仅使用可信代理，不需要中继时可关闭此项。
   - `billionContextOrigin`：可选手动指定 `billion-context` 代理地址（如 `http://127.0.0.1:18787`），留空自动发现；仅接受本机回环 `http://` / `https://` 源（`127.0.0.1`、`localhost`、`[::1]`），以防鉴权头外泄。
2. 在对话中输入 `/codex-cli-status` 检查鉴权/Provider/额度并刷新模型列表；该命令显示最近原生轮次至最新真实回执的累计用量、最近回执时间、含工具等待的平均 tok/s，以及有实测时的输入缓存读取量和命中率；可用时列出最近单次请求输入（含缓存），不同于累计与宿主占用；支持时另列本会话所有模型已结算总用量、解码均速（首个增量至消息提交，可能含工具等待）和最近请求窗口；最近记账步骤显示新线程、增量复用或工具续接，迟到回执按记入步骤显示。新线程成功注入按预算裁剪的历史时会注明裁剪。然后在模型选择器中选择 **Codex CLI Native**：选择器徽标仅对已验证同来源、同模型的容量显示——官方目录缓存按显式有效比例折算标“可用”，无比例及 live/真实回执标“窗口”；徽标只显示，不影响宿主原始窗口和回放预算，来源不明的磁盘缓存不用于徽标；原生压力条随下一次请求刷新。
   反向 MCP 不生成标准 `tool/call` 记录，仅依赖该日志可能漏计；状态中的全局计数是插件本次加载以来的已受理调用，本轮计数仅本代理且均不含准入前拒绝；需要按步骤记录时可手动关闭 `mcpBridge`。

## 安全边界

- 启动参数禁用原生 shell/文件/web_search；仅当本地 bridge 启用且事件 server 精确为 `host_tools` 时接受 MCP，其余 native 动作通知会中止本轮。通知不能证明此前未发生执行。插件不改用户 `config.toml` 中的 `mcp_servers` 配置，并在启动时校验 `config/read` 返回的 `mcp_servers`（无本地 bridge 时同样禁用 `host_tools`），发现未屏蔽服务时自动重试禁用一次否则 fail-closed 拒绝启动；本插件提供的 DSH 工具仍由宿主权限与审批管理。
- 插件生成的模型目录补丁除了改用直连工具面（`tool_mode: direct`）外，还会清除每个模型上的 `multi_agent_version`：CLI 0.176+ 起 `multi_agent` 已是 deprecated 且仍默认开启，单靠 `features.multi_agent=false` 已移不掉 `spawn_agent` / `followup_task` / `wait_agent` / `list_agents` 等协作工具，模型可能中途派生子代理，随后 app-server 回传的 `subAgentActivity` 项会被适配器判为越界动作而中止整轮。清除后子代理工具与其派发指令一并消失，工具调用仍只走 `host_tools` 桥；若补丁无法写入（目录只读、CLI 不兼容等）则保持原工具面，此时仍以阻塞 `subAgentActivity` 的 fail-closed 行为为准。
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
| `EMPTY_RESPONSE` | 本步没有最终答复。处理直属子任务消息时可按在途/排队状态结束；真人请求仅在本步新启动直属子任务、已有进度且该任务运行中或结果已排入时可结束。额度/限流另报 `RATE_LIMIT` | 否 |
| `CODEX_TURN_FAILED` | Codex 返回未识别的回合失败原因 | 否 |
| `CODEX_MODEL_NOT_FOUND` | 选择的模型或推理档位在本机 Codex CLI 上不可用 | 否，刷新模型列表后重选 |
| `CODEX_TURN_INTERRUPTED` | 本轮被取消或中断 | 否 |
| `CODEX_PLUGIN_INTERRUPTED` | 插件停止或重载导致连接中断；本轮已停止且未自动重试或重放，请核对已执行操作再继续 | 否，核对已执行操作后继续 |
| `CODEX_PLUGIN_INTERRUPTED_UNSENT` | 仅流初始化阶段：已证实插件 lifetime 终止，尚未取出 parked 会话、发起线程或开始 turn；当前单条无工具纯文本（可带 DSH 系统快照）尚未写入 Codex，由宿主支持时按 2/4/8 秒无抖动最多重试 3 次 | 是，仅限该独立新码 |
| `CODEX_IDLE_TIMEOUT` | 本轮超过空闲超时（默认 600 秒）未产生进展，已中止 | 否，可重新发送 |
| `CODEX_STREAM_LIMIT` | 单轮事件缓冲或回答文本超出插件上限 | 否 |
| `CODEX_THREAD_CLOSED` | Codex 线程在本轮完成前被关闭 | 否 |
| `CODEX_THREAD_ROLLBACK` | Codex 线程回滚失败，需新开一轮 | 否 |
| `CODEX_THREAD_COMPACTED` | 复用准备或工具回复期间上游压缩线程，停止后续投递且不自动重发；可能已有部分工具回复发出 | 否，先核对待处理输入与工具结果 |
| `CODEX_UNAVAILABLE` | Codex 服务暂时不可用（过载、容量或 flex 档不可用） | 是，稍后重试 |
| `CODEX_HOOK_DENIED` | Codex inference hook 拒绝了本轮 | 否 |
| `CODEX_POLICY_VIOLATION` | Codex 策略（网络安全/生物/对齐）拒绝了本轮 | 否 |
| `CODEX_TURN_NOT_STEERABLE` | 当前轮次已不可再注入输入，需新开一轮 | 否 |
| `CODEX_SESSION_BUSY` | 普通生成时同会话已有请求在处理，拒绝第二次请求 | 否，不自动排队重发；建议等待原请求完成后核对 |
| `CODEX_STEER_UNCONFIRMED` | `turn/steer` 发出后回执缺失/不匹配、传输中断，或已确认插话后本地队列/历史写入失败；消息/工具回复可能已到达，本轮已停止且未自动重发 | 否。先核对队列和工具结果。已确认后本地拒写时，alpha.2 会在本次加载期间拦截原队列项；请先备份附件再编辑或移除（编辑只保留文本）。旧版或重载后需自行核对。 |
| `CODEX_TOOL_REPLY_UNCONFIRMED` | 动态工具回复写入结果未明或部分已发，停止后续投递且不自动重发 | 否，先核对工具结果和待处理输入 |
| `CODEX_CLI_NOT_FOUND` | 本机找不到 Codex CLI 可执行文件 | 否，检查 executable 设置 |
| `CODEX_CONFIG_INVALID` | codexHome 等插件配置非法或目录不存在 | 否，修正配置后重试 |
| `TIMEOUT` | Codex 在约定时间内没有响应 | 是 |
| `CODEX_REQUEST_REJECTED` | 请求参数/附件不可用（DSH 侧输入不合法或附件读取失败）或 Codex 服务端拒绝 | 否，按消息修正后重试 |
| `RATE_LIMIT` / `AUTH` / `CONTEXT_WINDOW_EXCEEDED` | 额度、鉴权、上下文窗口问题 | 否 |

## 测试

在包目录执行 `node --test`。普通 Node 必须能够按包的 peer 声明解析到真实且兼容的宿主依赖；空白 checkout 并不自带这些包，缺少依赖时报模块解析错误不等于测试失败已定位到插件逻辑。不要用 mock peers 代替发布验收。

macOS 的 App 安装可在源码仓库内使用其内置 Electron Node 运行时，并加载仓库的可选校验入口 `./scripts/verify-dsh.mjs`，避免从任意目录裸跑时命中旧 peers（示例路径以实际安装位置为准；不适用于 Windows）：

```bash
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --import ./scripts/verify-dsh.mjs --test
```

双版本定向验收可设置仅测试用的 `DSH_VERIFY_NODE_MODULES=/absolute/path/to/node_modules`；路径错误、缺包或锚点解析到其他 peers 时直接失败，不会回退默认路径。

测试不读取用户账号，不发送真实模型请求。

发布准备验收：2026-12-11 首次默认基线为 252 项、251 通过、0 失败、1 跳过（隔离真实 CLI 初始化测试默认需 `DSH_TEST_CODEX_EXECUTABLE` 显式开启）；2026-12-12 补齐公开材料后显式开启为 252/252 通过。随后补齐许可证及 3 项许可保护测试，再使用 macOS App Electron 运行时、真实宿主 peers 与旧版 `codex-cli 0.177.0-alpha.2.1` 复验，全套 **255 通过、0 失败、0 跳过**（约 6.8 秒）。正式发版前增加发布材料一致性测试，同样条件下全套 **256 通过、0 失败、0 跳过**（约 6.8 秒）；`0.2.7` 增加 2 项 npm 分发保护测试后为 **258 通过、0 失败、0 跳过**（约 6.8 秒）；`0.2.8` 在 DSH `0.3.0-rc.1` 上保持 **258 通过、0 失败、0 跳过**。`0.2.9` 增加可选 commands 注入、`prepareCall`、图片计费与辅助调用隔离测试后：普通 Node 为 **266 项、265 通过、0 失败、1 跳过**（约 6.72 秒）；DSH `0.3.0-rc.2` Electron 运行时 + `codex-cli 0.177.4` 显式开启为 **266 项、266 通过、0 失败、0 跳过**（测试报告约 6.78 秒，进程墙钟约 6.89 秒）。真实 CLI 部分仅验证临时账户目录下初始化并返回未登录，不代表真实账户聊天或全部模型可用；不扩大真实账号与 Windows 验收范围。

0.2.52 双宿主复验：DSH `0.4.0-alpha.3` 与 `0.4.0-rc.1` 的 Electron Node 真实 peers 环境各为 **396/396 通过、0 失败、0 跳过**；隔离 CLI 仅完成临时空账号目录初始化 / 无登录，未读取现有账号或发送模型请求，不代表实际账户聊天或所有模型可用。

0.3.0 双宿主复验：DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 各 **404/404 通过、0 失败、0 跳过**。隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未发送模型请求；不代表真实账户聊天或所有模型验收。

0.3.3 双宿主复验：DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 各 **418/418 通过、0 失败、0 跳过**。隔离官方 CLI 仅验证临时空账号初始化 / 无登录，未发送真实推理请求，不承诺计费收益。

0.3.2 双宿主复验：DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 各 **412/412 通过、0 失败、0 跳过**。隔离官方 CLI `0.179.0` 仅验证临时空账号初始化 / 无登录，未发送真实推理请求，不承诺计费收益。

0.3.1 双宿主复验：DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 各 **410/410 通过、0 失败、0 跳过**。隔离官方 CLI 仅验证临时空账号目录初始化 / 无登录，未读取日常 profile、未发送模型请求；不代表真实账户聊天或所有模型验收。

0.2.54 本次验证：当前 Electron Node 真实 peers 环境 **401/401 通过、0 失败、0 跳过**；隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未发送模型请求。未进行双宿主或真实账户聊天验收。

0.2.53 本次验证：当前 Electron Node 真实 peers 环境 **398/398 通过、0 失败、0 跳过**；隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未发送模型请求。此结果不代表双宿主或真实账户聊天验收。
