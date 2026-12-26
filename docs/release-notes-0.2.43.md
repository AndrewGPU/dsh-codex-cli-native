# dsh-codex-cli-native 0.2.43

- **窗口徽标只显示，不改预算。** 模型选择器仅对已验证同来源、同模型的容量显示徽标：官方目录缓存带显式有效比例时按比例折算标“可用”，无比例及 live/真实回执标“窗口”；来源不明的缓存不参与徽标。徽标不改变宿主原始窗口或回放预算，原生压力条随下一次请求刷新。
- **插话时机与不明回执。** `steer` 只在每个 DSH 步骤首个可见输出前尝试实时插话；出字后，或将排队消息手动转为插话时，由 DSH 在下一步接续，不退回排队，不在本步重发。已尝试实时插话但回执不明（缺失、不匹配，或写入后传输中断）且消息仍为当前待处理项时，本轮以 `CODEX_STEER_UNCONFIRMED` 停止，消息与附件留在队列且不自动重发；未发送或被服务端明确拒绝仍走正常流程。
- **当前轮附件与多步上下文保护。** 当前真实用户消息、未完成工具轮次及尾随提醒整体保留，不被本地历史预算改写或丢弃；能容纳的当前轮工具结果保留完整文本与可读图片，超预算的历史仍省略。文件/图片结果保留映射后的只读路径，失败时不夹带宿主路径；图片缩放提示只保留宿主 SDK 的尾随说明，不带入句柄、名称或私有路径。
- **真实用量状态。** `/codex-cli-status` 显示最近真实回执时间；本机私有端点只做只读路径检查提示，不连接、不探测，存在不代表送达或入账。
- **DSH `0.4.0-alpha.2` 清理与坐标适配。** 会话清理只结束插件自己停放的线程，不触碰进行中的轮次；卸载时中止在途工作并释放。适配宿主按实际预览坐标生成的图片缩放提示。原生鉴权不变：仍由本机官方 Codex CLI 负责登录和模型请求。

0.2.43 adds display-only context-window badges and protects the current round's messages, attachments, and tool context from history trimming. It also adjusts steering timing without auto-retrying unconfirmed input, reports real receipt time, adapts cleanup and image-resize notices to DSH `0.4.0-alpha.2`, and leaves native Codex CLI authentication unchanged.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.43
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.43/dsh-codex-cli-native-0.2.43.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.43/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.43/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件。按跨主会话的最新真实回执显示该轮累计与均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收四项数字，不写入账本；可选后台默认关闭，需用户信任后启用。该附件不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context 0.1.219` is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
