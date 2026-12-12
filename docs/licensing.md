# 依赖、来源与公开分发许可审计

核对日期：2026-12-12。对象：`dsh-codex-cli-native` `0.2.6` 的首次发布、`0.2.7` 的 npm 分发配置补充及 `0.2.8` 的 DSH 0.3 兼容修订，以及实际 macOS DSH `0.2.3-alpha.4` 的依赖和新版 DSH `0.3.0-rc.1` 的源码接口核对。本文是基于明确分发边界的工程许可检查，不是对全部代码权属、所有宿主版本、App 再分发或服务条款作出的法律保证。

## 1. 结论及适用范围

- 本轮按维护者要求为插件自有代码补齐标准 [MIT 许可证](../LICENSE)，包内 SPDX 标识为 `MIT`。MIT 允许使用、修改、公开发布及分发，条件是保留版权和许可声明。第三方权利不因根许可或 Git 提交身份变化而转移。
- 两项实际后端 peer、宿主 UI 和 React 均已核对为 MIT；桥接参考来源也附 MIT 全文。发现的实质注意项是可选 `billion-context` 的产品出处附加条款，已在 README 显著致谢并完整保留条款，不将其误记为纯标准 MIT。基于当前“只分发本插件”的边界，没有发现必须替换的依赖，不为“修许可”而盲目更换宿主接口。
- 分发方式仍是**仅分发本插件**。不把宿主、React、外部 CLI / App、模型目录、账号数据或代理实现打进源码或归档。对一个独立程序的协议调用，不等于取得或正在行使该程序的再分发权。
- 第三方原始版权及 MIT 文本见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。如果未来加入第三方 SDK、复制代码、引入 npm runtime dependencies 或捆绑二进制，必须重新核查相应精确版本及传递依赖，不能沿用本次外置分类。

## 2. 实际依赖与分发边界

| 组件 | 本次可核对版本 / 使用方式 | 许可证据与判断 | 是否随插件分发 |
| --- | --- | --- | --- |
| 本插件实现、语言文件及简单终端 SVG | `0.2.6` / `0.2.7` / `0.2.8`；本仓库运行文件 | 本次为自有内容添加根 MIT；未把其他软件、账号或商标纳入授权 | 是 |
| `@deepseek-ai/dsh-llm` | 实际宿主 `0.2.3-alpha.4`，并核对新版源码 `0.3.0-rc.1`；继承 / 使用宿主 `LlmAdapter` API | 实际发行包的 `package.json` 声明 MIT，`LICENSE` 为 `Copyright (c) 2026 DeepSeek` | 否，宿主 peer |
| `@deepseek-ai/schemastery` | 实际宿主 `3.20.0-alpha.3`，新版源码 `3.20.0`；配置 Schema API | 实际发行包的 `package.json` 声明 MIT，`LICENSE` 为 `Copyright (c) 2021-present Shigma` | 否，宿主 peer |
| React | 实际前端 `19.3.1`；通过 ModuleLoader 的 `require('react')` 使用 | 实际 `dsh-client-ui-react/lib/client.react.js` 含 Meta MIT 头及 `exports.version` 字面值；精确 `v19.3.1` 许可全文已核对，不从后端根 React 包缺失推断 | 否 |
| DSH 客户端 UI 模块及 React 提供模块 | 实际宿主各为 `0.2.3-alpha.4`；注入 UI 服务 / 提供 ModuleLoader 模块 | 四项 UI inject 及 `dsh-client-ui-react` 的实际 `LICENSE` 均为 MIT / 2026 DeepSeek，全文与 `dsh-llm` 一致；不把 DeepSeek 版权误归给 React | 否 |
| DSH Desktop / Node.js / Electron | DSH `0.2.3-alpha.4`，干净构建提交 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`；用户独立安装 | 同构建 DSH 自有源码根许可及实际 `@deepseek-ai/dsh` 为 MIT / 2026 DeepSeek；不能扩张为整个 Electron App 及其所有第三方组件的授权 | 否 |
| 官方 Codex CLI | 用户另备 `0.177.0-alpha.2.1` 二进制；本机 JSON-RPC / app-server 协议 | 同版公开源码 tag `rust-v0.177.0-alpha.2.1` 为 Apache-2.0 且带 NOTICE；实际 ChatGPT.app 捆绑整体的许可 / 构建映射仍不能由版本相同推断 | 否 |
| `billion-context` | 实际安装包 `0.1.219`，可选独立回环 HTTP 服务；未另核运行进程是否来自此副本 | 实际 LICENSE 为 MIT 正文 + 产品可见出处附加条款；README 显著注明使用并链接 `billion-context` 及相关 `acp-kernel` 出处，完整条件保留于第三方声明 | 否 |
| `dsh-agy-link` | 本机可核对发行版 `0.6.158`；配置及文档中明确的桥接设计参考 | 实际发行包随附 MIT，`Copyright (c) 2026 dsh-agy-link contributors`；已保守完整保留声明，不抹去原权利人 | 不捆绑其包或资源，保留参考署名 |

本仓库没有 `dependencies`、`devDependencies` 或 vendored SDK，也没有构建 / 安装脚本。运行文件的外部导入只有两项后端宿主 peer、前端宿主 React，以及 Node 内建模块；其他相对导入指向本仓库文件。MCP / JSON-RPC 协议名、消息字段及运行时读取的模型数据不是本次复制分发第三方 SDK 的证据。

`0.2.7` 仅增加 npm / 市场分发元数据、说明和保护测试；`0.2.8` 增加 DSH 0.3 图片请求字段兼容，不新增运行依赖或捆绑内容。两个宿主 peer 在安装器层面标为 optional，以避免 npm 自动复制宿主，并未移除运行时 API 要求。npm 与 GitHub 安装归档都保留同样的 MIT、第三方全文和显著出处要求；新增分发渠道不扩大第三方再分发权，也不包含用户配置。

## 3. 可复核的本机证据

下列路径使用逻辑根目录，避免把维护者个人目录写进公开材料。`DSH_INSTALL_ROOT` 为目标桌面发行包内的 DSH 运行目录，`DSH_PROFILE` 为实际用户插件 profile。

| 证据 | 许可文件 SHA-256 |
| --- | --- |
| `DSH_INSTALL_ROOT/node_modules/@deepseek-ai/dsh-llm/package.json` 与同目录 `LICENSE` | `ebb4f09972aee8608be255debaf78451a68e95c290f55c240dec2ecfa16ea6be` |
| `DSH_INSTALL_ROOT/node_modules/@deepseek-ai/schemastery/package.json` 与同目录 `LICENSE` | `034fb52b1d57360ecbae6cb1632a88f86fd7c3d3f5631a5f082710203dda0be7` |
| `DSH_PROFILE/node_modules/dsh-agy-link/package.json` 与同目录 `LICENSE` | `d91e234d88a2351a1189d20d2b9d1b4e809498b825b7616183d4138a4ad2638b` |

两项 peer 的实际包元数据均指向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，分别为 `packages/llm/llm` 和 `vendor/schemastery`；参考来源为 [dsh-agy-link](https://github.com/amlyczz/dsh-agy-link)。版本与许可结论来自本次实际发行包，不把上游默认分支或一个相似包的声明冒充已安装版本证据。

进一步证据如下，均已由主智能体复核实际版本 / 许可头或完整文本，而非仅采用子智能体结论：

- 四项实际 UI 注入包为 `@deepseek-ai/dsh-client-ui-plugin-manager`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-model-selection`；另核对了提供 React 的 `@deepseek-ai/dsh-client-ui-react` 和 `@deepseek-ai/dsh`。六包均为 `0.2.3-alpha.4`，其 MIT 全文的 SHA-256 均与上表 DeepSeek 文本一致，未见包级 NOTICE。
- React bundle 的实际位置为 `DSH_INSTALL_ROOT/node_modules/@deepseek-ai/dsh-client-ui-react/lib/client.react.js`，包含 `Copyright (c) Meta Platforms, Inc. and affiliates.`、MIT 许可指向及 `exports.version` 的 `19.3.1` 字面值；完整许可来自 [React 精确 v19.3.1](https://github.com/facebook/react/blob/v19.3.1/LICENSE)。
- 实际桌面根元数据的 `dshBuildCommit` 为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`、`dshBuildDirty` 为 `false`；该 [DSH 精确构建源码的 LICENSE](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/LICENSE) 已取得，内容与实际 DeepSeek MIT 全文一致。桌面运行目录本身缺根许可文件不等于该项目自有代码未知，但也不能因此为整份含第三方组件的 App 签发单一 MIT 再分发结论。
- 本机 Codex 的 `codex-package.json` 确认 `0.177.0-alpha.2.1`；同版源码 [Cargo.toml](https://github.com/openai/codex/blob/rust-v0.177.0-alpha.2.1/codex-rs/Cargo.toml) 的版本及 `license = "Apache-2.0"` 已核对。[LICENSE](https://github.com/openai/codex/blob/rust-v0.177.0-alpha.2.1/LICENSE) SHA-256 为 `d17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc`；[NOTICE](https://github.com/openai/codex/blob/rust-v0.177.0-alpha.2.1/NOTICE) SHA-256 为 `9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915`，含 `Copyright 2025 OpenAI`、Ratatui MIT、Florian Dehau / The Ratatui Developers 的归属。未来复制分发时应遵守 Apache-2.0 第 4 节，当前插件不分发其源码或二进制，不把外部调用误写为需要将插件改成 Apache。
- `DSH_PROFILE/node_modules/billion-context/package.json` 为 `0.1.219`；实际 [billion-context LICENSE](https://github.com/ranxianglei/billion-context/blob/master/LICENSE) 含 `Additional Term — Attribution on Product Surfaces`，本机全文 SHA-256 为 `f27574cd3f4b0b4877da2869953945d66d76a665e7ebb9320a5e87aa76f7ab58`。该公开分支当前全文与本地安装版一致，但分支可变，因此以本机实际安装版和摘要为主要版本锚，不把包字段的 `MIT` 当作完整条款。

上游取证未能使用已配置的 web-fetch provider 或 GitHub MCP，随后通过只读官方 raw HTTPS 获取上述精确 tag / 构建文本。没有执行未知代码、读取账号凭据或修改上游内容。

## 4. 来源、署名与剩余权属责任

- 检查了当前导入、文件列表、源码中的来源 / 许可提示，以及相关文件的新增历史；这不是全网代码克隆或权属鉴定。维护者仍须对自己加入的内容拥有可分发权，不能将未知来源代码简单改名后套用 MIT。
- 当前配置与说明明确写有桥接“仿 dsh-agy-link”，因此在桥源码注释及第三方声明中保留来源，并随包保留该项目的完整 MIT 版权及免责条款；无需为这个已获宽松授权的参考设计更换桥实现。
- 历史提交的 author / committer 曾统一修改；该操作只改变 Git 身份元数据，不产生版权转让、撤销原署名义务或使缺失许可自动生效。本次不再改写历史，不把改写后名字作为全部代码权属证明。
- 用户实际使用的账号、订阅、代理、模型及自定义上游仍受各自条款约束。本插件 MIT 不表示 OpenAI 或其他服务商允许某种账户转售、访问转移或商业模式。

## 5. 已采取的修复与发版门禁

1. 根 `LICENSE` 与包内 `license: MIT` 对齐；README、发布指南及 Release notes 不再声称本插件仍为未授权状态。
2. `THIRD_PARTY_NOTICES.md` 保留已核对的上游版权、MIT 全文及 `billion-context` 完整产品出处附加条款；README 顶部显著说明可选集成使用 `billion-context`，并保留 `acp-kernel` 相关出处及项目链接。根 MIT 不覆盖第三方软件和服务。
3. `package.json` 精确白名单包含 `LICENSE`、`THIRD_PARTY_NOTICES.md` 和本文，不纳入整个宿主目录或 `node_modules`。
4. 根忽略规则继续排除账号配置，并补充生成的 `dsh-model-catalog.json` / `models_cache.json`；忽略规则不替代实际归档审查。
5. 增加许可保护测试：检查 SPDX 与许可一致、许可材料进入白名单，以及参考桥 MIT 文本与外部依赖边界未丢失。新增运行依赖或 vendored SDK 会要求重新审查，不会静默继承“零捆绑依赖”的结论。
6. 每次发版检查实际 `npm pack --ignore-scripts` 产物：保留全部许可材料，拒绝账号 / 模型目录、宿主 / CLI 二进制和无关文件；源码、声明或许可变化后必须重新打包、计算摘要，不能复用旧候选包。

维护者已指定 [AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)，公开源码、反馈入口及社区投稿模板使用该地址。实际提交、tag、归档及摘要以 [GitHub Releases](https://github.com/AndrewGPU/dsh-codex-cli-native/releases) 为准；社区审核、市场同步和独立 profile 安装是不同验收环节。发布操作不扩大本审计的许可结论，也不能替代市场安装验收。
