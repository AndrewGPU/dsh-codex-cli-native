# dsh-codex-cli-native 0.2.49

- **同轮/同 signal 真人追问保留图片。** 未完成工具轮中已准入的真人图片与工具图片在后续真人追问时仍保留在当前尾批；重新准入的 id 移到末尾而非重复累积。只有宿主确认的真人/中继、可识别提醒与工具标记会并入当前尾批，未确认的陌生来源不会夹带其中；已完成回答仍为边界，新 signal 不继承旧准入。
- **附加图片共享预算与超时回退。** MCP 附加上下文中仅附件引用的原生 DSH 用户图片按与主图相同的单次内联预算内联；已卸载图片、`data` / `url` / `blob` 块保持原占位或文本回退。读取失败、超时或超预算时回退为文本标记，不阻塞工具调用；取消后的迟到结果被消费。
- **冻结用户图片转换当次复用。** 单次 `serialize` 内按 SHA 复用最近一次成功转换，仅限完整冻结的用户图片块；每次出现仍独立计预算并逐项发送，缓存不跨调用。
- **`dynamicTools` 重复纯 `anyOf` 去重。** 合并同名根 union 属性时折叠完全相同的纯 `anyOf` 声明，保留不同分支；只收敛归一化后的入参 schema，不改变原始工具声明或语义。

本版未改动依赖、引擎与 peer 声明、兼容范围、鉴权、许可和配套视图（0.1.3）。

0.2.49 keeps images for same-turn/signal human follow-ups: admitted human and tool images in an unfinished tool round stay in the current tail when a later human request arrives, and re-admitted ids move to the end instead of duplicating. Only host-confirmed humans/relays, recognized reminders, and tool markers join the current tail; unconfirmed unknown sources are not pulled into it. A completed answer stays a boundary, and a new signal does not inherit prior admission. Additional-context images that are attachment-only native DSH user images inline under the same per-call budget as main images; offloaded images and `data` / `url` / `blob` blocks keep their existing placeholders or text fallback. Failed, timed-out, or over-budget reads fall back to text markers without blocking the tool call, and late results after cancellation are consumed. Within one `serialize` call, the most recent successful conversion is reused by SHA only for complete frozen user image blocks; each occurrence still counts toward the budget and is sent separately, and the cache does not cross calls. When merging same-named root union properties, identical pure `anyOf` declarations collapse while distinct branches are kept; only the normalized input schema is simplified, not the original tool declaration or semantics. Dependencies, engine/peer declarations, supported ranges, authentication, licensing, and the 0.1.3 companion view are unchanged.

验收：在同一个 macOS Electron Node 环境下，已安装 DSH `0.4.0-rc.1`（真实 peers `dsh-llm@0.4.0-rc.1`、`schemastery@3.21.0`，经 `./scripts/verify-dsh.mjs`）与隔离的 DSH `0.4.0-alpha.3`（真实 peers `dsh-llm@0.4.0-alpha.3`、`schemastery@3.20.2-alpha.4`）两版各为 **387 tests / 387 pass / 0 fail / 0 skip**，均含官方 `codex-cli 0.179.0` 的隔离空账号 CLI 初始化项。该单项仅验证初始化并确认未登录，不读取现有账号，也不发送模型请求；未进行真实账户对话、未测量计费 token，也未进行发布产物安装或 GUI 验收。两版真实 Cordis/LlmRuntime 本地离线注册/卸载冒烟各 **17/17**。

Acceptance: **387 tests / 387 pass / 0 fail / 0 skip** for both installed DSH `0.4.0-rc.1` (real peers `dsh-llm@0.4.0-rc.1` and `schemastery@3.21.0`, via `./scripts/verify-dsh.mjs`) and isolated DSH `0.4.0-alpha.3` (real peers `dsh-llm@0.4.0-alpha.3` and `schemastery@3.20.2-alpha.4`), run in the same macOS Electron Node environment and both including the opt-in isolated empty-account CLI initialization test using official `codex-cli 0.179.0`. That test only verifies initialization and reports no account, without reading an existing account or sending a model request. No real-account conversation, billed-token measurement, published-artifact installation, or GUI verification was performed. The local offline Cordis/LlmRuntime register/unregister smoke passed **17/17** for both versions.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.49
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.49/dsh-codex-cli-native-0.2.49.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.49/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.49/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context` 0.1.219 is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
