# dsh-codex-cli-native 0.2.13

本版修正等待子任务时的空回答误报，并调整会话运行中闪电按钮的写入时机。插件仍通过 `codex app-server` 工作，不改工具权限、模型或宿主配置。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- 同版归档：[dsh-codex-cli-native-0.2.13.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.13/dsh-codex-cli-native-0.2.13.tgz)
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.13/SHA256SUMS.txt)

## 主要变化

- 子任务等待：`EMPTY_RESPONSE` 的无正文放行仅适用于除宿主运行时/时间快照外、本步只包含直属子任务的 `subagent-settled` 完成通知或 `agent-message` 中继且有来源发送者的情况；核对每个发送者均为已列出的直属子任务，并要求另有直属子任务在目录中为运行中且实时状态仍为 `running`。不再仅凭目录活动或待处理 inbox 放行，正文内容不参与判定。
- 闪电按钮：会话运行中点击只暂存目标速度，再次点击可撤销，不立即写配置；会话空闲后若暂存仍有效则只提交一次 `speedMode`，与此前一样仅对之后新发起的 stream/turn 生效。切换会话、配置不可写或隐藏、目标已失效时清除暂存。

精确安装命令：

```bash
npm install dsh-codex-cli-native@0.2.13
```

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，未改成纯标准 MIT；Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
