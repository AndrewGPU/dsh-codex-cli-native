import { mkdtemp, rmdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { connectCodex } from './rpc.js';

const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const DISABLE_FEATURES = [
  'apps', 'plugins', 'shell_tool', 'unified_exec', 'code_mode', 'hooks',
  'browser_use', 'computer_use', 'image_generation', 'view_image',
  'multi_agent', 'multi_agent_v2', 'memories', 'workspace_dependencies',
  'skill_mcp_dependency_install',
];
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
    throw new Error('未找到本机 Codex CLI。请安装官方 CLI，或在插件设置中指定 executable 的绝对路径。');
  }
}

function readSetting(value) {
  const raw = typeof value?.get === 'function' ? value.get() : value;
  return typeof raw === 'string' ? raw.trim() : '';
}

function checkNativeConfig(result) {
  const config = result?.config;
  if (!config || config.web_search !== 'disabled') {
    throw new Error('Codex 未采用独立文字聊天设置。请检查 Codex 版本或配置。');
  }
  return {
    modelProvider: typeof config.model_provider === 'string' && config.model_provider ? config.model_provider : null,
    model: typeof config.model === 'string' && config.model ? config.model : null,
  };
}

export function createOpen(subprocess, config, lifetime) {
  const resolveSettings = () => {
    const executable = readSetting(config?.executable);
    const codexHome = readSetting(config?.codexHome) || join(homedir(), '.codex');
    if (!isAbsolute(codexHome)) throw new Error('codexHome 必须是绝对路径（不展开 ~）。');
    return { executable, codexHome };
  };
  // Validate eagerly when a static non-volatile codexHome is passed at startup.
  if (typeof config?.codexHome?.get !== 'function') resolveSettings();
  async function open(requestSignal) {
    const signal = requestSignal ? AbortSignal.any([requestSignal, lifetime]) : lifetime;
    signal.throwIfAborted();
    const { executable, codexHome } = resolveSettings();
    const path = await resolveCodex(subprocess, executable, signal);
    const home = await stat(codexHome).catch(() => null);
    signal.throwIfAborted();
    if (!home?.isDirectory()) {
      throw new Error('Codex 登录/配置目录不存在或不可用。请检查 codexHome 路径后再试。');
    }
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-'));
    const args = [path, 'app-server', '--listen', 'stdio://',
      '-c', 'web_search="disabled"',
      '-c', 'analytics.enabled=false',
      ...DISABLE_FEATURES.flatMap(feature => ['-c', `features.${feature}=false`])];
    let client;
    const discardCwd = () => rmdir(cwd).catch(() => {}); // Empty plugin-owned scratch only.
    try {
      client = await connectCodex({ subprocess, argv: args, cwd, env: nativeEnvironment(codexHome), signal });
      const effectiveConfig = checkNativeConfig(await client.request('config/read', { includeLayers: false, cwd }));
      signal.throwIfAborted();
      return { ...client, config: effectiveConfig, close: async () => { await client.close(); await discardCwd(); } };
    } catch (error) {
      await client?.close();
      await discardCwd();
      signal.throwIfAborted();
      throw error;
    }
  }
  open.cacheKey = () => {
    const executable = readSetting(config?.executable);
    const codexHome = readSetting(config?.codexHome) || join(homedir(), '.codex');
    return `${executable}\0${codexHome}`;
  };
  return open;
}
