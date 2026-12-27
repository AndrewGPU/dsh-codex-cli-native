# dsh-codex-cli-native 0.2.45

- **工具定义指纹。** 计算指纹时仅将顶层字符串 `required` 视为无序并按排序结果计算，同时保留每个工具对应的原始 DSH 名称；发送给 Codex 的工具名称、结构、属性顺序与枚举等保持不变。工具集仅因顶层 `required` 换序而变化时，不再视为工具集变更；其余复用条件不变时，不重建线程、不重放历史。
- **同一轮图片预算。** 修复同批子代理消息遮挡用户图片、工具结果后的中继图片遗漏：同一轮中用户或子代理消息的图片，以及工具结果前后的图片，按 UTF-8 字节共同计入单轮内联图片预算；分段发送时各段共用同一份已用预算，并统一按整轮图片数计算单图上限。超出预算时按既有错误码在发送前中止。
- **重放预算顺序。** 重建线程重放时，先为尚未完成的受保护工具轮，以及同一请求中单独发送的当前轮正文计入预算，再把剩余额度分配给旧历史，避免旧历史挤占受保护工具轮。
- **服务端请求 ID。** 登记服务端发起且尚未写回答复的请求 ID；未答复前再次出现同一 ID 时，以 `CODEX_PROTOCOL_MISMATCH` 停止。数字与字符串 ID 按原类型区分，不视为同一个。
- **鉴权与范围不变。** 仍由本机官方 Codex CLI 负责登录和模型请求，插件不代办登录或刷新令牌；依赖、引擎声明与鉴权方式不变。

0.2.45 fingerprints tool definitions by normalizing only the top-level string `required` order while retaining original tool names, so a pure reorder no longer counts as a tool-set change and, with other reuse conditions unchanged, causes no thread rebuild or history replay. It fixes same-batch subagent messages hiding the user's image and relay images after tool results being omitted, shares one UTF-8 byte image budget across same-turn user/subagent messages and images before or after tool results, counts the protected tool round and the separately sent current-turn text before allocating history budget, and rejects duplicate unanswered server request IDs while keeping numbers and strings distinct. Native Codex CLI authentication, dependencies, and engine declarations are unchanged.

本版已验收 384 项：在真实宿主 peers 下，DSH `0.4.0-alpha.3` 与 `0.4.0-rc.1` 各 384 项全部通过（含隔离空账号 CLI 初始化）；两者各以真实 Cordis + LlmRuntime 完成 9 项本地离线注册与卸载验证。未进行真实账户对话，也未测量计费 token。

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.45
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.45/dsh-codex-cli-native-0.2.45.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.45/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.45/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context 0.1.219` is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
