# npm、GitHub 发布、社区收录与自定义索引

本指南面向插件作者；终端用户先看 [README 安装入口](../README.md#安装入口终端用户)。下列环节相互独立：

| 目标 | 由谁操作 | 交付物 / 入口 |
| --- | --- | --- |
| 安装并使用 | 用户 | DSH 插件目录或市场条目；另行准备 Codex CLI 与鉴权 |
| npm 分发 | 有发布权限的作者 | registry 中的 `dsh-codex-cli-native` 精确版本、完整性摘要及公开仓库元数据 |
| 发布源码与安装归档 | 作者 | 公开 GitHub 仓库、固定提交、Release `.tgz` |
| 社区收录 | 作者提 PR，社区维护者审核 | awesome-dsh-plugin 的单条 YAML；市场同步后才可搜索 |
| 自定义原生索引 | 作者维护，用户自行添加 | DSH format-1 JSON；不是社区 YAML |

## 1. 本项目的发布边界

- 当前包版本为 `0.3.7`，已移除 `private: true`，`publishConfig` 固定公开发布到 `https://registry.npmjs.org/`；`v0.2.6` 保留为首个正式 Release，不能移动其 tag 或替换附件。公开仓库为 [AndrewGPU/dsh-codex-cli-native](https://github.com/AndrewGPU/dsh-codex-cli-native)，`origin` 为 `git@github.com:AndrewGPU/dsh-codex-cli-native.git`。源码、Release 和社区收录是独立步骤；实际发布以 GitHub tag、Release 附件和收录 PR 为准，不用本指南推断审核状态。
- 代码以 JavaScript 源码交付，不需编译；没有 npm runtime `dependencies`，无安装脚本。`@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery` 是由 DSH 提供的 host peers，不应打包一套宿主替代品。两项 `peerDependenciesMeta.optional: true` 仅禁止 npm 自动补装宿主，不表示插件可以脱离宿主运行，兼容范围和实际导入仍须验证。
- 既有验收基线包含 DSH `0.2.3-alpha.4`；`0.2.9` 使用 DSH `0.3.0-rc.2` macOS arm64 构建完成接口和全套回归，对应 `dsh-llm` `0.3.0-rc.2`、schemastery `3.20.0`。现行 DSH 与宿主 peer 的完整范围以 `package.json` 为准，逐版验证边界见 [README 支持表](../README.md#dsh-支持版本)。**声明范围不等于范围内所有版本都已实测**；`0.2.9` 的验收目标是 `0.3.0-rc.2` 与 `codex-cli 0.177.4`，旧代际走缺失能力回退。后续发版仍须核对实际声明与验收记录。
- Codex CLI 二进制及鉴权由用户准备；本插件不下载 Codex、不代登录。`billion-context` 可选，未运行时自动降级直连。macOS `ChatGPT.app` 内 `codex-cli 0.177.4` 仅完成隔离初始化 / 无登录验收：显式设置 `DSH_TEST_CODEX_EXECUTABLE`，临时 `CODEX_HOME` 与 `cli_auth_credentials_store=file`，隔离真实 CLI 测试单项 1/1 通过，未读取现有账号或发送模型请求。这不等于实际账户聊天 / 所有模型实测，也不承诺 Windows 支持；旧版 `0.177.0-alpha.2.1` 的历史验收记录保留在早期发布说明中。
- 保留 `package.json` 的运行文件白名单：`index.js`、`client.js`、`src/`、`cordis.patch.yml`、`locale/`、`icon.svg`；另精确纳入 `LICENSE`、`THIRD_PARTY_NOTICES.md`、`docs/licensing.md`、本指南、`docs/market-entry.yml.example`、历史发布说明 `docs/release-notes-0.2.6.md`、`docs/release-notes-0.2.7.md`、`docs/release-notes-0.2.8.md`、`docs/release-notes-0.2.9.md`、`docs/release-notes-0.2.11.md`、`docs/release-notes-0.2.12.md`、`docs/release-notes-0.2.13.md`、`docs/release-notes-0.2.14.md`、`docs/release-notes-0.2.15.md`、`docs/release-notes-0.2.16.md`、`docs/release-notes-0.2.17.md`、`docs/release-notes-0.2.18.md`，`docs/release-notes-0.2.19.md`、`docs/release-notes-0.2.20.md`、`docs/release-notes-0.2.21.md`，`docs/release-notes-0.2.22.md`、`docs/release-notes-0.2.23.md`、`docs/release-notes-0.2.24.md`，`docs/release-notes-0.2.25.md`，`docs/release-notes-0.2.26.md`，`docs/release-notes-0.2.27.md`，`docs/release-notes-0.2.28.md`，`docs/release-notes-0.2.29.md`，`docs/release-notes-0.2.30.md`，`docs/release-notes-0.2.31.md`，`docs/release-notes-0.2.32.md`，`docs/release-notes-0.2.33.md`，`docs/release-notes-0.2.34.md`，`docs/release-notes-0.2.35.md`，`docs/release-notes-0.2.36.md`，`docs/release-notes-0.2.37.md`、`docs/release-notes-0.2.38.md`、`docs/release-notes-0.2.39.md`、`docs/release-notes-0.2.40.md`、`docs/release-notes-0.2.41.md`，`docs/release-notes-0.2.42.md`、`docs/release-notes-0.2.43.md`、`docs/release-notes-0.2.44.md`、`docs/release-notes-0.2.45.md`、`docs/release-notes-0.2.46.md`、`docs/release-notes-0.2.47.md`、`docs/release-notes-0.2.48.md`、`docs/release-notes-0.2.49.md`、`docs/release-notes-0.2.50.md`、`docs/release-notes-0.2.51.md`、`docs/release-notes-0.2.52.md` `docs/release-notes-0.2.53.md` 以及 `docs/release-notes-0.2.54.md`、`docs/release-notes-0.3.0.md` 、`docs/release-notes-0.3.1.md` 、`docs/release-notes-0.3.2.md`、`docs/release-notes-0.3.3.md` 、`docs/release-notes-0.3.4.md`、`docs/release-notes-0.3.5.md`、`docs/release-notes-0.3.6.md` 和当前 `docs/release-notes-0.3.7.md`，使许可文件及包内 README 的发布材料链接可用，不要扩大为整个 docs 目录；根目录的 `index.json` 是独立发现索引，不加入 npm 白名单。npm 仍会自动包含包元数据、README 等默认文件，必须检查实际归档。
- 从 `0.2.7` 增加 npm 分发；npm 与 GitHub Release 使用同一个经审查的 tarball。npm 版本不可重复发布，不能把修改后的元数据作为另一个 `0.2.6` npm 产物冒充原 Release。只有有权限的维护者能发布，登录 / 2FA / WebAuthn 应由维护者在 npm 官方界面完成，不在聊天或源码中传 Token。
- 许可核查发现 `billion-context` 实际为 MIT 正文 + 产品出处附加条款，不能仅按其包字段写成纯 MIT。发布时保留 README 的显著集成出处与 [第三方完整条款](../THIRD_PARTY_NOTICES.md)；仅外部调用 Codex 不表示获准重分发 ChatGPT.app 或其捆绑二进制。

## 2. 作者发布 GitHub 源码与归档

### 公开元信息：已确认

| 字段 | 当前状态 / 发布前操作 |
| --- | --- |
| `author` | 已填写 `andrew <freegpu1@gmail.com>`，与用户指定的提交身份一致 |
| `license` | 本插件自有代码已按本轮维护者要求采用 `MIT`，并添加根目录许可全文；保留 `THIRD_PARTY_NOTICES.md` 中的第三方权利及许可，发布前复查 [依赖许可审计](licensing.md)。根 MIT 不覆盖外部宿主、CLI、服务或第三方商标 |
| `repository` | 已填写 `{ "type": "git", "url": "git+https://github.com/AndrewGPU/dsh-codex-cli-native.git" }` |
| `homepage` | 已填写 `https://github.com/AndrewGPU/dsh-codex-cli-native#readme` |
| `bugs.url` | 已填写 `https://github.com/AndrewGPU/dsh-codex-cli-native/issues`，只读 GitHub 元数据已确认启用 Issues |

维护者已确认仓库地址和本插件 MIT 许可。首次推送前应检查远端已有历史，不能因本地曾改写提交身份而默认可以强推覆盖。2026-12-12 核对发现远端对象格式为 SHA-256、本地原历史为 SHA-1，不能直接 fetch / push 混用；发布时在独立 SHA-256 checkout 导入并核验本地历史，保留远端初始化提交，以非强推方式集成。原工作区及原提交不被覆盖。许可证及第三方声明随源码保留，来源或分发范围变化时须重新审查。

[社区投稿 YAML 示例](market-entry.yml.example) 、[0.3.7 发布说明](release-notes-0.3.7.md)、[0.3.6 发布说明](release-notes-0.3.6.md)、[0.3.5 发布说明](release-notes-0.3.5.md)、[0.3.4 发布说明](release-notes-0.3.4.md)、[0.3.3 发布说明](release-notes-0.3.3.md)、[0.3.2 发布说明](release-notes-0.3.2.md)、[0.3.1 发布说明](release-notes-0.3.1.md)、[0.3.0 发布说明](release-notes-0.3.0.md)、[0.2.54 发布说明](release-notes-0.2.54.md)、[0.2.53 发布说明](release-notes-0.2.53.md) 与 [0.2.52 发布说明](release-notes-0.2.52.md) 已填真实仓库、MIT 及审计边界；[0.2.51](release-notes-0.2.51.md)、[0.2.50](release-notes-0.2.50.md)、[0.2.49](release-notes-0.2.49.md)、[0.2.48](release-notes-0.2.48.md)、[0.2.47](release-notes-0.2.47.md)、[0.2.46](release-notes-0.2.46.md)、[0.2.45](release-notes-0.2.45.md)、[0.2.44](release-notes-0.2.44.md)、[0.2.43](release-notes-0.2.43.md)、[0.2.42](release-notes-0.2.42.md)、[0.2.41](release-notes-0.2.41.md)、[0.2.40](release-notes-0.2.40.md)、[0.2.39](release-notes-0.2.39.md)、[0.2.38](release-notes-0.2.38.md)、[0.2.37](release-notes-0.2.37.md)、[0.2.36](release-notes-0.2.36.md)、[0.2.35](release-notes-0.2.35.md)、[0.2.34](release-notes-0.2.34.md)、[0.2.33](release-notes-0.2.33.md)、[0.2.32](release-notes-0.2.32.md)、[0.2.31](release-notes-0.2.31.md)、[0.2.30](release-notes-0.2.30.md)、[0.2.29](release-notes-0.2.29.md)、[0.2.28](release-notes-0.2.28.md)、[0.2.27](release-notes-0.2.27.md)、[0.2.26](release-notes-0.2.26.md)、[0.2.25](release-notes-0.2.25.md)、[0.2.24](release-notes-0.2.24.md)、[0.2.23](release-notes-0.2.23.md)、[0.2.22](release-notes-0.2.22.md)、[0.2.21](release-notes-0.2.21.md)、[0.2.20](release-notes-0.2.20.md)、[0.2.19](release-notes-0.2.19.md)、[0.2.18](release-notes-0.2.18.md)、[0.2.17](release-notes-0.2.17.md)、[0.2.16](release-notes-0.2.16.md)、[0.2.15](release-notes-0.2.15.md)、[0.2.14](release-notes-0.2.14.md)、[0.2.13](release-notes-0.2.13.md)、[0.2.12](release-notes-0.2.12.md)、[0.2.11](release-notes-0.2.11.md)、[0.2.9](release-notes-0.2.9.md)、[0.2.8](release-notes-0.2.8.md)、[0.2.7](release-notes-0.2.7.md) 与 [0.2.6 首发说明](release-notes-0.2.6.md) 保留为历史记录。模板使用固定版本的 Release tarball，提交社区前须验证该附件真实存在、可下载且摘要一致。完整发布提交、实际附件大小及 SHA-256 写入 GitHub Release 正文和独立摘要附件，不回填到被归档包含的文件中，避免摘要自引用。

### 发布前核对

1. 当前 owner / 仓库为 `AndrewGPU/dsh-codex-cli-native`；发布前检查公开许可、来源署名及发布权限。记录包含最终改动的真实完整提交，不使用旧 HEAD、缩写值或不兼容对象格式的值。本仓库远端完整对象 ID 为 64 位 SHA-256，不可截断；备用索引按 npm 精确版本安装，不依赖 Git 提交号。
2. 确认 `package.json` 声明 `dsh.bundle.patch: ./cordis.patch.yml`，该 patch 中插件名为 `dsh-codex-cli-native`，插入 id 为 `codex-cli-native`。仅有 `dsh.client` 不足以形成可安装 bundle。
3. 在能解析真实宿主 peers 的环境中运行测试，见 [README 测试说明](../README.md#测试)。测试不读取用户账号，也不发送真实模型请求。缺依赖时先修复解析环境，不要把空白 Node 环境的失败写成通过。
4. 检查工作树与发布内容，不要包含 `auth.json`、`config.toml`、`.codex`、`.dsh`、API Key、Cookie、账号缓存、私有日志或个人目录绝对路径。尤其检查 README、源码、fixture 和归档；通用系统安装路径示例不属于个人数据，但运行时使用用户目录不意味着应将该目录发布。`.gitignore` 已排除根目录常见账号配置与本地 `.tgz`；忽略规则不会移除已被 Git 跟踪的内容，也不代替归档审查。

以下仅为作者在仓库根目录执行的本地打包命令，**测试通过后**再打包；它们不推送、不创建 Release、不安装插件：

```bash
# 前提：真实 host peers 已可解析
node --test
npm pack --dry-run --ignore-scripts
npm pack --ignore-scripts
# 当前版本的产物名；升级版本后同时替换
tar -tzf dsh-codex-cli-native-0.3.7.tgz
```

检查 dry-run 清单与实际归档：白名单所列运行代码、语言资源、图标和 patch 应齐全；账户目录、测试输出及临时文件不应出现。展开到独立的审查目录，逐项检查文件内容（仅看文件名不能排除凭据与绝对本机路径），并确认归档内包名、版本和 peers 正确。不要通过删掉 `files` 白名单来解决漏包。

### 经授权后发布 npm

确认包名权限、真实宿主测试、归档内容和源码提交后，由作者在可信终端完成官方登录。不要读取 / 复制现有 `.npmrc`、发布 Token 或将其加入归档。发布凭据和临时验收目录必须在源码仓库之外。

```bash
npm whoami --registry=https://registry.npmjs.org/
# 如未登录，由维护者自行在官方网页完成登录 / 2FA
npm login --auth-type=web --registry=https://registry.npmjs.org/
# 发布已检查的固定归档，不在验收后重新打一个不相同的包
npm publish ./dsh-codex-cli-native-0.3.7.tgz --access public --ignore-scripts --registry=https://registry.npmjs.org/
npm view dsh-codex-cli-native@0.3.7 version repository dist --json --registry=https://registry.npmjs.org/
```

在隔离目录重新从 npm 安装精确版本，核对 tarball / integrity、全部文件字节、bundle 登记、配置组合和使用真实宿主 peers 的入口导入。不使用 `--force` / 无条件跳过风险提示来冒充成功。registry 返回成功后还须确认公开未认证下载可用，不能仅凭 `npm publish --dry-run` 写成已发布。

### 经授权后由作者在 GitHub 完成

- 发布已经审查的源码，记录远端对象格式下的完整提交 ID，并固定 tag。源码本身无需 build；避免把可变分支当作可复现安装版本，禁止强推覆盖未经确认的远端历史。
- 创建 `v0.3.7` Release，将从同一源码生成并审查的 `dsh-codex-cli-native-0.3.7.tgz` 作为附件；以 [版本发布说明](release-notes-0.3.7.md) 为正文，另附真实提交、测试环境及结果、附件大小、归档 SHA-256。同时上传 `SHA256SUMS.txt`。macOS 可用 `shasum -a 256 dsh-codex-cli-native-0.3.7.tgz` 生成摘要，不照抄其他构建的值。创建后重新下载附件、核对摘要和 tag 指向，之后再提交社区 tarball。
- 在可信网络和单独授权的测试 profile 中验收发布产物的加载、patch 激活、UI 入口和 `/codex-cli-status`。不要在用户的日常 profile 上悄悄做安装验收；本文没有执行此验收。

本版本使用如下固定 tag + 带版本文件名的附件地址；投稿前验证实际下载和摘要，不能只验证 URL 格式：

```text
https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.7/dsh-codex-cli-native-0.3.7.tgz
```

若换仓库名也要同步替换。使用固定 tag + 带版本文件名；不要把 `releases/latest/download/` 与带版本文件名拼接，否则下一次发版可能静默失效。

## 3. 申请 awesome-dsh-plugin 社区收录

以提交时的 [贡献指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md) 与 [条目校验实现](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/scripts/lib/entries.mjs) 为准；每次投稿须复核字段、人工审核门槛和 CI，不将历史本地检查当作当前规则。

### 前置与流程

仓库创建时间为 `2026-12-12 00:50:19 +08:00`。按“创建满 1 天”规则，最早到 **`2026-12-13 00:50:19 +08:00`** 后才满足年龄门槛；未到该时间不得将这项前置勾为完成。先公开包含代码和许可材料的真实版本，并添加 `dsh-plugin` topic。如先提交明确标注等待年龄门槛的草稿 PR，仍须服从社区维护者的处理，不能把草稿、CI 通过或 PR 提交视为正式收录。

1. 公开仓库应有真实可用代码、`dsh.bundle`、持续维护，并添加 GitHub `dsh-plugin` topic；仓库创建满 **1 天**。CI 通过只是前置，维护者还会核对描述、分类、重复条目和源码。
2. 本项目已有社区条目 `data/plugins/AndrewGPU__dsh-codex-cli-native.yml`，发版仅更新其固定版本 tarball。首次投稿才新增文件；一个 PR 最多新增 3 条，不修改无关插件。
3. 不要手改社区生成的 README；合并后维护者流程自动生成并重建网站。需要本地预览时，遵循该社区指南的生成/校验命令，不要把这一步与本插件的测试混为一谈。
4. 等待维护者审核；合并、目录发布、市场缓存刷新是不同阶段。未实际搜索并核对来源前，不对用户承诺已经上架。

已提供与 MIT、仓库地址和 `v0.3.7` 对齐的 [投稿示例](market-entry.yml.example)。验证 Release 附件可下载后，仅更新现有社区条目的 tarball；首次投稿才复制到 `data/plugins/AndrewGPU__dsh-codex-cli-native.yml`。迁移仓库时另核对 URL 和 name。社区 YAML 没有 license 字段；不要添加非标准字段，许可全文与外部依赖边界由插件仓库及归档保留。内容如下：

```yaml
url: https://github.com/AndrewGPU/dsh-codex-cli-native
name: AndrewGPU/dsh-codex-cli-native
category: model
description:
  en: 'MIT-licensed DSH adapter for a separately installed official Codex CLI, with DSH tools and image input.'
  zh: '采用 MIT 许可的 DSH 适配器，通过另行安装的官方 Codex CLI 提供对话、DSH 工具及图片输入。'
tarball: https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.7/dsh-codex-cli-native-0.3.7.tgz
```

模板基于当前字段规则：`description.en` 必填、非空、单行，指南要求以句号结尾；`zh` 可选，省略时维护者可补。文件里不要写注释。只使用已定义的 `url`、`name`、`category`、`description`，以及可选的 `icon` / `tarball`；**不要杜撰 `npm`、`commit` 等 YAML 字段**。

### 源码还是 tarball

本项目源码可直接安装，故 `tarball` 不是必填。若希望市场优先提供经过审查的打包产物，可在真实 Release 发布后增加：

```yaml
tarball: https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.7/dsh-codex-cli-native-0.3.7.tgz
```

社区要求 HTTPS 的 GitHub Release 托管归档。不能拿本地路径、任意下载站或不存在的附件凑数。可选 `icon` 必须为 GitHub 托管的 PNG/JPG/JPEG/WebP 位图；本项目 `icon.svg` 是插件本体图标，**不能原样拿作社区 YAML 的 icon**，省略可回退为作者头像。

### npm 关联及目录发布：必须另行验收

2026-12-12 按社区提交 `ecf3f76d4e41311a8bc839a5254f39a5ea30c0f0` 的 [npm 探测器](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/ecf3f76d4e41311a8bc839a5254f39a5ea30c0f0/scripts/probe-npm.mjs) 与 [目录构建流程](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/ecf3f76d4e41311a8bc839a5254f39a5ea30c0f0/.github/workflows/build-site.yml) 复核：npm 映射是上游构建产物，**不是源 YAML 字段，也不是两个客户端临时按 repository 搜索 npm**。

1. 将本包精确版本公开发布到 npm，核对 `dist-tags.latest` 的 manifest 中 `repository.url` 指向本仓库，且仓库 HEAD 的 `package.json.name` 为 `dsh-codex-cli-native`。当前 canonical `git+https` 地址符合探测规则；不能只看包名相同就认为来源可信。
2. 社区 PR 合并后，需先生成包含本仓库 URL 的默认 README。探测器只遍历已列入 README 的条目，从仓库 HEAD 读取包名，取 npm packument，优先核对 latest manifest 的 repository，再生成 `data/npm-map.json`；构建器据此输出 `plugins.json` 的 `npm` 字段。不要手改生成的 README / npm-map，也不要在投稿 YAML 强加 `npm`。
3. 普通 push 或 README 同步后的构建可能复用旧缓存，不保证马上发现新 npm 包。可请有权限的社区维护者手动运行 **Build site from README**，设置 `target_repo=AndrewGPU/dsh-codex-cli-native` 做定向刷新；或者等待现有每日 **02:23 UTC / 北京时间 10:23** 的全量探测。定向流程要求恢复缓存，定时 Actions 也可能延迟；不保证到点发布，不为此额外创建定时任务。
4. 必须确认上游新发布的 `dsh-plugin-catalog` 版本中，本仓库的目录行包含 `npm: "dsh-codex-cli-native"`，再分别核对两个客户端解析出的安装源。npm 发布成功、PR 合并、目录新版本和客户端刷新是四个不同事实。
5. dsh-m 若有同仓库的精选 GitHub 条目，精选会优先于社区条目，须由对应维护者同步改为 `source: npm` 与正确 npm 名；社区 npm 映射不能覆盖精选。这里是条件性门禁，不表示本插件已经进入精选。
6. 客户端仍可能使用旧目录：dsh-m 默认 latest 缓存约 60 分钟，固定旧 catalog pin 不会自动升级；force 刷新也不等于解除 pin。dshmarket 对相同 catalog 版本通常不重下正文，需上游发布新的目录版本后再刷新。排查时使用独立缓存 / profile，不悄悄修改用户日常设置。

已隔离复验实际 dshmarket `1.88.0` 与 dsh-m `0.12.30` 的路由函数：有目录 npm 字段时都选 npm，缺失时仍回退 GitHub / tarball。dsh-m 的实际 desktop 入口默认解析 npm latest 并派发精确版本，也支持工具 / CLI 显式选择精确 semver；普通 GUI 按钮默认 latest，不宣称有历史版本下拉。这些验证使用合成条目和 mock 安装管理器，**不是公开 npm 安装或市场 GUI 一键安装成功的证据**。

### 用户最终在哪里安装

- **dshmarket 社区目录**：有效目录 npm 字段优先于 Release tarball；无 npm 映射时可使用本条目的固定归档。收录、同步及安装验收后再确认可用。
- **dsh-m 社区目录**：须确认社区生成目录关联到 `dsh-codex-cli-native` 的真实 npm 包名和版本，实际安装目标是 npm 而非 GitHub commit。当前旧版 GitHub 路径拒绝本仓库 64 位 SHA；不能仅凭共同目录收录宣称兼容。不要往社区 YAML 杜撰 npm 字段；npm 关联按上游实际生成与校验流程处理。
- 两个市场是否需要重载 / 重启以宿主提示为准。构建审批或 peer 风险提示不等于安装成功，不应教用户无条件绕过。
- **DSH 原生 Discover**：社区 [README](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin#readme) 给出的 `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json` 是 format-1 导出，当前只覆盖有已知 npm 版本的条目。**GitHub-only 条目不保证进入这份导出**；可使用社区市场入口、本地目录，或下一节的作者自定义索引。
- 安装第三方插件会执行代码；被收录不是安全审计，用户仍应审查仓库与产物。

## 4. 自定义 DSH 原生索引（npm 型，与社区 YAML 分开）

本仓库另行维护 **npm 型** format-1 索引（`source.type: npm`，按 npm 精确版本安装，不使用 Git 提交 SHA，也不涉及旧 Git source 的 SHA-256 限制）；它不是上一节 YAML 的 JSON 版本，也不是 dsh-m 精选注册表。索引位于仓库 `main` 分支根目录的 `index.json`，可在 DSH **插件 → 发现（Discover）→ 索引源（Index sources）** 添加以下任一地址：

- https://raw.githubusercontent.com/AndrewGPU/dsh-codex-cli-native/main/index.json
- https://cdn.jsdelivr.net/gh/AndrewGPU/dsh-codex-cli-native@main/index.json

此前订阅旧索引地址的客户端需切换到上述任一地址并重新核对插件与版本。今后每次发版只更新 `main` 根目录这一份 `index.json`，不再维护其他副本；它独立于 npm 包，**不加入 `package.json` 的 `files` 白名单**。索引须在 npm 实际发布、取得真实 `publishTimestamp` 后另行生成；本指南不生成索引，也不预填发布时间。

以下规则依据宿主 `@deepseek-ai/dsh-plugin-market-index` `0.4.0-rc.1` 的实际实现核对：

1. 顶层 `format` 为数字 `1`，具备 `title` 和 `plugins` 数组；插件名为 `dsh-codex-cli-native`，`versions` 非空。每个版本写真实精确 SemVer、npm 实际发布的 Unix 秒 `publishTimestamp`、`source: { "type": "npm" }`（仅非默认 HTTPS registry 时写 `source.registry`；当前默认 `https://registry.npmjs.org/` 可省略），以及与该版本包一致的 `engines.dsh`。不要使用 Git 的 `commit` / `url` / `path` 字段，也不要填 tag 或 `.tgz` URL。
2. 用目标宿主版本的 `parseMarketIndex(document, absoluteIndexUrl)` 校验文档，再对已校验版本调用 `marketInstallTarget(name, version)`，确认安装目标为 `dsh-codex-cli-native@<version>`。语法校验不验证 npm 是否已发布、发布时间是否真实或 bundle 是否可运行，仍需核对 npm 元数据并做经授权的独立安装验收。
3. 将校验后的 `index.json` 提交至 `main` 根目录；用户添加上面任一地址后搜索核对。索引地址与插件仓库、npm 包页面不同；jsDelivr 镜像可能有缓存延迟。后续版本只在这份 `index.json` 中新增版本记录与真实发布时间，不改写旧记录、不另建每版索引。维护自定义索引不等于完成社区收录。

普通 Node 不能把 macOS App 的 `app.asar` 当普通目录直接读取；如需检查随 App 打包的实际 schema，可使用 App 自带 Electron Node 运行时做只读检查。独立 Node 项目则需可解析到对应版本的索引校验包，不要照抄某台机器的 asar 绝对路径到发布内容中。

## 5. 每次发版的验收记录

### 0.2.6 发布准备的已知结果（2026-12-11，2026-12-12 复核）

在真实宿主 peers 与 macOS App Electron 运行时上完成全套测试：首次默认模式为 **252 tests / 251 pass / 0 fail / 1 skip**；显式设置 `DSH_TEST_CODEX_EXECUTABLE` 指向 `codex-cli 0.177.0-alpha.2.1` 后，首次及补齐公开材料后的复核均为 **252 tests / 252 pass / 0 fail / 0 skip**（约 6.7 秒）。2026-12-12 同时单独复跑原失败的 MCP 集成测试（1/1 通过），并通过 45 个标准 SemVer 边界检查。隔离 CLI 用临时 `CODEX_HOME` 和文件凭据存储，仅验证初始化 / 无登录，不读取现有账号、不发模型请求，不构成真实账户聊天或所有模型验收。

2026-12-12 补齐标准 MIT、第三方声明及 3 项许可保护测试后，在相同运行时和隔离 CLI 条件下再次全套复验：**255 tests / 255 pass / 0 fail / 0 skip**（约 6.8 秒）。正式发版前新增发布材料一致性测试，同条件下复验 **256 tests / 256 pass / 0 fail / 0 skip**（约 6.8 秒）。

`files` 白名单精确包含发布指南、社区投稿模板、版本发布说明及 3 份许可 / 审计材料，其余运行文件模式保持不变；这不替代实际归档审查、发布与安装验收。下面是每次发版都应重新核对的清单，而非已完成全部发布步骤的声明。

### 0.2.7 npm 分发准备的已知结果（2026-12-12）

同一真实宿主 / CLI 隔离条件下，新增 2 项 npm 分发保护测试后的完整套件为 **258 tests / 258 pass / 0 fail / 0 skip**（约 6.8 秒）。这只证明源码回归通过；npm 发布、完整性、两个市场安装源及隔离安装的最终结果以本次发布记录为准，不将待登录、待收录或缓存未同步描述为完成。

### 0.2.8 DSH 0.3 图片预算适配的已知结果（2026-12-13）

在 DSH `0.3.0-rc.1` macOS arm64 构建、真实宿主 peers 与隔离官方 Codex CLI 条件下，全套为 **258 tests / 258 pass / 0 fail / 0 skip**（约 6.7 秒）；同一套测试在 DSH `0.2.3-alpha.4` Electron Node 宿主下同样为 **258 / 258 / 0 / 0**。该结果只覆盖源码回归与旧版图片预算双字段适配，不扩大真实账号或全部模型验收范围。

### 0.2.9 DSH 0.3.0-rc.2 支持面扩展的已知结果（2026-12-15）

普通 Node `node --test`：**266 tests / 265 pass / 0 fail / 1 skip**，报告耗时约 **6.72 秒**。跳过的单项是隔离真实 CLI 初始化测试，默认需 `DSH_TEST_CODEX_EXECUTABLE` 显式开启。

使用 `/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`（DSH `0.3.0-rc.2`，Electron Node）与 App 自带真实 `@deepseek-ai/dsh-llm` `0.3.0-rc.2` / `@deepseek-ai/schemastery` peers，并设置 `DSH_TEST_CODEX_EXECUTABLE=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`（`codex-cli 0.177.4`）后：**266 tests / 266 pass / 0 fail / 0 skip**，测试报告约 **6.78 秒**，进程墙钟约 **6.89 秒**。新增覆盖包括可选 `commands` 注入、`prepareCall` 配置快照、零 I/O 图片计费、`toolStep.agent` 回退，以及 `purpose` 辅助调用不破坏主会话 parked 线程 / Bili 会话头。

本轮未重新执行 DSH `0.2.3-alpha.4` 全套；既有 `0.2.8` 基线保留。`engines.dsh`、peer 范围与 schemastery 范围未变化，新增接口使用命名空间探测与缺失能力回退，因此不把本次 `0.3.0-rc.2` 结果扩大写成所有声明版本均已实测。

### 0.3.0 双宿主验证

Node `26.15.0` 与官方 peers 下，DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 的隔离全套各为 **404/404 通过、0 失败、0 跳过**。CLI 仅验证临时空账号目录初始化 / 无登录，未发送模型请求；不代表真实账户聊天或所有模型验收。见 [版本发布说明](release-notes-0.3.0.md)。

### 0.3.3 双宿主验证

DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 各 **418/418 通过、0 失败、0 跳过**。隔离官方 CLI 仅验证临时空账号初始化 / 无登录，未发送真实推理请求，不承诺计费收益。见 [版本发布说明](release-notes-0.3.3.md)。

### 0.3.2 双宿主验证

DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 各 **412/412 通过、0 失败、0 跳过**。隔离官方 CLI `0.179.0` 仅验证临时空账号初始化 / 无登录，未发送真实推理请求，不承诺计费收益。见 [版本发布说明](release-notes-0.3.2.md)。

### 0.3.1 本次双宿主验证

Node `26.15.0` 与真实官方 peers 下，DSH `0.4.0-rc.2` 和 `0.4.1-alpha.1` 的隔离全套各 **410/410 通过、0 失败、0 跳过**。CLI 仅验证隔离临时空账号目录初始化 / 无登录，未读取日常 profile、未发送模型请求；不代表真实账户聊天或所有模型验收。见 [版本发布说明](release-notes-0.3.1.md)。

### 0.2.54 本次验证

当前 Electron Node 真实 peers 环境 **401 tests / 401 pass / 0 fail / 0 skip**；隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未读取现有账号或发送模型请求。未进行本次双宿主或真实账户聊天验收。

### 0.2.53 本次验证

当前 Electron Node 真实 peers 环境 **398 tests / 398 pass / 0 fail / 0 skip**；隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未读取现有账号或发送模型请求。未进行本次双宿主或真实账户聊天验收。

### 0.2.52 双宿主复验（历史）

在真实宿主 peers、Electron Node 运行时与隔离官方 Codex CLI 条件下，DSH `0.4.0-alpha.3`（dsh-llm `0.4.0-alpha.3`、schemastery `3.20.2-alpha.4`）和 `0.4.0-rc.1`（dsh-llm `0.4.0-rc.1`、schemastery `3.21.0`）均为 **396 tests / 396 pass / 0 fail / 0 skip**。隔离 CLI 仅验证临时空账号目录初始化 / 无登录，未读取现有账号、不发送模型请求；不扩大为实际账户聊天或全部模型验收。

### 发版清单

- [ ] 已确认自有代码的发布权限；包声明与 MIT 全文一致，保留完整第三方声明；来源、依赖或分发范围变化后已重新核对许可及 NOTICE 义务。
- [ ] 已确定真实公开仓库，补齐 `repository`、`homepage` 和可用的反馈入口；占位符未混入正式发布元数据。
- [ ] 真实宿主 peers 解析成功，测试结果与运行时已记录。
- [ ] 版本、`engines.dsh` / peers、patch、白名单一致；未宣称未经验证的 CLI 或平台支持。
- [ ] `npm pack --ignore-scripts` 产物已审查，包含 `LICENSE`、`THIRD_PARTY_NOTICES.md`、`docs/licensing.md`；无 `node_modules`、宿主 / CLI / App 二进制、模型目录、凭据、账号数据、个人目录绝对路径或无关文件。
- [ ] 真实仓库 / 完整 SHA / tag / Release 附件与校验值（如发布附件）对应；旧版 `v0.2.6` tag / 附件保持不变。
- [ ] npm 精确版本公开可读、未认证下载 / integrity 正确；安装器未自动复制宿主，两个市场实际安装源分别验证；未把 registry 发布当作社区已合并。
- [ ] 经单独授权在独立 profile 验证实际产物；一键安装不被描述为自动下载 Codex 或自动登录。
- [ ] 社区 YAML 只改本条，符合当前贡献规则；没有把尚未合并/同步写成已上架。
- [ ] 自定义索引（npm 型）通过目标宿主 schema 校验，版本与发布时间对应 npm 实际发布，且未加入 npm 白名单。

本指南的编写不代表上述发布、安装或收录操作已经执行。
