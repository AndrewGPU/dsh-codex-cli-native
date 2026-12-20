# dsh-codex-cli-native 0.2.15

本版修复 Codex 流式输出积压与连接关闭订阅两处问题，减少已排队文本增量交付时的额外处理开销，并让关闭的连接及时释放订阅者。插件仍通过 `codex app-server` 工作，不改工具权限或宿主配置。以下修复仅针对所述环节，不承诺整体或后端生成 tok/s 提升；发布状态以实际 tag、Release 附件与 npm registry 为准。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- 同版归档：[dsh-codex-cli-native-0.2.15.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.15/dsh-codex-cli-native-0.2.15.tgz)（实际发布后可用）
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.15/SHA256SUMS.txt)（实际发布后可用）

## 主要变化

- 流式积压：消费端处理已排队的相邻同一流文本增量时合并交付，保留原有排队与大小限制；不再为逐条增量反复承担相同的处理开销。
- 连接关闭订阅：复用同一客户端时共享一个关闭通知，及时移除已结束请求的监听，避免回调随复用次数累积。

精确安装命令（npm 实际发布该版本后可用）：

```bash
npm install dsh-codex-cli-native@0.2.15
```

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，未改成纯标准 MIT；Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
