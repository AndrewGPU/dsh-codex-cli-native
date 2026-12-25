# dsh-codex-cli-native 0.2.39

- **工具轮回放保留当前用户消息。** 并行工具结果超出本地历史预算时，不再把当前用户消息整段丢进摘要。能放下时公平缩短工具输出；放不下时仍保留这条用户消息。
- **压缩请求不再被本地预算截断。** `purpose: compaction` 跳过本地有损裁剪，并把 purpose 传给中继。没有会话 ID 时也会发送 `x-bili-plugin-purpose`。传输装不下时仍回退到有界回放。
- **停放后的原生压缩不再复用线程。** 回合结束并停放之后才到达的 `thread/compacted`，下一轮会关闭旧线程并重放。
- **工具超时会中止。** 到点会中止传给宿主的 signal，计时器不拖住进程。调用方取消时立即结束，不再干等超时。
- **Bili 响应头超时不再重放。** 请求体已经发出后，10 秒等不到响应头就返回 502，不再把同一个 POST 直连重发。连接失败仍回退直连。
- **历史附件留下只读路径。** 能解析时，历史图片和文件的占位符附上映射后的只读路径，不把旧图像素塞回上下文。无法解析的图片如果旁边已有文字，会留下 `[image unavailable]`。
- **配置签名纳入 `service_tier`。** 只改 `config.toml` 的这一项时，已停放的线程和预热客户端会重开。

本次候选的本地全套是普通 Node（Darwin arm64）：349 通过、0 失败、1 跳过。跳过的是隔离官方 CLI 初始化。未做真实账户聊天或模型请求。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.39
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.39/dsh-codex-cli-native-0.2.39.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.39/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
