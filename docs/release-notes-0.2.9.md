# dsh-codex-cli-native 0.2.9

本版本在保持 DSH 0.2.2-rc.5 / 0.2.3-alpha.4 兼容声明不变的前提下，扩展 DSH `0.3.0-rc.2` 支持面：可选命令注入、稳定的 `prepareCall` 配置快照、请求图片计费契约，以及辅助调用与主会话线程隔离。Codex CLI、鉴权、工具权限和发布许可边界不变。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- Release：[v0.2.9](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/tag/v0.2.9)
- 同版归档：[dsh-codex-cli-native-0.2.9.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.9/dsh-codex-cli-native-0.2.9.tgz)
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.9/SHA256SUMS.txt)

## 新增与调整

- `/codex-cli-status` 命令改为可选注入：插件自身只声明 `llm`、`subprocess`，在宿主提供 `ctx.inject` 时通过子作用域等待 `commands`，因此 cua-mcp / minimal 等没有 commands 服务的 profile 仍可注册适配器；旧宿主或测试 mock 仍走同步 `ctx.commands.register` 路径，命令注册失败时继续回滚主资源。
- 实现 `LlmAdapter.prepareCall(provider, model, signal)`：在解析模型前捕获 `readPreferences(open)` 与 `bridgePreferences()`，返回绑定该配置代际的 `stream`；直接调用 `stream(options)` 仍实时读取当前配置。`signal` 在等待前后均检查取消。
- 实现 `LlmAdapter.imageRequestPricing(provider, model)`：同步读取当前模型目录缓存与 `imageDetail` 偏好，零 I/O；仅文本模型、`low` 细节度、`offloaded` 图片及 OpenAI/Codex 2048px / 768px 短边 / 512px tile 规则分别给出与 `LlmImageRequestPricing` 契约一致的 `{ visualTokens, text }`。主机图片文本辅助函数通过命名空间导入探测，旧 peer 缺失时使用清晰回退文本。
- `system-prompt/assemble` 步骤跟踪在 `context.agent` 缺失时回退 `context.toolStep.agent`，避免只带 toolStep 的组装上下文丢失工具面。
- 带 `options.purpose` 的辅助调用（如 DSH 0.3 的 session-title / compaction）不再读取或写入主会话的 parked Codex 线程，仍可使用 warm pool；其 bridge 路由绑定 `sessionId: null`，不会把辅助请求计入主会话的 billion-context `x-bili-plugin-conversation` 头。下一轮主对话继续复用原 parked 线程。
- 已确认与 DSH `0.3.0-rc.2`（`@deepseek-ai/dsh-llm` `0.3.0-rc.2`）及 `codex-cli 0.177.4` 的接口兼容；`engines.dsh`、peer 范围、schemastery 范围、patch 与文件白名单结构未扩大。

精确安装命令：

```bash
npm install dsh-codex-cli-native@0.2.9
```

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和 [依赖许可审计](licensing.md)。DSH peers、宿主 UI、React 及桥接参考来源各自的版权和许可全文继续保留。

可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，不是纯标准 MIT；插件继续保留显著出处及完整条款。Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，也不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。

## 验收口径

2026-12-15 在 macOS arm64 上完成本轮验收：

- 普通 Node `node --test`：**266 tests / 265 pass / 0 fail / 1 skip**（约 6.72 秒）。跳过的单项是需要显式 `DSH_TEST_CODEX_EXECUTABLE` 的隔离真实 CLI 初始化测试。
- 使用 DSH `0.3.0-rc.2` App Electron 运行时、真实 `@deepseek-ai/dsh-llm` / `@deepseek-ai/schemastery` peers，并显式设置 `DSH_TEST_CODEX_EXECUTABLE` 指向 `codex-cli 0.177.4`：**266 tests / 266 pass / 0 fail / 0 skip**（测试报告约 6.78 秒，进程墙钟约 6.89 秒）。
- `npm pack --dry-run --ignore-scripts` 通过；归档文件清单、版本与白名单以实际 dry-run 输出为准。
- 既有 DSH `0.2.3-alpha.4` 验收基线保留；本版声明范围未变化，新增接口均做了缺失能力回退。CLI 测试只在临时隔离目录初始化并确认未登录，不读取现有账号或发送模型请求。

本版本只声明 DSH 接口兼容性；实际可用性仍取决于宿主提供匹配的 `@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`、Codex CLI 和用户配置。未在本说明中扩大真实账号聊天、全部模型或 Windows 验收范围。
