# dsh-codex-cli-native 0.3.6

- 精确适配 DSH `0.4.1-alpha.2`（`@deepseek-ai/dsh-llm` `0.4.1-alpha.2`、`@deepseek-ai/schemastery` `3.21.1-alpha.3`），保留既有版本范围。
- 监听 `workspace/session-deleted`，复用现有会话清理流程释放已永久删除会话对应的 CLI 会话；不改变活跃轮次、鉴权或现有 `workspace/session-stop` / `session/disposed` 处理。
- macOS 下 `executable` 留空时先尝试 `ChatGPT.app` 内置 CLI，再找 PATH 中的 `codex`；两者都不可用时才检查 `/opt/homebrew/bin/codex` 与 `/usr/local/bin/codex`，显式路径不回退。
- 插话已送达但本地写入失败时停止，不自动重发。DSH `0.4.1-alpha.2` 在本次加载期间阻止再次领取未修改的原队列项。请先保留附件，再编辑或移除该项；队列编辑只支持文本。
- 停放线程配置复检受既有空闲时限保护：超时前不发起新轮，恢复后可重新核验。
- 动态工具与反向 MCP 桥接两通道仅省去显式匹配类型的字符串 `minLength`、数组 `minItems`、对象 `minProperties` 且值为数值 `0` 的无约束下限；不做实测 token 幅度承诺。

## 安装

```sh
npm install dsh-codex-cli-native@0.3.6
```

官方 Codex CLI 需另行安装和配置；用户侧鉴权与附件处理不变。DSH 登记与重载见 [README](../README.md)。本说明不代表真实账号推理验收。许可边界见 [MIT](../LICENSE) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。billion-context 产品可见出处附加条款仍适用；插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.6/dsh-codex-cli-native-0.3.6.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.6/SHA256SUMS.txt)
