# dsh-codex-cli-native 0.2.6

通过用户本机另行安装的官方 Codex CLI，为 DeepSeek Harness 提供独立的 `codex-cli-native` 对话路由，支持 DSH 工具和图片输入。本插件自有代码采用 **MIT**。

本文件记录该版本的变更、许可边界与验收范围。正式 GitHub Release 正文另附发布提交、实际附件大小及 SHA-256；这些值不回填到被归档包含的文件中，避免提交或归档摘要自引用。市场收录须另行审核，发布 Release 不等于已经上架。

## 来源与下载

| 项目 | 内容 |
| --- | --- |
| 维护者 | andrew <freegpu1@gmail.com> |
| 公开仓库 | [AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native) |
| 源码版本 | [v0.2.6](https://github.com/AndrewGPU/dsh-codex-cli-native/tree/v0.2.6)；完整提交以正式 Release 的发布记录为准 |
| GitHub Release | [v0.2.6 发布页](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/tag/v0.2.6) |
| 安装归档 | [dsh-codex-cli-native-0.2.6.tgz](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.6/dsh-codex-cli-native-0.2.6.tgz) |
| 摘要文件 | [SHA256SUMS.txt](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.6/SHA256SUMS.txt)；安装前核对归档的 SHA-256 |
| 许可证 | 插件自有代码为 [MIT](../LICENSE)，版权为 `Copyright (c) 2026 andrew`；第三方权利另见下文 |

## 变更

- 模型目录补丁清除 `multi_agent_version` 及相关协作配置，避免 Codex 原生子代理工具介入 DSH 工具循环；仍保留越界动作的 fail-closed 行为。
- 修正 `@deepseek-ai/dsh-llm` peer 与 `engines.dsh`，明确包含已验收的 DSH `0.2.3-alpha.4`，两处范围保持一致。
- 扩展 Schemastery peer，使其包含已验收宿主提供的 `3.20.0-alpha.3`；声明兼容范围不等于每个版本均已实测。
- 修复 MCP 集成测试桩：先完成一次性的 `codex debug models` 输出和退出，再启动 app-server；增加模型目录补丁、启动顺序和进程清理断言，保留隐藏工具不可执行及 initiator 上下文断言。
- 补齐真实仓库、主页、反馈地址、MIT 全文、第三方声明和依赖许可审计，并增加发布材料一致性及许可保护测试。
- 补齐 GitHub 归档发布和社区市场投稿材料。插件以 JavaScript 源码交付，无需构建，无安装脚本；保留 `private: true`，不发布 npm。

## 许可与依赖审计

- **本插件自有代码为标准 MIT**：允许商用、修改和分发，须保留版权及完整许可；见 [LICENSE](../LICENSE)。不将根 MIT 扩展到第三方代码、外部程序、商标、账户或服务。
- 实际核对的 DSH peers / UI 模块和 React 均为 MIT；保留 DeepSeek、Shigma、Meta 及桥接参考来源 `dsh-agy-link` 的原版权及许可全文。
- 启用可选上下文压缩中继时使用 [billion-context](https://github.com/ranxianglei/billion-context)，相关内核出处为 [acp-kernel](https://github.com/ranxianglei/acp-kernel)。已核对的 `billion-context 0.1.219` 为 **MIT 正文 + 产品可见出处附加条款**，不是纯标准 MIT；显著致谢和完整附加条款均随文档保留。该可选外部服务不随插件分发。
- 同版公开 Codex 源码 `rust-v0.177.0-alpha.2.1` 为 Apache-2.0 且带 NOTICE；本插件仅通过本机子进程协议调用用户另备的 CLI，不分发其代码或二进制。不能据版本相同推断整个 ChatGPT.app 捆绑发行物的再分发权。
- 在本次“仅分发插件，不捆绑宿主、React、CLI / App、代理实现、模型目录或账户”的范围内，未发现必须替换的依赖许可冲突。未来引入 SDK、复制代码或捆绑二进制时须重新审计。

完整证据与分发边界见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和 [依赖许可审计](licensing.md)。这是一项工程许可检查，不是对所有权或外部服务条款的法律保证。

## 验收范围

- 2026-12-12，macOS DSH `0.2.3-alpha.4` 的 Electron Node `v24.22.3`，使用真实宿主 peers。最终测试命令与计数记录于正式 Release 的发布记录。
- 新增发布材料一致性测试后完整复验：**256 tests / 256 pass / 0 fail / 0 skip**（约 6.8 秒）。正式 Release 另附可复核的最终发布验收记录。
- 已有 45 个标准 SemVer 边界及实际宿主 peer 版本检查通过；归档须逐文件与发布源码比对，确认许可材料、语言文件、图标与 bundle patch 齐全。
- 真实 CLI 测试使用 `codex-cli 0.177.0-alpha.2.1`、临时 `CODEX_HOME` 和文件凭据存储，仅验证初始化 / 未登录；未读取现有账号、未发送模型请求。
- 不将以上记录描述成真实账户聊天、所有模型、Windows 或独立 profile 市场一键安装的验收。社区 YAML 的本地校验也不等于上游 CI、审核、合并或市场同步通过。

## 安装与已知限制

1. 用户先通过可信官方渠道安装 Codex CLI，并自行完成账号或 Provider 配置。本插件不下载 CLI，不代登录，不提供模型额度。
2. 社区条目合并并同步到 **dsh-market / dsh-m** 后，搜索 `dsh-codex-cli-native`，核对仓库、版本及兼容性，再点击安装并按宿主提示重载或重启。社区审核状态以收录 PR 为准。
3. 尚未收录时，可使用本 Release 的受审查归档或固定 tag 源码，展开后在 DSH 的插件入口加载目录；JavaScript 源码无需编译。不要把 GitHub 网页或归档 URL 误当作本地目录。
4. 安装后运行 `/codex-cli-status`，再选择 **Codex CLI Native**。host peers 由 DSH 提供，插件无 npm runtime dependencies；`billion-context` 可选，未运行时自动降级直连。
5. 当前宿主 format-1 的 Git source 只接受 40 位 SHA-1；本仓库远端使用 SHA-256，不能截断或伪造提交值。社区使用上面的版本化 Release tarball，不据此承诺原生 Discover 的 Git 安装支持。

分发时保留本插件 MIT 全文及第三方声明，不附带凭据、模型目录、宿主、CLI 或 App 二进制。更多安装与发版步骤见 [README](../README.md) 和 [发布指南](releasing.md)。
