# dsh-codex-cli-native 0.2.30

- **发前拒绝才换线程重放。** 跨轮复用时，只有发送前就被明确拒绝、且错误标为 `unsent` 的 `STREAM_CLOSED` / `TRANSPORT` 才回退到新线程并重放历史。超时、进程退出等共享 stop 错误，以及尝试投递后回执不明的失败只报错，不自动重发，避免同一轮被重复计费。
- **资源正文。** 工具结果及附加内容的 resource 块保留可读正文，包括与 blob 并存的文本和以 `data:` 开头的普通说明。纯资源中的长 base64 数据 URL（含折行）不再整段送入上下文；带业务字段的结构化结果仍按原规则处理。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.30
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.30/dsh-codex-cli-native-0.2.30.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.30/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
