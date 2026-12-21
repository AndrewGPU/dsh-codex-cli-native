# dsh-codex-cli-native 0.2.19

## 回放计划免计量与相同快照快返

- 回放计划免计量：`buildHistoryReplay` 新增 `measureKeptTokens` 选项（默认 `true`，既有调用与返回值语义不变）。`planFreshReplay` 的两处调用传入 `false`，preserved-all 路径不再计算回放计划未使用的 `keptTokens`（该字段为 `undefined`），省去一次整段历史 unit 的 token 折算；非 preserved-all 路径与尾部输入计量不变。
- 相同快照快返：流式输出 `append` 在已有块与快照同类型且快照值等于当前累计值时直接返回，跳过对长文本的前缀判断与切片，避免重复扫描已完整累计的内容；仅在 `old`、`snapshot` 同时存在且类型与值完全相等时命中，正常增量、前缀校验和协议错误路径不变。
- 适用边界：两项改动只减少本机回放准备与快照收敛中的字符串处理开销，不改变发给 CLI 或上游的请求内容与线协议，不承诺端到端或远端提速。`src/launch.js` 未改动，冷启动与握手路径保持 0.2.18 原样。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.19
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.19/dsh-codex-cli-native-0.2.19.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.19/SHA256SUMS.txt)。社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
