# dsh-codex-cli-native 0.2.34

- **长输入收紧历史回放预算。** 当前用户正文变长时，注入历史的预算改为原启发式与「窗口减去 12000 再减去当前正文估算」中的较小值，并限制在 1000 到 900000。只计算本轮用户消息里的文本，不含图片，也不扣开发者指令。短输入仍用原来的预算。需要完整保留历史时不收紧。
- **桥接调用钉住发起时的回合。** 读取请求体之前就记下当时的步骤。回合被换掉后，不再执行工具、不刷新工具列表，也不碰下一轮。0.4 的审批拒绝、取消、中止，以及未选择能力，优先于延后措辞。

本次候选的本地全套是普通 Node `v26.15.0`（Darwin arm64）：335 通过、0 失败、0 跳过。显式指向本机 ChatGPT.app 内 `codex-cli 0.180.0-alpha.5.1` 做隔离初始化。这与此前 DSH `0.4.0-alpha.1` 宿主验收不是同一次测试，也不代替那次验收。未做真实账户聊天或模型请求。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.34
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.34/dsh-codex-cli-native-0.2.34.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.34/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
