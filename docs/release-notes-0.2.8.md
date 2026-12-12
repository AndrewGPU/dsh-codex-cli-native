# dsh-codex-cli-native 0.2.8

本版本扩大 DSH 宿主兼容范围，并修正 DSH 0.3 的图片请求协议适配；Codex CLI、鉴权、工具权限和发布许可边界不变。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- Release：[v0.2.8](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/tag/v0.2.8)
- 同版归档：[dsh-codex-cli-native-0.2.8.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.8/dsh-codex-cli-native-0.2.8.tgz)
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.8/SHA256SUMS.txt)

- 宿主兼容范围新增 DSH `0.3.0-rc.1` 起的 `0.3.x`，上限为下一个主版本 `0.4.0`；保留已验收的 DSH `0.2.3-alpha.4` 分支及旧版稳定范围。
- 图片请求同时携带旧版 `maxBytes` 与 DSH 0.3 的 `maxImageBytes` / `imageTargetBytes`，旧宿主继续使用原字段，新宿主使用新版字段；适配器的 `imageRequestTarget` 也返回同一预算。
- MCP 工具结果中的图片投影使用同一双字段请求目标，避免 DSH 0.3 的附件存储因缺少新版预算字段而拒绝请求。
- 新增针对 DSH 0.3 图片预算字段的适配器与 MCP 桥断言；发布测试继续校验宿主 peer 外置、版本声明一致和精确文件白名单。

精确安装命令：

```bash
npm install dsh-codex-cli-native@0.2.8
```

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和 [依赖许可审计](licensing.md)。DSH peers、宿主 UI、React 及桥接参考来源各自的版权和许可全文继续保留。

可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，不是纯标准 MIT；插件继续保留显著出处及完整条款。Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，也不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。

## 验收口径

2026-12-13 使用新版 DSH `0.3.0-rc.1` macOS arm64 构建、真实 `@deepseek-ai/dsh-llm` / `@deepseek-ai/schemastery` peers 和隔离官方 Codex CLI，插件全套 **258 tests / 258 pass / 0 fail / 0 skip**（约 6.7 秒）。同一套测试在 DSH `0.2.3-alpha.4` Electron Node 宿主下也为 **258 / 258 / 0 / 0**。CLI 测试只在临时隔离目录初始化并确认未登录，不读取现有账号或发送模型请求。

本版本只声明 DSH 接口兼容性；实际可用性仍取决于宿主提供匹配的 `@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`、Codex CLI 和用户配置。未在本说明中扩大真实账号聊天、全部模型或 Windows 验收范围。
