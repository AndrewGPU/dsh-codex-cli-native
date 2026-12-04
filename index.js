import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import Schema from '@deepseek-ai/schemastery';
import { createAdapter, isAccountReady, PROVIDER, readAccount } from './src/adapter.js';
import { createOpen } from './src/launch.js';

export const name = 'codex-cli-native';
export const inject = ['llm', 'subprocess', 'commands'];
export const Config = Schema.object({
  executable: Schema.string().default('').volatile().description('官方 Codex CLI 路径或 PATH 中的命令。留空优先使用已安装的 ChatGPT.app 内置 CLI。'),
  codexHome: Schema.string().default('').volatile().description('Codex 配置目录（CODEX_HOME）绝对路径。留空使用 ~/.codex。'),
  speedMode: Schema.union([Schema.const('standard'), Schema.const('fast')]).default('standard').volatile().description('速度模式：standard（标准）或 fast（加速，priority serviceTier）。'),
  outputVerbosity: Schema.union([Schema.const('default'), Schema.const('low'), Schema.const('medium'), Schema.const('high')]).default('default').volatile().description('输出详略度：default（默认）、low（简略）、medium（适中）或 high（详细）。'),
  reasoningSummary: Schema.union([Schema.const('auto'), Schema.const('concise'), Schema.const('detailed'), Schema.const('none')]).default('auto').volatile().description('推理摘要：auto（自动）、concise（精简）、detailed（详细）或 none（无）。'),
  imageDetail: Schema.union([Schema.const('auto'), Schema.const('low'), Schema.const('high'), Schema.const('original')]).default('auto').volatile().description('图片细节等级：auto（自动）、low（低）、high（高）或 original（原图）。'),
  idleTimeoutSec: Schema.number().min(30).max(3600).step(1).default(600).volatile().description('空闲超时时间（秒，30–3600，默认 600）。'),
  toolUsageWaitMs: Schema.number().min(300).max(1500).step(1).default(1500).volatile().description('工具调用步骤等待 Codex 用量回执的最长时间（毫秒，300–1500，默认 1500）。用量通知可能晚于工具调用返回，等待越久步骤归属越准；最坏情况下工具调用会延迟该时长。'),
});

function windowText(label, value) {
  if (!Number.isFinite(value?.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) return null;
  const window = Number.isSafeInteger(value.windowDurationMins) && value.windowDurationMins > 0
    ? `（${value.windowDurationMins} 分钟）` : '';
  const date = new Date(Number.isSafeInteger(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt * 1000 : NaN);
  const reset = Number.isFinite(date.valueOf()) ? `；重置：${date.toISOString()}` : '';
  return `${label}${window}：已用 ${value.usedPercent}%${reset}`;
}

function authSummary(account, config) {
  const provider = config?.modelProvider || 'openai';
  if (account.type === 'chatgpt') return `已使用 ChatGPT 订阅登录${account.planType ? `（${account.planType}）` : ''}；Provider：${provider}。`;
  if (account.type === 'apiKey') return `已使用 Codex API Key 配置；Provider：${provider}。`;
  if (account.type === 'amazonBedrock' || account.type === 'gcp') return `已使用 Codex 外部鉴权（${account.type}）；Provider：${provider}。`;
  if (isAccountReady(account, config)) return `已使用 Codex 自定义 Provider：${provider}。`;
  return null;
}

async function status(open, signal, refreshModels) {
  const client = await open(signal);
  let shouldRefresh = false;
  try {
    const account = await readAccount(client);
    shouldRefresh = true;
    const summary = authSummary(account, client.config);
    if (!summary) {
      return { kind: 'success', text: '当前 CODEX_HOME 尚未检测到可用登录或第三方配置。请在终端完成 codex login 或配置 config.toml / API Key 后重试。' };
    }
    const lines = [summary];
    if (client.config?.model) lines.push(`默认模型：${client.config.model}`);
    const prefs = open.preferences?.();
    const speedMode = prefs?.speedMode ?? open.speedMode?.();
    lines.push(`速度模式：${speedMode === 'fast' ? '加速（Fast / priority）' : '标准'}`);
    if (prefs?.outputVerbosity && prefs.outputVerbosity !== 'default') lines.push(`输出详略：${prefs.outputVerbosity}`);
    if (prefs?.reasoningSummary) lines.push(`推理摘要：${prefs.reasoningSummary}`);
    if (prefs?.imageDetail) lines.push(`图片细节：${prefs.imageDetail}`);
    if (Number.isFinite(prefs?.idleTimeoutMs) && prefs.idleTimeoutMs > 0) lines.push(`空闲超时：${Math.round(prefs.idleTimeoutMs / 1000)} 秒`);
    if (account.type === 'chatgpt') {
      try {
        const quota = (await client.request('account/rateLimits/read', {}, 10000))?.rateLimits;
        const windows = [windowText('主要额度', quota?.primary), windowText('次要额度', quota?.secondary)].filter(Boolean);
        lines.push(...(windows.length ? windows : ['Codex 没有返回可显示的额度窗口。']));
      } catch {
        signal?.throwIfAborted();
        lines.push('Codex 暂未返回额度。');
      }
    }
    return { kind: 'success', text: lines.join('\n') };
  } finally {
    try {
      if (shouldRefresh && !signal?.aborted) await refreshModels?.(client);
    } finally {
      await client.close();
    }
  }
}

export function apply(ctx, config = {}) {
  ctx.effect(() => {
    const lifetime = new AbortController();
    const open = createOpen(ctx.subprocess, config, lifetime.signal);
    const adapter = createAdapter(LlmAdapter, { open, getAttachments: () => ctx.get?.('attachments') });
    const disposeAdapter = ctx.llm.registerAdapter([PROVIDER], adapter);
    const refreshModels = async (client) => {
      try { await adapter.refreshCatalog?.(client); } catch { /* 刷新失败不影响状态命令 */ }
      ctx.emit?.('llm/models-updated', PROVIDER);
    };
    let disposeCommand;
    try {
      disposeCommand = ctx.commands.register({
        name: 'codex-cli-status',
        description: '查看原生 Codex CLI 的连接配置、登录/额度状态并刷新模型列表（不调用模型）',
        recordInput: false,
        handler: ({ signal }) => status(open, signal, refreshModels),
      });
    } catch (error) {
      lifetime.abort();
      // Rollback must not mask the registration error: contain a synchronous throw.
      let disposing;
      try { disposing = adapter.dispose?.(); } catch { disposing = undefined; }
      Promise.resolve(disposing).catch(() => {});
      disposeAdapter();
      throw error;
    }
    return async () => {
      // Unload must not throw: a failure must not skip the remaining teardown steps,
      // otherwise pooled CLI processes and their scratch dirs stay behind.
      try { lifetime.abort(); } catch { /* ignore */ }
      try { disposeCommand(); } catch { /* ignore */ }
      try { disposeAdapter(); } catch { /* ignore */ }
      // Await the pool shutdown so pooled CLI processes and their scratch dirs are released on unload.
      let disposing;
      try { disposing = adapter.dispose?.(); } catch { disposing = undefined; }
      await Promise.resolve(disposing).catch(() => {});
    };
  }, 'native Codex CLI route');
}
