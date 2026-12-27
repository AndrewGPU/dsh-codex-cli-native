# dsh-codex-cli-native 0.2.48

- **重放与附件记账修正。** 历史预算在完整重放可容纳时复用已计算的本地 token 估算总量，只有确实省略内容才标记裁剪；当前轮及工具结果图片按精确消息来源绑定，降级工具结果保留其图片上下文与提示，不把历史图片标记误当新附件。
- **挂起线程复用更严格。** 增量复用或工具续接前核对宿主回填的可见回答文本（忽略 reasoning）；被编辑的回答、额外附件或内容不符会触发重建，不再沿用错误线程。工具摘要对 DSH 开放根对象等同的显式 `additionalProperties: true` 保持稳定，不改变发送给 Codex 的原始 schema。
- **`EMPTY_RESPONSE` 与状态展示。** `EMPTY_RESPONSE` 仅修正子代理通知场景的误报：仅处理直属子任务消息时，若另有运行中子任务，或本轮无用户输入且下一步已排入直属子任务消息，可正常结束本步；其他无最终答复情形及额度/限流（`RATE_LIMIT`）行为不变。`/codex-cli-status` 的最近记账步骤显示新线程、新线程（历史按预算裁剪）、增量复用或工具续接，迟到回执归入实际记账步骤。

本版未改动依赖、引擎与 peer 声明、兼容范围和鉴权行为。

0.2.48 tightens replay and attachment accounting: a complete replay reuses the local token estimate already calculated, and is marked trimmed only when content is actually elided; current-turn and tool-result images bind to their exact source while downgraded tool results retain their image context. Parked-thread reuse validates the host-backfilled visible answer text (ignoring reasoning), rebuilding instead of continuing after edited answers, added attachments, or mismatched content; equivalent explicit `additionalProperties: true` on open DSH root tool schemas keeps the fingerprint stable without altering the wire schema. `EMPTY_RESPONSE` changes only to prevent false positives for subagent notices: a notice-only step can finish without a final answer only when direct-subagent messages leave another child running or the next step already holds direct-subagent input for a turn with no user input; other cases without a final answer are unchanged, and quota and rate-limit failures keep `RATE_LIMIT`. `/codex-cli-status` labels the most recently metered step as a new thread, a budget-trimmed new thread, incremental reuse, or tool continuation, attributing late receipts to the step that recorded them. Dependencies, engine/peer declarations, supported ranges, and authentication behavior are unchanged.

验收：在已安装 DSH `0.4.0-rc.1` 的 macOS Electron Node 运行时、真实宿主 peers（`dsh-llm@0.4.0-rc.1`、`schemastery@3.21.0`）、`./scripts/verify-dsh.mjs` 与最小 `env -i` 隔离环境（临时空 `HOME`、`CODEX_HOME`、`XDG_STATE_HOME`）下，显式开启 `DSH_TEST_CODEX_EXECUTABLE=/opt/homebrew/bin/codex`（`codex-cli 0.179.0`）的隔离空账号 CLI 初始化项后为 **385 tests / 385 pass / 0 fail / 0 skip**。该单项仅验证 CLI 初始化并确认未登录，不读取现有账号，也不发送模型请求；未进行真实账户对话、未测量计费 token，也未进行发布产物安装验收。

此外，DSH `0.4.0-alpha.3` 与 `0.4.0-rc.1` 的真实宿主 peers 均已通过隔离注册/卸载及五图投影（模拟传输）验收。

Acceptance: **385 tests / 385 pass / 0 fail / 0 skip** on the installed DSH `0.4.0-rc.1` macOS Electron Node runtime with real host peers (`dsh-llm@0.4.0-rc.1`, `schemastery@3.21.0`), `./scripts/verify-dsh.mjs`, and a minimal `env -i` run with temporary empty `HOME`, `CODEX_HOME`, and `XDG_STATE_HOME`. The opt-in isolated empty-account CLI initialization test used `DSH_TEST_CODEX_EXECUTABLE=/opt/homebrew/bin/codex` (`codex-cli 0.179.0`); it only verifies initialization and reports no account, without reading an existing account or sending a model request. No real-account conversation or billed-token measurement was performed, and published-artifact installation was not verified here.

Isolated register/unregister checks and five-image projection (simulated transport) also passed on real host peers for both DSH `0.4.0-alpha.3` and `0.4.0-rc.1`.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.48
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.48/dsh-codex-cli-native-0.2.48.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.48/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.48/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context` 0.1.219 is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
