# dsh-codex-cli-native 0.2.38

- **工具等待与 Codex 超时对齐。** 反向 MCP 桥等待宿主工具的上限与启动参数 `tool_timeout_sec` 相同，至少 600 秒，空闲超时更长就跟着变长。到点只返回一次工具错误，不自动重试。超时后宿主若再抛错会被接住。
- **中继只防挂死。** `billion-context` 连上后 10 秒不回响应头就改走直连。响应头到达后不再切断正文流。下一次请求仍会再试中继，没有熔断器。

本次候选的本地全套是普通 Node（Darwin arm64）：339 通过、0 失败、1 跳过。跳过的是隔离官方 CLI 初始化。未做真实账户聊天或模型请求。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.38
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.38/dsh-codex-cli-native-0.2.38.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.38/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
