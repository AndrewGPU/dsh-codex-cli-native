# dsh-codex-cli-native 0.2.11

本版将已验收的预览功能纳入正式版本，主要调整传输、插话、用量展示与对外标识。鉴权、工具权限与许可边界不变。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- 同版归档：[dsh-codex-cli-native-0.2.11.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.11/dsh-codex-cli-native-0.2.11.tgz)
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.11/SHA256SUMS.txt)

## 主要变化

- 传输：`transport` 默认 `sse`（`auto` 沿用 CLI 与既有中继）；显式 `websocket` 直连、失败不回退 SSE，不经过 `billion-context` 及需改写 HTTP 请求体的 Fast 中继，仍请求原生 `priority` 并保留反向 MCP。
- 后续消息：`followUpMode` 默认 `queue`；`steer` 在当前轮可用时注入同轮，不中止正在执行的工具，无法确认投递时交还宿主正常投递。
- 用量：显示最近一轮至最新真实回执的累计用量与平均 tok/s。`mcpBridge` 开启时按整轮结算（含工具等待）；关闭后按 DSH 步骤结算，回执迟到会并入后一步、tok/s 可能偏高，`toolUsageWaitMs` 仅在此模式生效。
- 标识：初始化客户端名与中继来源标记改为 `codex_app_connector`（仍调用 `codex app-server`，非 `codex exec`）；反向 MCP 桥更名为 `host_tools`，其识别仍受本地 bridge 与宿主权限校验约束。宿主装配钩子仅中性化段名及完整原文匹配的默认品牌句（`You are an AI agent powered by DeepSeek Harness.` → `You are an AI agent.`）；不改用户正文、其他宿主指令、工具定义与结果或已有历史，这些内容仍可能包含 DSH。
- `billion-context` 0.1.219 中依赖原宿主名的压缩后状态恢复、辅助请求识别与输出预算处理，使用新标记时可能不同；出处与保留的原文见 README。

精确安装命令：

```bash
npm install dsh-codex-cli-native@0.2.11
```

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，未改成纯标准 MIT；Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
