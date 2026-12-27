# dsh-codex-cli-native 0.2.46

- **纯子代理批次的当前轮保真。** 宿主确认的纯子代理消息在同一批、跨未结束工具轮及后续批次中，继续作为当前轮输入保留其附件、图片及其后的快照；同一轮内真人插话仍位于已接纳消息末尾，同批真人消息保持原有相对顺序。旧真人请求、旧工具轮正文与旧中继在强制全新重放时留作历史，不再被当作当前输入复活。
- **MCP 工具列表指纹对齐。** MCP 工具列表变更检测仅忽略顶层、全字符串 `required` 的数组顺序：计算指纹时使用排序副本，发送给 Codex 的 `inputSchema` 仍保持调用方给出的顺序、属性、枚举、默认值和描述不变。真实变更（包括嵌套 `required`、含非字符串项的 `required`、属性/枚举/默认值/描述变化以及必填集合变化）仍会推送 `tools/list_changed`；动态工具指纹规则不变。
- **取消按步骤隔离。** `notifications/cancelled` 只中止与该取消 POST 所捕获步骤相同的在途工具调用。步骤切换后，携带同一 `requestId` 的旧取消请求不会误伤新步骤已登记的调用；当前步骤的取消与路由删除仍分别中止对应调用。
- **原生 CLI 鉴权、依赖与范围不变。** 仍由本机官方 Codex CLI 负责登录和模型请求，插件不代办登录或刷新令牌；依赖、引擎与 peer 声明（含 `0.4.0-alpha.3`、`0.4.0-rc.1` 的精确范围）均不变。本版未新增压缩，也不宣称实测 token 收益或进行真实账户对话。

0.2.46 keeps host-confirmed pure-subagent batches current across same-batch, unfinished tool rounds and later continuation steps, preserving their attachments, images and following snapshots while keeping admitted human messages last and never reviving old rounds; aligns MCP tool-list change detection with the dynamic-tools fingerprint by ignoring only top-level all-string `required` order on a sorted copy without altering the wire schema, while real changes still notify; and isolates MCP cancellation to the step captured by its POST so a stale cancellation cannot abort a new step's call that reuses the same request ID. Native CLI authentication, dependencies, engine/peer ranges and compression behavior are unchanged; no measured token savings or real-account conversations are claimed.

本版已验收 384 项：在真实宿主 peers 下，DSH `0.4.0-alpha.3` 与 `0.4.0-rc.1` 各 384 项全部通过（含隔离空账号 CLI 初始化）；两者各以真实 Cordis + LlmRuntime 完成 9 项本地离线注册与卸载验证。可选 Token Monitor 配套视图仍为独立附件 0.1.3（Token Monitor 0.114.x，macOS/Linux），不进入 npm 包或仓库。未进行真实账户对话，也未测量计费 token。

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.46
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.46/dsh-codex-cli-native-0.2.46.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.46/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.46/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context 0.1.219` is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
