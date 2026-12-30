# dsh-codex-cli-native 0.3.3

- 修正纯文本续接的安全边界；仅在可确认复用时增量续接，投递不明不自动重发。
- 等价 `items.required` 换序不触发历史重发；推理档位切换按需重建线程，实际工具定义不因比对而改变。
- 加强图像身份比对与卸载保护，避免错误复用及卸载后的迟到操作。
- 状态显示使用生效默认值，选模遵守宿主权限；不改变 Codex 自带鉴权。
- DSH `0.4.0-rc.2` 与 `0.4.1-alpha.1` 双宿主各 **418/418 通过、0 失败、0 跳过**。隔离 CLI 初始化不等同于真实账号聊天，不承诺 Token 节省或真实推理效果。

## 安装

```sh
npm install dsh-codex-cli-native@0.3.3
```

官方 Codex CLI 需另行安装和配置；DSH 登记与重载见 [README](../README.md)。许可边界见 [MIT](../LICENSE) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。billion-context 产品可见出处附加条款仍适用；插件不分发其代码或二进制。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.3/dsh-codex-cli-native-0.3.3.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.3.3/SHA256SUMS.txt)
