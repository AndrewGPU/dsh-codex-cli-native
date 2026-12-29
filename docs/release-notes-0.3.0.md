# dsh-codex-cli-native 0.3.0

- 精确适配 DSH `0.4.0-rc.2` 和 `0.4.1-alpha.1`，保留既有版本范围。
- 延迟激活工具链保留各批附加上下文，换步或取消时不带入旧步上下文。
- 最多 8 个 parked 线程优先回收失效和 idle 条目；非停放请求免除不必要的指纹计算。鉴权和预算不变。

Adds exact support for DSH `0.4.0-rc.2` and `0.4.1-alpha.1`. Preserves each tool batch’s additional contexts without carrying them across steps. The eight-thread pool prefers invalid and idle entries for eviction and avoids unnecessary fingerprints for non-parked requests. Authentication and budgets are unchanged.

Node `26.15.0` 下，两个官方宿主 peers 环境分别为 **404/404 通过、0 失败、0 跳过**：`0.4.0-rc.2`（schemastery `3.21.0`）与 `0.4.1-alpha.1`（`3.21.1-alpha.1`）。隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未读取现有账号或发送模型请求；不代表真实账户聊天或所有模型验收。

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.3.0
```

官方 Codex CLI 需另行安装并配置；DSH 登记与重载见 [README](../README.md)。

自有代码采用 [MIT](../LICENSE)；第三方条款及 billion-context 产品可见出处附加条款见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.0/dsh-codex-cli-native-0.3.0.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.0/SHA256SUMS.txt)
