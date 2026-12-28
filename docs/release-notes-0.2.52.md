# dsh-codex-cli-native 0.2.52

- **仅对已证实未投递的新连接有限重试。** 只有插件 lifetime 在流初始化阶段终止，且尚未取出 parked 会话、发起 `thread/start` 或开始 `turn` 时，当前单条无工具纯文本（可带 DSH 系统快照）才使用宿主支持的 2/4/8 秒退避、首次尝试失败后最多重试三次；已尝试投递、附件、工具或其他中断仍禁止盲重发。
- **附件插话减少无谓重建。** 活跃插话中的文件/图片按与普通请求相同的文件投影和模型图片能力处理，减少未变化附件造成的线程重建；路径变化仍重新校验，不对其他原因作保证，也不修改原始消息。
- **停止与子任务状态更稳健。** 工作区批量停止会去重并等待多个 parked 会话清理；长地址的官方子任务完成通知按宿主有界摘要识别，不把额外诊断正文误当作空输入。
- **MCP 受理范围可见。** `/codex-cli-status` 区分插件全局累计受理调用与本代理正常/异常结果；准入前拒绝不计入，反向 MCP 不生成标准 `tool/call` 记录，状态不代表工具结果已交付。

本版未改动依赖、引擎与 peer 声明、兼容范围、鉴权、许可和配套视图（0.1.3）。

验收：DSH `0.4.0-alpha.3`（dsh-llm `0.4.0-alpha.3`、schemastery `3.20.2-alpha.4`）与 `0.4.0-rc.1`（dsh-llm `0.4.0-rc.1`、schemastery `3.21.0`）各通过 **396/396 tests / 0 failures / 0 skips**。隔离官方 CLI 仅完成临时空账号目录初始化 / 无登录验收，未读取现有账号或发送模型请求，不代表实际账户聊天或所有模型可用。

0.2.52 narrowly retries only a newly started, provably unsent plain-text request (optionally with the DSH system snapshot) when the plugin lifetime ends before parked-session take, `thread/start`, or `turn`; host-supported 2/4/8-second backoff permits up to three retries after the initial attempt. Delivery attempts, attachments, tools, and other interruptions are never blindly resent. Live file/image steers now use the same file projection and model image capability as ordinary requests, reducing needless thread rebuilds when attachments are unchanged; path changes are revalidated without promising rebuild behavior for unrelated causes. Workspace stop batches deduplicate and await parked cleanup, and bounded official long-address subagent completion notices are recognized without accepting diagnostic text. Status now exposes plugin-global accepted MCP calls and per-agent normal/error results; pre-admission refusals are excluded, and reverse MCP does not create standard `tool/call` records. Dependencies, engines, peers, compatibility, authentication, licensing, and the optional view (0.1.3) are unchanged.

Acceptance: DSH `0.4.0-alpha.3` (dsh-llm `0.4.0-alpha.3`, schemastery `3.20.2-alpha.4`) and `0.4.0-rc.1` (dsh-llm `0.4.0-rc.1`, schemastery `3.21.0`) each passed **396/396 tests / 0 failures / 0 skips**. The isolated official CLI only initialized a temporary empty-account directory without login; no existing account was read and no model request was sent. This is not evidence of real-account chat or all-model availability.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.52
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.52/dsh-codex-cli-native-0.2.52.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.52/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.52/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件，不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context` 0.1.219 is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
