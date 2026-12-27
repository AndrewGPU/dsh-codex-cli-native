# dsh-codex-cli-native 0.2.50

- **插话与排队。** 本人在 DSH 中对每条消息的选择优先。排队消息可手动转为插话；准备请求时收到的插话也会尝试送达。在本步首次推理、正文或工具输出后，插话留到宿主下一步，不打断工具。同一步重试不重复投递；送达未确认时请先核对，不要立即重发。
- **减少空答误报。** 上一步已正式答复直属子代理的转达，紧接着只收到同一子代理的标准省略收尾通知时，允许无正文结束。通知在同轮或紧邻下一轮首步到达均可识别。只有进度说明不算正式答复；真人提问未答、新结果等仍按原规则检查。
- **保留工具附图。** 重建线程时，保留宿主已接收的 PTC 延迟图片及同轮追问，不把已完成轮次的图片重新当作本轮输入。
- **启动与复用。** 启动检查可取消；同尺寸替换 CLI 后会重新探测版本。简单工具对象中等价的 `additionalProperties: true` 与省略不再导致多余重放；仅根级 `required` 忽略顺序。含引用时保守比较，发给 Codex 的工具声明不变。
- **重载提示。** 请等活跃任务结束后再重载插件。若遇 `CODEX_PLUGIN_INTERRUPTED`，插件不会自动重放请求，请先核对已执行的操作。

本版未改动依赖、引擎与 peer 声明、兼容范围、鉴权、许可和配套视图（0.1.3）。

DSH's per-message queue or steer choice takes priority. Queued messages can be steered manually, including during request preparation. After the first reasoning, text or tool output, steering waits for the next host step. Same-step retries do not resend a steer. A direct child's standard omitted-closing notice immediately following an answered relay can end silently, including at the start of the next turn. Progress alone is not an answer. Thread replay retains admitted PTC images. Startup checks honor cancellation and CLI replacement invalidates the version cache. Equivalent open defaults in simple nested tool objects no longer cause unnecessary replay; only root `required` order is ignored, and schemas with references are compared conservatively. Wire schemas and authentication are unchanged. Reload only after active tasks finish; check prior actions before resending an interrupted request.

验收：DSH `0.4.0-alpha.3` 与 `0.4.0-rc.1` 各 **391 项通过，零失败、零跳过**，含官方 CLI 隔离空账号初始化。未使用真实账号对话或测试桌面界面。

DSH `0.4.0-alpha.3` and `0.4.0-rc.1` each passed **391/391** tests with no skips, including isolated official CLI initialization without an account. No signed-in chat or desktop UI was tested.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.50
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.50/dsh-codex-cli-native-0.2.50.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.50/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.50/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context` 0.1.219 is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
