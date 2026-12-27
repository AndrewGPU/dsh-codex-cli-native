# dsh-codex-cli-native 0.2.51

- **冻结图片引用复用。** 同次准备中的相同完整冻结图片引用只转换一次；每次绑定仍保留自己的消息来源与字节预算计费，缓存不跨调用。
- **注入回退更精确。** 仅在明确缺少 `thread/inject_items` 方法时回退；参数错误和其他方法错误不锁存回退，长方法错误保留布尔标记而不保留原始长文本。
- **双宿主验收更可靠。** 测试校验显式宿主根及真实 peers，新增回归测试，确保生成摘要时沿用会话推理档位；鉴权行为保持不变。

本版未改动依赖、引擎与 peer 声明、兼容范围、鉴权、许可和配套视图（0.1.3）。

0.2.51 reuses each identical complete frozen image reference only once within one preparation while retaining per-occurrence source binding and byte accounting. Fallback now occurs only for an explicitly missing `thread/inject_items` method; argument and unrelated method errors do not latch fallback, and long method errors retain a boolean marker rather than their original long text. Dual-host root/peer checks and regression coverage for preserving reasoning effort during compaction are retained; authentication behavior is unchanged.

Acceptance: DSH `0.4.0-alpha.3` and `0.4.0-rc.1` each passed **393/393 tests / 0 failures / 0 skips**, including isolated official CLI initialization with an empty account. No real-account conversation or real model request was tested.

## 安装 / Install

```sh
npm install dsh-codex-cli-native@0.2.51
```

需另行安装并配置官方 Codex CLI。npm 安装后，请在 DSH 中登记插件；已安装插件可在当前任务结束后重载。

- [GitHub Release 归档](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.51/dsh-codex-cli-native-0.2.51.tgz)
- [SHA-256 校验和](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.51/SHA256SUMS.txt)
- [可选 Token Monitor 视图](https://github.com/AndrewGPU/dsh-codex-cli-native/releases/download/v0.2.51/token-monitor-codex-live.tmplugin)（0.1.3，Token Monitor 0.114.x，macOS/Linux）：独立 GitHub Release 附件，不进入 npm 包或仓库。

## 许可证 / License

插件自有代码采用 [MIT](../LICENSE)，随包提供 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 和[依赖许可审计](licensing.md)。可选 `billion-context 0.1.219` 采用 MIT 正文并含产品可见出处附加条款。官方 Codex CLI 由用户另行安装，本插件不分发其代码或二进制，也不捆绑 DSH 宿主、代理或用户配置。

Own code is MIT-licensed; [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and the dependency license audit ship with the package. Optional `billion-context` 0.1.219 is MIT text plus product-visible attribution terms. The official Codex CLI and DSH host are installed separately by the user; this plugin does not redistribute their code or binaries.
