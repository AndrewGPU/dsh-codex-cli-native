# dsh-codex-cli-native 0.2.27

- **预算受限的长历史回放。** 过长的文本在预算允许时保留开头、中间和结尾片段；省略历史的摘要引用首、中、末用户消息，并减少重复引文。内容仍会被省略，不保证无损，也不承诺提高模型精度。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.27
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.27/dsh-codex-cli-native-0.2.27.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.27/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
