# dsh-codex-cli-native 0.2.33

- **历史回放沿用准备时的判断。** 避免并发探测导致当前输入丢失。只有目录代次与缓存键均未变化才记录不支持的结果，仅保留最近一个不支持的键；旧版 CLI 仍走原有序列化回退。
- **交还连接前先解绑。** 空闲停住或工具调用停住、把连接放进可复用条目之前，先解开本轮步骤和 Fast 档，避免旧流收尾清掉下一轮的步骤和 Fast。连接已经交给下一轮后，迟到的收尾不再解绑。
- **卸载图片先查宿主路径。** 只把映射成功的执行路径写入正文。映射缺失或失败时不回退宿主路径。附件查找失败时，计价与工具续接退回无路径说明或短标记，用户输入仍报告查找错误。

本次候选的本地全套是普通 Node `v26.15.0`（Darwin arm64）：331 通过、0 失败、0 跳过。家目录和临时目录均为空，并显式指向本机 ChatGPT.app 内 `codex-cli 0.180.0-alpha.5.1` 做隔离初始化。这与此前 DSH `0.4.0-alpha.1` 宿主验收不是同一次测试，也不代替那次验收。未做真实账户聊天或模型请求。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.33
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.33/dsh-codex-cli-native-0.2.33.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.33/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
