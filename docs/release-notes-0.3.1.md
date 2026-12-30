# dsh-codex-cli-native 0.3.1

- 撤回请求不再重放；同一 MCP 批次内相同 ID 只执行一次。
- 复用等价无参工具线程与冻结图像 / 摘要，并保留附件和保护上下文；历史续接及满池回收更稳健。
- `/codex-cli-status` 适配新版队列、子代理授权和额度分组。
- Node `26.15.0`、真实宿主 peers 下，DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 各 **410/410 通过、0 失败、0 跳过**。
- 隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未读取日常 profile 或发送模型请求；不代表真实账户聊天或所有模型验收。

## 安装

```sh
npm install dsh-codex-cli-native@0.3.1
```

官方 Codex CLI 需另行安装并配置；DSH 登记与重载见 [README](../README.md)。自有代码采用 [MIT](../LICENSE)；billion-context 产品可见出处附加条款及第三方条款见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)，插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.1/dsh-codex-cli-native-0.3.1.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.1/SHA256SUMS.txt)
