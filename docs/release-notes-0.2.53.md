# dsh-codex-cli-native 0.2.53

- 严格工具注册标记不再导致工具续接重放历史。
- 并发目录探测按配置合并，各等待者独立取消，探测设 15 秒硬上限。启动取消或绑定失败时回收新路由；进程提前退出时清理 RPC 计时器。
- 移除 Token Monitor 可选视图私有端点、发送和状态提示；原有用量计量与鉴权不变，不再发布配套 tmplugin。

当前 DSH `0.4.0-rc.1` 真实宿主环境 **398/398 通过、0 失败、0 跳过**。隔离 CLI 仅验证临时空账号目录初始化 / 无登录，不代表实账聊天验收。

Tool continuation avoids replay for strict registry markers. Catalog probes coalesce by configuration with independent cancellation and a 15-second limit. Startup cancellation or binding failure releases the new route; early process exit clears RPC timers. The optional Token Monitor integration is removed; accounting and authentication are unchanged.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.53
```

官方 Codex CLI 需另行安装并配置。DSH 插件登记与重载请参见 [README](../README.md)。

自有代码采用 [MIT](../LICENSE)；第三方条款见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。可选 billion-context 含产品可见出处附加条款；插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.53/dsh-codex-cli-native-0.2.53.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.53/SHA256SUMS.txt)
