# dsh-codex-cli-native 0.2.24

- **纯用户历史与图片标记处理。** 对不支持注入的纯用户历史减少转义；遇到图片标记冲突时自动回退。
- **减少重复计算。** 处理图片时减少字节复制；文本确定不会超过传输上限时，跳过额外的序列化计量。
- **修复工具结果误省略。** 纯媒体结果用占位符代替大段编码，保留短标识、资源正文和业务字段。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.24
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.24/dsh-codex-cli-native-0.2.24.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.24/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
