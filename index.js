import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import * as DshLlm from '@deepseek-ai/dsh-llm';
import Schema from '@deepseek-ai/schemastery';
import { createAdapter, isAccountReady, isAdmittedContextMessage, isSubagentContextMessage, PROVIDER, readAccount } from './src/adapter.js';
import { createBridge } from './src/bridge.js';
import { createFollowUpGuard, watchFollowUps } from './src/followup.js';
import { createOpen } from './src/launch.js';

export const name = 'codex-cli-native';
export const inject = ['llm', 'subprocess'];
export const Config = Schema.object({
  executable: Schema.string().default('').volatile().description('官方 Codex CLI 路径或 PATH 中的命令。留空优先使用已安装的 ChatGPT.app 内置 CLI。'),
  codexHome: Schema.string().default('').volatile().description('Codex 配置目录（CODEX_HOME）绝对路径。留空使用 ~/.codex。'),
  speedMode: Schema.union([Schema.const('standard'), Schema.const('fast')]).default('fast').volatile().description('速度模式：standard（标准）或 fast（加速，priority serviceTier，默认）。这是配置的速度偏好，并非正在运行请求的实际档位；仅对之后新开始的 turn/调用生效，运行中的 turn 不变；所有 Codex CLI 模型都会请求 priority serviceTier，后端是否实际采用取决于该服务端。'),
  outputVerbosity: Schema.union([Schema.const('default'), Schema.const('low'), Schema.const('medium'), Schema.const('high')]).default('default').volatile().description('输出详略度：default（默认）、low（简略）、medium（适中）或 high（详细）。'),
  reasoningSummary: Schema.union([Schema.const('auto'), Schema.const('concise'), Schema.const('detailed'), Schema.const('none')]).default('auto').volatile().description('推理摘要：auto（自动）、concise（精简）、detailed（详细）或 none（无）。'),
  imageDetail: Schema.union([Schema.const('auto'), Schema.const('low'), Schema.const('high'), Schema.const('original')]).default('auto').volatile().description('图片细节等级：auto（自动）、low（低）、high（高）或 original（原图）。'),
  transport: Schema.union([Schema.const('auto'), Schema.const('sse'), Schema.const('websocket')]).default('auto').volatile().description('传输协议偏好：auto（默认，遵循 CLI 与既有中继策略）、sse（显式 SSE）或 websocket（显式直连，绕过 billion-context 与 Fast HTTP 补写；Fast 仅请求原生 priority serviceTier，是否采用取决于服务端）。'),
  followUpMode: Schema.union([Schema.const('queue'), Schema.const('steer')]).default('queue').volatile().description('后续消息处理默认偏好：DSH 中选择的插话或排队优先，此设置只作默认值。queue（默认，等待下一轮）或 steer（在本步首次推理、正文或工具输出前尝试发送，失败保留；之后等下一步，MCP 桥接时可能等到本轮结束）。'),
  idleTimeoutSec: Schema.number().min(30).max(3600).step(1).default(600).volatile().description('空闲超时时间（秒，30–3600，默认 600）。'),
  toolUsageWaitMs: Schema.number().min(300).max(1500).step(1).default(1500).volatile().description('工具步骤等待 Codex 用量回执的最长时间（毫秒，300–1500，默认 1500）。仅在关闭反向 MCP 桥接（mcpBridge=false，使用 dynamicTools）后生效；Codex 的用量通知可能晚于工具调用返回，延长等待不能保证回执提前到达，最坏情况下工具调用会延迟该时长。'),
  mcpBridge: Schema.boolean().default(true).volatile().description('启用反向 Streamable HTTP MCP 桥接整轮托管（仿 dsh-agy-link），避免步间毁线程及 dsh-ops 动态工具变更导致缓存失效。'),
  billionContext: Schema.boolean().default(true).volatile().description('自动将 Codex CLI 模型请求中继到本机 billion-context 代理，附带中继会话和压缩参数以启用统计与无损上下文压缩。'),
  billionContextOrigin: Schema.string().default('').volatile().description('可选：手动指定 billion-context 代理地址（如 http://127.0.0.1:18787）。留空自动从 ~/.local/state/billion-context/proxy-origin 发现。'),
});

function windowText(label, value) {
  if (!Number.isFinite(value?.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) return null;
  const window = Number.isSafeInteger(value.windowDurationMins) && value.windowDurationMins > 0
    ? `（${value.windowDurationMins} 分钟）` : '';
  const date = new Date(Number.isSafeInteger(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt * 1000 : NaN);
  const reset = Number.isFinite(date.valueOf()) ? `；重置：${date.toISOString()}` : '';
  return `${label}${window}：已用 ${value.usedPercent}%${reset}`;
}

function receiptTimeText(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function authSummary(account, config) {
  const provider = config?.modelProvider || 'openai';
  if (account.type === 'chatgpt') return `已使用 ChatGPT 订阅登录${account.planType ? `（${account.planType}）` : ''}；Provider：${provider}。`;
  if (account.type === 'apiKey') return `已使用 Codex API Key 配置；Provider：${provider}。`;
  if (account.type === 'amazonBedrock' || account.type === 'gcp') return `已使用 Codex 外部鉴权（${account.type}）；Provider：${provider}。`;
  if (isAccountReady(account, config)) return `已使用 Codex 自定义 Provider：${provider}。`;
  return null;
}

async function status(open, signal, refreshModels, bridge) {
  const client = await open(signal);
  let account;
  try {
    account = await readAccount(client);
    const summary = authSummary(account, client.config);
    if (!summary) {
      return { kind: 'success', text: '当前 CODEX_HOME 尚未检测到可用登录或第三方配置。请在终端完成 codex login 或配置 config.toml / API Key 后重试。' };
    }
    const lines = [summary];
    if (typeof client.executable === 'string' && client.executable) lines.push(`CLI 路径：${client.executable}`);
    if (client.config?.model) lines.push(`默认模型：${client.config.model}`);
    const prefs = open.preferences?.();
    const speedMode = prefs?.speedMode ?? open.speedMode?.();
    lines.push(`速度模式：${speedMode === 'fast' ? '加速（Fast / priority）' : '标准'}（配置偏好，非运行中请求的实际档位；运行中 turn 不变，后续新 turn/调用读取；所有 Codex CLI 模型都会请求 priority serviceTier，后端是否实际采用取决于该服务端）`);
    if (prefs?.outputVerbosity && prefs.outputVerbosity !== 'default') lines.push(`输出详略：${prefs.outputVerbosity}`);
    if (prefs?.reasoningSummary) lines.push(`推理摘要：${prefs.reasoningSummary}`);
    if (prefs?.imageDetail) lines.push(`图片细节：${prefs.imageDetail}`);
    if (Number.isFinite(prefs?.idleTimeoutMs) && prefs.idleTimeoutMs > 0) lines.push(`空闲超时：${Math.round(prefs.idleTimeoutMs / 1000)} 秒`);
    const transport = prefs?.transport === 'websocket' ? 'websocket' : prefs?.transport === 'sse' ? 'sse' : 'auto';
    const followUpMode = prefs?.followUpMode === 'steer' ? 'steer' : 'queue';
    lines.push(transport === 'websocket'
      ? '传输协议：WebSocket 直连，绕过 billion-context 与 Fast HTTP 补写，失败不回退 SSE；仍保留原生 Fast / priority serviceTier 与反向 MCP 工具桥接'
      : `传输协议：${transport === 'auto' ? '自动' : 'SSE'}（配置偏好，非已运行连接的实际结果）`);
    lines.push(`后续消息处理：${followUpMode === 'steer' ? '引导插话' : '排队'}（默认偏好，DSH 单条消息的选择优先，非实际投递结果）`);
    const bridgePrefs = open.bridgePreferences?.();
    if (bridge && bridgePrefs) {
      const st = bridge.status(bridgePrefs.billionContextOrigin);
      const mcpState = bridgePrefs.mcpBridge
        ? (bridge.hasTools() ? (st.listening ? `已启用（127.0.0.1:${st.port}，插件全局累计受理 ${st.stats.mcpCalls} 次）` : '已启用（按需启动）') : '已配置（等待 DSH tools 服务）')
        : '已关闭（使用 dynamicTools）';
      lines.push(`反向 MCP 桥接：${mcpState}`);
      if (transport === 'websocket') {
        lines.push('billion-context 中继：已绕过（WebSocket 直连；仍保留原生 Fast / priority serviceTier）');
      } else {
        const biliState = bridgePrefs.billionContext
          ? (st.biliOrigin ? `已启用 → ${st.biliOrigin}（已中继 ${st.stats.biliRequests} 次，直连回退 ${st.stats.biliFallbacks} 次）` : '已启用（未检测到运行中的 billion-context，直连中）')
          : '已关闭';
        lines.push(`billion-context 中继：${biliState}`);
      }
    }
    if (account.type === 'chatgpt') {
      try {
        const quota = await client.request('account/rateLimits/read', {}, 10000);
        const windowsFor = limits => [windowText('主要额度', limits?.primary), windowText('次要额度', limits?.secondary)].filter(Boolean);
        const grouped = windowsFor(quota?.rateLimitsByLimitId?.codex);
        const windows = grouped.length ? grouped : windowsFor(quota?.rateLimits);
        lines.push(...(windows.length ? windows : ['Codex 没有返回可显示的额度窗口。']));
      } catch {
        signal?.throwIfAborted();
        lines.push('Codex 暂未返回额度。');
      }
    }
    return { kind: 'success', text: lines.join('\n') };
  } finally {
    try {
      if (account && !signal?.aborted) await refreshModels?.(client, account);
    } finally {
      await client.close();
    }
  }
}

const STEP_LABELS = {
  new: '新线程',
  'new-trimmed': '新线程（历史按预算裁剪）',
  idle: '增量复用',
  'tool-calls': '工具续接',
};

const SETTLEMENT_OMISSION_TEXT = 'It sent you a message just before finishing, so its closing message is omitted.';
const boundContextSummary = typeof DshLlm.boundContextSummary === 'function'
  ? DshLlm.boundContextSummary
  : undefined;
const OFFICIAL_COMPLETED_SUMMARY = /^Background subagent ((?:[a-z][a-z0-9-]{0,31})(?:\/[a-z][a-z0-9-]{0,31})*|(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) finished and will do no further work unless you send it more\.$/u;
const isHostSnapshotMessage = message => message?.source?.kind === 'runtime-context'
  || (message?.source?.kind === 'time-context' && message?.source?.form === 'snapshot');
/** True only for the host's standard no-closing-body settlement notice. */
function isStandardOmittedSettlement(message) {
  const source = message?.source;
  if (message?.role !== 'user'
    || source?.kind !== 'subagent-settled' || source?.form !== 'notice'
    || source?.stopReason !== 'completed'
    || typeof source?.senderSessionId !== 'string' || !source.senderSessionId
    || typeof source?.summary !== 'string' || !source.summary) return false;
  const content = message.content;
  const summary = content?.[0]?.text;
  const exactSummary = summary === source.summary;
  const boundedOfficialSummary = typeof summary === 'string'
    && typeof boundContextSummary === 'function'
    && OFFICIAL_COMPLETED_SUMMARY.test(summary)
    && boundContextSummary(summary) === source.summary;
  return Array.isArray(content) && content.length === 2
    && content[0]?.type === 'text' && typeof summary === 'string'
    && (exactSummary || boundedOfficialSummary)
    && content[1]?.type === 'text' && content[1].text === SETTLEMENT_OMISSION_TEXT;
}
/** A committed, successful non-empty assistant answer (not a tool-call step). */
function isCommittedNonEmptyAnswer(message) {
  if (message?.role !== 'assistant' || message.source?.kind !== 'model'
    || !Array.isArray(message.content)) return false;
  if (message.content.some(block => block?.type === 'tool-call')) return false;
  return message.content.some(block => block?.type === 'text'
    && typeof block.text === 'string' && block.text.trim().length > 0);
}

const isRelay = message => message.role === 'user'
  && message.source.kind === 'agent-message' && message.source.form === 'relay';

function createStepTracker(ctx) {
  const assemblies = new WeakMap();
  // Per-agent native metering for the current turn: the timer starts at the
  // first admitted step and each step contributes its own cumulative snapshot
  // on top of the totals captured before that step.
  const meters = new WeakMap();
  // The last admitted step's notice-only input, keyed weakly by Agent. Each
  // step overwrites or clears it, so a lease can only use its own step's record.
  const noticeSteps = new WeakMap();
  // Stable ids admitted by this step's pre-step result (real user messages and same-batch
  // subagent context; the latest real user stays last when present, otherwise host order),
  // keyed by Agent. Only ids are kept, never bodies.
  // `human` records whether the accumulated batch includes a real user id.
  const admissionSteps = new WeakMap();
  const childSteps = new WeakMap();
  const followUpGuard = createFollowUpGuard(ctx);
  function trackChildStep(agent, signal) {
    // Assembly can precede pre-step or catalog publication for the same child.
    try {
      if (agent?.session?.header?.origin !== 'subagent' || !signal) return;
      childSteps.set(agent, signal);
      const parent = resolveAgentBySession(agent.session.header.parentSession);
      const child = parent && admissionSteps.get(parent)?.lease?.delegation?.get(agent.session.id);
      if (child?.agent === agent && !child.signal) child.signal = signal;
    } catch { /* no trusted delegation */ }
  }
  // A start can also resume an old child; only a new local catalog entry qualifies.
  const disposeCatalogListener = typeof ctx.on === 'function'
    ? ctx.on('session/event', (session, event) => {
        const id = event?.data?.childId, parentId = session?.id;
        if (event?.type !== 'subagent/catalog' || event.data?.mode !== 'continuable'
          || typeof id !== 'string' || !id || typeof parentId !== 'string' || !parentId) return;
        let agent;
        try { agent = resolveAgentBySession(parentId); } catch { return; }
        const admission = agent && admissionSteps.get(agent);
        const children = admission?.lease?.delegation;
        if (!children || children.has(id) || agent.session?.id !== parentId || admission.signal.aborted) return;
        let child;
        try { child = ctx.get?.('agents')?.get?.(id); } catch { return; }
        if (child?.session?.id !== id || child.session.header?.origin !== 'subagent'
          || child.session.header?.parentSession !== parentId) return;
        const stale = [agent.inbox?.nextStep, agent.inbox?.nextTurn].some(lane => Array.isArray(lane)
          && lane.some(message => isSubagentContextMessage(message) && message.source.senderSessionId === id));
        children.set(id, stale ? null : { agent: child, signal: childSteps.get(child) });
      })
    : null;

  const noticeStep = (messages, signal, modelSelection, turn) => {
    // Only runtime-context and time-context snapshots are not input. Settled notices
    // and relays contribute sender ids and scalar message ids only; never bodies.
    if (!signal || signal.aborted || modelSelection?.provider !== PROVIDER || !Array.isArray(messages)) return null;
    const senders = new Set();
    const inputs = [];
    for (const message of messages) {
      const source = message?.source;
      if (isHostSnapshotMessage(message)) continue;
      if (!isSubagentContextMessage(message)) return null;
      senders.add(source.senderSessionId);
      inputs.push(message);
    }
    if (senders.size === 0) return null;
    const record = { signal, turn, senders };
    // Keep only ids and senders, and only for complete homogeneous batches.
    if (senders.size === inputs.length && inputs.every(message => typeof message.id === 'string' && message.id.trim()
      && typeof message.source.senderSessionId === 'string' && message.source.senderSessionId.trim())
      && new Set(inputs.map(message => message.id)).size === inputs.length) {
      const pairs = inputs.map(message => ({ id: message.id, sender: message.source.senderSessionId }));
      if (inputs.every(isRelay)) record.relays = pairs;
      if (inputs.every(isStandardOmittedSettlement)) record.omissions = pairs;
    }
    return record;
  };

  const extractToolContext = assembly => {
    const toolStep = assembly?.toolStep && Array.isArray(assembly.toolStep.declarations) ? assembly.toolStep : undefined;
    if (assembly?.toolSet) return { toolSet: assembly.toolSet, ...(toolStep ? { toolStep } : {}) };
    if (!toolStep) return null;
    const owner = assembly.agent;
    return {
      toolStep,
      toolSet: {
        view: agent => (agent !== undefined && agent !== owner
          ? new Map()
          : new Map(toolStep.declarations.map(d => [d.name, d]))),
      },
    };
  };
  const disposeAssembleListener = typeof ctx.on === 'function'
    ? ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const agent = context?.agent ?? context?.toolStep?.agent;
        if (context?.toolStep) trackChildStep(agent, context.signal);
        if (agent) {
          const toolCtx = extractToolContext({ ...context, agent });
          if (toolCtx) {
            assemblies.set(agent, { agent, signal: context?.signal, ...toolCtx });
          }
        }
        const presentation = typeof next === 'function' ? await next() : undefined;
        if (context?.modelSelection?.provider !== PROVIDER || !Array.isArray(presentation?.sections)) return presentation;
        let changed = false;
        const sections = presentation.sections.map(section => {
          if (section?.name !== 'harness:identity' || section?.text !== 'You are an AI agent powered by DeepSeek Harness.') return section;
          changed = true;
          return { ...section, text: 'You are an AI agent.' };
        });
        return changed ? { ...presentation, sections } : presentation;
      })
    : null;
  const disposePreStepListener = typeof ctx.on === 'function'
    ? ctx.on('agent/pre-step', async ({ agent, signal, modelSelection, turn, step }, next) => {
        const tracked = agent && (typeof agent === 'object' || typeof agent === 'function');
        trackChildStep(agent, signal);
        const previousNotice = tracked ? noticeSteps.get(agent) : undefined;
        const previousAdmission = tracked ? admissionSteps.get(agent) : undefined;
        // Clear before awaiting so a step still in flight never reuses an older notice.
        if (tracked) {
          noticeSteps.delete(agent);
          admissionSteps.delete(agent);
        }
        const result = typeof next === 'function' ? await next() : undefined;
        // Only the host's actual admitted input counts; denials and empty results stay cleared.
        if (tracked && result?.kind === 'enter' && Array.isArray(result.messages)) {
          const record = noticeStep(result.messages, signal, modelSelection, turn);
          if (record) {
            const relays = previousNotice?.relays;
            const adjacent = turn !== undefined && previousNotice && (
              (previousNotice.turn === turn && previousNotice.signal === signal)
              || (step === 1 && Number.isFinite(previousNotice.turn) && turn === previousNotice.turn + 1
                && previousNotice.signal !== signal && previousNotice.signal?.aborted !== true)
            );
            if (record.omissions && relays?.length > 0 && adjacent
              && record.omissions.length === relays.length && previousAdmission?.human === false
              && Array.isArray(previousAdmission.ids)) {
              const admittedIds = new Set(previousAdmission.ids);
              if (relays.every(pair => admittedIds.has(pair.id))
                && record.omissions.every(pair => previousNotice.senders.has(pair.sender) && !admittedIds.has(pair.id))) {
                record.previousRelays = relays;
              }
            }
            noticeSteps.set(agent, record);
          }
          if (modelSelection?.provider === PROVIDER && !signal?.aborted) {
            const admitted = result.messages.filter(message => typeof message?.id === 'string' && message.id);
            const realIds = admitted
              .filter(message => message.role === 'user' && message.source?.kind === 'user')
              .map(message => message.id);
            const contextIds = admitted.filter(isAdmittedContextMessage).map(message => message.id);
            const continuation = previousAdmission && turn !== undefined
              && previousAdmission.turn === turn && previousAdmission.signal === signal;
            const priorIds = continuation ? previousAdmission.ids : [];
            const priorHuman = Boolean(continuation && previousAdmission.human === true);
            if (realIds.length > 0) {
              // Keep ids admitted earlier in the same turn/signal so an unfinished round that
              // already carried a human request stays protected when a later human request
              // arrives. Re-admitted ids move to the end instead of accumulating duplicates.
              const fresh = new Set([...contextIds, ...realIds]);
              const ids = [...priorIds.filter(id => !fresh.has(id)), ...fresh];
              const input = result.messages.filter(message => !isHostSnapshotMessage(message));
              const delegationUserId = input.length === 1 && input[0]?.role === 'user'
                && input[0].source?.kind === 'user' && typeof input[0].id === 'string' && input[0].id.trim()
                ? input[0].id : undefined;
              admissionSteps.set(agent, { signal, turn, ids, human: true, delegationUserId });
            } else if (contextIds.length > 0) {
              // Keep pure admitted-context chains (subagent relays and PTC deferred images) in host
              // order, but once a human was admitted keep that human id last so a fresh replay never
              // treats the human request as context.
              const ids = priorHuman
                ? [...contextIds, ...priorIds]
                : [...priorIds, ...contextIds];
              admissionSteps.set(agent, { signal, turn, ids, human: priorHuman });
            } else if (continuation) {
              // A tool-continuation step often admits only reminders or an empty batch. Carry the
              // same turn/signal batch ids so a forced fresh replay can still protect them; the
              // adapter extends only when the last id matches the current unfinished round.
              admissionSteps.set(agent, { signal, turn, ids: [...previousAdmission.ids], human: previousAdmission.human === true });
            } else {
              // Keep an empty current-step record so a later confirmed follow-up can join it.
              admissionSteps.set(agent, { signal, turn, ids: [], human: false });
            }
          }
        }
        if (tracked && result?.kind === 'enter' && modelSelection?.provider === PROVIDER && !signal?.aborted) {
          const previous = meters.get(agent);
          if (previous && turn !== undefined && previous.turn === turn) {
            // Same turn: reuse the clock and cumulative totals, but only a step with
            // the matching signal may attach to this record.
            previous.signal = signal;
          } else {
            // A new turn starts a fresh measurement.
            meters.set(agent, { turn, signal, startedAt: performance.now(), total: 0, output: 0, cacheRead: 0, latestAt: null, receiptAt: null, lastPrompt: null, mcpOk: 0, mcpErr: 0 });
          }
        }
        return result;
      })
    : null;

  function resolveAgentBySession(sessionId) {
    if (!sessionId) return undefined;
    const agents = ctx.get?.('agents');
    if (!agents || typeof agents.get !== 'function') return undefined;
    return agents.get(sessionId) ?? (!sessionId.startsWith('session-') ? agents.get(`session-${sessionId}`) : undefined);
  }

  function enterStep({ sessionId, signal, options, followUpMode }) {
    const agents = ctx.get?.('agents');
    const agent = resolveAgentBySession(sessionId);
    const captured = agent ? assemblies.get(agent) : undefined;
    const stepSignal = options?.signal;
    const validCaptured = captured && (!captured.signal || !captured.signal.aborted) && (!stepSignal || !captured.signal || captured.signal === stepSignal)
      ? captured
      : undefined;
    let runInInitiator;
    if (agents && agent && typeof agents.withInitiator === 'function') {
      const matchesInitiator = () => {
        try { return agents.get(sessionId) === agent || agents.get(`session-${sessionId}`) === agent; } catch { return false; }
      };
      runInInitiator = fn => (matchesInitiator() ? agents.withInitiator(agent, fn) : fn());
    }
    const notice = agent ? noticeSteps.get(agent) : undefined;
    const currentNotice = notice && stepSignal && notice.signal === stepSignal ? notice : undefined;
    const admission = agent ? admissionSteps.get(agent) : undefined;
    const currentAdmission = admission && stepSignal && admission.signal === stepSignal && !options?.purpose ? admission : undefined;
    const admissionLease = currentAdmission ? {} : undefined;
    const retryAttempt = currentAdmission?.lease !== undefined;
    const unadmittedAttempt = Boolean(agent && stepSignal && !currentAdmission && !options?.purpose);
    if (currentAdmission) currentAdmission.lease = admissionLease;
    const requestTail = Array.isArray(options?.messages)
      ? options.messages.findLast(message => !isHostSnapshotMessage(message)) : undefined;
    const delegation = !retryAttempt && currentAdmission?.delegationUserId && !stepSignal.aborted
      && requestTail?.role === 'user' && requestTail.source?.kind === 'user'
      && requestTail.id === currentAdmission.delegationUserId
      ? new Map() : undefined;
    if (delegation) admissionLease.delegation = delegation;
    const admitFollowUp = id => {
      if (!agent || !admissionLease || typeof id !== 'string' || !id || !stepSignal || stepSignal.aborted) return;
      const current = admissionSteps.get(agent);
      if (current !== currentAdmission || current.lease !== admissionLease
        || current.signal !== stepSignal) return;
      if (!current.ids.includes(id)) {
        current.ids.push(id);
        // A confirmed live follow-up is a real user id and now ends the accumulated batch.
        current.human = true;
      }
    };
    let followUps;
    if (agent && !options?.purpose) {
      try {
        followUps = watchFollowUps(ctx, { agent, signal, mode: followUpMode, onAdmitted: admitFollowUp, protect: message => followUpGuard.protect(agent, message) });
        // A same-step retry (agent/request-finish retry) skips pre-step, so this
        // admission record still carries the previous attempt's lease. A reload
        // can lose that WeakMap record altogether; a real step signal without a
        // current admission is equally untrusted. Keep either watcher sealed
        // before bind: input stays with the host until a real pre-step reopens it.
        if (retryAttempt || unadmittedAttempt) followUps.seal();
      } catch { /* follow-up watching is best-effort; the native route still streams */ }
    }
    const meter = agent && !options?.purpose ? meters.get(agent) : undefined;
    const meterSignal = stepSignal ?? signal;
    const activeMeter = meter && meter.signal === meterSignal && !meterSignal?.aborted ? meter : undefined;
    const before = activeMeter ? { total: activeMeter.total, output: activeMeter.output, cacheRead: activeMeter.cacheRead } : undefined;
    let leaseActive = true;
    return {
      agent,
      signal,
      ...(currentAdmission ? { admittedUserIds: currentAdmission.ids } : {}),
      ...(validCaptured?.toolSet ? { toolSet: validCaptured.toolSet } : {}),
      ...(validCaptured?.toolStep ? { toolStep: validCaptured.toolStep } : {}),
      ...(runInInitiator ? { runInInitiator } : {}),
      ...(followUps ? {
        bindSteer: (...args) => followUps.bind(...args),
        // Seal only this DSH step's live steer before its first visible block.
        sealSteer: () => followUps.seal(),
      } : {}),
      ...(activeMeter ? {
        recordUsage(usage, lastPrompt, stepKind) {
          if (meters.get(agent) !== activeMeter || activeMeter.signal !== meterSignal) return;
          activeMeter.lastPrompt = null;
          if (!Number.isFinite(usage?.totalTokens) || !Number.isFinite(usage?.outputTokens)) return;
          activeMeter.recentStep = Object.hasOwn(STEP_LABELS, stepKind) ? STEP_LABELS[stepKind] : '';
          // Each step reports a cumulative snapshot; replace, never add again.
          activeMeter.total = before.total + usage.totalTokens;
          activeMeter.output = before.output + usage.outputTokens;
          // Same replacement rule. A missing prior read is not zero: adding this step's
          // read onto an input total that includes that step would understate the hit rate.
          // A later valid snapshot in this step still uses the step-start baseline.
          const stepInput = usage.totalTokens - usage.outputTokens;
          if (Number.isSafeInteger(lastPrompt) && lastPrompt >= 0 && lastPrompt <= stepInput) activeMeter.lastPrompt = lastPrompt;
          const stepRead = usage.cacheReadTokens;
          activeMeter.cacheRead = Number.isFinite(before.cacheRead)
            && Number.isFinite(stepRead) && stepRead >= 0 && stepRead <= stepInput
            ? before.cacheRead + stepRead
            : null;
          activeMeter.latestAt = performance.now();
          activeMeter.receiptAt = Date.now();
        },
        recordMcpResult(success) {
          if (!leaseActive || meters.get(agent) !== activeMeter || activeMeter.signal !== meterSignal) return;
          if (success === true) activeMeter.mcpOk++;
          else activeMeter.mcpErr++;
        },
      } : {}),
      close: toolsPending => {
        leaseActive = false;
        if (delegation) delete admissionLease.delegation;
        if (toolsPending) delegation?.clear();
        return followUps?.close(toolsPending);
      },
      async mayEndSilently(hasCommentary) {
        const waiting = hasCommentary === true && delegation?.size > 0;
        const validDelegation = () => {
          try {
            return resolveAgentBySession(sessionId) === agent && admissionSteps.get(agent) === currentAdmission
              && currentAdmission.lease === admissionLease;
          } catch { return false; }
        };
        if (options?.purpose || !agent || (waiting ? !validDelegation() : !currentNotice || noticeSteps.get(agent) !== currentNotice)) return false;
        // Adapter calls this only after the current step had no valid answer. Its relay must not
        // back a later step's answered check, even when another child or queued notice allows
        // this step to end silently.
        if (currentNotice) currentNotice.relays = undefined;
        if (!stepSignal || (currentNotice && currentNotice.signal !== stepSignal) || stepSignal.aborted || signal?.aborted) return false;
        const rootId = agent.session?.id;
        if (typeof rootId !== 'string' || !rootId) return false;
        let subagents;
        try { subagents = ctx.get?.('subagents'); } catch { return false; }
        if (!subagents || typeof subagents.listDescendants !== 'function') return false;
        let descendants;
        try {
          descendants = await subagents.listDescendants(rootId, signal ?? stepSignal);
        } catch {
          return false;
        }
        if (stepSignal.aborted || signal?.aborted) return false;
        // The listing awaited: a newer step, a cleared record or cancellation now forbids silence.
        if (waiting ? !validDelegation() || agent.session?.id !== rootId : noticeSteps.get(agent) !== currentNotice) return false;
        if (!Array.isArray(descendants)) return false;
        const children = descendants.filter(entry => entry?.kind === 'child'
          && entry.parentId === rootId
          && typeof entry.id === 'string');
        if (waiting) {
          const started = children.filter(child => delegation.get(child.id));
          const nextStep = agent.inbox?.nextStep, nextTurn = agent.inbox?.nextTurn;
          // Do not turn new human or unrelated input into permission to stop.
          if (Array.isArray(nextTurn) && nextTurn.length) return false;
          if (Array.isArray(nextStep) && nextStep.some(message => !isSubagentContextMessage(message)
            || typeof message.id !== 'string' || !message.id
            || (message.source.kind === 'subagent-settled' && message.source.stopReason !== 'completed')
            || !started.some(child => child.id === message.source.senderSessionId))) return false;
          return started.some(child => {
            try {
              const live = agents?.get?.(child.id), { agent: original, signal: childSignal } = delegation.get(child.id);
              if (live && live !== original) return false;
              if (Array.isArray(nextStep) && nextStep.some(message => message.source.senderSessionId === child.id)) {
                return !childSignal?.aborted || nextStep.some(message => message.source.senderSessionId === child.id
                  && message.source.kind === 'subagent-settled' && message.source.stopReason === 'completed');
              }
              return live === original && child.activity === 'running' && live.status === 'running'
                && childSignal && !childSignal.aborted;
            }
            catch { return false; }
          });
        }
        // Every sender must be a listed direct child; completed children stay listed.
        if (![...currentNotice.senders].every(id => children.some(entry => entry.id === id))) return false;
        // A child that delivered its closing answer as a relay can finish with a standard
        // omitted-closing notice and nothing new to say. Only the immediately previous step's
        // relay (or the adjacent next-turn first step's inherited relay) of the same direct
        // children, followed by a committed non-empty answer and this step's matching admitted
        // omission notices at the request tail (snapshots ignored), is silent.
        const allowsOmittedSettlement = () => {
          if (!currentAdmission || currentAdmission.human === true) return false;
          const { previousRelays, omissions } = currentNotice;
          if (!previousRelays || !omissions) return false;
          const request = Array.isArray(options?.messages) ? options.messages : null;
          if (!request) return false;
          let index = request.length;
          const previous = () => {
            while (--index >= 0 && isHostSnapshotMessage(request[index]));
            return request[index];
          };
          const matchesBatch = (pairs, matches) => {
            for (let i = pairs.length - 1; i >= 0; i--) {
              const message = previous(), pair = pairs[i];
              if (message?.id !== pair.id || message.source?.senderSessionId !== pair.sender || !matches(message)) return false;
            }
            return true;
          };
          if (!matchesBatch(omissions, isStandardOmittedSettlement)
            || !isCommittedNonEmptyAnswer(previous()) || !matchesBatch(previousRelays, isRelay)) return false;
          const preceding = previous();
          return !preceding || (!previousRelays.some(pair => pair.id === preceding.id)
            && !omissions.some(pair => pair.id === preceding.id));
        };
        if (allowsOmittedSettlement()) return true;
        // The host consumes next-step only after this normal stop. A queued notice or relay
        // from a listed direct child is therefore a real continuation, even if that child
        // has already ended. Do not use this new route after human input in the same turn.
        if (currentAdmission?.human !== true) {
          const nextStep = agent.inbox?.nextStep;
          if (Array.isArray(nextStep) && nextStep.some(message => isSubagentContextMessage(message)
            && children.some(entry => entry.id === message.source.senderSessionId))) return true;
        }
        return children.some(entry => {
          if (!(entry.activity === 'running' && !currentNotice.senders.has(entry.id))) return false;
          // Catalog activity alone also lists resident sessions; require a live agent too.
          try {
            return agents?.get?.(entry.id)?.status === 'running';
          } catch {
            return false;
          }
        });
      },
    };
  }

  function meterText(agent) {
    const meter = agent && (typeof agent === 'object' || typeof agent === 'function') ? meters.get(agent) : undefined;
    if (!meter || meter.latestAt == null) return '';
    const elapsed = (meter.latestAt - meter.startedAt) / 1000;
    if (!(elapsed > 0) || !Number.isFinite(elapsed)) return '';
    if (!Number.isFinite(meter.total) || !Number.isFinite(meter.output)) return '';
    // Input side is total − output, which already includes cache reads and writes.
    const input = meter.total - meter.output;
    const cache = Number.isFinite(meter.cacheRead) && meter.cacheRead >= 0 && input > 0 && meter.cacheRead <= input
      ? ` · 输入缓存读取 ${meter.cacheRead} token（命中 ${(meter.cacheRead / input * 100).toFixed(1)}%）`
      : '';
    const single = Number.isSafeInteger(meter.lastPrompt) ? ` · 最近单次请求输入（含缓存）${meter.lastPrompt} token` : '';
    const recentStep = meter.recentStep ? ` · 最近记账步骤：${meter.recentStep}` : '';
    const receipt = receiptTimeText(meter.receiptAt);
    const at = receipt ? ` · 最近真实回执：${receipt}` : '';
    return `最近原生轮次实测：合计 ${meter.total} token · 输出 ${meter.output} token · 均速 ${(meter.output / elapsed).toFixed(1)} tok/s（输出 token ÷ 首步至最近回执耗时，含工具等待，非纯生成速率）${at}${cache}${single}${recentStep}`;
  }

  function mcpText(agent) {
    const meter = agent && (typeof agent === 'object' || typeof agent === 'function') ? meters.get(agent) : undefined;
    if (!meter || !Number.isSafeInteger(meter.mcpOk) || !Number.isSafeInteger(meter.mcpErr)
      || meter.mcpOk + meter.mcpErr <= 0) return '';
    return `最近原生轮次 MCP 已受理调用：正常返回 ${meter.mcpOk}、异常 ${meter.mcpErr}（仅本代理，不含准入拒绝，不代表交付）`;
  }

  return {
    resolveAgentBySession,
    enterStep,
    meterText,
    mcpText,
    dispose() {
      try { disposeAssembleListener?.(); } catch { /* ignore */ }
      try { disposePreStepListener?.(); } catch { /* ignore */ }
      try { disposeCatalogListener?.(); } catch { /* ignore */ }
      try { followUpGuard.dispose(); } catch { /* ignore */ }
    },
  };
}

function sessionProjectionText(agent, ctx) {
  try {
    const session = agent?.session;
    const snapshot = session
      && ctx.get?.('sessionProjections')?.getProjections?.(session, ['tokenUsage', 'sessionStats', 'contextPressure', 'inbox', 'admitting']);
    if (!snapshot?.values || !snapshot.meta) return '';
    const read = key => snapshot.meta[key]?.error === false && snapshot.values[key] && typeof snapshot.values[key] === 'object'
      ? snapshot.values[key] : undefined;
    const count = value => Number.isSafeInteger(value) && value >= 0;
    const lines = [];
    const usage = read('tokenUsage');
    if (usage) {
      const buckets = [usage.uncachedInputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens];
      if (buckets.every(count)) {
        const total = buckets.reduce((sum, value) => sum + value, 0);
        if (count(total) && total > 0) lines.push(`本会话全部模型（已结算）用量：合计 ${total} token · 未缓存输入 ${buckets[0]} · 缓存读取 ${buckets[1]} · 缓存写入 ${buckets[2]} · 输出 ${buckets[3]}`);
      }
    }
    const stats = read('sessionStats');
    if (stats && count(stats.decodeTokens) && Number.isFinite(stats.decodeMs) && stats.decodeMs > 0) {
      const speed = stats.decodeTokens / (stats.decodeMs / 1000);
      if (Number.isFinite(speed)) lines.push(`本会话全部模型（已结算）解码均速：${speed.toFixed(1)} tok/s（首个增量至消息提交，可能含工具等待）`);
    }
    const pressure = read('contextPressure');
    const window = pressure?.contextWindow;
    if (Number.isSafeInteger(window) && window > 0) lines.push(`最近请求窗口：${window} token`);
    if (count(pressure?.pressureTokens)) lines.push(`宿主最近上报输入（含缓存）：${pressure.pressureTokens} token`);
    if (count(pressure?.projectedTokens)) lines.push(`宿主下次输入估算：${pressure.projectedTokens} token`);
    const inbox = read('inbox');
    const admitting = read('admitting');
    for (const [label, entries] of [
      ['下一步待处理', inbox?.['next-step']],
      ['下一轮待处理', inbox?.['next-turn']],
      ['已接收待写入', admitting?.admitting],
    ]) {
      if (Array.isArray(entries) && entries.length > 0) lines.push(`${label}：${entries.length}`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

function activePresetText(agent, ctx) {
  try {
    if (!agent?.ctx) return '';
    const id = ctx.get?.('agentPresets')?.composedPreset?.(agent.ctx);
    return typeof id === 'string' && id.trim() && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(id)
      ? `当前代理预设：${id.trim()}` : '';
  } catch {
    return '';
  }
}

export function apply(ctx, config = {}) {
  ctx.effect(() => {
    const lifetime = new AbortController();
    const fiber = ctx.fiber;
    const fiberSignal = fiber?.signal;
    // Unload aborts the fiber before disposers run; compose that with manual rollback.
    const signal = fiberSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([lifetime.signal, fiberSignal])
      : lifetime.signal;
    const notifyModelsUpdated = () => {
      if (!signal.aborted && fiber?.isDisposed !== true) ctx.emit?.('llm/models-updated', PROVIDER);
    };
    const open = createOpen(ctx.subprocess, config, signal);
    const stepTracker = createStepTracker(ctx);
    const mapHostPath = path => ctx.get?.('fs')?.processPathFromHostPath?.(path);
    const bridge = createBridge({
      getTools: () => ctx.get?.('tools'),
      getAttachments: () => ctx.get?.('attachments'),
      mapHostPath,
      resolveAgent: sid => stepTracker.resolveAgentBySession(sid),
      log: msg => ctx.logger?.debug?.('[codex-cli-native] %s', msg),
    });
    const adapter = createAdapter(LlmAdapter, {
      open,
      lifetimeSignal: signal,
      getAttachments: () => ctx.get?.('attachments'),
      bridge,
      enterStep: stepTracker.enterStep,
      mapHostPath,
      onModelsUpdated: notifyModelsUpdated,
    });
    const disposeAdapter = ctx.llm.registerAdapter([PROVIDER], adapter);
    const disposeToolsChange = typeof ctx.on === 'function'
      ? ctx.on('tools/change', () => bridge.notifyAllToolsChanged?.())
      : null;
    const disposeSessions = sessionIds => {
      // During unload, leave parked sessions for adapter.dispose(), which is awaited by the effect.
      const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
        .filter(sessionId => typeof sessionId === 'string' && sessionId))];
      if (!ids.length || fiberSignal?.aborted) return Promise.resolve();
      const closing = async () => {
        await Promise.allSettled(ids.map(async sessionId => adapter.disposeSession(sessionId)));
      };
      if (typeof fiber?.task === 'function') {
        try {
          return Promise.resolve(fiber.task(closing)).catch(() => {});
        } catch { /* Inactive fiber: fall back to the ordinary listener path. */ }
      }
      return fiberSignal?.aborted ? Promise.resolve() : closing();
    };
    const disposeSession = sessionId => disposeSessions([sessionId]);
    const disposeSessionStop = request => {
      const sessionIds = Array.isArray(request?.sessionIds)
        ? request.sessionIds
        : [request?.sessionId];
      return disposeSessions(sessionIds);
    };
    const disposeSessionListener = typeof ctx.on === 'function'
      ? ctx.on('session/disposed', session => {
          const sessionId = session?.id;
          if (typeof sessionId !== 'string' || !sessionId) return;
          disposeSession(sessionId);
        })
      : null;
    const disposeSessionStopListener = typeof ctx.on === 'function'
      ? ctx.on('workspace/session-stop', disposeSessionStop)
      : null;
    const disposeSessionDeletedListener = typeof ctx.on === 'function'
      ? ctx.on('workspace/session-deleted', request => disposeSessions(request?.sessionIds))
      : null;
    const refreshModels = async (client, account) => {
      try { await adapter.refreshCatalog?.(client, account); } catch { /* 刷新失败不影响状态命令 */ }
      notifyModelsUpdated();
    };
    const commandSpec = {
      name: 'codex-cli-status',
      description: '查看原生 Codex CLI 的连接配置、登录/额度状态并刷新模型列表（不调用模型）',
      recordInput: false,
      handler: async ({ agent, signal }) => {
        const result = await status(open, signal, refreshModels, bridge);
        const meter = stepTracker.meterText(agent);
        const mcp = stepTracker.mcpText(agent);
        if (result?.kind === 'success') {
          if (meter) result.text += `\n${meter}`;
          if (mcp) result.text += `\n${mcp}`;
          const projection = sessionProjectionText(agent, ctx);
          if (projection) result.text += `\n${projection}`;
          const preset = activePresetText(agent, ctx);
          if (preset) result.text += `\n${preset}`;
          try {
            const current = agent?.model?.current?.();
            if (current?.provider === PROVIDER && typeof current.model === 'string' && current.model) {
              const selection = ctx.get?.('subagentModelSelection');
              try {
                if (typeof selection?.defaultRoute === 'function') {
                  const route = selection.defaultRoute();
                  if (route === undefined) result.text += `\n子代理默认模型：继承当前模型`;
                  else if (typeof route?.provider === 'string' && route.provider.trim()
                    && typeof route.model === 'string' && route.model.trim()) {
                    const same = route.provider === current.provider && route.model === current.model;
                    result.text += `\n子代理默认模型：固定${same ? '当前' : '其他'}模型`;
                  }
                }
              } catch { /* Optional default route must not affect explicit selection status. */ }
              const routes = selection?.allowedRoutes?.({ provider: current.provider, model: current.model });
              if (Array.isArray(routes)) {
                const allowed = routes.some(route => route?.provider === current.provider && route?.model === current.model);
                result.text += `\n子代理显式选模：当前模型${allowed ? '已授权' : '未授权'}`;
              }
            }
          } catch { /* Optional host selection settings must not affect status. */ }
        }
        return result;
      },
    };
    const rollback = error => {
      try { lifetime.abort(); } catch { /* ignore */ }
      try { disposeToolsChange?.(); } catch { /* ignore */ }
      try { disposeSessionListener?.(); } catch { /* ignore */ }
      try { disposeSessionStopListener?.(); } catch { /* ignore */ }
      try { disposeSessionDeletedListener?.(); } catch { /* ignore */ }
      try { stepTracker.dispose(); } catch { /* ignore */ }
      void bridge.close().catch(() => {});
      // Rollback must not mask the registration error: contain a synchronous throw.
      let disposing;
      try { disposing = adapter.dispose?.(); } catch { disposing = undefined; }
      Promise.resolve(disposing).catch(() => {});
      try { disposeAdapter(); } catch { /* ignore */ }
      throw error;
    };
    let disposeCommand;
    let commandFiber;
    try {
      if (typeof ctx.inject === 'function') {
        commandFiber = ctx.inject(['commands'], scope => {
          scope.effect(() => scope.commands.register(commandSpec), 'codex-cli-status command');
        });
      } else if (typeof ctx.commands?.register === 'function') {
        // Older hosts (and the unit-test mock context) expose commands synchronously.
        disposeCommand = ctx.commands.register(commandSpec);
      }
    } catch (error) {
      rollback(error);
    }
    let disposingCommand;
    return async () => {
      // Unload must not throw: a failure must not skip the remaining teardown steps,
      // otherwise pooled CLI processes and their scratch dirs stay behind.
      try { lifetime.abort(); } catch { /* ignore */ }
      try { disposingCommand = commandFiber?.dispose?.(); } catch { /* ignore */ }
      try { disposeToolsChange?.(); } catch { /* ignore */ }
      try { disposeSessionListener?.(); } catch { /* ignore */ }
      try { disposeSessionStopListener?.(); } catch { /* ignore */ }
      try { disposeSessionDeletedListener?.(); } catch { /* ignore */ }
      try { stepTracker.dispose(); } catch { /* ignore */ }
      try { disposeCommand?.(); } catch { /* ignore */ }
      try { disposeAdapter(); } catch { /* ignore */ }
      // Await the pool shutdown so pooled CLI processes and their scratch dirs are released on unload.
      let disposing;
      try { disposing = adapter.dispose?.(); } catch { disposing = undefined; }
      await Promise.resolve(disposing).catch(() => {});
      await bridge.close().catch(() => {});
      await Promise.resolve(disposingCommand).catch(() => {});
    };
  }, 'native Codex CLI route');
}
