# dsh-codex-cli-native 0.2.41

- **计量回执去重与排队结算。** 重复的 `last` / 累计快照不再重复计入；工具暂停后继续同一轮时，不会把已统计的单笔回执再算一次。轮次结束或报错时，按顺序结算已排队且有有效累计值的同轮回执一次，不等待未来通知。
- **窗口只在已知时显示，状态命令更完整。** 首步尚无用量且宿主已知窗口时，输入栏显示窗口上限，未知不估算，有占用后让位给原生显示。`/codex-cli-status` 另可列出最近单次请求输入（含缓存）、本会话全部模型已结算用量、解码均速及最近请求窗口。
- **纯长媒体数据缩减。** 工具结果的 `structuredContent` 整段是长图片、音频或视频 Base64 data URL 时才替换为占位文本；保留普通文本与业务 JSON。
- **路由与心跳。** 普通请求显式携带 `conversation` 路由用途；MCP 启动状态心跳不再延长空闲计时。插话只补充设置提示，不改变宿主消息顺序或占用条计算。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.41
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.41/dsh-codex-cli-native-0.2.41.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.41/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

可选配套视图：[token-monitor-codex-live.tmplugin](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.41/token-monitor-codex-live.tmplugin)（Token Monitor 0.114.x，macOS/Linux）。它按跨主会话的最新回执显示累计和均速（含工具等待，非逐 token），经同用户私有 Unix socket 接收回执时间、用时、输出、总量四项数字，不写入账本。该附件仅在 GitHub Release 独立提供，不进入 npm 包或仓库。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
