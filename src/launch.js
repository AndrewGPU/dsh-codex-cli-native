import { mkdtemp, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { codedError, connectCodex } from './rpc.js';

const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const DISABLE_FEATURES = [
  'apps', 'plugins', 'shell_tool', 'unified_exec', 'code_mode', 'hooks',
  'browser_use', 'computer_use', 'image_generation', 'view_image',
  'multi_agent', 'multi_agent_v2', 'memories', 'workspace_dependencies',
  'skill_mcp_dependency_install', 'sleep_tool', 'goals',
];
// Tools exposed outside feature flags; each must be a key the CLI itself accepts.
const DISABLE_TOOLS = ['tools.experimental_request_user_input.enabled=false'];
const NATIVE_ENV = /^(HOME|USER|LOGNAME|PATH|SHELL|LANG|LC_\w+|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i;

export function nativeEnvironment(codexHome, ambient = process.env) {
  // Local DSH subprocess overlays its environment. Tombstone the rest, including
  // API credentials, endpoint overrides and host-specific directives.
  return {
    ...Object.fromEntries(Object.keys(ambient).filter(key => !NATIVE_ENV.test(key)).map(key => [key, undefined])),
    NODE_USE_ENV_PROXY: undefined,
    CODEX_HOME: codexHome,
  };
}

async function resolveCodex(subprocess, executable, signal) {
  try {
    if (!executable && process.platform === 'darwin') {
      try { return await subprocess.resolveExecutable(APP_CODEX, undefined, signal); }
      catch { signal.throwIfAborted(); } // Only executable discovery may fall back.
    }
    return await subprocess.resolveExecutable(executable || 'codex', undefined, signal);
  } catch {
    signal.throwIfAborted();
    throw codedError('未找到本机 Codex CLI。请安装官方 CLI，或在插件设置中指定 executable 的绝对路径。', 'CODEX_CLI_NOT_FOUND');
  }
}

function readRawSetting(value) {
  return typeof value?.get === 'function' ? value.get() : value;
}

function readSetting(value) {
  const raw = readRawSetting(value);
  return typeof raw === 'string' ? raw.trim() : '';
}

function readEnumSetting(value, allowed, fallback) {
  const str = readSetting(value);
  return allowed.includes(str) ? str : fallback;
}

function readIdleTimeoutMs(value) {
  const raw = readRawSetting(value);
  const num = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN);
  const sec = Number.isFinite(num) && num >= 30 && num <= 3600 ? num : 600;
  return Math.round(sec) * 1000;
}

const DEFAULT_TOOL_USAGE_WAIT_MS = 1500;
const MIN_TOOL_USAGE_WAIT_MS = 300;
const MAX_TOOL_USAGE_WAIT_MS = 1500;

// Clamp instead of rejecting: an out-of-range value must still leave a usable route.
function readToolUsageWaitMs(value) {
  const raw = readRawSetting(value);
  const num = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN);
  if (!Number.isFinite(num)) return DEFAULT_TOOL_USAGE_WAIT_MS;
  return Math.min(MAX_TOOL_USAGE_WAIT_MS, Math.max(MIN_TOOL_USAGE_WAIT_MS, Math.round(num)));
}

function checkNativeConfig(result) {
  const config = result?.config;
  if (!config || config.web_search !== 'disabled') {
    throw codedError('Codex 未采用独立文字聊天设置。请检查 Codex 版本或配置。', 'CODEX_PROTOCOL_MISMATCH');
  }
  return {
    modelProvider: typeof config.model_provider === 'string' && config.model_provider ? config.model_provider : null,
    model: typeof config.model === 'string' && config.model ? config.model : null,
    modelContextWindow: Number.isSafeInteger(config.model_context_window) && config.model_context_window > 0
      ? config.model_context_window
      : null,
  };
}

export function createOpen(subprocess, config, lifetime) {
  const resolveSettings = () => {
    const executable = readSetting(config?.executable);
    const codexHome = readSetting(config?.codexHome) || join(homedir(), '.codex');
    if (!isAbsolute(codexHome)) throw codedError('codexHome 必须是绝对路径（不展开 ~）。', 'CODEX_CONFIG_INVALID');
    return { executable, codexHome };
  };
  const readPreferences = () => ({
    speedMode: readEnumSetting(config?.speedMode, ['fast', 'standard'], 'standard'),
    outputVerbosity: readEnumSetting(config?.outputVerbosity, ['default', 'low', 'medium', 'high'], 'default'),
    reasoningSummary: readEnumSetting(config?.reasoningSummary, ['auto', 'concise', 'detailed', 'none'], 'auto'),
    imageDetail: readEnumSetting(config?.imageDetail, ['auto', 'low', 'high', 'original'], 'auto'),
    idleTimeoutMs: readIdleTimeoutMs(config?.idleTimeoutSec),
    toolUsageWaitMs: readToolUsageWaitMs(config?.toolUsageWaitMs),
  });
  // Validate eagerly when a static non-volatile codexHome is passed at startup.
  if (typeof config?.codexHome?.get !== 'function') resolveSettings();
  async function open(requestSignal, options = {}) {
    const persistent = options?.persistent === true;
    const signal = requestSignal ? AbortSignal.any([requestSignal, lifetime]) : lifetime;
    signal.throwIfAborted();
    const { executable, codexHome } = resolveSettings();
    const path = await resolveCodex(subprocess, executable, signal);
    const home = await stat(codexHome).catch(() => null);
    signal.throwIfAborted();
    if (!home?.isDirectory()) {
      throw codedError('Codex 登录/配置目录不存在或不可用。请检查 codexHome 路径后再试。', 'CODEX_CONFIG_INVALID');
    }
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-'));
    const { outputVerbosity } = readPreferences();
    const args = [path, 'app-server', '--listen', 'stdio://',
      '-c', 'web_search="disabled"',
      '-c', 'analytics.enabled=false',
      ...(outputVerbosity !== 'default' ? ['-c', `model_verbosity="${outputVerbosity}"`] : []),
      ...DISABLE_FEATURES.flatMap(feature => ['-c', `features.${feature}=false`]),
      ...DISABLE_TOOLS.flatMap(setting => ['-c', setting])];
    const capabilities = options?.experimentalApi === true ? { experimentalApi: true } : null;
    let client;
    let spawnedHandle;
    const discardCwd = () => rm(cwd, { recursive: true, force: true }).catch(() => {}); // Plugin-owned scratch may hold CLI files.
    const onStartupAbort = persistent && requestSignal
      ? () => {
          if (client) void client.close();
          else spawnedHandle?.terminate();
        }
      : null;
    const startupSubprocess = onStartupAbort
      ? {
          spawn(spec) {
            spawnedHandle = subprocess.spawn(spec);
            if (requestSignal.aborted) spawnedHandle?.terminate();
            return spawnedHandle;
          },
        }
      : subprocess;
    if (onStartupAbort) requestSignal.addEventListener('abort', onStartupAbort, { once: true });
    try {
      signal.throwIfAborted();
      client = await connectCodex({
        subprocess: startupSubprocess,
        argv: args,
        cwd,
        env: nativeEnvironment(codexHome),
        signal: persistent ? lifetime : signal,
        capabilities,
      });
      if (persistent && requestSignal?.aborted) {
        await client.close();
        requestSignal.throwIfAborted();
      }
      const effectiveConfig = checkNativeConfig(await client.request('config/read', { includeLayers: false, cwd }));
      signal.throwIfAborted();
      return { ...client, config: effectiveConfig, close: async () => { try { await client.close(); } finally { await discardCwd(); } } };
    } catch (error) {
      await client?.close();
      await discardCwd();
      signal.throwIfAborted();
      throw error;
    } finally {
      if (onStartupAbort) requestSignal.removeEventListener('abort', onStartupAbort);
    }
  }
  open.cacheKey = () => {
    const executable = readSetting(config?.executable);
    const codexHome = readSetting(config?.codexHome) || join(homedir(), '.codex');
    return `${executable}\0${codexHome}`;
  };
  open.preferences = readPreferences;
  open.speedMode = () => readPreferences().speedMode;
  open.codexHome = () => resolveSettings().codexHome;
  return open;
}
