# dsh-codex-cli-native 0.2.42

新增 DSH `0.4.0-alpha.2` 兼容声明，匹配宿主提供的 `@deepseek-ai/dsh-llm` `0.4.0-alpha.2` 和 `@deepseek-ai/schemastery` `3.20.2-alpha.4`。

Adds compatibility declarations for DSH `0.4.0-alpha.2` and its bundled `dsh-llm` and `schemastery` versions.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.42
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件。已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.42/dsh-codex-cli-native-0.2.42.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.42/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.42/token-monitor-codex-live.tmplugin) 适用于 Token Monitor 0.114.x（macOS/Linux），经同用户私有 Unix socket 接收用量回执。该视图是独立的 GitHub Release 附件。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制。DSH 宿主由用户另行准备。
