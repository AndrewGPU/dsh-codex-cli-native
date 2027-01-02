import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { CODEX_CLIENT_NAME, codedError, connectCodex } from './rpc.js';
import { ensureDirectToolCatalog } from './model-catalog.js';
import { raceAbort } from './abort.js';

const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const APP_CODEX_BINARY = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const APP_INFO_PLIST = '/Applications/ChatGPT.app/Contents/Info.plist';
const APP_CODEX_PATHS = new Set([APP_CODEX, APP_CODEX_BINARY]);
const MACOS_GUI_CODEX_FALLBACKS = ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'];
// `code_mode_host` is enabled by default and registers a built-in MCP server named
// "codex" (tool `exec`), which DSH must never accept; code execution goes through the
// host_tools bridge instead.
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
// `codex --version` prints one short official line. Bound both its runtime and stdout;
// the version is only used for the RPC handshake, never parsed from stderr warnings.
const VERSION_OUTPUT_LIMIT = 4096;
const VERSION_PROBE_TIMEOUT_MS = 5000;
const VERSION_CACHE_MAX = 8;
const CODEX_VERSION_RE = /^codex-cli (\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;
const NATIVE_ENV = /^(HOME|USER|LOGNAME|PATH|SHELL|LANG|LC_\w+|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i;

export function nativeEnvironment(codexHome, ambient = process.env) {
  // Local DSH subprocess overlays its environment. Tombstone the rest, including
  // API credentials, endpoint overrides and host-specific directives.
  return {
    ...Object.fromEntries(Object.keys(ambient).filter(key => !NATIVE_ENV.test(key)).map(key => [key, undefined])),
    NODE_USE_ENV_PROXY: undefined,
    CODEX_HOME: codexHome,
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: CODEX_CLIENT_NAME,
  };
}

async function resolveCodex(subprocess, executable, signal) {
  signal.throwIfAborted();
  // macOS GUI launches can have a minimal PATH. Try the app wrapper, PATH, then the
  // two standard Homebrew locations; an explicit path never falls back.
  const candidates = executable
    ? [executable]
    : process.platform === 'darwin'
      ? [APP_CODEX, 'codex', ...MACOS_GUI_CODEX_FALLBACKS]
      : ['codex'];
  for (const candidate of candidates) {
    try {
      const resolved = await subprocess.resolveExecutable(candidate, undefined, signal);
      signal.throwIfAborted();
      return resolved;
    } catch {
      signal.throwIfAborted();
    }
  }
  throw codedError('未找到本机 Codex CLI。请安装官方 CLI，或在插件设置中指定 executable 的绝对路径。', 'CODEX_CLI_NOT_FOUND');
}

// stderr warnings are drained and ignored; stdout must be the complete official line.
function versionUnavailable() {
  return codedError('无法读取所选 Codex CLI 的版本。请确认该可执行文件能正常运行 --version 后再试。', 'CODEX_CLI_VERSION_UNAVAILABLE');
}

async function probeCodexVersion(subprocess, path, codexHome, signal, budget = AbortSignal.timeout(VERSION_PROBE_TIMEOUT_MS)) {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, budget]);
  let handle;
  try {
    handle = subprocess.spawn({
      argv: [path, '--version'],
      cwd: tmpdir(),
      env: nativeEnvironment(codexHome),
      signal: deadline,
      graceMs: 500,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    });
  } catch {
    signal.throwIfAborted();
    throw versionUnavailable();
  }
  if (!handle?.stdout || !handle?.done || typeof handle.stdout.on !== 'function') {
    try { handle?.terminate?.(); } catch { /* already exited */ }
    throw versionUnavailable();
  }
  let output = '';
  let failed = false;
  const failStream = () => {
    failed = true;
    output = '';
    try { handle.terminate?.(); } catch { /* already exited */ }
  };
  handle.stdout.on('data', chunk => {
    if (failed) return;
    const text = String(chunk);
    if (output.length + text.length > VERSION_OUTPUT_LIMIT) { failStream(); return; }
    output += text;
  });
  handle.stdout.on('error', failStream);
  handle.stderr?.on?.('data', () => {});
  handle.stderr?.on?.('error', failStream);
  const result = await raceAbort(Promise.resolve(handle.done), deadline).catch(() => null);
  signal.throwIfAborted();
  if (deadline.aborted) throw versionUnavailable();
  const match = failed || result?.exitCode !== 0 || result?.signal != null
    ? null : CODEX_VERSION_RE.exec(output.trim());
  if (!match) throw versionUnavailable();
  return match[1];
}

// Share only version reads for the same home and stat signature, never clients or auth checks.
function createVersionReader(subprocess) {
  const cache = new Map();
  const probes = new Map();
  return async (path, codexHome, signal) => {
    signal.throwIfAborted();
    const fileStat = await stat(path).catch(() => null);
    signal.throwIfAborted();
    if (!fileStat) return { version: await probeCodexVersion(subprocess, path, codexHome, signal), signature: null };
    const signature = inspectFileSignature(fileStat);
    const key = JSON.stringify([path, codexHome]);
    const cached = cache.get(key);
    if (cached?.signature === signature) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    if (cached) cache.delete(key);
    const budget = AbortSignal.timeout(VERSION_PROBE_TIMEOUT_MS);
    const caller = AbortSignal.any([signal, budget]);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      if (budget.aborted) throw versionUnavailable();
      let entry = probes.get(key);
      if (!entry || entry.signature !== signature || entry.budget.aborted) {
        const controller = new AbortController();
        const sharedBudget = AbortSignal.timeout(VERSION_PROBE_TIMEOUT_MS);
        entry = { signature, controller, budget: sharedBudget, waiters: 0, settled: false, promise: null };
        probes.set(key, entry);
        entry.promise = probeCodexVersion(subprocess, path, codexHome, controller.signal, sharedBudget).then(version => {
          const result = { version, signature };
          // A superseded or abandoned probe must not replace a newer result.
          if (probes.get(key) === entry && !controller.signal.aborted) {
            cache.delete(key);
            cache.set(key, result);
            while (cache.size > VERSION_CACHE_MAX) cache.delete(cache.keys().next().value);
          }
          return result;
        }).finally(() => {
          entry.settled = true;
          if (probes.get(key) === entry) probes.delete(key);
        });
      }
      entry.waiters++;
      try {
        return await raceAbort(entry.promise, caller);
      } catch (error) {
        signal.throwIfAborted();
        if (budget.aborted) throw versionUnavailable();
        // A late joiner may retry once within its own original budget.
        if (attempt > 0 || !entry.budget.aborted) throw error;
      } finally {
        if (--entry.waiters === 0 && !entry.settled) {
          if (probes.get(key) === entry) probes.delete(key);
          entry.controller.abort();
        }
      }
    }
  };
}

// The desktop app's bundle version, unlike the bundled CLI's --version, is its handshake version.
async function readDesktopVersion(path, signal) {
  if (!APP_CODEX_PATHS.has(path)) return null; // Independent CLI: no extra I/O.
  signal?.throwIfAborted?.();
  try {
    const xml = await readFile(APP_INFO_PLIST, { encoding: 'utf8', signal });
    signal?.throwIfAborted?.();
    if (!/^\uFEFF?<\?xml\b/.test(xml) || !xml.trimEnd().endsWith('</plist>')) return null;
    const scalar = key => {
      const parts = xml.split(`<key>${key}</key>`);
      return parts.length === 2 ? /^\s*<string>([^<]+)<\/string>\s*(?=<key>|<\/dict>)/.exec(parts[1])?.[1] ?? null : null;
    };
    const id = scalar('CFBundleIdentifier');
    const version = scalar('CFBundleShortVersionString');
    return id === 'com.openai.codex' && version && version.length <= 64 && /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {
    signal?.throwIfAborted?.();
    return null;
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

const TRANSPORT_MODES = ['auto', 'sse', 'websocket'];
const FOLLOW_UP_MODES = ['queue', 'steer'];

// Codex only speaks WebSocket when the base URL itself is ws(s): `supports_websockets=true`
// with an https URL falls back to an HTTP POST after a failed handshake. Parse endpoints
// ourselves so credentials, query strings, fragments and control characters never reach argv.
function parseEndpoint(baseUrl, protocols) {
  if (typeof baseUrl !== 'string') return null;
  const raw = baseUrl.trim();
  if (!raw || /[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  let parsed;
  try { parsed = new URL(raw); } catch { return null; }
  if (!protocols.includes(parsed.protocol) || !parsed.hostname) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed;
}

function websocketBaseUrl(baseUrl) {
  const parsed = parseEndpoint(baseUrl, ['https:', 'http:', 'wss:', 'ws:']);
  if (!parsed) return null;
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  return parsed.toString();
}

const BUILTIN_API_BASE = 'https://api.openai.com/v1';
const BUILTIN_CHATGPT_BASE = 'https://chatgpt.com/backend-api/codex';

function appendCodexPath(baseUrl) {
  const withoutSlash = baseUrl.replace(/\/+$/, '');
  return /\/codex$/.test(withoutSlash) ? withoutSlash : `${withoutSlash}/codex`;
}

// The effective built-in inference endpoint. `openai_base_url` is literal (no extra
// `/codex`); ChatGPT endpoints need that prefix, and the relay is a base URL as well.
function builtinInferenceBase(info) {
  if (info?.providers?.openai?.baseUrl) {
    throw codedError('内置 openai 不能通过 model_providers.openai.base_url 覆盖，请改用 openai_base_url。', 'CODEX_CONFIG_INVALID');
  }
  if (typeof info?.openaiBaseUrl === 'string' && info.openaiBaseUrl.trim()) return info.openaiBaseUrl.trim();
  const usesChatGPT = info?.usesChatGPT === true || !info?.hasApiKey;
  return usesChatGPT ? BUILTIN_CHATGPT_BASE : BUILTIN_API_BASE;
}

// A bridge forwards `upstreamBaseUrl + suffix`. For the default ChatGPT API the
// inspected upstream is .../backend-api, so the alias must add the /codex prefix.
function builtinAliasBase(info, relayUrl) {
  const direct = builtinInferenceBase(info);
  if (!relayUrl) return direct;
  if (typeof info?.openaiBaseUrl === 'string' && info.openaiBaseUrl.trim()) return relayUrl;
  const usesChatGPT = info?.usesChatGPT === true || !info?.hasApiKey;
  if (!usesChatGPT) return relayUrl;
  // chatgpt_base_url only changes auxiliary endpoints. Do not send inference or its
  // credential to that host; the legacy auxiliary relay below remains available.
  if (typeof info?.chatgptBaseUrl === 'string' && info.chatgptBaseUrl.trim()) return direct;
  return appendCodexPath(relayUrl);
}

// Only the built-in provider may be aliased. A custom `model_provider` (even with no
// base_url) must stay on the legacy path and is never mistaken for built-in OpenAI.
function isBuiltinOpenAiConfig(info) {
  if (!info) return false;
  const selected = typeof info.modelProvider === 'string' ? info.modelProvider.trim() : '';
  return !selected || selected === 'openai';
}

// Resolve the argv overrides for an explicit WebSocket preference on custom providers.
function websocketTransportArgs(upstream) {
  if (upstream?.kind !== 'provider' || typeof upstream.provider !== 'string' || !upstream.provider
    || upstream.provider === 'openai') {
    throw codedError('WebSocket 传输需要可识别的自定义模型上游提供方与地址，请检查 Codex 配置。', 'CODEX_CONFIG_INVALID');
  }
  const wsUrl = websocketBaseUrl(upstream.baseUrl);
  if (!wsUrl) {
    throw codedError('WebSocket 传输需要有效的 http(s) 或 ws(s) 模型上游地址，且地址不能包含凭据、查询参数或片段。请检查 Codex 配置。', 'CODEX_CONFIG_INVALID');
  }
  const key = tomlKeySegment(upstream.provider);
  return [
    '-c', `model_providers.${key}.base_url=${JSON.stringify(wsUrl)}`,
    '-c', `model_providers.${key}.supports_websockets=true`,
  ];
}

// Built-in `openai` ignores supports_websockets and cannot have its provider table
// overridden. A process-local alias with OpenAI auth gives SSE without touching config.
function sseAliasArgs(alias, baseUrl) {
  return [
    '-c', `model_provider=${alias}`,
    '-c', `model_providers.${alias}.name=OpenAI`,
    '-c', `model_providers.${alias}.requires_openai_auth=true`,
    '-c', `model_providers.${alias}.wire_api=responses`,
    '-c', `model_providers.${alias}.supports_websockets=false`,
    '-c', `model_providers.${alias}.base_url=${JSON.stringify(baseUrl)}`,
  ];
}

function builtinWebsocketArgs(info) {
  const wsUrl = websocketBaseUrl(builtinInferenceBase(info));
  if (!wsUrl) {
    throw codedError('WebSocket 传输需要有效的内置模型地址，且地址不能包含凭据、查询参数或片段。请检查 Codex 配置。', 'CODEX_CONFIG_INVALID');
  }
  // openai_base_url is the only working override for the reserved built-in provider.
  return ['-c', `openai_base_url=${JSON.stringify(wsUrl)}`];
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
    serviceTier: null,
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
      else if (key === 'service_tier' && val) summary.serviceTier = val;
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
const CATALOG_PROBE_CACHE_TTL_MS = 60_000;
const inspectCache = new Map(); // codexHome -> { signature, until, info }

// Size and mtime alone miss same-size atomic replacements within the mtime tick; inode and
// ctime (plus nanosecond mtime when the stat exposes it) make those edits visible.
function inspectFileSignature(fileStat) {
  if (!fileStat) return 'missing';
  const fields = [
    fileStat.size ?? -1,
    fileStat.mtimeMs ?? -1,
    fileStat.ino ?? -1,
    fileStat.ctimeMs ?? -1,
  ];
  if (fileStat.mtimeNs !== undefined) fields.push(`mtimeNs=${String(fileStat.mtimeNs)}`);
  return fields.join(',');
}

function copyInspected(info) {
  return {
    ...info,
    serviceTier: info.serviceTier ?? null,
    providers: Object.fromEntries(Object.entries(info.providers).map(([name, value]) => [name, { ...value }])),
    mcpServers: [...info.mcpServers],
    upstream: info.upstream ? { ...info.upstream } : null,
  };
}

/**
 * Reads config.toml and auth.json once per file-signature state and caches the parsed summary.
 */
export async function inspectCodexHome(codexHome) {
  const configPath = join(codexHome, 'config.toml');
  const authPath = join(codexHome, 'auth.json');
  const statFiles = async () => {
    const [tomlStat, authStat] = await Promise.all([
      stat(configPath).catch(() => null),
      stat(authPath).catch(() => null),
    ]);
    return {
      signature: `${inspectFileSignature(tomlStat)}|${inspectFileSignature(authStat)}`,
    };
  };
  const readFiles = async () => {
    let tomlRaw = '';
    try { tomlRaw = await readFile(configPath, 'utf8'); } catch { /* absent */ }
    const summary = parseCodexTomlSummary(tomlRaw);
    let hasApiKey = false;
    let usesChatGPT = false;
    try {
      const auth = JSON.parse(await readFile(authPath, 'utf8'));
      hasApiKey = typeof auth?.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim().length > 0;
      const mode = typeof auth?.auth_mode === 'string' ? auth.auth_mode.trim().toLowerCase() : '';
      usesChatGPT = mode === 'chatgpt' || (!mode && !hasApiKey && Boolean(auth?.tokens));
    } catch { /* absent or keyring */ }
    return { summary, hasApiKey, usesChatGPT };
  };
  let { signature } = await statFiles();
  const cached = inspectCache.get(codexHome);
  if (cached && cached.signature === signature && cached.until > Date.now()) {
    return copyInspected(cached.info);
  }
  let { summary, hasApiKey, usesChatGPT } = await readFiles();
  // A write racing the read changes the signature; re-read once and cache under the newer
  // signature, without a retry loop.
  const afterRead = await statFiles();
  if (afterRead.signature !== signature) {
    signature = afterRead.signature;
    ({ summary, hasApiKey, usesChatGPT } = await readFiles());
  }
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
  const info = { ...summary, hasApiKey, usesChatGPT, upstream };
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

function unexpectedEnabledMcpServers(config, allowHostTools) {
  const servers = config?.mcp_servers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  return Object.keys(servers).filter(name =>
    servers[name]?.enabled !== false && (!allowHostTools || name !== 'host_tools'));
}

function checkNativeConfig(result, options = {}) {
  const config = result?.config;
  // `-c` overrides a user's same-name URL, but never trust the echoed entry on name alone.
  const hostBridge = config?.mcp_servers?.host_tools;
  if (!config || config.web_search !== 'disabled'
    || unexpectedEnabledMcpServers(config, Boolean(options.allowHostTools)).length > 0
    || (options.allowHostTools && hostBridge
      && (hostBridge.enabled === false || hostBridge.url !== options.mcpBridgeUrl || hostBridge.command != null))) {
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
  const readCodexVersion = createVersionReader(subprocess);
  const resolveSettings = () => {
    const executable = readSetting(config?.executable);
    const codexHome = readSetting(config?.codexHome) || join(homedir(), '.codex');
    if (!isAbsolute(codexHome)) throw codedError('codexHome 必须是绝对路径（不展开 ~）。', 'CODEX_CONFIG_INVALID');
    return { executable, codexHome };
  };
  const readPreferences = () => ({
    speedMode: readEnumSetting(config?.speedMode, ['fast', 'standard'], 'fast'),
    outputVerbosity: readEnumSetting(config?.outputVerbosity, ['default', 'low', 'medium', 'high'], 'default'),
    reasoningSummary: readEnumSetting(config?.reasoningSummary, ['auto', 'concise', 'detailed', 'none'], 'auto'),
    imageDetail: readEnumSetting(config?.imageDetail, ['auto', 'low', 'high', 'original'], 'auto'),
    idleTimeoutMs: readIdleTimeoutMs(config?.idleTimeoutSec),
    toolUsageWaitMs: readToolUsageWaitMs(config?.toolUsageWaitMs),
    transport: readEnumSetting(config?.transport, TRANSPORT_MODES, 'auto'),
    followUpMode: readEnumSetting(config?.followUpMode, FOLLOW_UP_MODES, 'queue'),
  });
  const readBridgePreferences = () => ({
    mcpBridge: readBoolSetting(config?.mcpBridge, true),
    billionContext: readBoolSetting(config?.billionContext, true),
    billionContextOrigin: readSetting(config?.billionContextOrigin),
  });
  // Validate eagerly when a static non-volatile codexHome is passed at startup.
  if (typeof config?.codexHome?.get !== 'function') resolveSettings();
  // Keep only the latest successful non-empty probe across opens in this closure.
  let catalogProbeCache = null;
  const catalogProbes = new Map();
  async function open(requestSignal, options = {}) {
    const persistent = options?.persistent === true;
    const signal = requestSignal ? AbortSignal.any([requestSignal, lifetime]) : lifetime;
    signal.throwIfAborted();
    const { executable, codexHome } = resolveSettings();
    // Discovery/login/catalog opens pass no transport preference and must stay byte-identical
    // to the legacy argv. Only callers that explicitly forward the preference get overrides.
    const transport = options?.transport === 'auto' || options?.transport === 'sse' || options?.transport === 'websocket'
      ? options.transport
      : null;
    const wantsInspection = transport === 'sse' || transport === 'websocket';
    const mcpBridgeUrl = typeof options?.mcpBridgeUrl === 'string' && options.mcpBridgeUrl ? options.mcpBridgeUrl : '';
    let cwd = null;
    const cwdReady = mkdtemp(join(tmpdir(), 'codex-connector-')).then(dir => (cwd = dir));
    const discardCwd = async () => {
      try { await cwdReady; } catch { /* mkdtemp failed */ }
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
    };
    try {
      const pathPromise = resolveCodex(subprocess, executable, signal);
      const versionPromise = pathPromise.then(resolved => readCodexVersion(resolved, codexHome, signal));
      const desktopVersionPromise = pathPromise.then(resolved => readDesktopVersion(resolved, signal));
      const inspectionPromise = wantsInspection ? inspectCodexHome(codexHome) : Promise.resolve(null);
      const runDebugModels = (resolvedPath, probeSignal, extraArgs) => new Promise((resolve, reject) => {
        try {
          // The probe runs in tmpdir, not the scratch cwd (which is cleaned on abort), and its
          // stdout carries the built-in catalog when Codex cannot refresh the on-disk cache.
          const handle = subprocess.spawn({
            argv: [resolvedPath, 'debug', 'models', ...extraArgs],
            cwd: tmpdir(),
            env: nativeEnvironment(codexHome),
            signal: probeSignal,
            graceMs: 500,
            stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
          });
          let output = '';
          handle.stdout?.setEncoding?.('utf8');
          handle.stdout?.on?.('data', chunk => {
            if (output.length >= PROBE_OUTPUT_LIMIT) return;
            output += String(chunk);
          });
          handle.stderr?.on?.('data', () => {});
          handle.done.then(result => {
            let parsed = null;
            try {
              if (result?.exitCode === 0 && result?.signal == null && output) parsed = JSON.parse(output);
            } catch { parsed = null; }
            resolve(Array.isArray(parsed?.models) ? parsed : null);
          }, reject);
        } catch (error) {
          reject(error);
        }
      });
      const probeCatalog = async (probeSignal, budget) => {
        // A valid catalog never reaches this probe; only an actual refresh waits for the
        // resolved binary/version and the config/auth inspection it is keyed on.
        const [resolvedPath, resolvedVersion] = await Promise.all([pathPromise, versionPromise]);
        if (wantsInspection) await inspectionPromise;
        else await inspectCodexHome(codexHome);
        const signature = inspectCache.get(codexHome)?.signature;
        const cacheKey = signature == null ? null : [codexHome, resolvedPath, resolvedVersion.version, resolvedVersion.signature, signature].join('\0');
        if (cacheKey && catalogProbeCache?.key === cacheKey && catalogProbeCache.until > Date.now()) {
          return catalogProbeCache.catalog;
        }
        const run = async sharedSignal => {
          const refreshed = await runDebugModels(resolvedPath, sharedSignal, []);
          let catalog = refreshed?.models?.length ? refreshed : null;
          if (!catalog) {
            sharedSignal?.throwIfAborted?.();
            // A provider whose catalog refresh failed leaves Codex with an empty model list even
            // though built-in models still run; the bundled catalog keeps their direct surface.
            catalog = (await runDebugModels(resolvedPath, sharedSignal, ['--bundled'])) ?? refreshed;
          }
          sharedSignal?.throwIfAborted?.();
          if (cacheKey && catalog?.models?.length) {
            catalogProbeCache = { key: cacheKey, until: Date.now() + CATALOG_PROBE_CACHE_TTL_MS, catalog };
          }
          return catalog;
        };
        probeSignal?.throwIfAborted?.();
        if (!cacheKey) return run(probeSignal);
        for (let attempt = 0; ; attempt++) {
          probeSignal?.throwIfAborted?.();
          let entry = catalogProbes.get(cacheKey);
          if (!entry || entry.budget?.aborted) {
            const controller = new AbortController();
            entry = { controller, budget, waiters: 0, promise: null };
            catalogProbes.set(cacheKey, entry);
            const sharedSignal = budget ? AbortSignal.any([controller.signal, budget]) : controller.signal;
            entry.promise = raceAbort(run(sharedSignal), sharedSignal).finally(() => {
              if (catalogProbes.get(cacheKey) === entry) catalogProbes.delete(cacheKey);
            });
          }
          entry.waiters++;
          try {
            return await raceAbort(entry.promise, probeSignal);
          } catch (error) {
            // A late waiter may reuse its remaining budget once, but never retry its own
            // cancellation/timeout or an ordinary probe failure.
            if (attempt > 0 || probeSignal?.aborted || entry.budget === budget
              || !entry.budget?.aborted || error !== entry.budget.reason) throw error;
          } finally {
            if (--entry.waiters === 0 && catalogProbes.get(cacheKey) === entry) {
              catalogProbes.delete(cacheKey);
              entry.controller.abort();
            }
          }
        }
      };
      // Codex marks most models `code_mode_only`, which routes every tool call through the
      // code-mode host that DSH deliberately disables; MCP tools then fail closed with
      // "code-mode host is disabled". A catalog with the direct tool surface keeps the host
      // disabled while letting Codex expose host_tools directly. A valid catalog only stats
      // both files, so it overlaps the rest of preflight; an actual probe waits inside
      // probeCatalog for the resolved binary/version it needs.
      const catalogPromise = mcpBridgeUrl
        ? ensureDirectToolCatalog({ codexHome, signal, probe: probeCatalog })
          .then(result => result?.path ?? null)
          .catch(error => {
            signal.throwIfAborted();
            return null; // Never block startup on optional model metadata.
          })
        : Promise.resolve(null);
      // Independent preflight work runs together; the version probe only waits for the
      // resolved executable. readCodexVersion validates the file's signature.
      const [path, home, , inspected, codexVersion, catalogPath, desktopVersion] = await Promise.all([
        pathPromise,
        stat(codexHome).catch(() => null),
        cwdReady,
        inspectionPromise,
        versionPromise,
        catalogPromise,
        desktopVersionPromise,
      ]);
      signal.throwIfAborted();
      if (!home?.isDirectory()) {
        throw codedError('Codex 登录/配置目录不存在或不可用。请检查 codexHome 路径后再试。', 'CODEX_CONFIG_INVALID');
      }
      const handshakeVersion = desktopVersion ?? codexVersion.version;
      const { outputVerbosity, idleTimeoutMs } = readPreferences();
      // MCP tool calls must be able to run as long as the turn heartbeat allows, otherwise a
      // legitimately long tool is killed at 600 s even when idleTimeoutSec is larger. The
      // 600 s floor keeps the historical default (idleTimeoutSec=600) byte-for-byte identical.
      const toolTimeoutSec = Math.max(600, Math.round(idleTimeoutMs / 1000));
      const biliRelayUrl = typeof options?.biliRelayUrl === 'string' && options.biliRelayUrl ? options.biliRelayUrl : '';
      const upstream = options?.upstream ?? null;
      let transportUpstream = upstream;
      const relayRequested = Boolean(biliRelayUrl) && transport !== 'websocket';
      let websocketArgs = [];
      let builtinAlias = null;
      let builtinSse = [];
      let builtinAuxRelay = false;
      if (wantsInspection) {
        signal.throwIfAborted();
        transportUpstream = inspected?.upstream ?? null;
        const builtin = isBuiltinOpenAiConfig(inspected);
        if (transport === 'websocket') {
          if (builtin) websocketArgs = builtinWebsocketArgs(inspected);
          else {
            const selected = typeof inspected?.modelProvider === 'string' ? inspected.modelProvider.trim() : '';
            if (!selected || transportUpstream?.kind !== 'provider' || transportUpstream.provider !== selected) {
              throw codedError('WebSocket 传输需要为所选模型上游提供有效的 http(s) 或 ws(s) base_url。请检查 Codex 配置。', 'CODEX_CONFIG_INVALID');
            }
            websocketArgs = websocketTransportArgs(transportUpstream);
          }
        } else if (builtin) {
          // One random alias per process, keeping OpenAI auth without overriding config.
          builtinAlias = `connector_sse_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
          builtinAuxRelay = inspected.upstream?.kind === 'chatgpt';
          const base = builtinAliasBase(inspected, relayRequested ? biliRelayUrl : '');
          if (!parseEndpoint(base, ['https:', 'http:'])) {
            throw codedError('SSE 传输需要有效的 http(s) 内置模型地址，且地址不能包含凭据、查询参数或片段。请检查 Codex 配置。', 'CODEX_CONFIG_INVALID');
          }
          builtinSse = sseAliasArgs(builtinAlias, base);
        }
      }
      const relayArgs = builtinAlias
      // The alias base_url already carries the relay for inference. Only ChatGPT auxiliary
      // endpoints (chatgpt_base_url) still use their historical relay override.
      ? (relayRequested && builtinAuxRelay ? ['-c', `chatgpt_base_url=${JSON.stringify(biliRelayUrl)}`] : [])
      : relayRequested && upstream
        ? upstream.kind === 'provider' && upstream.provider
          ? ['-c', `model_providers.${tomlKeySegment(upstream.provider)}.base_url=${JSON.stringify(biliRelayUrl)}`]
          : upstream.kind === 'openai'
            ? ['-c', `openai_base_url=${JSON.stringify(biliRelayUrl)}`]
            : upstream.kind === 'chatgpt'
              ? ['-c', `chatgpt_base_url=${JSON.stringify(biliRelayUrl)}`]
              : []
        : [];
    // Built-in `openai` is protected and case-sensitive: only custom providers get forced off.
    const websocketFalseProviders = new Set();
    if (relayRequested && upstream?.kind === 'provider' && upstream.provider && upstream.provider !== 'openai') {
      websocketFalseProviders.add(upstream.provider);
    }
    if (transport === 'sse' && inspected && typeof inspected.modelProvider === 'string'
      && inspected.modelProvider.trim() && inspected.modelProvider.trim() !== 'openai') {
      websocketFalseProviders.add(inspected.modelProvider.trim());
    }
    const disableMcpServers = Array.isArray(options?.disableMcpServers) ? options.disableMcpServers : [];
    const buildArgs = (disableNames) => [path, 'app-server', '--listen', 'stdio://',
      '-c', 'web_search="disabled"',
      // Raise native auto-compaction above any real window so DSH compaction happens first; the parked-thread path still drops a thread if compaction is observed.
      '-c', 'model_auto_compact_token_limit=9007199254740991',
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
        .filter(name => typeof name === 'string' && name && (!mcpBridgeUrl || name !== 'host_tools'))
        .flatMap(name => ['-c', `mcp_servers.${tomlKeySegment(name)}.enabled=false`]),
      ...(mcpBridgeUrl ? [
        '-c', `mcp_servers.host_tools.url=${JSON.stringify(mcpBridgeUrl)}`,
        '-c', 'mcp_servers.host_tools.enabled=true',
        '-c', `mcp_servers.host_tools.tool_timeout_sec=${toolTimeoutSec}`,
        '-c', 'features.mcp_tool_list_changed=true',
        '-c', 'features.non_prefixed_mcp_tool_names=true',
      ] : []),
      ...relayArgs,
      ...websocketArgs,
      ...builtinSse,
      ...[...websocketFalseProviders].flatMap(provider =>
        ['-c', `model_providers.${tomlKeySegment(provider)}.supports_websockets=false`])];
    const capabilities = options?.experimentalApi === true ? { experimentalApi: true } : null;
    const childEnv = nativeEnvironment(codexHome);
    if (mcpBridgeUrl || relayRequested) {
      childEnv.NO_PROXY = '127.0.0.1,localhost,::1';
      childEnv.no_proxy = '127.0.0.1,localhost,::1';
    }
    let client;
    let spawnedHandle;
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
          // Label only plugin/fiber lifetime aborts; a caller cancellation keeps priority
          // on the shared non-persistent signal, and persistent transports bind to lifetime alone.
          lifetimeSignal: lifetime,
          callerSignal: persistent ? null : requestSignal,
          capabilities,
          codexVersion: handshakeVersion,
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
        cwd = await mkdtemp(join(tmpdir(), 'codex-connector-'));
        disableNames = [...new Set([...disableNames, ...unexpected])];
      }
      const effectiveConfig = checkNativeConfig(nativeResult, { allowHostTools: Boolean(mcpBridgeUrl), mcpBridgeUrl });
      if (builtinAlias) {
        if (effectiveConfig.modelProvider !== builtinAlias) {
          throw codedError('Codex 未采用隔离的 OpenAI 传输提供商。请检查 Codex 版本或配置。', 'CODEX_PROTOCOL_MISMATCH');
        }
        effectiveConfig.wireModelProvider = builtinAlias;
        effectiveConfig.modelProvider = 'openai';
      } else if (inspected && typeof inspected.modelProvider === 'string'
        && inspected.modelProvider.trim() && inspected.modelProvider.trim() !== 'openai') {
        // A forced custom provider must be echoed back unchanged, whether or not its
        // base_url exists; otherwise the CLI may silently use another provider/endpoint.
        if (effectiveConfig.modelProvider !== inspected.modelProvider.trim()) {
          throw codedError('Codex 未采用所选模型上游提供方。请检查 Codex 版本或配置。', 'CODEX_PROTOCOL_MISMATCH');
        }
      } else if (transport === 'websocket' && inspected && isBuiltinOpenAiConfig(inspected)
        && effectiveConfig.modelProvider && effectiveConfig.modelProvider !== 'openai') {
        throw codedError('Codex 未采用内置 OpenAI 提供方。请检查 Codex 版本或配置。', 'CODEX_PROTOCOL_MISMATCH');
      }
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
    } catch (error) {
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
  open.preferences = readPreferences;
  open.bridgePreferences = readBridgePreferences;
  open.inspectCodexHome = () => inspectCodexHome(resolveSettings().codexHome);
  open.speedMode = () => readPreferences().speedMode;
  open.codexHome = () => resolveSettings().codexHome;
  return open;
}
