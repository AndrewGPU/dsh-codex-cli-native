# dsh-codex-cli-native 0.3.7

- 动态工具的简单数组中，嵌套对象仅调整 `required` 顺序或在省略与显式 `additionalProperties: true` 间切换时，复用原线程，避免重复发送历史。不改发送给模型的工具定义。
- 自定义供应商的未列出模型复查配置时，沿用空闲时限，响应 DSH `0.4.1-alpha.2` 的同步卸载信号；超时不强制刷新。
- 图片用量估算仅使用工具可访问的路径，不沿用其他 CLI 或配置目录的同名模型信息。实际图片传输不变。

## 安装

```sh
npm install dsh-codex-cli-native@0.3.7
```

官方 Codex CLI 需另行安装和配置；用户侧鉴权与附件处理不变。DSH 登记与重载见 [README](../README.md)。本说明不代表真实账号推理验收。许可边界见 [MIT](../LICENSE) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。billion-context 产品可见出处附加条款仍适用；插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.7/dsh-codex-cli-native-0.3.7.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.7/SHA256SUMS.txt)
