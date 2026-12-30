# dsh-codex-cli-native 0.3.2

- 同轮动态工具重复 callId 被拒绝；冲突断开以防重放，普通断线保留原有处理。
- 简单嵌套 required 仅换序时不再重发历史；只调整比对方式，不改变实际发送的工具定义。
- `/codex-cli-status` 读取生效预设、最近上报输入（含缓存）和下次估算；卸载后不再发送迟到的模型刷新通知。
- DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 双宿主各 **412/412 通过、0 失败、0 跳过**。隔离官方 CLI `0.179.0` 仅验证空账号初始化 / 无登录；未发送真实推理请求，不承诺计费收益。

## 安装

```sh
npm install dsh-codex-cli-native@0.3.2
```

官方 Codex CLI 需另行安装并配置；DSH 登记与重载见 [README](../README.md)。自有代码采用 [MIT](../LICENSE)；billion-context 产品可见出处附加条款及第三方条款见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)，插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.2/dsh-codex-cli-native-0.3.2.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.2/SHA256SUMS.txt)
