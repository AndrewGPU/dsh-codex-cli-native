# dsh-codex-cli-native 0.2.31

- **并行工具历史重放。** 最新保留的一轮若仍是超出预算的并行原生工具批次，只按剩余预算缩短超份额的输出；未超出份额的短输出保持原文，并继续与对应调用配对。参数或更短的份额已经占满预算时，不把这些输出强行压进总预算，也不把既有的单条上限改写成严格总限额。
- **MCP 请求号与取消隔离。** 在途调用按 JSON-RPC 请求号的原始类型登记。数值与写法相同的字符串互不代替；相同类型且仍在途的重复请求号在执行前拒绝，不替换、不取消已有调用。取消只作用于同一原始请求号。
- **只读附件提示。** 工具结果中的文件，以及附加上下文里的图片，仅当宿主附件服务与执行环境路径映射都成功时，才在短标记中附上只读位置。附件缺失、路径为空或映射失败时仍用原来的短标记；不从内容块读取路径，也不把文件或图片正文送入上下文。
- **stdin 关闭后的迟到错误。** 传输停止时先挂上不保留连接状态的空错误处理，避免积压写入在关闭之后变成未处理错误。同一管道上宿主自己的监听保持不动。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.31
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.31/dsh-codex-cli-native-0.2.31.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.31/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
