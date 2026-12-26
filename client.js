window.__ModuleLoader__.load({
  id: 'dsh-codex-cli-native',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const namespace = 'codexCliNative';
    const formId = 'codex-cli-native';
    const dictionaries = {
      en: {
        subtitle: 'Works with whichever auth or provider your official Codex CLI uses (ChatGPT subscription, official API key, or third-party sub2api / custom provider configured in CODEX_HOME).',
        loading: 'Loading Codex CLI configuration…',
        unavailable: 'Configuration form is currently unavailable.',
        readOnly: 'Configuration is read-only and cannot be edited here.',
        executableLabel: 'Codex CLI executable',
        executablePlaceholder: 'Optional: auto-detect ChatGPT.app CLI on macOS or codex in PATH',
        executableHint: 'Leave blank to auto-detect on macOS (ChatGPT.app bundled CLI first, then codex in PATH), or enter a command name or absolute path.',
        codexHomeLabel: 'CODEX_HOME directory',
        codexHomePlaceholder: '/Users/yourname/.codex',
        codexHomeHint: 'Optional. Absolute path to your Codex login and configuration directory (leave blank for default ~/.codex; do not use ~).',
        speedModeLabel: 'Speed mode',
        speedStandard: 'Standard',
        speedFast: 'Fast',
        speedHint: 'Fast mode is a configured speed preference, not the actual tier of a running request. It applies to newly started turns and calls only; the turn already running keeps its tier. Fast requests the priority serviceTier for every Codex CLI model; whether the upstream honors it depends on the backend. You can also toggle it with the lightning button beside the model selector.',
        speedShortcutToFast: 'Fast mode · Standard → Fast (priority) · new turns only; the running turn is unchanged',
        speedShortcutToStandard: 'Fast mode · Fast → Standard · new turns only; the running turn is unchanged',
        contextWindowLabel: 'Window',
        contextWindowHintTitle: 'Context window limit of the most recent request: {tokens} tokens; no usage data yet.',
        speedToggleFailed: 'Speed mode change was not applied. Try again.',
        speedPendingToFast: 'Fast mode · Standard → Fast after this turn · click again to cancel',
        speedPendingToStandard: 'Fast mode · Fast → Standard after this turn · click again to cancel',
        outputVerbosityLabel: 'Output verbosity',
        verbosityDefault: 'Default',
        verbosityLow: 'Low',
        verbosityMedium: 'Medium',
        verbosityHigh: 'High',
        outputVerbosityHint: 'Controls how verbose Codex responses are when supported by the model.',
        reasoningSummaryLabel: 'Reasoning summary',
        reasoningSummaryAuto: 'Auto',
        reasoningSummaryConcise: 'Concise',
        reasoningSummaryDetailed: 'Detailed',
        reasoningSummaryNone: 'None',
        reasoningSummaryHint: 'Controls whether and how reasoning summaries are requested from Codex.',
        imageDetailLabel: 'Image detail',
        imageDetailAuto: 'Auto',
        imageDetailLow: 'Low',
        imageDetailHigh: 'High',
        imageDetailOriginal: 'Original',
        imageDetailHint: 'Controls vision detail level for image attachments.',
        mcpBridgeLabel: 'Reverse MCP bridge',
        mcpBridgeHint: 'Host the whole tool loop through a local loopback Streamable HTTP MCP bridge. When enabled, Token Monitor settles per whole turn (including tool waits). Disable it to use dynamicTools and settle per DSH step; late usage receipts may fold into the next step, so tok/s can read high and is not step-by-step real time.',
        billionContextLabel: 'billion-context relay',
        billionContextHint: 'Relay Codex CLI model requests through the local billion-context proxy. Falls back to a direct connection when it is not running.',
        billionContextOriginLabel: 'billion-context proxy address',
        billionContextOriginPlaceholder: 'http://127.0.0.1:18787',
        billionContextOriginHint: 'Optional loopback http(s) origin only (127.0.0.1, localhost or [::1]); leave blank to auto-discover.',
        invalidBillionContextOrigin: 'Proxy address must be a loopback http:// or https:// origin (127.0.0.1, localhost or [::1]); leave blank to auto-discover.',
        transportLabel: 'Transport protocol',
        transportAuto: 'Auto',
        transportSse: 'SSE',
        transportWebsocket: 'WebSocket',
        transportHint: 'Auto follows the CLI and existing relay policy. Explicit WebSocket connects directly and does not fall back to SSE on failure; it bypasses billion-context and Fast HTTP rewriting while still requesting native Fast.',
        followUpModeLabel: 'Follow-up handling',
        followUpQueue: 'Queue',
        followUpSteer: 'Steer',
        followUpModeHint: 'Queue waits for the next turn. Steer injects during the current turn when available and is retained if it fails. While steering, the earlier reply may continue to appear above your message.',
        toggleOn: 'Enabled',
        toggleOff: 'Disabled',
        idleTimeoutLabel: 'Idle timeout (seconds)',
        idleTimeoutHint: 'Whole number between 30 and 3600 seconds (default: 600).',
        toolUsageWaitLabel: 'Usage wait per tool step (ms)',
        toolUsageWaitHint: 'Whole number between 300 and 1500 milliseconds (default: 1500). Applies only when the reverse MCP bridge is disabled (dynamicTools); waiting longer cannot guarantee the usage receipt arrives earlier, and the worst case delays a tool call by that long.',
        invalidCodexHome: 'CODEX_HOME must be an absolute path (for example /Users/yourname/.codex or C:\\Users\\yourname\\.codex) and must not start with ~.',
        invalidExecutable: 'Executable must be a command name or an absolute path (no ~).',
        invalidIdleTimeout: 'Idle timeout must be a whole number between 30 and 3600 seconds.',
        invalidToolUsageWait: 'Usage wait must be a whole number between 300 and 1500 milliseconds.',
        save: 'Save',
        saving: 'Saving…',
        reset: 'Reset to defaults',
        saveSuccess: 'Saved and applied immediately. Run /codex-cli-status in chat to check status and refresh the model list.',
        resetSuccess: 'Reset to defaults and applied immediately. Run /codex-cli-status in chat to check status and refresh the model list.',
        saveRejected: 'Could not save changes because the configuration changed or was rejected. Please review and try again.',
        saveFailed: 'Failed to save configuration. Please check your input and try again.',
      },
      zh: {
        subtitle: '适用于本机官方 Codex CLI 当前使用的任意鉴权或服务商（ChatGPT 订阅、官方 API Key，或 CODEX_HOME 中配置的第三方 sub2api / 自定义 Provider）。',
        loading: '正在读取 Codex CLI 配置…',
        unavailable: '当前无法读取配置表单。',
        readOnly: '当前配置为只读，无法在此修改。',
        executableLabel: 'Codex CLI 可执行文件',
        executablePlaceholder: '可选：留空则优先使用 macOS ChatGPT.app 内置 CLI 或 PATH 中的 codex',
        executableHint: '留空时在 macOS 上优先查找 ChatGPT.app 内置 CLI，否则查找 PATH 中的 codex；也可填写命令名或绝对路径。',
        codexHomeLabel: 'CODEX_HOME 目录',
        codexHomePlaceholder: '/Users/yourname/.codex',
        codexHomeHint: '可选。Codex 登录与配置目录的绝对路径（留空使用默认 ~/.codex；不可填写以 ~ 开头的路径）。',
        speedModeLabel: '速度模式',
        speedStandard: '标准',
        speedFast: '加速 (Fast)',
        speedHint: '加速模式只是配置的速度偏好，并非正在运行请求的实际档位；仅对之后新开始的 turn/调用生效，运行中的 turn 保持不变。Fast 会为所有 Codex CLI 模型请求 priority serviceTier，后端是否实际采用取决于该服务端。也可以直接在输入框模型选择器旁的闪电按钮一键切换。',
        speedShortcutToFast: '加速模式 · 标准 → 加速 (Fast) · 仅新 turn 生效，运行中的 turn 不变',
        speedShortcutToStandard: '加速模式 · 加速 → 标准 · 仅新 turn 生效，运行中的 turn 不变',
        contextWindowLabel: '窗口',
        contextWindowHintTitle: '最近一次请求的窗口上限：{tokens} token，尚无用量数据',
        speedToggleFailed: '速度模式切换未生效，请重试。',
        speedPendingToFast: '加速模式 · 本轮结束后从标准切换到加速 (Fast) · 再点取消',
        speedPendingToStandard: '加速模式 · 本轮结束后从加速切换到标准 · 再点取消',
        outputVerbosityLabel: '输出详略度',
        verbosityDefault: '默认',
        verbosityLow: '简洁',
        verbosityMedium: '适中',
        verbosityHigh: '详细',
        outputVerbosityHint: '控制模型回复的详略程度（当所选模型支持时生效）。',
        reasoningSummaryLabel: '推理摘要',
        reasoningSummaryAuto: '自动',
        reasoningSummaryConcise: '精简',
        reasoningSummaryDetailed: '详细',
        reasoningSummaryNone: '关闭',
        reasoningSummaryHint: '控制是否向 Codex 请求推理摘要及其详细程度。',
        imageDetailLabel: '图片细节度',
        imageDetailAuto: '自动',
        imageDetailLow: '低',
        imageDetailHigh: '高',
        imageDetailOriginal: '原图',
        imageDetailHint: '控制发送图片附件时的视觉解析细节度。',
        mcpBridgeLabel: '反向 MCP 桥接',
        mcpBridgeHint: '通过本机回环 Streamable HTTP MCP 桥将整个工具循环留在 Codex 单轮内完成。开启时 Token Monitor 按整轮结算（含工具等待）；关闭后使用 dynamicTools，按 DSH 步骤结算，但用量回执可能晚到并入后一步，tok/s 可能偏高，并非逐步实时。',
        billionContextLabel: 'billion-context 中继',
        billionContextHint: '将 Codex CLI 模型请求中继到本机 billion-context 代理；未运行时自动降级直连。',
        billionContextOriginLabel: 'billion-context 代理地址',
        billionContextOriginPlaceholder: 'http://127.0.0.1:18787',
        billionContextOriginHint: '可选：仅接受本机回环 http(s) 地址（127.0.0.1、localhost 或 [::1]），留空自动发现。',
        invalidBillionContextOrigin: '代理地址必须是本机回环 http:// 或 https:// 源（仅 127.0.0.1、localhost 或 [::1]），留空可自动发现。',
        transportLabel: '传输协议',
        transportAuto: '自动',
        transportSse: 'SSE',
        transportWebsocket: 'WebSocket',
        transportHint: '自动遵循 CLI 和现有中继策略；显式 WebSocket 直接连接，失败时不回退 SSE，绕过 billion-context 与 Fast HTTP 补写，仍请求原生 Fast。',
        followUpModeLabel: '后续消息处理',
        followUpQueue: '排队',
        followUpSteer: '引导插话',
        followUpModeHint: '排队等待下一轮；引导在当前轮可用时注入，失败时保留。插话时，原回复可能继续显示在插话上方。',
        toggleOn: '开启',
        toggleOff: '关闭',
        idleTimeoutLabel: '空闲超时（秒）',
        idleTimeoutHint: '30 到 3600 之间的整数秒数（默认：600）。',
        toolUsageWaitLabel: '工具步骤用量等待（毫秒）',
        toolUsageWaitHint: '300 到 1500 之间的整数毫秒（默认：1500）。仅在关闭反向 MCP 桥接（使用 dynamicTools）后生效；Codex 的用量通知可能晚于工具调用返回，延长等待不能保证回执提前到达，最坏情况下工具调用会延迟该时长。',
        invalidCodexHome: 'CODEX_HOME 必须是绝对路径（例如 /Users/yourname/.codex 或 C:\\Users\\yourname\\.codex），且不能以 ~ 开头。',
        invalidExecutable: '可执行文件请填命令名或绝对路径（不支持 ~）。',
        invalidIdleTimeout: '空闲超时必须是 30 到 3600 之间的整数（秒）。',
        invalidToolUsageWait: '工具步骤用量等待必须是 300 到 1500 之间的整数（毫秒）。',
        save: '保存',
        saving: '正在保存…',
        reset: '恢复默认',
        saveSuccess: '已保存并立即生效；可在对话中运行 /codex-cli-status 查看状态并刷新模型列表。',
        resetSuccess: '已恢复默认设置并立即生效；可在对话中运行 /codex-cli-status 查看状态并刷新模型列表。',
        saveRejected: '保存未生效（配置可能已变更或被拒绝），请确认后重试。',
        saveFailed: '保存失败，请检查输入后重试。',
      },
    };

    const css = `.codex-cli-config{color:var(--dsw-alias-label-primary);display:grid;gap:12px;max-width:540px;font-size:14px}
.codex-cli-config p{margin:0;color:var(--dsw-alias-label-secondary);line-height:1.5}
.codex-cli-config .field{display:grid;gap:6px}
.codex-cli-config label{display:grid;gap:6px;font-weight:500}
.codex-cli-config .hint{font-size:12px}
.codex-cli-config input,.codex-cli-config button{font:inherit;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);padding:8px 12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3)}
.codex-cli-config input{width:100%;box-sizing:border-box}
.codex-cli-config input:disabled{opacity:.55;cursor:not-allowed}
.codex-cli-config .actions{display:flex;flex-wrap:wrap;gap:8px}
.codex-cli-config .choices{display:flex;flex-wrap:wrap;gap:8px}
.codex-cli-config button{cursor:pointer}
.codex-cli-config button.primary,.codex-cli-config button[aria-pressed="true"]{border-color:var(--dsw-alias-state-business-primary)}
.codex-cli-config button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.codex-cli-config button:disabled{opacity:.55;cursor:not-allowed}
.codex-cli-config button:focus-visible,.codex-cli-config input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.codex-cli-config .error{color:var(--dsw-alias-state-error-primary)}
.codex-cli-config .success{color:var(--dsw-alias-state-business-primary)}`;

    const shortcutCss = `.codexCliNativeSpeedSeat{display:inline-flex;align-items:center;gap:4px;flex:none}
.codexCliNativeSpeedBtn{display:inline-flex;align-items:center;justify-content:center;min-width:25px;min-height:27px;padding:2px 5px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,CanvasText);font:inherit;cursor:pointer}
.codexCliNativeSpeedBtn svg{width:14px;height:14px;display:block}
.codexCliNativeSpeedBtn[data-speed="standard"] svg{fill:none;stroke:currentColor;stroke-width:1.1}
.codexCliNativeSpeedBtn[data-speed="fast"]{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-label-primary,CanvasText))}
.codexCliNativeSpeedBtn[data-speed="fast"] svg{fill:currentColor;stroke:none}
.codexCliNativeSpeedBtn:hover:not(:disabled){background:color-mix(in srgb,currentColor 10%,transparent)}
.codexCliNativeSpeedBtn:focus-visible{outline:2px solid currentColor;outline-offset:1px}
.codexCliNativeSpeedBtn:disabled{cursor:default;opacity:.5}
.codexCliNativeWindowHint{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,CanvasText));font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));font-variant-numeric:tabular-nums;white-space:nowrap;cursor:default;user-select:none}
@container (max-width: 640px){.codexCliNativeWindowLabel{display:none}.codexCliNativeWindowHint::before{content:"≤"}}
[data-slot="conversation.input.right"]:has(.codexCliNativeSpeedSeat){display:flex;align-items:center}
div:has(>[data-slot="conversation.input.right"]>.codexCliNativeSpeedSeat):has(>[data-slot="conversation.input.model"]){column-gap:0}`;

    const boltPath = 'M9.58 1.077a.75.75 0 0 1 .405.82L9.165 6h4.085a.75.75 0 0 1 .567 1.241l-6.5 7.5a.75.75 0 0 1-1.302-.638L6.835 10H2.75a.75.75 0 0 1-.567-1.241l6.5-7.5a.75.75 0 0 1 .897-.182Z';
    const DEFAULT_IDLE_TIMEOUT = 600;
    const MIN_IDLE_TIMEOUT = 30;
    const MAX_IDLE_TIMEOUT = 3600;
    const DEFAULT_TOOL_USAGE_WAIT = 1500;
    const MIN_TOOL_USAGE_WAIT = 300;
    const MAX_TOOL_USAGE_WAIT = 1500;
    const SPEED_OPTIONS = [
      ['standard', 'speedStandard'],
      ['fast', 'speedFast'],
    ];
    const VERBOSITY_OPTIONS = [
      ['default', 'verbosityDefault'],
      ['low', 'verbosityLow'],
      ['medium', 'verbosityMedium'],
      ['high', 'verbosityHigh'],
    ];
    const REASONING_SUMMARY_OPTIONS = [
      ['auto', 'reasoningSummaryAuto'],
      ['concise', 'reasoningSummaryConcise'],
      ['detailed', 'reasoningSummaryDetailed'],
      ['none', 'reasoningSummaryNone'],
    ];
    const IMAGE_DETAIL_OPTIONS = [
      ['auto', 'imageDetailAuto'],
      ['low', 'imageDetailLow'],
      ['high', 'imageDetailHigh'],
      ['original', 'imageDetailOriginal'],
    ];
    const TRANSPORT_OPTIONS = [
      ['auto', 'transportAuto'],
      ['sse', 'transportSse'],
      ['websocket', 'transportWebsocket'],
    ];
    const FOLLOW_UP_OPTIONS = [
      ['queue', 'followUpQueue'],
      ['steer', 'followUpSteer'],
    ];
    const TOGGLE_OPTIONS = [
      ['on', 'toggleOn'],
      ['off', 'toggleOff'],
    ];
    // billion-context receives auth headers, so only loopback origins are accepted (matches src/bridge.js).
    const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '[0:0:0:0:0:0:0:1]']);

    function stringValue(value) {
      return typeof value === 'string' ? value : '';
    }

    function choiceValue(value, options, fallback) {
      return options.some(([key]) => key === value) ? value : fallback;
    }

    function speedValue(value) {
      return value === 'standard' ? 'standard' : 'fast';
    }

    function unmeasuredContextWindow(pressure) {
      if (!pressure || typeof pressure !== 'object') return null;
      const { contextWindow, pressureTokens, projectedTokens } = pressure;
      if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) return null;
      if ((projectedTokens ?? pressureTokens) !== undefined) return null;
      return contextWindow;
    }

    function compactContextWindow(tokens) {
      if (tokens < 1000) return String(tokens);
      if (tokens < 1_000_000) return `${Number((tokens / 1000).toFixed(1))}k`;
      return `${Number((tokens / 1_000_000).toFixed(1))}M`;
    }

    function verbosityValue(value) {
      return choiceValue(value, VERBOSITY_OPTIONS, 'default');
    }

    function reasoningSummaryValue(value) {
      return choiceValue(value, REASONING_SUMMARY_OPTIONS, 'auto');
    }

    function imageDetailValue(value) {
      return choiceValue(value, IMAGE_DETAIL_OPTIONS, 'auto');
    }

    function transportValue(value) {
      return choiceValue(value, TRANSPORT_OPTIONS, 'auto');
    }

    function followUpValue(value) {
      return choiceValue(value, FOLLOW_UP_OPTIONS, 'queue');
    }

    function idleTimeoutValue(value) {
      const num = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
      return typeof num === 'number' && Number.isInteger(num) && num >= MIN_IDLE_TIMEOUT && num <= MAX_IDLE_TIMEOUT
        ? num
        : DEFAULT_IDLE_TIMEOUT;
    }

    function parseIdleTimeout(raw) {
      const trimmed = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
      if (!/^\d+$/.test(trimmed)) return null;
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num) || num < MIN_IDLE_TIMEOUT || num > MAX_IDLE_TIMEOUT) return null;
      return num;
    }

    // Display-side clamp policy; saving still validates through the strict parseToolUsageWait.
    function toolUsageWaitValue(value) {
      const num = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
      return typeof num === 'number' && Number.isFinite(num)
        ? Math.min(MAX_TOOL_USAGE_WAIT, Math.max(MIN_TOOL_USAGE_WAIT, Math.round(num)))
        : DEFAULT_TOOL_USAGE_WAIT;
    }

    function parseToolUsageWait(raw) {
      const trimmed = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
      if (!/^\d+$/.test(trimmed)) return null;
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num) || num < MIN_TOOL_USAGE_WAIT || num > MAX_TOOL_USAGE_WAIT) return null;
      return num;
    }

    function isAbsolutePath(value) {
      return value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value);
    }

    // Returns '' for blank (auto-discovery), the normalized origin, or null when invalid.
    function normalizeLoopbackOrigin(raw) {
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      if (!trimmed) return '';
      let url;
      try { url = new URL(trimmed); } catch { return null; }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ? `${url.protocol}//${url.host}` : null;
    }

    function readSnapshot(form) {
      if (!form || typeof form.getSnapshot !== 'function') {
        return { status: 'unavailable', value: {}, revision: undefined, writable: false };
      }
      const snap = form.getSnapshot();
      if (!snap || typeof snap !== 'object') {
        return { status: 'unavailable', value: {}, revision: undefined, writable: false };
      }
      return snap;
    }

    function ConfigPage({ t, configForms }) {
      const form = configForms && typeof configForms.get === 'function' ? configForms.get(formId) : null;
      const [snap, setSnap] = React.useState(() => readSnapshot(form));
      const [executable, setExecutable] = React.useState(() => stringValue(snap.value?.executable));
      const [codexHome, setCodexHome] = React.useState(() => stringValue(snap.value?.codexHome));
      const [speedMode, setSpeedMode] = React.useState(() => speedValue(snap.value?.speedMode));
      const [outputVerbosity, setOutputVerbosity] = React.useState(() => verbosityValue(snap.value?.outputVerbosity));
      const [reasoningSummary, setReasoningSummary] = React.useState(() => reasoningSummaryValue(snap.value?.reasoningSummary));
      const [imageDetail, setImageDetail] = React.useState(() => imageDetailValue(snap.value?.imageDetail));
      const [transport, setTransport] = React.useState(() => transportValue(snap.value?.transport));
      const [followUpMode, setFollowUpMode] = React.useState(() => followUpValue(snap.value?.followUpMode));
      const [idleTimeoutSec, setIdleTimeoutSec] = React.useState(() => String(idleTimeoutValue(snap.value?.idleTimeoutSec)));
      const [toolUsageWaitMs, setToolUsageWaitMs] = React.useState(() => String(toolUsageWaitValue(snap.value?.toolUsageWaitMs)));
      const [mcpBridge, setMcpBridge] = React.useState(() => snap.value?.mcpBridge !== false);
      const [billionContext, setBillionContext] = React.useState(() => snap.value?.billionContext !== false);
      const [billionContextOrigin, setBillionContextOrigin] = React.useState(() => stringValue(snap.value?.billionContextOrigin));
      const [saving, setSaving] = React.useState(false);
      const [feedback, setFeedback] = React.useState(null);
      const aliveRef = React.useRef(false);
      const savingRef = React.useRef(false);
      const baseRevisionRef = React.useRef(snap.revision);
      const baselineRef = React.useRef({
        executable,
        codexHome,
        speedMode,
        outputVerbosity,
        reasoningSummary,
        imageDetail,
        transport,
        followUpMode,
        idleTimeoutSec,
        toolUsageWaitMs,
        mcpBridge,
        billionContext,
        billionContextOrigin,
      });

      React.useEffect(() => {
        aliveRef.current = true;
        setSnap(readSnapshot(form));
        if (!form || typeof form.subscribe !== 'function') {
          return () => { aliveRef.current = false; };
        }
        const unsubscribe = form.subscribe(() => {
          if (!aliveRef.current) return;
          setSnap(readSnapshot(form));
        });
        return () => {
          aliveRef.current = false;
          if (typeof unsubscribe === 'function') unsubscribe();
        };
      }, [form]);

      const isLoading = snap.status === 'loading';
      const isReady = snap.status === 'ready';
      const isWritable = isReady && Boolean(snap.writable);
      const savedExecutable = isReady ? stringValue(snap.value?.executable) : '';
      const savedCodexHome = isReady ? stringValue(snap.value?.codexHome) : '';
      const savedSpeedMode = isReady ? speedValue(snap.value?.speedMode) : 'fast';
      const savedOutputVerbosity = isReady ? verbosityValue(snap.value?.outputVerbosity) : 'default';
      const savedReasoningSummary = isReady ? reasoningSummaryValue(snap.value?.reasoningSummary) : 'auto';
      const savedImageDetail = isReady ? imageDetailValue(snap.value?.imageDetail) : 'auto';
      const savedTransport = isReady ? transportValue(snap.value?.transport) : 'auto';
      const savedFollowUpMode = isReady ? followUpValue(snap.value?.followUpMode) : 'queue';
      const savedIdleTimeoutSec = isReady ? idleTimeoutValue(snap.value?.idleTimeoutSec) : DEFAULT_IDLE_TIMEOUT;
      const savedToolUsageWaitMs = isReady ? toolUsageWaitValue(snap.value?.toolUsageWaitMs) : DEFAULT_TOOL_USAGE_WAIT;
      const savedMcpBridge = isReady ? snap.value?.mcpBridge !== false : true;
      const savedBillionContext = isReady ? snap.value?.billionContext !== false : true;
      const savedBillionContextOrigin = isReady ? stringValue(snap.value?.billionContextOrigin) : '';
      const nextExecutable = executable.trim();
      const nextCodexHome = codexHome.trim();
      const parsedBillionContextOrigin = normalizeLoopbackOrigin(billionContextOrigin);
      const nextIdleTimeoutStr = idleTimeoutSec.trim();
      const parsedIdleTimeout = parseIdleTimeout(idleTimeoutSec);
      const nextToolUsageWaitStr = toolUsageWaitMs.trim();
      const parsedToolUsageWait = parseToolUsageWait(toolUsageWaitMs);
      const unchanged = nextExecutable === savedExecutable
        && nextCodexHome === savedCodexHome
        && speedMode === savedSpeedMode
        && outputVerbosity === savedOutputVerbosity
        && reasoningSummary === savedReasoningSummary
        && imageDetail === savedImageDetail
        && transport === savedTransport
        && followUpMode === savedFollowUpMode
        && parsedIdleTimeout !== null
        && parsedIdleTimeout === savedIdleTimeoutSec
        && parsedToolUsageWait !== null
        && parsedToolUsageWait === savedToolUsageWaitMs
        && mcpBridge === savedMcpBridge
        && billionContext === savedBillionContext
        && parsedBillionContextOrigin !== null
        && parsedBillionContextOrigin === savedBillionContextOrigin;
      const dirty = isReady && (executable !== baselineRef.current.executable
        || codexHome !== baselineRef.current.codexHome
        || speedMode !== baselineRef.current.speedMode
        || outputVerbosity !== baselineRef.current.outputVerbosity
        || reasoningSummary !== baselineRef.current.reasoningSummary
        || imageDetail !== baselineRef.current.imageDetail
        || transport !== baselineRef.current.transport
        || followUpMode !== baselineRef.current.followUpMode
        || idleTimeoutSec !== baselineRef.current.idleTimeoutSec
        || toolUsageWaitMs !== baselineRef.current.toolUsageWaitMs
        || mcpBridge !== baselineRef.current.mcpBridge
        || billionContext !== baselineRef.current.billionContext
        || billionContextOrigin !== baselineRef.current.billionContextOrigin);

      React.useEffect(() => {
        if (!isReady || dirty) return;
        baseRevisionRef.current = snap.revision;
        baselineRef.current = {
          executable: savedExecutable,
          codexHome: savedCodexHome,
          speedMode: savedSpeedMode,
          outputVerbosity: savedOutputVerbosity,
          reasoningSummary: savedReasoningSummary,
          imageDetail: savedImageDetail,
          transport: savedTransport,
          followUpMode: savedFollowUpMode,
          idleTimeoutSec: String(savedIdleTimeoutSec),
          toolUsageWaitMs: String(savedToolUsageWaitMs),
          mcpBridge: savedMcpBridge,
          billionContext: savedBillionContext,
          billionContextOrigin: savedBillionContextOrigin,
        };
        setExecutable(savedExecutable);
        setCodexHome(savedCodexHome);
        setSpeedMode(savedSpeedMode);
        setOutputVerbosity(savedOutputVerbosity);
        setReasoningSummary(savedReasoningSummary);
        setImageDetail(savedImageDetail);
        setTransport(savedTransport);
        setFollowUpMode(savedFollowUpMode);
        setIdleTimeoutSec(String(savedIdleTimeoutSec));
        setToolUsageWaitMs(String(savedToolUsageWaitMs));
        setMcpBridge(savedMcpBridge);
        setBillionContext(savedBillionContext);
        setBillionContextOrigin(savedBillionContextOrigin);
      }, [
        isReady,
        dirty,
        snap.revision,
        savedExecutable,
        savedCodexHome,
        savedSpeedMode,
        savedOutputVerbosity,
        savedReasoningSummary,
        savedImageDetail,
        savedTransport,
        savedFollowUpMode,
        savedIdleTimeoutSec,
        savedToolUsageWaitMs,
        savedMcpBridge,
        savedBillionContext,
        savedBillionContextOrigin,
      ]);

      const allDefault = nextExecutable === ''
        && nextCodexHome === ''
        && savedExecutable === ''
        && savedCodexHome === ''
        && speedMode === 'fast'
        && savedSpeedMode === 'fast'
        && outputVerbosity === 'default'
        && savedOutputVerbosity === 'default'
        && reasoningSummary === 'auto'
        && savedReasoningSummary === 'auto'
        && imageDetail === 'auto'
        && savedImageDetail === 'auto'
        && transport === 'auto'
        && savedTransport === 'auto'
        && followUpMode === 'queue'
        && savedFollowUpMode === 'queue'
        && nextIdleTimeoutStr === String(DEFAULT_IDLE_TIMEOUT)
        && savedIdleTimeoutSec === DEFAULT_IDLE_TIMEOUT
        && nextToolUsageWaitStr === String(DEFAULT_TOOL_USAGE_WAIT)
        && savedToolUsageWaitMs === DEFAULT_TOOL_USAGE_WAIT
        && mcpBridge === true
        && savedMcpBridge === true
        && billionContext === true
        && savedBillionContext === true
        && parsedBillionContextOrigin === ''
        && savedBillionContextOrigin === '';
      const inputsDisabled = !isWritable || saving;
      const saveDisabled = !isWritable || saving || unchanged;
      const resetDisabled = !isWritable || saving || allDefault;

      async function runMutation(ops, nextValues, successKey) {
        if (savingRef.current || !isWritable || !form || typeof form.mutate !== 'function') return;
        savingRef.current = true;
        setSaving(true);
        setFeedback(null);
        try {
          const expectedRevision = unchanged ? snap.revision : baseRevisionRef.current;
          const ok = await form.mutate(ops, expectedRevision);
          if (!aliveRef.current) return;
          if (ok) {
            setExecutable(nextValues.executable);
            setCodexHome(nextValues.codexHome);
            setSpeedMode(nextValues.speedMode);
            setOutputVerbosity(nextValues.outputVerbosity);
            setReasoningSummary(nextValues.reasoningSummary);
            setImageDetail(nextValues.imageDetail);
            setTransport(nextValues.transport);
            setFollowUpMode(nextValues.followUpMode);
            setIdleTimeoutSec(nextValues.idleTimeoutSec);
            setToolUsageWaitMs(nextValues.toolUsageWaitMs);
            setMcpBridge(nextValues.mcpBridge);
            setBillionContext(nextValues.billionContext);
            setBillionContextOrigin(nextValues.billionContextOrigin);
            baselineRef.current = { ...nextValues };
            setFeedback({ kind: 'success', text: t(successKey) });
          } else {
            const fresh = readSnapshot(form);
            if (fresh.revision !== undefined) baseRevisionRef.current = fresh.revision;
            setFeedback({ kind: 'error', text: t('saveRejected') });
          }
        } catch {
          if (!aliveRef.current) return;
          setFeedback({ kind: 'error', text: t('saveFailed') });
        } finally {
          savingRef.current = false;
          if (aliveRef.current) setSaving(false);
        }
      }

      async function handleSave() {
        if (saveDisabled) return;
        if (nextCodexHome && (nextCodexHome.startsWith('~') || !isAbsolutePath(nextCodexHome))) {
          setFeedback({ kind: 'error', text: t('invalidCodexHome') });
          return;
        }
        if (nextExecutable && (nextExecutable.startsWith('~') || (/[\\/]/.test(nextExecutable) && !isAbsolutePath(nextExecutable)))) {
          setFeedback({ kind: 'error', text: t('invalidExecutable') });
          return;
        }
        if (parsedIdleTimeout === null) {
          setFeedback({ kind: 'error', text: t('invalidIdleTimeout') });
          return;
        }
        if (parsedToolUsageWait === null) {
          setFeedback({ kind: 'error', text: t('invalidToolUsageWait') });
          return;
        }
        if (parsedBillionContextOrigin === null) {
          setFeedback({ kind: 'error', text: t('invalidBillionContextOrigin') });
          return;
        }
        await runMutation(
          [
            { op: 'set', path: ['executable'], value: nextExecutable },
            { op: 'set', path: ['codexHome'], value: nextCodexHome },
            { op: 'set', path: ['speedMode'], value: speedMode },
            { op: 'set', path: ['outputVerbosity'], value: outputVerbosity },
            { op: 'set', path: ['reasoningSummary'], value: reasoningSummary },
            { op: 'set', path: ['imageDetail'], value: imageDetail },
            { op: 'set', path: ['transport'], value: transport },
            { op: 'set', path: ['followUpMode'], value: followUpMode },
            { op: 'set', path: ['idleTimeoutSec'], value: parsedIdleTimeout },
            { op: 'set', path: ['toolUsageWaitMs'], value: parsedToolUsageWait },
            { op: 'set', path: ['mcpBridge'], value: mcpBridge },
            { op: 'set', path: ['billionContext'], value: billionContext },
            { op: 'set', path: ['billionContextOrigin'], value: parsedBillionContextOrigin },
          ],
          {
            executable: nextExecutable,
            codexHome: nextCodexHome,
            speedMode,
            outputVerbosity,
            reasoningSummary,
            imageDetail,
            transport,
            followUpMode,
            idleTimeoutSec: String(parsedIdleTimeout),
            toolUsageWaitMs: String(parsedToolUsageWait),
            mcpBridge,
            billionContext,
            billionContextOrigin: parsedBillionContextOrigin,
          },
          'saveSuccess',
        );
      }

      async function handleReset() {
        if (resetDisabled) return;
        await runMutation(
          [
            { op: 'unset', path: ['executable'] },
            { op: 'unset', path: ['codexHome'] },
            { op: 'unset', path: ['speedMode'] },
            { op: 'unset', path: ['outputVerbosity'] },
            { op: 'unset', path: ['reasoningSummary'] },
            { op: 'unset', path: ['imageDetail'] },
            { op: 'unset', path: ['transport'] },
            { op: 'unset', path: ['followUpMode'] },
            { op: 'unset', path: ['idleTimeoutSec'] },
            { op: 'unset', path: ['toolUsageWaitMs'] },
            { op: 'unset', path: ['mcpBridge'] },
            { op: 'unset', path: ['billionContext'] },
            { op: 'unset', path: ['billionContextOrigin'] },
          ],
          {
            executable: '',
            codexHome: '',
            speedMode: 'fast',
            outputVerbosity: 'default',
            reasoningSummary: 'auto',
            imageDetail: 'auto',
            transport: 'auto',
            followUpMode: 'queue',
            idleTimeoutSec: String(DEFAULT_IDLE_TIMEOUT),
            toolUsageWaitMs: String(DEFAULT_TOOL_USAGE_WAIT),
            mcpBridge: true,
            billionContext: true,
            billionContextOrigin: '',
          },
          'resetSuccess',
        );
      }

      function renderChoiceField(labelKey, value, options, onSelect, hintKey) {
        return h('div', { className: 'field' },
          h('label', null, t(labelKey)),
          h('div', { className: 'choices', role: 'group', 'aria-label': t(labelKey) },
            options.map(([optValue, textKey]) => h('button', {
              key: optValue,
              type: 'button',
              disabled: inputsDisabled,
              'aria-pressed': value === optValue,
              onClick: () => {
                onSelect(optValue);
                setFeedback(null);
              },
            }, t(textKey))),
          ),
          h('p', { className: 'hint' }, t(hintKey)),
        );
      }

      return h('section', { className: 'codex-cli-config' },
        h('style', null, css),
        h('p', null, t('subtitle')),
        isLoading && h('p', { role: 'status', 'aria-live': 'polite' }, t('loading')),
        !isLoading && !isReady && h('p', { className: 'error', role: 'status' }, t('unavailable')),
        isReady && !isWritable && h('p', { role: 'status' }, t('readOnly')),
        h('div', { className: 'field' },
          h('label', null, t('executableLabel'),
            h('input', {
              type: 'text',
              value: executable,
              placeholder: t('executablePlaceholder'),
              disabled: inputsDisabled,
              autoComplete: 'off',
              'aria-label': t('executableLabel'),
              onChange: event => {
                setExecutable(event.target.value);
                setFeedback(null);
              },
            }),
          ),
          h('p', { className: 'hint' }, t('executableHint')),
        ),
        h('div', { className: 'field' },
          h('label', null, t('codexHomeLabel'),
            h('input', {
              type: 'text',
              value: codexHome,
              placeholder: t('codexHomePlaceholder'),
              disabled: inputsDisabled,
              autoComplete: 'off',
              'aria-label': t('codexHomeLabel'),
              onChange: event => {
                setCodexHome(event.target.value);
                setFeedback(null);
              },
            }),
          ),
          h('p', { className: 'hint' }, t('codexHomeHint')),
        ),
        renderChoiceField('speedModeLabel', speedMode, SPEED_OPTIONS, setSpeedMode, 'speedHint'),
        renderChoiceField('outputVerbosityLabel', outputVerbosity, VERBOSITY_OPTIONS, setOutputVerbosity, 'outputVerbosityHint'),
        renderChoiceField('reasoningSummaryLabel', reasoningSummary, REASONING_SUMMARY_OPTIONS, setReasoningSummary, 'reasoningSummaryHint'),
        renderChoiceField('imageDetailLabel', imageDetail, IMAGE_DETAIL_OPTIONS, setImageDetail, 'imageDetailHint'),
        renderChoiceField('transportLabel', transport, TRANSPORT_OPTIONS, setTransport, 'transportHint'),
        renderChoiceField('followUpModeLabel', followUpMode, FOLLOW_UP_OPTIONS, setFollowUpMode, 'followUpModeHint'),
        renderChoiceField('mcpBridgeLabel', mcpBridge ? 'on' : 'off', TOGGLE_OPTIONS, next => setMcpBridge(next === 'on'), 'mcpBridgeHint'),
        renderChoiceField('billionContextLabel', billionContext ? 'on' : 'off', TOGGLE_OPTIONS, next => setBillionContext(next === 'on'), 'billionContextHint'),
        h('div', { className: 'field' },
          h('label', null, t('idleTimeoutLabel'),
            h('input', {
              type: 'text',
              inputMode: 'numeric',
              autoComplete: 'off',
              value: idleTimeoutSec,
              disabled: inputsDisabled,
              'aria-label': t('idleTimeoutLabel'),
              onChange: event => {
                setIdleTimeoutSec(event.target.value);
                setFeedback(null);
              },
            }),
          ),
          h('p', { className: 'hint' }, t('idleTimeoutHint')),
        ),
        h('div', { className: 'field' },
          h('label', null, t('toolUsageWaitLabel'),
            h('input', {
              type: 'text',
              inputMode: 'numeric',
              autoComplete: 'off',
              value: toolUsageWaitMs,
              disabled: inputsDisabled,
              'aria-label': t('toolUsageWaitLabel'),
              onChange: event => {
                setToolUsageWaitMs(event.target.value);
                setFeedback(null);
              },
            }),
          ),
          h('p', { className: 'hint' }, t('toolUsageWaitHint')),
        ),
        h('div', { className: 'field' },
          h('label', null, t('billionContextOriginLabel'),
            h('input', {
              type: 'text',
              value: billionContextOrigin,
              placeholder: t('billionContextOriginPlaceholder'),
              disabled: inputsDisabled,
              autoComplete: 'off',
              'aria-label': t('billionContextOriginLabel'),
              onChange: event => {
                setBillionContextOrigin(event.target.value);
                setFeedback(null);
              },
            }),
          ),
          h('p', { className: 'hint' }, t('billionContextOriginHint')),
        ),
        h('div', { className: 'actions' },
          h('button', {
            type: 'button',
            className: 'primary',
            disabled: saveDisabled,
            onClick: handleSave,
          }, saving ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            disabled: resetDisabled,
            onClick: handleReset,
          }, t('reset')),
        ),
        feedback && h('p', {
          className: feedback.kind === 'error' ? 'error' : 'success',
          role: 'status',
          'aria-live': 'polite',
        }, feedback.text),
      );
    }

    function SpeedShortcut({ directory, configForms, t, locked, sessionId, useSession, useProjection }) {
      const pressure = typeof useProjection === 'function' ? useProjection('contextPressure') : undefined;
      const form = configForms && typeof configForms.get === 'function' ? configForms.get(formId) : null;
      const [dirSnap, setDirSnap] = React.useState(() => directory?.getSnapshot?.() ?? null);
      const [formSnap, setFormSnap] = React.useState(() => readSnapshot(form));
      const [busy, setBusy] = React.useState(false);
      const [failed, setFailed] = React.useState(false);
      const [pending, setPending] = React.useState(null);
      const running = Boolean(useSession?.(s => s.running));
      const aliveRef = React.useRef(false);
      const busyRef = React.useRef(false);

      React.useEffect(() => {
        aliveRef.current = true;
        setDirSnap(directory?.getSnapshot?.() ?? null);
        if (!directory || typeof directory.subscribe !== 'function') return () => { aliveRef.current = false; };
        const unsub = directory.subscribe(() => {
          if (aliveRef.current) setDirSnap(directory.getSnapshot());
        });
        return () => {
          aliveRef.current = false;
          if (typeof unsub === 'function') unsub();
        };
      }, [directory]);

      React.useEffect(() => {
        setFormSnap(readSnapshot(form));
        if (!form || typeof form.subscribe !== 'function') return;
        const unsub = form.subscribe(() => {
          if (aliveRef.current) setFormSnap(readSnapshot(form));
        });
        return () => { if (typeof unsub === 'function') unsub(); };
      }, [form]);

      const current = dirSnap?.current;
      const visible = current?.provider === formId && formSnap.status === 'ready';
      const hintWindow = visible ? unmeasuredContextWindow(pressure) : null;

      React.useEffect(() => {
        if (!visible || typeof document === 'undefined' || !document.head) return;
        const style = document.createElement('style');
        style.textContent = shortcutCss;
        document.head.append(style);
        return () => style.remove();
      }, [visible]);

      const speed = speedValue(formSnap.value?.speedMode);
      const isFast = speed === 'fast';
      const next = isFast ? 'standard' : 'fast';
      const disabled = Boolean(locked) || busy || !formSnap.writable;
      const pendingSpeed = running && pending && pending.speed !== speed ? pending.speed : null;
      const shownSpeed = pendingSpeed ?? speed;
      const hint = pendingSpeed
        ? t(pendingSpeed === 'fast' ? 'speedPendingToFast' : 'speedPendingToStandard')
        : failed ? t('speedToggleFailed') : t(isFast ? 'speedShortcutToStandard' : 'speedShortcutToFast');

      async function writeSpeed(target) {
        if (busyRef.current || !form || typeof form.set !== 'function') return;
        busyRef.current = true;
        setBusy(true);
        try {
          const applied = await form.set('speedMode', target);
          if (!applied && aliveRef.current) {
            console.warn('[codex-cli-native] speed mode change was not applied; the config may have changed.');
            setFailed(true);
          }
        } catch {
          // Form state remains authoritative on failure.
        } finally {
          busyRef.current = false;
          if (aliveRef.current) setBusy(false);
        }
      }

      React.useEffect(() => {
        if (!pending) return;
        const valid = pending.sessionId === sessionId && pending.form === form && visible && !locked && formSnap.writable && pending.speed !== speed;
        if (valid && running) return;
        setPending(null);
        if (!valid) return;
        setFailed(false);
        void writeSpeed(pending.speed);
      }, [pending, running, visible, locked, formSnap.writable, speed, sessionId, form]);

      if (!visible) return null;

      function toggle() {
        setFailed(false);
        if (disabled || busyRef.current || !form || typeof form.set !== 'function') return;
        if (running) {
          setPending(prev => prev ? null : { speed: next, sessionId, form });
          return;
        }
        return writeSpeed(next);
      }

      return h('span', { className: 'codexCliNativeSpeedSeat', 'data-speed': shownSpeed },
        h('button', {
          type: 'button',
          className: 'codexCliNativeSpeedBtn',
          'data-speed': shownSpeed,
          title: hint,
          'aria-label': hint,
          'aria-pressed': shownSpeed === 'fast',
          disabled,
          onClick: toggle,
        }, h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' },
          h('path', { fillRule: 'evenodd', clipRule: 'evenodd', d: boltPath }),
        )),
        hintWindow !== null && h('span', {
          className: 'codexCliNativeWindowHint',
          role: 'note',
          title: t('contextWindowHintTitle', { tokens: hintWindow }),
          'aria-label': t('contextWindowHintTitle', { tokens: hintWindow }),
        }, h('span', { className: 'codexCliNativeWindowLabel' }, t('contextWindowLabel')),
        compactContextWindow(hintWindow)),
      );
    }

    function resolveDirectory(directories, sessionId) {
      if (sessionId === undefined || !directories || typeof directories.directoryFor !== 'function') return null;
      try {
        return directories.directoryFor(sessionId)?.store ?? null;
      } catch {
        return null;
      }
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'codex-cli-native: locale');
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-codex-cli-native',
          locale: namespace,
        }, props => props?.view === 'page' ? h(ConfigPage, { t: props.t, configForms: ctx.configForms }) : null));
        const registerSpeed = scope => {
          const directories = scope.get?.('modelDirectories');
          scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'codex-cli-native-speed',
            order: 16,
            locale: namespace,
            inject: sessionId => ({
              sessionId,
              configForms: ctx.configForms,
              directory: resolveDirectory(directories, sessionId),
            }),
          }, SpeedShortcut));
        };
        if (typeof ctx.inject === 'function') ctx.inject(['modelDirectories'], registerSpeed);
        else registerSpeed(ctx);
      },
    };
  },
});
