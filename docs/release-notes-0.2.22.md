# dsh-codex-cli-native 0.2.22

- **减少重复文本。** 当工具参数的根描述与工具说明完全相同时，只发送一次。复用会话时，纯用户增量和工具返回的裸文本减少重复转义，避免把二进制数据展开成长文本。
- **降低流式回显和历史回放开销。** 队列不再保留无用的大段回显，保留推理摘要与工具权限校验。回放历史工具结果时复用已提取的文本。
- **Fast 优先级大请求中继优化。** 避免对符合条件的大请求进行不必要的整包解析，降低中继转发开销。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.22
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.22/dsh-codex-cli-native-0.2.22.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.22/SHA256SUMS.txt)。社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)及[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
