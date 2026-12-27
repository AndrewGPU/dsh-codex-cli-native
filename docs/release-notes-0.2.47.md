# dsh-codex-cli-native 0.2.47

- **插件生命周期中断单独报告。** 已建立的 Codex 连接在插件停止或重载时现在以 `CODEX_PLUGIN_INTERRUPTED` 结束，不再混作普通传输取消；主动停止和超时处理不变，真正的 I/O 错误仍按传输故障处理；发送前 `unsent` 标记与真实写入/读取结果保持不变。
- **已发操作不自动重发。** 插件中断时，没有发送前 `unsent` 标记的在途 `turn/start` 或 `turn/steer` 继续视为结果不确定：不重试，不新建线程重放历史；未确认的 steer 报告 `CODEX_STEER_UNCONFIRMED`，空闲复用也以失败结束本轮。请先核对已执行操作再继续。

本版未改动依赖、引擎与 peer 声明、兼容范围和鉴权行为。

0.2.47 reports `CODEX_PLUGIN_INTERRUPTED` when plugin stop or reload aborts an established Codex connection instead of folding it into a generic transport cancellation. User cancellation and timeout handling are unchanged; genuine transport failures retain their original codes. The pre-send `unsent` mark and real write/read outcomes are preserved. In-flight `turn/start` or `turn/steer` requests without an explicit pre-send `unsent` mark remain uncertain after a plugin interruption: they are not retried and history is not replayed on a new thread; an unconfirmed steer reports `CODEX_STEER_UNCONFIRMED`, and idle reuse fails the turn instead. Check already-executed operations before continuing. Dependencies, engine/peer ranges, the supported DSH range, and authentication behavior are unchanged.

验收：在已安装 DSH `0.4.0-rc.1` 的 macOS Electron Node 运行时、真实宿主 peers（`dsh-llm@0.4.0-rc.1`、`schemastery@3.21.0`）与 `./scripts/verify-dsh.mjs` 校验下，显式开启隔离空账号 CLI 初始化（`DSH_TEST_CODEX_EXECUTABLE` 指向官方 `codex-cli 0.180.0-alpha.5.1`，使用临时 `CODEX_HOME` 与文件凭据存储）后为 **385 tests / 385 pass / 0 fail / 0 skip**。该单项只验证 CLI 初始化并确认未登录，不读取现有账号，也不发送模型请求；未进行真实账户对话，也未测量计费 token。

Acceptance: **385 tests / 385 pass / 0 fail / 0 skip** on the installed DSH `0.4.0-rc.1` macOS Electron Node runtime with real host peers (`dsh-llm@0.4.0-rc.1`, `schemastery@3.21.0`) and `./scripts/verify-dsh.mjs`. This includes the opt-in isolated empty-account CLI initialization check (official `codex-cli 0.180.0-alpha.5.1`, temporary `CODEX_HOME`, file credential store), which only verifies initialization and reports no account, without reading an existing account or sending a model request. No real-account conversation or billed-token measurement was performed.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.47
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.47/dsh-codex-cli-native-0.2.47.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.47/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.47/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context` 0.1.219 is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
