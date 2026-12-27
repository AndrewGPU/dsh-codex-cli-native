# dsh-codex-cli-native 0.2.44

- **DSH `0.4.0-alpha.3` 与 `0.4.0-rc.1` 精确适配。** `engines.dsh` 与 `@deepseek-ai/dsh-llm` peer 在原范围上精确追加 `0.4.0-alpha.3` 和 `0.4.0-rc.1`；`@deepseek-ai/schemastery` 追加 `3.21.0`。不扩大为任意 `0.4.x`。
- **输入栏按钮间距。** 调整选择器与闪电快捷按钮的样式匹配，兼容宿主新版输入栏的嵌套结构，保持按钮间距。
- **空闲线程的显式摘要增量复用。** 已结束上一轮、下轮明确指定非 `auto` 推理摘要时，允许在同一线程以 `turn/start` 覆盖摘要设置并只发送新增消息；显式改回 `auto` 或工具续步中更改摘要仍重建线程。历史前缀、模型、速度档、工具集等其余复用条件不变。
- **同会话并发保护。** 同一会话已有普通生成请求在处理时，第二次请求在启动前以 `CODEX_SESSION_BUSY` 拒绝，不排队、不重试；辅助 `purpose` 调用不受此限制。
- **压缩、失效与未明回执防重放。** 复用前若线程已压缩、关闭或失效，按情况停止或安全新开，不重放已投递输入；工具回复或插话写入后回执缺失、不匹配或传输中断时，以 `CODEX_THREAD_COMPACTED`、`CODEX_TOOL_REPLY_UNCONFIRMED` 或 `CODEX_STEER_UNCONFIRMED` 停止后续投递且不自动重发。附件准备期间遇到压缩或失效不再发送插话。
- **鉴权与历史预算不变。** 仍由本机官方 Codex CLI 负责登录和模型请求，插件通过 CLI 查询账号状态，不代办登录或刷新令牌；历史预算与超预算重放策略保持原样，不承诺节省 token 或改变实际传输上限。

0.2.44 adds exact DSH `0.4.0-alpha.3` / `0.4.0-rc.1` declarations, adjusts input-bar button spacing, allows an idle thread to reuse incrementally when the next turn explicitly sets a non-auto reasoning summary, rejects concurrent ordinary requests on the same session, and stops without replaying when compaction, thread loss, or unconfirmed tool/steer delivery occurs. Native Codex CLI authentication and the existing history budget are unchanged.

本版已验收 380 项：在真实宿主 peers 下，DSH `0.4.0-alpha.3` 与 `0.4.0-rc.1` 各 379 通过、1 跳过（隔离官方 CLI 初始化项，需显式开启），并以真实 Cordis + LlmRuntime 完成本地离线注册与卸载；当前安装的 `0.4.0-alpha.2` 结果相同；旧 `0.3.0-rc.2` 显式开启空账户 CLI 握手时 380 项全通过。这些验证不包含真实账户对话或新桌面整机，也不量化 token 效果。

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.44
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.44/dsh-codex-cli-native-0.2.44.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.44/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.44/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context 0.1.219` is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
