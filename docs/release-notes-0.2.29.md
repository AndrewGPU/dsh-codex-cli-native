# dsh-codex-cli-native 0.2.29

- **兼容 DSH `0.4.0-alpha.1`。** 在原有范围上追加 DSH 与同版 `@deepseek-ai/dsh-llm` 的精确版本 `0.4.0-alpha.1`，以及 `@deepseek-ai/schemastery` 的精确版本 `3.20.2-alpha.3`。声明范围不等于范围内每个版本都已实测；旧代际仍走缺失能力回退。
- **被撤销的工具不再暴露。** 在 DSH `0.4.0-alpha.1` 上，MCP 只发布已请求授权、本步已声明且定义仍是原对象的工具。本步被撤销、新加或替换的工具不在本步暴露，留到下一步。PTC 不展开底层工具。更早宿主仍走原来的 `schemas` / `toolSet` 路径。
- **资源只保留可读文本。** 结构化资源若带有非空、非 `data:` 的文本就原样保留；二进制、空白或编码载荷改为占位说明，不再下发编码内容。
- **steer 回执异常不重复投递。** `turn/steer` 回执丢失或 turn id 不匹配时视为未证实送达，不重放该轮。
- **状态可显示缓存命中率。** `/codex-cli-status` 在有实测且读取量落在输入范围内时，额外显示输入缓存读取量及命中率。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.29
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.29/dsh-codex-cli-native-0.2.29.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.29/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
