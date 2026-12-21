# dsh-codex-cli-native 0.2.17

## 客户端标识、默认加速与启动/桥接链路优化

- 客户端与链路标识：将 `initialize` 的 `clientInfo`（`name` / `title`）、环境变量 `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` 及 `billion-context` 中继来源标记统一为 `Codex Desktop`，版本号仍从所选 Codex CLI 的 `--version` 动态读取。
- 默认配置与传输选择：默认 `speedMode` 调整为 `fast`、默认 `transport` 调整为 `auto`。在 `auto` 模式下，若自定义 Provider 已在 `config.toml` 原生配置 `service_tier = "priority"` / `"fast"` 且未启用 `billion-context` 中继，不再绕行本地 HTTP Fast 补写中继。
- 启动预检与热路径优化：`readCodexVersion` 按文件 `(mtimeMs, size)` 缓存；`createOpen` 并发执行可执行文件解析、版本探测、目录检查与条件配置读取；`ensureDirectToolCatalog` 增加基于 `(mtimeMs, size)` 与 `fetched_at` TTL 的内存缓存；`stream` 并行准备首轮尾部与客户端获取，并在缓存失效时并发查询账户与模型目录，同时对高频 delta 下的空闲计时器重置做节流。
- 中继与桥接延迟：为回环 MCP / 中继监听连接及上游转发 socket 开启 `TCP_NODELAY`，并将 Fast `service_tier` 注入与 `billion-context` 重复工具裁剪合并为单次 JSON 处理，非目标请求直接透传原缓冲。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.17
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.17/dsh-codex-cli-native-0.2.17.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.17/SHA256SUMS.txt)。社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
