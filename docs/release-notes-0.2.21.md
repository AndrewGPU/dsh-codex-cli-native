# dsh-codex-cli-native 0.2.21

- **减少大请求直通中继的复制。** 无需改写且符合缓冲上限的请求可以按原有分块转发；需要检查或改写的请求仍按原流程处理。修复转发到 IPv6 回环地址时的连接问题。
- **修复本地路由撤销时的清理。** 撤销后不再派发新的 MCP 工具调用，并取消仍在进行的中继请求，避免连接关闭后继续转发。
- **先遮盖、再截断诊断。** 在显示 Codex 错误和 stderr 尾部前遮盖可识别的凭据与 URL 查询数据，包括跨块的长凭据；保留普通诊断文本。这不改变可信本机代理收到的请求，也不是对任意日志内容的保密保证。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.21
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.21/dsh-codex-cli-native-0.2.21.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.21/SHA256SUMS.txt)。社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)及[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
