# dsh-codex-cli-native 0.2.26

- **取消不附历史 stderr。** 传输收到取消信号时，不再附带子进程的 stderr（包括旧 401 和取消后到达的日志）；其他诊断路径保持原行为。此项不涉及热替换中断、401 认证或连接生命周期修复。
- **MCP 混合资源文本保留。** `additionalContexts` 的混合资源没有更优先的正文时，保留 `resource.text` 中非空且非 `data:` 开头的文本，不回传同一资源的二进制内容。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.26
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.26/dsh-codex-cli-native-0.2.26.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.26/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
