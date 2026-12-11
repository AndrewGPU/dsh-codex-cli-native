# dsh-codex-cli-native 0.2.7

本版本增加 npm 分发及市场安装兼容元数据，不改变对话、鉴权或工具权限逻辑。`v0.2.6` 仍为首个正式 GitHub Release；其标签和附件不移动、不替换。

- 仓库：[AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)
- npm：[dsh-codex-cli-native](https://www.npmjs.com/package/dsh-codex-cli-native)
- Release：[v0.2.7](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/tag/v0.2.7)
- 同版归档：[dsh-codex-cli-native-0.2.7.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.7/dsh-codex-cli-native-0.2.7.tgz)
- 校验文件：[SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.7/SHA256SUMS.txt)

## 分发与安装变更

- 移除 `private: true`，声明公开 npm registry；真实仓库、MIT、bundle patch 和精确运行文件白名单保持一致。
- npm 包名为 `dsh-codex-cli-native`，可用 `npm install dsh-codex-cli-native@0.2.7` 获取精确版本。普通 npm 下载不自动登记到运行中的 DSH；优先使用已收录并同步的市场入口，或在 DSH 添加已下载的 bundle 目录。
- 两项宿主 peer 在安装器层面声明 optional，避免 npm 在空目录自动复制一套 DSH。运行时仍须由真实兼容宿主提供，`engines.dsh` 和 peer 版本范围未放宽。
- dshmarket 支持固定 Release tarball；dsh-m 须选用已关联的 npm 版本，不能继续依赖本仓库 64 位 SHA-256 的 GitHub 安装路径。npm 发布、社区 npm 映射、PR 合并、市场缓存和真实安装是分别核验的环节，不将共享目录误写为自动兼容。
- 新增 npm 发布配置、宿主 peer 边界和安装文档一致性保护测试。npm 与 GitHub Release 应使用同一个经审查的归档。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，`Copyright (c) 2026 andrew`；保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和 [依赖许可审计](licensing.md)。DSH peers、宿主 UI、React 及桥接参考来源各自的 MIT 版权和全文继续保留。

可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**，不是纯标准 MIT；README 顶部显著出处及完整条款不变。Codex 同版公开源码为 Apache-2.0 且带 NOTICE；本插件仅调用外部程序，**不分发其代码或二进制**，也不捆绑 DSH、React、ChatGPT.app、代理、模型或用户配置。增加 npm 分发不扩大对外部程序、账号、服务或商标的授权。

## 使用前置与验收口径

用户仍须另行安装兼容的 DSH 和官方 Codex CLI，并在 CLI 自身环境完成鉴权；必要时在插件中填写 CLI 路径。`billion-context` 非必需。不上传或附带维护者账号配置、API Key、登录凭据及聊天记录。

2026-12-12 在真实 DSH `0.2.3-alpha.4` peers / Electron Node `24.22.3` 环境完整回归：**258 tests / 258 pass / 0 fail / 0 skip**（约 6.8 秒）。发版仍须检查 npm / Release 归档及完整性，在独立 profile 验证安装、bundle 登记、配置组合与入口导入。CLI 测试仅临时 `CODEX_HOME` 初始化 / 未登录，不读取现有账号或发真实模型请求；不将其视为真实账号聊天、Windows 或全部模型验收。

最终提交、实际测试结果、npm 版本可用性及附件摘要写入 Release 正文和独立发布记录，不将归档自身摘要回填到被归档的文件中。社区审核与同步状态以实际上游为准。
