# dsh-codex-cli-native 0.2.12

本版修正了客户端版本和来源标记。插件仍通过 `codex app-server` 工作，不改工具权限、模型或宿主配置。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- 同版归档：[dsh-codex-cli-native-0.2.12.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.12/dsh-codex-cli-native-0.2.12.tgz)
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.12/SHA256SUMS.txt)

## 主要变化

- 版本：每次打开客户端，先对实际选中的 CLI 执行 `--version`，再把解析出的版本用于本次 app-server 初始化；不缓存，也不回退到插件版本。异常输出、非零退出、超时或读取失败时以 `CODEX_CLI_VERSION_UNAVAILABLE` 停止，不启动 app-server、不发送错误版本。
- 客户端名：app-server `initialize` 的 `clientInfo.name` 改为官方非交互入口名 `codex_exec`，版本取所选 CLI 的 `--version`；这是与官方标识对齐，插件不直接运行 `codex exec`，也不代表 TUI 或 Desktop。
- 中继与本地 MCP：可选 `billion-context` 中继来源标记改为 `codex_exec`；本地回环 MCP 的 `serverInfo.name` 改为 `host_tools`，`serverInfo.version` 如实取插件 `package.json` 的版本，不冒充 CLI 版本。

精确安装命令：

```bash
npm install dsh-codex-cli-native@0.2.12
```

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，未改成纯标准 MIT；Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
