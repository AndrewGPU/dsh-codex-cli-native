# dsh-codex-cli-native 0.2.37

- **压缩请求不再附带工具。** `purpose === 'compaction'` 时不挂反向 MCP、不传动态工具。billion-context 中继保留。
- **停放线程看上游配置。** 复用判断带上 provider、baseUrl、MCP 服务和工具超时。`config.toml` 换了上游后，旧进程会关掉并冷启动。
- **重试心跳不再续命。** `willRetry: true` 的错误不再刷新空闲计时。`willRetry` 不为 true 的失败路径不变。
- **配置缓存认 inode 和 ctime。** 同大小、同时刻的改写不会再把旧地址缓存最多 60 秒。缓存仍只有布尔摘要，不保存 token。

本次候选的本地全套是普通 Node（Darwin arm64）：337 通过、0 失败、1 跳过。跳过的是隔离官方 CLI 初始化。未做真实账户聊天或模型请求。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.37
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.37/dsh-codex-cli-native-0.2.37.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.37/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
