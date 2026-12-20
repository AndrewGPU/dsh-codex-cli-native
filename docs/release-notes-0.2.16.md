# dsh-codex-cli-native 0.2.16

## 长历史、连接复用与停止响应

- 复用会话时，即使 Codex CLI 尚未应答 `turn/start`，点击停止也能中止等待，不必等到 RPC 超时。取消不会重发该轮请求。
- 工具桥保留闲置连接时，不再因关闭回调持有已结束回合的消息和参数。当前工具定义仍在连接复用期间保留。
- 回放长历史时按连续段统计中日韩字符，保持原有估算公式和裁剪规则。
- 新线程回放按条目计算 UTF-8 字节数，并复用于预算和分批检查。超限回退后重新计量，报文限制不变。

这些改动减少本地请求准备和取消等待，不改变模型、推理强度、服务等级或上游生成速度。无需迁移配置。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.16
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.16/dsh-codex-cli-native-0.2.16.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.16/SHA256SUMS.txt)。社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
