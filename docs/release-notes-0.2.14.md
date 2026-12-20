# dsh-codex-cli-native 0.2.14

本版减少重复的模型目录探测与大消息解析开销，并修正自定义未列出模型缓存对供应商切换的核对。插件仍通过 `codex app-server` 工作，不改工具权限或宿主配置。以下优化仅针对所列环节，不承诺整体或生成速度提升；发布状态以实际 tag、Release 附件与 npm registry 为准。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- 同版归档：[dsh-codex-cli-native-0.2.14.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.14/dsh-codex-cli-native-0.2.14.tgz)（实际发布后可用）
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.14/SHA256SUMS.txt)（实际发布后可用）

## 主要变化

- 启动模型清单：成功且非空的 CLI 模型探测结果可在短时内复用，前提是 CLI 路径、版本及 `codexHome` 配置/鉴权签名一致；失败或空结果不缓存，沿用原有回退。
- 自定义未列出模型：有效目录中未列出的自定义模型名会在短时内记住，同一供应商连续调用不再重复执行模型发现，且该名称不会混入模型列表。若同目录切换了 `modelProvider`，会先核对并重新读取目录，再解析真实能力；显式失效目录（如模型刷新）后重新发现。
- 大消息分块：尚未收齐换行的消息块不再被重复扫描和切片，降低多块消息的行解析开销。

精确安装命令（npm 实际发布该版本后可用）：

```bash
npm install dsh-codex-cli-native@0.2.14
```

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)、[依赖许可审计](licensing.md)及原有第三方出处。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，未改成纯标准 MIT；Codex 仍由用户另行安装，本插件仅调用外部程序，**不分发其代码或二进制**，不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。
