# dsh-codex-cli-native 0.2.40

- **缺窗口时从本地模型缓存补上上下文窗口。** 实时 `model/list` 没有 `contextWindow` 时，用 `models_cache.json` 里同一 slug 的 `context_window` 写入 `resolveModel` 的 `context`。已有实时窗口不覆盖，名称和推理档也不从缓存带过来。`listModels()` 仍不返回 `context`。
- **压缩后仍丢弃旧线程。** 本次不改线程复用。DSH 压缩改写历史后，前缀对不上就会关闭旧 Codex 线程，并按压缩后的日志重放。

本次候选的本地全套是普通 Node（Darwin arm64）：350 通过、0 失败、1 跳过。跳过的是隔离官方 CLI 初始化。未做真实账户聊天或模型请求。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.40
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.40/dsh-codex-cli-native-0.2.40.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.40/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
