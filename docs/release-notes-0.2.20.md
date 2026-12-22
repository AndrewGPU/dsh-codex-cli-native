# dsh-codex-cli-native 0.2.20

- **减少本机历史处理开销。** 复用线程时重用已经验证的历史前缀结果；只对可证明稳定的冻结消息缓存摘要，附件和访问器等可变内容照常检查。文本回放也减少了中间分配。历史不匹配时仍新开线程并重放。
- **收紧本地中继日志。** 避免把请求正文或认证信息随异常细节写入日志。实际经过中继的请求仍会将正文、认证信息和会话归属交给本机代理；请仅使用可信代理，不需要时可关闭 `billionContext`。
- 性能验证覆盖本机准备和处理路径，不代表 CLI 冷启动、远端模型响应或端到端聊天速度会同比改善。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.20
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.20/dsh-codex-cli-native-0.2.20.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.20/SHA256SUMS.txt)。社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
