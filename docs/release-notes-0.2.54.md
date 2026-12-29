# dsh-codex-cli-native 0.2.54

- 修复新委派等待与批量结束通知触发的 `EMPTY_RESPONSE` 误报；旧任务、取消和失败仍受保护，不将其误判为本步新委派。
- 工具续接保留图片和画质参数，遇到不支持的工具结果内容块时明确报错，避免静默丢弃。
- 合并版本与目录探测，完善独立取消、UTF-8 处理以及缓存并发与替换保护。

Fixes false empty responses around new delegation and batch completion notices, while retaining cancellation and failure guards. Preserves image detail during tool continuation and rejects unsupported result blocks instead of dropping them. Improves probe coalescing and cache safety. No fixed savings or live-account validation is claimed.

当前 Electron Node 真实 peers 环境 **401/401 通过、0 失败、0 跳过**。隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未发送模型请求。

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.54
```

官方 Codex CLI 需另行安装并配置；DSH 登记与重载见 [README](../README.md)。

自有代码采用 [MIT](../LICENSE)；第三方条款及 billion-context 产品可见出处附加条款见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.54/dsh-codex-cli-native-0.2.54.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.54/SHA256SUMS.txt)
