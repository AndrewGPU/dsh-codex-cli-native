# dsh-codex-cli-native 0.2.32

- **续接核对工具名和原始参数。** 停住的调用必须与助手消息中的工具调用逐条对应：同一 id、已经映射的工具名，以及原始参数文本。改名、改参数、重复 id，或历史里多出调用，都重新开始；一条停住的调用不能配到另一条同长度的历史块。文本和推理块不参与配对，参数文本也不做 JSON 归一化。
- **宿主信封不再整包进入上下文。** 带 `value` 的原生成功结果只保留可见正文；`value`、`meta`，以及推理、工具调用和工具增删这些非文本块不送给模型。没有可见正文的原生失败只送出 `error.message`，`error.info` 保持私有。没有 `isError` 的普通对象仍整段序列化。
- **兼容 DSH 0.4 的能力未选提示。** 新增识别 `error.info.code` 中的 `CAPABILITY_NOT_SELECTED`，仍兼容原有提示；不使用或转发 `info.reason`。
- **卸载图片改为映射后的只读路径。** 工具结果里已卸载的图片，与文件标记一样，只在附件查找和执行环境映射都成功时附上只读位置。映射失败、路径为空或查找抛错时仍用不可用短标记；不读取图片正文，也不把宿主路径或异常文本送入上下文。图片名称按 JSON 字符串写出。
- **重放截断避开半个代理项。** 历史正文和超长参数在预算处截断时，在 UTF-16 代理对边界调整切点，按实际省略的码元数标注。

## 安装

```sh
npm install dsh-codex-cli-native@0.2.32
```

仍需兼容的 DSH 宿主和另行安装、已配置的官方 Codex CLI。npm 安装不会自动在运行中的宿主登记插件。已安装的实例请在当前任务结束后重载插件或重启宿主。

[GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.32/dsh-codex-cli-native-0.2.32.tgz) · [SHA-256](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.32/SHA256SUMS.txt)。这些链接须待发布后验证；社区目录更新取决于独立审核和同步。

## 许可证与审计边界

本插件自有代码采用 [MIT](../LICENSE)，保留 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 及 [依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 的实际许可为 MIT 正文 + **产品可见出处附加条款**。官方 Codex CLI 仍由用户另行安装；本插件**不分发其代码或二进制**，也不捆绑 DSH 宿主、代理或用户配置。
