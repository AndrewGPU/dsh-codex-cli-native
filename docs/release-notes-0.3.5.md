# dsh-codex-cli-native 0.3.5

- 常规新会话避免重复检查启动配置。
- 按实际取得客户端时的配置判断线程复用，避免配置切换后错误续接或无谓重放。
- 插件卸载可中断尚未完成的启动配置检查。

## 安装

```sh
npm install dsh-codex-cli-native@0.3.5
```

官方 Codex CLI 需另行安装和配置；用户侧鉴权与附件处理不变。DSH 登记与重载见 [README](../README.md)。本说明不代表真实账号推理验收。许可边界见 [MIT](../LICENSE) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。billion-context 产品可见出处附加条款仍适用；插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.5/dsh-codex-cli-native-0.3.5.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.5/SHA256SUMS.txt)
