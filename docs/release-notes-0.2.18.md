# dsh-codex-cli-native 0.2.18

## 增量合并计量、尾部计量复用、供应商切换与握手版本回退

- 已排队增量：背压消费者取走首项后合并同流相邻的已排队 `item/agentMessage/delta` 时，1024 字节合并上限仅按 `params.delta` 载荷计费，不再重复计入 96 字节事件封装开销，并复用入队时已算出的大小而不重扫文本；原始 2048 事件 / 16 MB 帧限制保持不变。
- 复用尾部计量：首轮 `serialize` 的 `turnInputWireBytes` 随 `tail` 传入回放计划；preserved-all 路径判断中继整轮上限时直接复用该计量，仅在缺失 `tail.turnInputWireBytes` 时回退到 `jsonWireBytes(plan.turnInput)`，避免对已计量的当前输入再次序列化。
- 供应商切换：warm 客户端池的配置签名改为 JSON 数组，纳入 `modelProvider`、上游 `kind` / `provider` / `baseUrl`、排序后的 `mcpServers` 与工具超时签名；同一上游地址和模式下切换到另一 Provider 时会新开客户端，不再复用旧 Provider 的 warm 连接。
- 握手版本回退：官方桌面内置 CLI（默认 wrapper 或同包直接二进制）的握手版本优先读取外层 `/Applications/ChatGPT.app/Contents/Info.plist` 的 `CFBundleShortVersionString`，仅在 `CFBundleIdentifier` 为 `com.openai.codex` 且版本为合法 `x.y.z` 时采用；独立 CLI、非官方标识、非 XML 或读取/解析失败时回退到所选 CLI 的 `--version`。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.18
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.18/dsh-codex-cli-native-0.2.18.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.18/SHA256SUMS.txt)。社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
