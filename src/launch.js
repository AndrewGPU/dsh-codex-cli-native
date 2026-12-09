import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { codedError, connectCodex } from './rpc.js';
import { ensureDirectToolCatalog } from './model-catalog.js';

const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
// `code_mode_host` is enabled by default and registers a built-in MCP server named
// "codex" (tool `exec`), which DSH must never accept; code execution goes through the
// dsh_tools bridge instead.
const DISABLE_FEATURES = [
  'apps', 'plugins', 'plugin_sharing', 'remote_plugin', 'shell_tool', 'unified_exec', 'code_mode', 'code_mode_host', 'hooks',
  'tool_suggest', 'skill_search',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser',
  'computer_use', 'image_generation', 'view_image',
  'multi_agent', 'multi_agent_v2', 'memories', 'workspace_dependencies',
  'skill_mcp_dependency_install', 'sleep_tool', 'goals',
];
// Tools exposed outside feature flags; each must be a key the CLI itself accepts.
const DISABLE_TOOLS = [
  'tools.experimental_request_user_input.enabled=false',
  'tools.update_plan.enabled=false',
];
// `codex debug models` prints the built-in catalog as one JSON object; bound how much
// stdout is buffered so a misbehaving CLI cannot grow memory during launch.
const PROBE_OUTPUT_LIMIT = 8 * 1024 * 1024;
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

function readBoolSetting(value, fallback) {
  const raw = readRawSetting(value);
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

function tomlKeySegment(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function unquoteTomlString(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed); } catch { return trimmed.slice(1, -1); }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const TOML_INLINE_KEY_RE = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=\s*(.+)$/;

function unquoteTomlKey(match) {
  if (match[1] !== undefined) return unquoteTomlString(`"${match[1]}"`);
  return match[2] ?? match[3];
}

function tomlStringValue(raw) {
  const match = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(raw);
  if (!match) return null;
  return match[1] !== undefined ? unquoteTomlString(`"${match[1]}"`) : match[2];
}

// Returns the text between the opening "{" at braceStart and its matching "}" on the same line,
// skipping braces/commas that live inside quoted strings. Null when the brace never closes.
function tomlInlineBody(line, braceStart) {
  let depth = 0;
  for (let i = braceStart; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      for (i++; i < line.length; i++) {
        if (quote === '"' && line[i] === '\\') { i++; continue; }
        if (line[i] === quote) break;
      }
      if (i >= line.length) return null;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return line.slice(braceStart + 1, i); }
  }
  return null;
}

function splitTomlTopLevel(body) {
  const parts = [];
  let depth = 0, quote = null, start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) { parts.push(body.slice(start, i)); start = i + 1; }
  }
  parts.push(body.slice(start));
  return parts;
}

function tomlInlinePairs(body) {
  const pairs = [];
  for (const part of splitTomlTopLevel(body)) {
    const match = TOML_INLINE_KEY_RE.exec(part.trim());
    if (match) pairs.push({ key: unquoteTomlKey(match), value: match[4].trim() });
  }
  return pairs;
}

function tomlLeafName(path) {
  const match = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/.exec(path.trim());
  return match ? unquoteTomlString(match[1]) : null;
}

export function parseCodexTomlSummary(content) {
  const summary = {
    modelProvider: null,
    openaiBaseUrl: null,
    chatgptBaseUrl: null,
    providers: {},
    mcpServers: [],
  };
  if (typeof content !== 'string' || !content) return summary;
  let table = '';
  let curProvider = null;
  const mcpSet = new Set();
  let pendingMcpInline = null; // { text, braceStart } when a top-level/profiles inline table spans lines.
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (pendingMcpInline) {
      pendingMcpInline.text += ` ${line}`;
      const body = tomlInlineBody(pendingMcpInline.text, pendingMcpInline.braceStart);
      if (body !== null) {
        for (const pair of tomlInlinePairs(body)) if (pair.key) mcpSet.add(pair.key);
        pendingMcpInline = null;
      }
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    const tableMatch = /^\[([^\]]+)\](?:\s*#.*)?$/.exec(line);
    if (tableMatch) {
      table = tableMatch[1].trim();
      curProvider = null;
      if (table.startsWith('model_providers.')) {
        const rest = table.slice('model_providers.'.length).trim();
        const segMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(rest);
        if (segMatch) {
          curProvider = segMatch[1] ?? segMatch[2] ?? segMatch[3];
          summary.providers[curProvider] ??= {};
        }
      } else if (table.startsWith('mcp_servers.')) {
        const rest = table.slice('mcp_servers.'.length).trim();
        const segMatch = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/.exec(rest);
        if (segMatch) {
          const name = segMatch[1] !== undefined ? unquoteTomlString(`"${segMatch[1]}"`) : (segMatch[2] ?? segMatch[3]);
          if (name) mcpSet.add(name);
        }
      } else if (table.startsWith('projects.')) {
        const projMcpMatch = /^projects\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\.\s*mcp_servers\s*\.\s*(.+)$/.exec(table);
        if (projMcpMatch) {
          const name = tomlLeafName(projMcpMatch[1]);
          if (name) mcpSet.add(name);
        }
      } else {
        const profMcpMatch = /^profiles\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\.\s*mcp_servers\s*\.\s*(.+)$/.exec(table);
        if (profMcpMatch) {
          const segMatch = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/.exec(profMcpMatch[1].trim());
          if (segMatch) {
            const name = segMatch[1] !== undefined ? unquoteTomlString(`"${segMatch[1]}"`) : (segMatch[2] ?? segMatch[3]);
            if (name) mcpSet.add(name);
          }
        }
      }
      continue;
    }
    if (table === '' || table.startsWith('profiles.')) {
      const mcpKeyMatch = /^(?:profiles\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\.\s*)?mcp_servers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|=)/.exec(line);
      if (mcpKeyMatch) {
        const name = mcpKeyMatch[1] !== undefined ? unquoteTomlString(`"${mcpKeyMatch[1]}"`) : (mcpKeyMatch[2] ?? mcpKeyMatch[3]);
        if (name) mcpSet.add(name);
        continue;
      }
      const mcpInlineMatch = /^(?:profiles\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\.\s*)?mcp_servers\s*=\s*\{/.exec(line);
      if (mcpInlineMatch) {
        const body = tomlInlineBody(line, mcpInlineMatch[0].length - 1);
        if (body !== null) {
          for (const pair of tomlInlinePairs(body)) if (pair.key) mcpSet.add(pair.key);
          continue;
        }
        pendingMcpInline = { text: line, braceStart: mcpInlineMatch[0].length - 1 };
        continue;
      }
    }
    if (table === '') {
      const projMcpKeyMatch = /^projects\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\.\s*mcp_servers\s*\.\s*(.+)$/.exec(line);
      if (projMcpKeyMatch) {
        const name = tomlLeafName(projMcpKeyMatch[1]);
        if (name) mcpSet.add(name);
        continue;
      }
    }
    if (table === '') {
      const dottedProviderMatch = /^model_providers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*\.\s*(?:base_url|"base_url"|'base_url')\s*=\s*(.+)$/.exec(line);
      if (dottedProviderMatch) {
        const name = dottedProviderMatch[1] !== undefined ? unquoteTomlString(`"${dottedProviderMatch[1]}"`) : (dottedProviderMatch[2] ?? dottedProviderMatch[3]);
        const val = tomlStringValue(dottedProviderMatch[4]);
        if (name && val) summary.providers[name] = { ...summary.providers[name], baseUrl: val };
        continue;
      }
      const inlineProviderMatch = /^model_providers\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=\s*\{/.exec(line);
      if (inlineProviderMatch) {
        const name = inlineProviderMatch[1] !== undefined ? unquoteTomlString(`"${inlineProviderMatch[1]}"`) : (inlineProviderMatch[2] ?? inlineProviderMatch[3]);
        const body = tomlInlineBody(line, inlineProviderMatch[0].length - 1);
        if (name && body !== null) {
          summary.providers[name] ??= {};
          for (const pair of tomlInlinePairs(body)) {
            if (pair.key === 'base_url') {
              const val = tomlStringValue(pair.value);
              if (val) summary.providers[name].baseUrl = val;
            }
          }
          continue;
        }
      }
    }
    const kvMatch = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1] !== undefined ? unquoteTomlString(`"${kvMatch[1]}"`) : (kvMatch[2] ?? kvMatch[3]);
    const val = kvMatch[4] !== undefined ? unquoteTomlString(`"${kvMatch[4]}"`) : kvMatch[5];
    if (table === '') {
      if (key === 'model_provider' && val) summary.modelProvider = val;
      else if (key === 'openai_base_url' && val) summary.openaiBaseUrl = val;
      else if (key === 'chatgpt_base_url' && val) summary.chatgptBaseUrl = val;
    } else if (curProvider && key === 'base_url' && val) {
      summary.providers[curProvider].baseUrl = val;
    }
  }
  summary.mcpServers = [...mcpSet];
  return summary;
}

// Opening a CLI inspects the same Codex home repeatedly; cache the parsed summary while the
// config/auth files stay unchanged. Kept tiny and TTL-bounded so edits are picked up quickly.
const INSPECT_CACHE_MAX = 4;
const INSPECT_CACHE_TTL_MS = 60_000;
const inspectCache = new Map(); // codexHome -> { signature, until, info }

function copyInspected(info) {
  return {
    ...info,
    providers: Object.fromEntries(Object.entries(info.providers).map(([name, value]) => [name, { ...value }])),
    mcpServers: [...info.mcpServers],
    upstream: info.upstream ? { ...info.upstream } : null,
  };
}

/**
 * Reads config.toml and auth.json once per (mtimeMs, size) state and caches the parsed summary.
 */
export async function inspectCodexHome(codexHome) {
  const configPath = join(codexHome, 'config.toml');
  const authPath = join(codexHome, 'auth.json');
  const [tomlStat, authStat] = await Promise.all([
    stat(configPath).catch(() => null),
    stat(authPath).catch(() => null),
  ]);
  const signature = [
    tomlStat?.mtimeMs ?? -1, tomlStat?.size ?? -1,
    authStat?.mtimeMs ?? -1, authStat?.size ?? -1,
  ].join('|');
  const cached = inspectCache.get(codexHome);
  if (cached && cached.signature === signature && cached.until > Date.now()) {
    return copyInspected(cached.info);
  }
  let tomlRaw = '';
  try { tomlRaw = await readFile(configPath, 'utf8'); } catch { /* absent */ }
  const summary = parseCodexTomlSummary(tomlRaw);
  let hasApiKey = false;
  try {
    const auth = JSON.parse(await readFile(authPath, 'utf8'));
    hasApiKey = typeof auth?.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim().length > 0;
  } catch { /* absent or keyring */ }
  let upstream = null;
  const configuredProvider = summary.modelProvider || (summary.providers.openai?.baseUrl ? 'openai' : null);
  if (configuredProvider && summary.providers[configuredProvider]?.baseUrl) {
    upstream = {
      kind: 'provider',
      provider: configuredProvider,
      baseUrl: summary.providers[configuredProvider].baseUrl,
    };
  } else if (summary.openaiBaseUrl) {
    upstream = { kind: 'openai', provider: null, baseUrl: summary.openaiBaseUrl };
  } else if (summary.chatgptBaseUrl) {
    upstream = { kind: 'chatgpt', provider: null, baseUrl: summary.chatgptBaseUrl };
  } else if (!summary.modelProvider || summary.modelProvider === 'openai') {
    upstream = hasApiKey
      ? { kind: 'openai', provider: null, baseUrl: 'https://api.openai.com/v1' }
      : { kind: 'chatgpt', provider: null, baseUrl: 'https://chatgpt.com/backend-api' };
  }
  const info = { ...summary, hasApiKey, upstream };
  inspectCache.delete(codexHome);
  inspectCache.set(codexHome, { signature, until: Date.now() + INSPECT_CACHE_TTL_MS, info });
  while (inspectCache.size > INSPECT_CACHE_MAX) inspectCache.delete(inspectCache.keys().next().value);
  return copyInspected(info);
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

function unexpectedEnabledMcpServers(config, allowDshTools) {
  const servers = config?.mcp_servers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  return Object.keys(servers).filter(name =>
    servers[name]?.enabled !== false && (!allowDshTools || name !== 'dsh_tools'));
}

function checkNativeConfig(result, options = {}) {
  const config = result?.config;
  if (!config || config.web_search !== 'disabled'
    || unexpectedEnabledMcpServers(config, Boolean(options.allowDshTools)).length > 0) {
    throw codedError('Codex 未采用独立文字聊天设置。请检查 Codex 版本或配置。', 'CODEX_PROTOCOL_MISMATCH');
  }
  return {
    modelProvider: typeof config.model_provider === 'string' && config.model_provider ? config.model_provider : null,
    model: typeof config.model === 'string' && config.model ? config.model : null,
    modelContextWindow: Number.isSafeInteger(config.model_context_window) && config.model_context_window > 0
      ? config.model_context_window
      : null,
    serviceTier: typeof config.service_tier === 'string' && config.service_tier ? config.service_tier : null,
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
  const readBridgePreferences = () => ({
    mcpBridge: readBoolSetting(config?.mcpBridge, true),
    billionContext: readBoolSetting(config?.billionContext, true),
    billionContextOrigin: readSetting(config?.billionContextOrigin),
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
    const { outputVerbosity, idleTimeoutMs } = readPreferences();
    // MCP tool calls must be able to run as long as the turn heartbeat allows, otherwise a
    // legitimately long tool is killed at 600 s even when idleTimeoutSec is larger. The
    // 600 s floor keeps the historical default (idleTimeoutSec=600) byte-for-byte identical.
    const toolTimeoutSec = Math.max(600, Math.round(idleTimeoutMs / 1000));
    const mcpBridgeUrl = typeof options?.mcpBridgeUrl === 'string' && options.mcpBridgeUrl ? options.mcpBridgeUrl : '';
    const biliRelayUrl = typeof options?.biliRelayUrl === 'string' && options.biliRelayUrl ? options.biliRelayUrl : '';
    const upstream = options?.upstream ?? null;
    const disableMcpServers = Array.isArray(options?.disableMcpServers) ? options.disableMcpServers : [];
    // Codex marks most models `code_mode_only`, which routes every tool call through the
    // code-mode host that DSH deliberately disables; MCP tools then fail closed with
    // "code-mode host is disabled". A catalog with the direct tool surface keeps the host
    // disabled while letting Codex expose dsh_tools directly.
    let catalogPath = null;
    if (mcpBridgeUrl) {
      const runDebugModels = (probeSignal, extraArgs) => new Promise((resolve, reject) => {
        try {
          // The probe runs before the scratch cwd exists (a long probe must not leak one on
          // abort), and its stdout carries the built-in catalog when Codex cannot refresh
          // the on-disk cache.
          const handle = subprocess.spawn({
            argv: [path, 'debug', 'models', ...extraArgs],
            cwd: tmpdir(),
            env: nativeEnvironment(codexHome),
            signal: probeSignal,
            graceMs: 500,
            stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
          });
          let output = '';
          handle.stdout?.on?.('data', chunk => {
            if (output.length >= PROBE_OUTPUT_LIMIT) return;
            output += String(chunk);
          });
          handle.stderr?.on?.('data', () => {});
          handle.done.then(() => {
            let parsed = null;
            try { parsed = output ? JSON.parse(output) : null; } catch { parsed = null; }
            resolve(Array.isArray(parsed?.models) ? parsed : null);
          }, reject);
        } catch (error) {
          reject(error);
        }
      });
      const probeCatalog = async probeSignal => {
        const refreshed = await runDebugModels(probeSignal, []);
        if (refreshed?.models?.length) return refreshed;
        probeSignal?.throwIfAborted?.();
        // A provider whose catalog refresh failed leaves Codex with an empty model list even
        // though built-in models still run; the bundled catalog keeps their direct surface.
        return (await runDebugModels(probeSignal, ['--bundled'])) ?? refreshed;
      };
      try {
        catalogPath = (await ensureDirectToolCatalog({ codexHome, signal, probe: probeCatalog }))?.path ?? null;
      } catch (error) {
        signal.throwIfAborted();
        catalogPath = null; // Never block startup on optional model metadata.
      }
    }
    let cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-'));
    const buildArgs = (disableNames) => [path, 'app-server', '--listen', 'stdio://',
      '-c', 'web_search="disabled"',
      '-c', 'analytics.enabled=false',
      '-c', 'include_permissions_instructions=false',
      '-c', 'include_apps_instructions=false',
      '-c', 'include_collaboration_mode_instructions=false',
      '-c', 'include_environment_context=false',
      '-c', 'include_environment_context_time=false',
      '-c', 'project_doc_max_bytes=0',
      '-c', 'skills.include_instructions=false',
      '-c', 'cloud.skills.enabled=false',
      '-c', 'features.skip_host_skill_discovery=true',
      '-c', 'features.omit_skill_descriptions=true',
      ...(outputVerbosity !== 'default' ? ['-c', `model_verbosity="${outputVerbosity}"`] : []),
      ...DISABLE_FEATURES.flatMap(feature => ['-c', `features.${feature}=false`]),
      ...DISABLE_TOOLS.flatMap(setting => ['-c', setting]),
      ...(catalogPath ? ['-c', `model_catalog_json=${JSON.stringify(catalogPath)}`] : []),
      ...disableNames
        .filter(name => typeof name === 'string' && name && (!mcpBridgeUrl || name !== 'dsh_tools'))
        .flatMap(name => ['-c', `mcp_servers.${tomlKeySegment(name)}.enabled=false`]),
      ...(mcpBridgeUrl ? [
        '-c', `mcp_servers.dsh_tools.url=${JSON.stringify(mcpBridgeUrl)}`,
        '-c', 'mcp_servers.dsh_tools.enabled=true',
        '-c', `mcp_servers.dsh_tools.tool_timeout_sec=${toolTimeoutSec}`,
        '-c', 'features.mcp_tool_list_changed=true',
        '-c', 'features.non_prefixed_mcp_tool_names=true',
      ] : []),
      ...(biliRelayUrl && upstream ? (
        upstream.kind === 'provider' && upstream.provider
          ? [
              '-c', `model_providers.${tomlKeySegment(upstream.provider)}.base_url=${JSON.stringify(biliRelayUrl)}`,
              ...(upstream.provider !== 'openai'
                ? ['-c', `model_providers.${tomlKeySegment(upstream.provider)}.supports_websockets=false`]
                : []),
            ]
          : upstream.kind === 'openai'
            ? ['-c', `openai_base_url=${JSON.stringify(biliRelayUrl)}`]
            : upstream.kind === 'chatgpt'
              ? ['-c', `chatgpt_base_url=${JSON.stringify(biliRelayUrl)}`]
              : []
      ) : [])];
    const capabilities = options?.experimentalApi === true ? { experimentalApi: true } : null;
    const childEnv = nativeEnvironment(codexHome);
    if (mcpBridgeUrl || biliRelayUrl) {
      childEnv.NO_PROXY = '127.0.0.1,localhost,::1';
      childEnv.no_proxy = '127.0.0.1,localhost,::1';
    }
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
      let disableNames = disableMcpServers;
      let nativeResult;
      for (let attempt = 0; ; attempt++) {
        client = await connectCodex({
          subprocess: startupSubprocess,
          argv: buildArgs(disableNames),
          cwd,
          env: childEnv,
          signal: persistent ? lifetime : signal,
          capabilities,
        });
        if (persistent && requestSignal?.aborted) {
          await client.close();
          requestSignal.throwIfAborted();
        }
        const result = await client.request('config/read', { includeLayers: false, cwd });
        signal.throwIfAborted();
        const unexpected = unexpectedEnabledMcpServers(result?.config, Boolean(mcpBridgeUrl));
        if (!unexpected.length) {
          nativeResult = result;
          break;
        }
        // Servers the TOML pre-scan could not see: retry once with them disabled, then fail
        // closed instead of leaving a foreign MCP server enabled for the turn.
        await client.close();
        client = null;
        await discardCwd();
        if (attempt > 0) throw codedError('Codex 未采用独立文字聊天设置。请检查 Codex 版本或配置。', 'CODEX_PROTOCOL_MISMATCH');
        cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-'));
        disableNames = [...new Set([...disableNames, ...unexpected])];
      }
      const effectiveConfig = checkNativeConfig(nativeResult, { allowDshTools: Boolean(mcpBridgeUrl) });
      signal.throwIfAborted();
      return { ...client, executable: path, config: effectiveConfig, close: async () => { try { await client.close(); } finally { await discardCwd(); } } };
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
  open.bridgePreferences = readBridgePreferences;
  open.inspectCodexHome = () => inspectCodexHome(resolveSettings().codexHome);
  open.speedMode = () => readPreferences().speedMode;
  open.codexHome = () => resolveSettings().codexHome;
  return open;
}
