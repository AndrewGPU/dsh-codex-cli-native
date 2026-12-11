# 第三方来源与许可声明

本插件自有代码的许可见 [LICENSE](LICENSE)。该许可不取代任何第三方软件的许可、版权、商标或服务条款，也不意味着本插件与 DeepSeek、OpenAI 或第三方项目存在隶属或担保关系。精确版本、证据与复核范围见 [依赖许可审计](docs/licensing.md)。

## 1. 分发边界

本仓库按 `package.json` 的白名单分发插件实现、图标、语言文件、安装 patch、文档及许可声明。没有捆绑 npm runtime dependencies、宿主源代码、第三方 SDK、CLI / App 二进制、模型目录、账户凭据或代理实现。

以下组件不随插件分发，用户通过其原发行方单独取得：

| 组件 | 使用方式 | 许可与责任边界 |
| --- | --- | --- |
| `@deepseek-ai/dsh-llm` `0.2.3-alpha.4` | 由 DSH 提供的 peer API | MIT，版权为 2026 DeepSeek；不随插件分发，保留核对的许可原文如下 |
| `@deepseek-ai/schemastery` `3.20.0-alpha.3` | 由 DSH 提供的 peer API | MIT，版权为 2021-present Shigma；不随插件分发，保留核对的许可原文如下 |
| React `19.3.1` | 通过宿主 ModuleLoader 的 `require('react')` 使用 | MIT，版权为 Meta Platforms, Inc. and affiliates.；不随插件分发，完整原文如下 |
| DSH 客户端 UI 模块及 React 提供模块 `0.2.3-alpha.4` | 通过宿主注入的 UI 服务 / ModuleLoader 使用 | MIT，版权为 2026 DeepSeek；不随插件分发，与下方 DeepSeek MIT 文本相同 |
| Node.js / Electron | 使用宿主运行时及 Node 内建模块 | 不随插件分发；运行时及其第三方组件由宿主发行方负责提供声明 |
| OpenAI Codex CLI / ChatGPT.app | 用户自行安装、配置；插件通过本机子进程的 JSON-RPC 协议交互 | 不随插件分发；Codex 同版公开源码 tag `rust-v0.177.0-alpha.2.1` 为 Apache-2.0 且带 NOTICE，但不等于 App 捆绑二进制整体、账户、模型或服务的再分发授权 |
| `billion-context` `0.1.219` | 可选的独立回环 HTTP 服务 | 不随插件分发；实际许可为 MIT 正文 + 产品可见出处附加条款，完整原文及显著致谢如下，不能仅凭包字段写为纯 MIT |

若以后复制、修改、捆绑以上组件或其内容，必须重新核查精确版本的许可及所有 NOTICE / 第三方义务，不能仅沿用这份“外部组件”分类。

## 2. 桥接设计参考：dsh-agy-link

本项目配置及说明中明确记录反向 MCP 桥接参考了 [dsh-agy-link](https://github.com/amlyczz/dsh-agy-link) 的设计。为保守保留参考来源及其许可，本声明完整保留该项目本次可核对发行版 `0.6.158` 随附的 MIT 文本。该项目不是本插件的 npm 依赖，本插件不捆绑其发行包、资源或传递依赖；这项署名不宣称二者全部代码相同，也不把所有权改记为本插件维护者。

### dsh-agy-link — MIT License（原文）

```text
MIT License

Copyright (c) 2026 dsh-agy-link contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 3. 已核对宿主 peers 的许可原文（外部组件）

以下内容作为来源和许可记录保留；这些宿主实现不随插件分发。同一份 `Copyright (c) 2026 DeepSeek` MIT 文本也已在实际 `0.2.3-alpha.4` 的 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-client-ui-plugin-manager`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-client-ui-conversation`、`@deepseek-ai/dsh-client-ui-model-selection` 和 `@deepseek-ai/dsh-client-ui-react` 中逐一核对；这不把 React 自身的 Meta 版权归为 DeepSeek。

### @deepseek-ai/dsh-llm 0.2.3-alpha.4 — MIT License

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### @deepseek-ai/schemastery 3.20.0-alpha.3 — MIT License

```text
MIT License

Copyright (c) 2021-present Shigma

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### React 19.3.1 — MIT License

实际宿主的 React bundle 含以下 Meta 版权及 MIT 许可指向，版本字面值为 `19.3.1`；下列全文来自 [React v19.3.1](https://github.com/facebook/react/blob/v19.3.1/LICENSE)。

```text
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 4. 可选集成出处与 billion-context 附加条款

本插件启用可选上下文压缩中继时使用 [billion-context](https://github.com/ranxianglei/billion-context)；相关压缩内核的出处为 [acp-kernel](https://github.com/ranxianglei/acp-kernel)。本插件仅通过独立本机 HTTP 服务协作，不附带或直接加载它们的实现。README 首页和本节保留显著致谢，以保守满足产品可见出处要求，不将 HTTP-only 的法律边界武断解释为豁免。

`billion-context` `0.1.219` 的 `package.json` 虽仅写 `MIT`，实际 LICENSE 另有以下产品出处条件；须以完整条款为准。下面逐字保留本次实际安装版的完整许可，而不是将附加条件并入本插件根 MIT。运行中的外部服务是否来自该安装副本未单独确认，不能用本记录覆盖其他版本。

### billion-context 0.1.219 — MIT 正文 + 产品可见出处附加条款（原文）

```text
MIT License

Copyright (c) 2026 ranxianglei

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

Additional Term — Attribution on Product Surfaces
(在 MIT 之上附加的条款 —— 产品出处标注)

In addition to the conditions above, if you use or incorporate the Software
(including its kernels, e.g. acp-kernel) in a product or service that end
users can see or interact with — whether commercial or open source — you
must make attribution clearly visible in at least one of the following places:

  1. the product's home page;
  2. its documentation; or
  3. its "About" / "Credits" / "Acknowledgements" page.

The attribution must state that the product uses billion-context (and
acp-kernel, where applicable) and include a link to
https://github.com/ranxianglei/billion-context (and
https://github.com/ranxianglei/acp-kernel, where applicable).

For purely server-side or embedded uses with no user-facing surface, carrying
these notices in the shipped documentation satisfies this term.

附加条款（中文）：

除上述条件外，若将本软件（含其内核，如 acp-kernel）用于任何终端用户可见或可交互的
产品或服务（无论商业或开源），须在下述至少一处显著位置标明出处：

  1. 产品首页；
  2. 产品文档；或
  3. “关于 / 致谢 / Acknowledgements”页面。

署名须说明该产品使用了 billion-context（涉及时包括 acp-kernel），并附指向
https://github.com/ranxianglei/billion-context （及 https://github.com/ranxianglei/acp-kernel，
涉及时）的链接。纯服务端或内嵌、无用户可见界面的用途，随附文档中包含上述声明即可。
```

## 5. Codex 的外部程序边界

精确同版公开源码 tag `rust-v0.177.0-alpha.2.1` 的 [LICENSE](https://github.com/openai/codex/blob/rust-v0.177.0-alpha.2.1/LICENSE) 为 Apache-2.0；其 [NOTICE](https://github.com/openai/codex/blob/rust-v0.177.0-alpha.2.1/NOTICE) 含 OpenAI、Ratatui、Florian Dehau 及 The Ratatui Developers 的归属。本插件不复制或分发这些代码，当前不因外部协议调用把整份 Codex 许可或 NOTICE 当成本插件的根许可。若未来分发或修改相应源码 / 二进制，须重新检查完整依赖，并遵守 Apache-2.0 第 4 节的许可副本、修改标记、相关归属和 NOTICE 要求。

本机 ChatGPT.app 的 Codex 元数据虽报告同版，但本次没有可复现构建或完整许可映射来确认捆绑二进制及附属资源整体；不能将该 App 或其所有资源宣称为 Apache-2.0，也不将任何账户 / 服务授权视作软件许可。

## 6. 不在许可授权范围内的内容

- ChatGPT、Codex、DeepSeek Harness 等名称仅用于兼容性及来源说明；商标权不由本插件授予。
- 用户仍须自行取得账号、模型调用权限及适用的服务授权；拥有开源代码许可不等于获准使用、转售或转移特定服务及订阅。
- 运行时从用户 Codex 环境读取的模型目录或生成的补丁不属于本仓库的分发内容，不应加入源码、Release 或插件市场归档。
- 修改 Git author / committer 不改变第三方版权归属，也不会产生原本不存在的许可或转让。
