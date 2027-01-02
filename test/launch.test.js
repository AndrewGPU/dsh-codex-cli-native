import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createOpen, inspectCodexHome, nativeEnvironment, parseCodexTomlSummary } from '../src/launch.js';
import { MODEL_CATALOG_FILENAME } from '../src/model-catalog.js';

const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

function applyMcpDisables(configResult, spec) {
  const config = configResult?.config;
  const servers = config?.mcp_servers;
  if (!servers || typeof servers !== 'object') return configResult;
  const disabled = new Set(spec.argv
    .filter(arg => typeof arg === 'string' && arg.startsWith('mcp_servers.') && arg.endsWith('.enabled=false'))
    .map(arg => arg.slice('mcp_servers.'.length, -'.enabled=false'.length)));
  const next = { ...config, mcp_servers: {} };
  for (const [name, entry] of Object.entries(servers)) {
    next.mcp_servers[name] = disabled.has(name) || disabled.has(JSON.stringify(name))
      ? { ...entry, enabled: false }
      : entry;
  }
  return { ...configResult, config: next };
}

function mockSubprocess(configResult, options = {}) {
  const specs = [];
  const versionSpecs = [];
  const sent = [];
  return {
    specs,
    versionSpecs,
    sent,
    async resolveExecutable(cmd, env, signal) {
      if (options.resolveExecutable) return options.resolveExecutable(cmd, env, signal);
      return cmd;
    },
    spawn(spec) {
      // Version probes are tracked apart so existing specs/count assertions stay unchanged.
      const isVersion = Array.isArray(spec.argv) && spec.argv[1] === '--version';
      (isVersion ? versionSpecs : specs).push(spec);
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      if (typeof spec.signal?.addEventListener === 'function') {
        spec.signal.addEventListener('abort', () => finish({ exitCode: null, signal: 'SIGTERM' }), { once: true });
      }
      if (isVersion) {
        setImmediate(() => {
          options.onVersionProbe?.(spec);
          const source = options.versionOutput;
          const out = typeof source === 'function' ? source(spec) : source ?? 'codex-cli 1.2.3\n';
          if (out === undefined || spec.signal?.aborted) return; // hang or abort
          // Resolve `done` only after stdout is delivered; `terminate` is inert, so a
          // stream error must fail the probe with exitCode still 0.
          stdout.end(out, () => {
            if (options.versionStreamError) stdout.emit('error', new Error('secret-stream-error'));
            stderr.end(options.versionStderr ?? '', () => finish({
              exitCode: options.versionExitCode === undefined ? 0 : options.versionExitCode, signal: null,
            }));
          });
        });
        return { stdin, stdout, stderr, done, terminate() {} };
      }
      if (Array.isArray(spec.argv) && spec.argv[1] === 'debug') {
        if (!options.hangDebug) {
          setImmediate(() => {
            const bundled = spec.argv.includes('--bundled');
            const source = bundled ? options.bundledModelsOutput : options.debugModelsOutput;
            const out = typeof source === 'function' ? source(spec) : source;
            if (out !== undefined) {
              const data = typeof out === 'string' ? out : JSON.stringify(out);
              if (options.splitDebugBytes) {
                for (const byte of Buffer.from(data)) stdout.write(Buffer.from([byte]));
              } else stdout.write(data);
            }
            finish({ exitCode: 0, signal: null });
          });
        }
        return { stdin, stdout, stderr, done, terminate() { finish({ exitCode: 0, signal: null }); } };
      }
      let buf = '';
      stdin.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, idx)); buf = buf.slice(idx + 1);
          sent.push(msg);
          options.onMethod?.(msg);
          if (msg.method === 'initialize') {
            if (!options.hangInit) stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          }
          if (msg.method === 'config/read') {
            if (!options.hangConfig) {
              const base = typeof configResult === 'function' ? configResult(spec) : configResult;
              stdout.write(JSON.stringify({ id: msg.id, result: (options.ignoreMcpDisableFlags ? base : applyMcpDisables(base, spec)) }) + '\n');
            }
          }
        }
      });
      return { stdin, stdout, stderr, done, terminate() { finish({ exitCode: 0, signal: null }); } };
    },
  };
}

test('Codex gets only the selected auth home, not DSH credential or endpoint overrides', () => {
  const overrides = nativeEnvironment('/selected', {
    CODEX_HOME: '/other', OPENAI_API_KEY: 'test', OPENAI_BASE_URL: 'https://invalid.test',
    CODEX_API_KEY: 'test', CODEX_HOME_FALLBACK: '/other', LD_PRELOAD: '/no',
    NODE_OPTIONS: '--inspect', DYLD_INSERT_LIBRARIES: '/no', ELECTRON_RUN_AS_NODE: '1', HTTP_PROXY: 'http://127.0.0.1:8080',
    HOME: '/user', PATH: '/bin', CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'stale-originator',
  });
  assert.equal(overrides.CODEX_HOME, '/selected');
  assert.equal(overrides.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 'Codex Desktop');
  for (const key of [
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_HOME_FALLBACK', 'LD_PRELOAD',
    'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'ELECTRON_RUN_AS_NODE', 'HTTP_PROXY', 'NODE_USE_ENV_PROXY',
  ]) {
    assert.ok(Object.hasOwn(overrides, key));
    assert.equal(overrides[key], undefined);
  }
  assert.ok(!Object.hasOwn(overrides, 'HOME'));
  assert.ok(!Object.hasOwn(overrides, 'PATH'));
  assert.throws(() => createOpen({}, { codexHome: '~/.codex' }, new AbortController().signal), err => err.code === 'CODEX_CONFIG_INVALID' && err.failure?.code === 'CODEX_CONFIG_INVALID' && /绝对路径/.test(err.message));
});

test('createOpen rejects missing/non-directory home, invalid config, cleans up cwd, and propagates aborts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-cfg-'));
  try {
    const missing = createOpen(mockSubprocess({}), { executable: '/bin/codex', codexHome: join(root, 'missing') }, new AbortController().signal);
    const missingErr = await missing().catch(err => err);
    assert.match(missingErr.message, /目录不存在/);
    assert.equal(missingErr.code, 'CODEX_CONFIG_INVALID');

    const fileHome = join(root, 'not-a-dir');
    await writeFile(fileHome, 'x');
    const nonDir = createOpen(mockSubprocess({}), { executable: '/bin/codex', codexHome: fileHome }, new AbortController().signal);
    await assert.rejects(nonDir(), /目录不存在/);

    const cases = [
      [{ config: { model_provider: 'openai', web_search: 'live' } }, /独立文字聊天设置/],
      [{ config: null }, /独立文字聊天设置/],
    ];
    for (const [cfg, pattern] of cases) {
      const sub = mockSubprocess(cfg);
      const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
      await assert.rejects(open(), err => pattern.test(err.message) && err.code === 'CODEX_PROTOCOL_MISMATCH' && err.failure?.code === 'CODEX_PROTOCOL_MISMATCH');
      await assert.rejects(stat(sub.specs[0].cwd));
    }

    // Accepts custom third-party providers (e.g. sub2api), custom endpoints, and an MCP server
    // that config/read still reports enabled (disabled on one retry) without forcing openai.
    const validSub = mockSubprocess({
      config: {
        model_provider: 'sub2api', model: 'gpt-5.4', web_search: 'disabled',
        mcp_servers: { demo: { enabled: true } },
        openai_base_url: 'https://sub2api.example/v1',
      },
    });
    let dynHome = root;
    let dynSpeed = 'standard';
    const volatileConfig = {
      executable: { get: () => ' /bin/codex ' },
      codexHome: { get: () => dynHome },
      speedMode: { get: () => dynSpeed },
    };
    const openVolatile = createOpen(validSub, volatileConfig, new AbortController().signal);
    assert.equal(openVolatile.speedMode(), 'standard');
    dynSpeed = 'fast';
    assert.equal(openVolatile.speedMode(), 'fast');
    const client = await openVolatile();
    const spec = validSub.specs[0];
    assert.deepEqual(spec.argv.slice(0, 4), ['/bin/codex', 'app-server', '--listen', 'stdio://']);
    assert.ok(!spec.argv.includes('--disable'));
    assert.ok(!spec.argv.includes('model_provider="openai"'));
    assert.ok(spec.argv.includes('features.apps=false'));
    for (const flag of [
      'model_auto_compact_token_limit=9007199254740991',
      'features.sleep_tool=false', 'features.goals=false', 'features.plugin_sharing=false',
      'features.remote_plugin=false', 'features.tool_suggest=false', 'features.skill_search=false',
      'features.browser_use_external=false', 'features.browser_use_full_cdp_access=false',
      'features.in_app_browser=false', 'features.code_mode_host=false',
      'features.code_mode=false', 'tools.experimental_request_user_input.enabled=false',
      'tools.update_plan.enabled=false', 'include_permissions_instructions=false',
      'include_apps_instructions=false', 'include_collaboration_mode_instructions=false',
      'include_environment_context=false', 'include_environment_context_time=false',
      'project_doc_max_bytes=0', 'skills.include_instructions=false',
      'cloud.skills.enabled=false', 'features.skip_host_skill_discovery=true',
      'features.omit_skill_descriptions=true',
    ]) {
      assert.ok(spec.argv.includes(flag), flag);
    }
    assert.ok(!spec.argv.some(arg => arg.startsWith('model_verbosity=')));
    assert.equal(spec.env.NODE_USE_ENV_PROXY, undefined);
    assert.deepEqual(client.config, { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: null, serviceTier: null });
    // `demo` was not in the static TOML pre-scan, so config/read triggers exactly one retry.
    assert.equal(validSub.specs.length, 2);
    assert.ok(validSub.specs[1].argv.includes('mcp_servers.demo.enabled=false'));
    assert.ok((await stat(validSub.specs[1].cwd)).isDirectory());
    await client.close();
    await assert.rejects(stat(spec.cwd));
    await assert.rejects(stat(validSub.specs[1].cwd));

    // Volatile setting change takes effect dynamically and changes cacheKey.
    const key1 = openVolatile.cacheKey();
    dynHome = join(root, 'other');
    assert.notEqual(openVolatile.cacheKey(), key1);
    await assert.rejects(openVolatile(), /目录不存在/);

    const ac = new AbortController();
    const abortSub = mockSubprocess({}, {
      hangConfig: true,
      onMethod: msg => { if (msg.method === 'config/read') ac.abort(); },
    });
    await assert.rejects(createOpen(abortSub, { executable: '/bin/codex', codexHome: root }, ac.signal)(), { name: 'AbortError' });
    await assert.rejects(stat(abortSub.specs[0].cwd));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('close removes the scratch cwd even after Codex writes files into it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-scratch-'));
  try {
    const sub = mockSubprocess({ config: { model_provider: 'openai', web_search: 'disabled' } });
    const client = await createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal)();
    const cwd = sub.specs[0].cwd;
    await writeFile(join(cwd, 'artifact.txt'), 'written by app-server');
    assert.ok((await stat(join(cwd, 'artifact.txt'))).isFile());
    await client.close();
    await assert.rejects(stat(cwd), err => err.code === 'ENOENT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveCodex supports explicit executable, macOS GUI fallback order, and stops on abort', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-res-'));
  try {
    const cases = [
      ['/custom/codex', '/custom/codex', ['/custom/codex']],
      ['/custom/codex', null, ['/custom/codex']],
      ...(process.platform === 'darwin' ? [
        [undefined, APP_CODEX, [APP_CODEX]],
        [undefined, 'codex', [APP_CODEX, 'codex']],
        [undefined, '/opt/homebrew/bin/codex', [APP_CODEX, 'codex', '/opt/homebrew/bin/codex']],
        [undefined, '/usr/local/bin/codex', [APP_CODEX, 'codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex']],
        [undefined, null, [APP_CODEX, 'codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex']],
      ] : []),
    ];
    for (const [executable, resolvedAt, expected] of cases) {
      const seen = [];
      const sub = mockSubprocess(
        { config: { model_provider: 'openai', web_search: 'disabled' } },
        { resolveExecutable: cmd => { seen.push(cmd); if (cmd === resolvedAt) return cmd; throw new Error('missing'); } },
      );
      const open = createOpen(sub, { ...(executable ? { executable } : {}), codexHome: root }, new AbortController().signal);
      if (resolvedAt === null) await assert.rejects(open(), err => err.code === 'CODEX_CLI_NOT_FOUND');
      else { const client = await open(); await client.close(); }
      assert.deepEqual(seen, expected);
    }

    if (process.platform === 'darwin') {
      const seenAbort = [];
      const ac = new AbortController();
      const subAbort = mockSubprocess({}, {
        resolveExecutable: cmd => {
          seenAbort.push(cmd);
          ac.abort();
          throw new Error('aborted');
        },
      });
      await assert.rejects(createOpen(subAbort, { codexHome: root }, ac.signal)(), { name: 'AbortError' });
      assert.deepEqual(seenAbort, [APP_CODEX]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing Codex CLI reports a stable CODEX_CLI_NOT_FOUND code', async () => {
  const sub = { async resolveExecutable() { throw new Error('missing'); } };
  const open = createOpen(sub, { codexHome: '/tmp' }, new AbortController().signal);
  const err = await open().catch(error => error);
  assert.equal(err.code, 'CODEX_CLI_NOT_FOUND');
  assert.equal(err.failure.code, 'CODEX_CLI_NOT_FOUND');
});

// Opt in only for an installed official binary. No existing Codex state or GPT turn is used.
const localCli = process.env.DSH_TEST_CODEX_EXECUTABLE;
test('isolated official CLI initializes and reports no account', { skip: !localCli, timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-test-'));
  const home = join(root, 'codex-home');
  await mkdir(home);
  // Avoid any auth store other than an empty file namespace for this probe.
  const cwdTracker = [];
  const subprocess = {
    async resolveExecutable(command) {
      assert.equal(command, localCli || APP_CODEX);
      return command;
    },
    spawn({ argv, env, cwd }) {
      if (argv[1] !== '--version') cwdTracker.push(cwd);
      const child = spawn(argv[0], [...argv.slice(1), '-c', 'cli_auth_credentials_store="file"'], {
        cwd, env: { ...process.env, ...env }, stdio: 'pipe', shell: false,
      });
      const done = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
      });
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done, terminate: () => child.kill() };
    },
  };
  const open = createOpen(subprocess, { executable: localCli, codexHome: home }, new AbortController().signal);
  const client = await open(AbortSignal.timeout(15000), { experimentalApi: true });
  try {
    const result = await client.request('account/read', { refreshToken: false }, 5000);
    assert.equal(result.account, null);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
  assert.equal(cwdTracker.length, 1);
  await assert.rejects(stat(cwdTracker[0]));
});

test('preferences, model_verbosity, modelContextWindow, experimentalApi, and persistent lifetime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-pref-'));
  try {
    let prefs = {
      speedMode: 'standard',
      outputVerbosity: 'default',
      reasoningSummary: 'auto',
      imageDetail: 'auto',
      idleTimeoutSec: 600,
      toolUsageWaitMs: 1200,
      transport: 'sse',
      followUpMode: 'queue',
    };
    const sub = mockSubprocess({
      config: { model_provider: 'openai', model: 'gpt-5.4', web_search: 'disabled', model_context_window: 272000 },
    });
    const lifetime = new AbortController();
    const open = createOpen(sub, {
      executable: '/bin/codex',
      codexHome: root,
      speedMode: { get: () => prefs.speedMode },
      outputVerbosity: { get: () => prefs.outputVerbosity },
      reasoningSummary: { get: () => prefs.reasoningSummary },
      imageDetail: { get: () => prefs.imageDetail },
      idleTimeoutSec: { get: () => prefs.idleTimeoutSec },
      toolUsageWaitMs: { get: () => prefs.toolUsageWaitMs },
      transport: { get: () => prefs.transport },
      followUpMode: { get: () => prefs.followUpMode },
    }, lifetime.signal);

    assert.deepEqual(open.preferences(), {
      speedMode: 'standard',
      outputVerbosity: 'default',
      reasoningSummary: 'auto',
      imageDetail: 'auto',
      idleTimeoutMs: 600000,
      toolUsageWaitMs: 1200,
      transport: 'sse',
      followUpMode: 'queue',
    });

    prefs = {
      speedMode: 'fast',
      outputVerbosity: 'high',
      reasoningSummary: 'concise',
      imageDetail: 'original',
      idleTimeoutSec: 120.4,
      toolUsageWaitMs: 300,
      transport: 'auto',
      followUpMode: 'steer',
    };
    assert.deepEqual(open.preferences(), {
      speedMode: 'fast',
      outputVerbosity: 'high',
      reasoningSummary: 'concise',
      imageDetail: 'original',
      idleTimeoutMs: 120000,
      toolUsageWaitMs: 300,
      transport: 'auto',
      followUpMode: 'steer',
    });
    // transport/followUpMode are hot-read and invalid values fall back to auto/queue.
    prefs.transport = 'websocket';
    prefs.followUpMode = 'invalid';
    assert.equal(open.preferences().transport, 'websocket');
    assert.equal(open.preferences().followUpMode, 'queue');
    prefs.transport = 'invalid';
    assert.equal(open.preferences().transport, 'auto');
    prefs.speedMode = 'invalid';
    assert.equal(open.speedMode(), 'fast');
    prefs.speedMode = 'fast';
    assert.equal(open.speedMode(), 'fast');

    // Out-of-range / invalid values fall back to defaults. The later opens pass no
    // transport preference, so they must keep the legacy (unforced) argv.
    prefs.transport = 'sse';
    prefs.followUpMode = 'queue';
    prefs.idleTimeoutSec = 10;
    prefs.outputVerbosity = 'invalid';
    assert.equal(open.preferences().idleTimeoutMs, 600000);
    assert.equal(open.preferences().outputVerbosity, 'default');
    // The usage wait clamps into 300-1500 ms and defaults to 1500 ms when absent.
    prefs.toolUsageWaitMs = 100;
    assert.equal(open.preferences().toolUsageWaitMs, 300);
    prefs.toolUsageWaitMs = 9000;
    assert.equal(open.preferences().toolUsageWaitMs, 1500);
    delete prefs.toolUsageWaitMs;
    assert.equal(open.preferences().toolUsageWaitMs, 1500);
    prefs.toolUsageWaitMs = 400.6;
    assert.equal(open.preferences().toolUsageWaitMs, 401);

    prefs.outputVerbosity = 'high';
    const req1 = new AbortController();
    const client = await open(req1.signal, { experimentalApi: true, persistent: true });
    assert.ok(sub.specs[0].argv.includes('model_verbosity="high"'));
    assert.deepEqual(sub.sent[0].params.capabilities, { experimentalApi: true });
    assert.deepEqual(client.config, { modelProvider: 'openai', model: 'gpt-5.4', modelContextWindow: 272000, serviceTier: null });

    // Persistent client survives requestSignal abort after open() returns; an in-flight
    // request then shares the plugin-lifetime closed error once lifetime aborts.
    const pending = client.request('turn/start', { threadId: 'thr_1' });
    pending.catch(() => {});
    req1.abort();
    await new Promise(resolve => setTimeout(resolve, 15));
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    client.closed.then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(settled, false);
    lifetime.abort();
    const closedError = await client.closed;
    await assert.rejects(pending, err => err === closedError && err.unsent !== true);
    assert.equal(closedError.code, 'CODEX_PLUGIN_INTERRUPTED');
    await client.close();
    await assert.rejects(stat(sub.specs[0].cwd));

    // Persistent startup still aborts if requestSignal fires during startup (init or config/read).
    for (const [hang, method] of [[{ hangInit: true }, 'initialize'], [{ hangConfig: true }, 'config/read']]) {
      const ac = new AbortController();
      const abortSub = mockSubprocess({ config: { web_search: 'disabled' } }, {
        ...hang,
        onMethod: msg => { if (msg.method === method) ac.abort(); },
      });
      const openAbort = createOpen(abortSub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
      await assert.rejects(openAbort(ac.signal, { persistent: true }), { name: 'AbortError' });
      await assert.rejects(stat(abortSub.specs[0].cwd));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseCodexTomlSummary, inspectCodexHome, and open() MCP/bili-relay argv overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-mcp-'));
  try {
    const toml = [
      'model_provider = "OpenAI"',
      'model = "gpt-6-astra"',
      '[model_providers.OpenAI]',
      'base_url = "https://team.params.tech/v1"',
      'wire_api = "responses"',
      '[mcp_servers.bili]',
      'command = "node"',
      '[mcp_servers.node_repl]',
      'command = "node_repl"',
      '[mcp_servers.node_repl.env]',
      'FOO = "1"',
    ].join('\n');
    await writeFile(join(root, 'config.toml'), toml);
    await writeFile(join(root, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test' }));

    const parsed = parseCodexTomlSummary(toml);
    assert.equal(parsed.modelProvider, 'OpenAI');
    assert.equal(parsed.providers.OpenAI.baseUrl, 'https://team.params.tech/v1');
    assert.deepEqual(parsed.mcpServers.sort(), ['bili', 'node_repl']);

    const info = await inspectCodexHome(root);
    assert.deepEqual(info.upstream, { kind: 'provider', provider: 'OpenAI', baseUrl: 'https://team.params.tech/v1' });
    assert.equal(info.hasApiKey, true);

    const bridgeUrl = 'http://127.0.0.1:54321/mcp/tok123';
    const sub = mockSubprocess({ config: {
      model_provider: 'OpenAI', model: 'gpt-6-astra', web_search: 'disabled',
      mcp_servers: {
        host_tools: { url: bridgeUrl, enabled: true },
        dsh_tools: { url: 'http://127.0.0.1:54322/mcp/legacy', enabled: true },
      },
    } });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open(undefined, {
      experimentalApi: true,
      mcpBridgeUrl: bridgeUrl,
      biliRelayUrl: 'http://127.0.0.1:54321/bili-relay/tok123',
      upstream: info.upstream,
      disableMcpServers: info.mcpServers,
    });
    const argv = sub.specs.find(spec => spec.argv[1] === 'app-server').argv;
    assert.ok(argv.includes('mcp_servers.host_tools.url="http://127.0.0.1:54321/mcp/tok123"'));
    assert.ok(argv.includes('mcp_servers.host_tools.enabled=true'));
    assert.ok(sub.specs.at(-1).argv.includes('mcp_servers.dsh_tools.enabled=false'));
    assert.ok(argv.includes('features.mcp_tool_list_changed=true'));
    assert.ok(argv.includes('features.non_prefixed_mcp_tool_names=true'));
    assert.ok(argv.includes('mcp_servers.bili.enabled=false'));
    assert.ok(argv.includes('mcp_servers.node_repl.enabled=false'));
    assert.ok(argv.includes('model_providers.OpenAI.base_url="http://127.0.0.1:54321/bili-relay/tok123"'));
    assert.ok(argv.includes('model_providers.OpenAI.supports_websockets=false'));
    assert.equal(sub.specs.find(spec => spec.argv[1] === 'app-server').env.NO_PROXY, '127.0.0.1,localhost,::1');
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('transport option: sse disables custom-provider WS, auto keeps relay, websocket rewrites to ws(s) and fails closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-transport-'));
  try {
    const configPath = join(root, 'config.toml');
    let stamp = Date.now();
    const setConfig = async lines => {
      await writeFile(configPath, lines.join('\n'));
      stamp += 1000;
      await utimes(configPath, stamp, stamp);
    };
    const custom = ['model_provider = "OpenAI"', '[model_providers.OpenAI]', 'base_url = "https://api.example.test:8443/v1/responses"'];
    await setConfig(custom);
    const reply = { config: { model_provider: 'OpenAI', model: 'gpt-6-astra', web_search: 'disabled' } };
    const sub = mockSubprocess(reply);
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const openArgv = async opts => {
      const client = await open(undefined, opts);
      const argv = sub.specs.at(-1).argv;
      await client.close();
      return argv;
    };
    const hasWebsocketFlag = argv => argv.some(arg => typeof arg === 'string' && arg.includes('supports_websockets='));

    // Explicit SSE forces the case-sensitive custom provider off; absent/auto add nothing.
    let argv = await openArgv({ transport: 'sse' });
    assert.ok(argv.includes('model_providers.OpenAI.supports_websockets=false'));
    assert.ok(!argv.some(arg => typeof arg === 'string' && arg.includes('model_providers.OpenAI.base_url=')));
    assert.ok(!argv.includes('model_providers.OpenAI.supports_websockets=true'));
    assert.ok(!hasWebsocketFlag(await openArgv()));
    assert.ok(!hasWebsocketFlag(await openArgv({ transport: 'auto' })));

    // auto keeps the existing relay rule; relay still implies SSE for a custom provider.
    argv = await openArgv({
      transport: 'auto',
      biliRelayUrl: 'http://127.0.0.1:54321/bili-relay/tok',
      upstream: { kind: 'provider', provider: 'OpenAI', baseUrl: 'https://api.example.test:8443/v1' },
    });
    assert.ok(argv.includes('model_providers.OpenAI.base_url="http://127.0.0.1:54321/bili-relay/tok"'));
    assert.ok(argv.includes('model_providers.OpenAI.supports_websockets=false'));

    // Built-in openai uses a process-local SSE alias (and ws(s) via openai_base_url for WS).
    await setConfig(['openai_base_url = "https://api.example.test:8443/v1"']);
    const builtinSub = mockSubprocess(spec => ({
      config: {
        model_provider: spec.argv.find(arg => typeof arg === 'string' && arg.startsWith('model_provider='))?.slice('model_provider='.length) || 'openai',
        web_search: 'disabled',
      },
    }));
    const openBuiltin = createOpen(builtinSub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const builtin = await openBuiltin(undefined, { transport: 'sse' });
    argv = builtinSub.specs.at(-1).argv;
    const alias = argv.find(arg => typeof arg === 'string' && arg.startsWith('model_provider='))?.slice('model_provider='.length);
    assert.match(alias, /^connector_sse_[0-9a-f]{16}$/);
    assert.ok(argv.includes(`model_providers.${alias}.requires_openai_auth=true`));
    assert.ok(argv.includes(`model_providers.${alias}.supports_websockets=false`));
    assert.ok(argv.includes(`model_providers.${alias}.base_url="https://api.example.test:8443/v1"`));
    assert.ok(!argv.some(arg => typeof arg === 'string' && arg.startsWith('model_providers.openai.')));
    assert.equal(builtin.config.modelProvider, 'openai');
    assert.equal(builtin.config.wireModelProvider, alias);
    await builtin.close();

    const builtinWs = await openBuiltin(undefined, { transport: 'websocket' });
    argv = builtinSub.specs.at(-1).argv;
    const wsIndex = argv.indexOf('openai_base_url="wss://api.example.test:8443/v1"');
    assert.ok(wsIndex > 0 && argv[wsIndex - 1] === '-c');
    assert.ok(!argv.some(arg => typeof arg === 'string' && (arg.startsWith('model_provider=') || arg.includes('connector_sse_'))));
    assert.equal(builtinWs.config.modelProvider, 'openai');
    assert.equal(builtinWs.config.wireModelProvider, undefined);
    await builtinWs.close();

    // Explicit WS bypasses the relay, ignores a stale upstream view, and rewrites https -> wss.
    await setConfig(custom);
    argv = await openArgv({
      transport: 'websocket',
      biliRelayUrl: 'http://127.0.0.1:54321/bili-relay/tok',
      upstream: { kind: 'provider', provider: 'Stale', baseUrl: 'https://stale.example.test/v1' },
    });
    assert.ok(argv.includes('model_providers.OpenAI.base_url="wss://api.example.test:8443/v1/responses"'));
    assert.ok(argv.includes('model_providers.OpenAI.supports_websockets=true'));
    assert.ok(!argv.some(arg => typeof arg === 'string' && (arg.includes('bili-relay') || arg.includes('Stale') || arg.includes('supports_websockets=false'))));

    // http -> ws and provider names needing TOML quoting are escaped.
    await setConfig(['model_provider = "Team.Provider"', '[model_providers."Team.Provider"]', 'base_url = "http://gateway.example.test:8080/custom/v1"']);
    const quotedSub = mockSubprocess({ config: { model_provider: 'Team.Provider', web_search: 'disabled' } });
    const quoted = await createOpen(quotedSub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal)(undefined, { transport: 'websocket' });
    argv = quotedSub.specs.at(-1).argv;
    assert.ok(argv.includes('model_providers."Team.Provider".base_url="ws://gateway.example.test:8080/custom/v1"'));
    assert.ok(argv.includes('model_providers."Team.Provider".supports_websockets=true'));
    await quoted.close();

    // Invalid/credentialed/query-bearing or unknown upstreams fail closed without spawning.
    for (const toml of [
      'model_provider = "OpenAI"\n[model_providers.OpenAI]\nbase_url = "https://user:secret@api.example.test/v1"',
      'model_provider = "OpenAI"\n[model_providers.OpenAI]\nbase_url = "https://api.example.test/v1?api_key=secret"',
      'model_provider = "OpenAI"\n[model_providers.OpenAI]\nbase_url = "ftp://api.example.test/v1"',
      'model_provider = "ghost"',
      'model_provider = "openai"\n[model_providers.openai]\nbase_url = "https://proxy.example.test/v1"',
    ]) {
      await setConfig([toml]);
      const badSub = mockSubprocess({ config: { web_search: 'disabled' } });
      const error = await createOpen(badSub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal)(undefined, { transport: 'websocket' }).catch(err => err);
      assert.equal(error.code, 'CODEX_CONFIG_INVALID');
      assert.equal(badSub.specs.length, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseCodexTomlSummary tolerates trailing comments on table headers and inspectCodexHome caches by mtime/size', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-cache-'));
  try {
    const toml = [
      'model_provider = "OpenAI"',
      '[model_providers.OpenAI] # team endpoint',
      'base_url = "https://a.example/v1"',
      '[mcp_servers.notes] # inline',
    ].join('\n');
    const parsed = parseCodexTomlSummary(toml);
    assert.equal(parsed.providers.OpenAI.baseUrl, 'https://a.example/v1');
    assert.deepEqual(parsed.mcpServers, ['notes']);

    const configPath = join(root, 'config.toml');
    await writeFile(configPath, toml);
    await writeFile(join(root, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test' }));
    const fixed = new Date('2024-01-01T00:00:00Z');
    await utimes(configPath, fixed, fixed);
    const first = await inspectCodexHome(root);
    assert.equal(first.upstream.baseUrl, 'https://a.example/v1');
    assert.equal(first.hasApiKey, true);

    // An unchanged file is served from the cache on the next call.
    const cached = await inspectCodexHome(root);
    assert.equal(cached.upstream.baseUrl, 'https://a.example/v1');
    assert.equal(cached.hasApiKey, true);
    assert.deepEqual(cached.mcpServers, ['notes']);

    // Same size and restored mtime: writeFile still advances ctime (utimes cannot set it),
    // so the signature changes and the new base URL is returned.
    const before = await stat(configPath);
    await writeFile(configPath, toml.replace('https://a.example/v1', 'https://b.example/v1'));
    await utimes(configPath, fixed, fixed);
    const after = await stat(configPath);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.ok(after.ctimeMs !== before.ctimeMs || after.ino !== before.ino);
    const fresh = await inspectCodexHome(root);
    assert.equal(fresh.upstream.baseUrl, 'https://b.example/v1');
    assert.deepEqual(fresh.mcpServers, ['notes']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('host_tools tool_timeout_sec scales with idleTimeoutSec and keeps 600s floor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-timeout-'));
  try {
    let idleTimeoutSec = 1200;
    const sub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-5.4', web_search: 'disabled' } });
    const open = createOpen(sub, {
      executable: '/bin/codex',
      codexHome: root,
      idleTimeoutSec: { get: () => idleTimeoutSec },
    }, new AbortController().signal);
    const client = await open(undefined, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
    assert.ok(sub.specs.find(spec => spec.argv[1] === 'app-server').argv.includes('mcp_servers.host_tools.tool_timeout_sec=1200'));
    await client.close();

    // Values below the 600 s floor (and the invalid/absent default) stay at 600.
    for (const value of [30, undefined]) {
      idleTimeoutSec = value;
      const fallbackSub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-5.4', web_search: 'disabled' } });
      const fallbackOpen = createOpen(fallbackSub, {
        executable: '/bin/codex',
        codexHome: root,
        idleTimeoutSec: { get: () => idleTimeoutSec },
      }, new AbortController().signal);
      const fallbackClient = await fallbackOpen(undefined, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
      assert.ok(fallbackSub.specs.find(spec => spec.argv[1] === 'app-server').argv.includes('mcp_servers.host_tools.tool_timeout_sec=600'));
      await fallbackClient.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseCodexTomlSummary, inspectCodexHome defaults, unconditional disableMcpServers, openai provider websockets, and serviceTier', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-p0-'));
  try {
    const toml = [
      'mcp_servers.root_dotted.enabled = true',
      'mcp_servers."quoted.inline" = { command = "node" }',
      '[profiles.dev]',
      'mcp_servers.prof_inline = { url = "http://127.0.0.1:9" }',
      'mcp_servers."prof.dotted".enabled = true',
      '[profiles.dev.mcp_servers.prof_table]',
      'command = "npx"',
      '[model_providers.openai]',
      'base_url = "https://proxy.example/v1"',
    ].join('\n');
    const parsed = parseCodexTomlSummary(toml);
    assert.equal(parsed.modelProvider, null);
    assert.equal(parsed.providers.openai.baseUrl, 'https://proxy.example/v1');
    assert.deepEqual(
      parsed.mcpServers.sort(),
      ['prof.dotted', 'prof_inline', 'prof_table', 'quoted.inline', 'root_dotted'],
    );

    // Unset model_provider still picks up [model_providers.openai] base_url.
    await writeFile(join(root, 'config.toml'), toml);
    const withOpenaiSection = await inspectCodexHome(root);
    assert.deepEqual(withOpenaiSection.upstream, {
      kind: 'provider',
      provider: 'openai',
      baseUrl: 'https://proxy.example/v1',
    });

    // Built-in openai provider with biliRelayUrl does NOT emit supports_websockets=false;
    // disableMcpServers still runs without mcpBridgeUrl (host_tools is not exempted).
    const sub = mockSubprocess({
      config: { model_provider: 'openai', model: 'gpt-5.4', web_search: 'disabled', service_tier: 'fast' },
    });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open(undefined, {
      biliRelayUrl: 'http://127.0.0.1:54321/bili-relay/tok',
      upstream: withOpenaiSection.upstream,
      disableMcpServers: ['root_dotted', 'host_tools'],
    });
    const argv = sub.specs.find(spec => spec.argv[1] === 'app-server').argv;
    assert.ok(argv.includes('mcp_servers.root_dotted.enabled=false'));
    assert.ok(argv.includes('mcp_servers.host_tools.enabled=false'));
    assert.ok(argv.includes('model_providers.openai.base_url="http://127.0.0.1:54321/bili-relay/tok"'));
    assert.ok(!argv.includes('model_providers.openai.supports_websockets=false'));
    assert.equal(client.config.serviceTier, 'fast');
    await client.close();

    // ChatGPT OAuth default uses https://chatgpt.com/backend-api (without /codex).
    const oauthRoot = await mkdtemp(join(tmpdir(), 'dsh-codex-oauth-'));
    try {
      const oauthInfo = await inspectCodexHome(oauthRoot);
      assert.deepEqual(oauthInfo.upstream, {
        kind: 'chatgpt',
        provider: null,
        baseUrl: 'https://chatgpt.com/backend-api',
      });
    } finally {
      await rm(oauthRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseCodexTomlSummary accepts quoted keys, dotted/inline model_providers and inline mcp_servers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-inline-'));
  try {
    const toml = [
      '"model_provider" = "vendor"',
      "'openai_base_url' = \"https://openai.example/v1\"",
      "\"chatgpt_base_url\" = \"https://chatgpt.example/backend\"",
      'model_providers.vendor = { base_url = "https://vendor.example/v1", wire_api = "responses" }',
      'model_providers.v2.base_url = "https://v2.example/v1"',
      'mcp_servers = { a = { command = "node" }, "b.c" = { url = "http://127.0.0.1:9" } }',
    ].join('\n');
    const parsed = parseCodexTomlSummary(toml);
    assert.equal(parsed.modelProvider, 'vendor');
    assert.equal(parsed.openaiBaseUrl, 'https://openai.example/v1');
    assert.equal(parsed.chatgptBaseUrl, 'https://chatgpt.example/backend');
    assert.deepEqual(parsed.providers, {
      vendor: { baseUrl: 'https://vendor.example/v1' },
      v2: { baseUrl: 'https://v2.example/v1' },
    });
    assert.deepEqual(parsed.mcpServers.sort(), ['a', 'b.c']);

    await writeFile(join(root, 'config.toml'), toml);
    const sub = mockSubprocess({ config: { model_provider: 'vendor', web_search: 'disabled' } });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open(undefined, { disableMcpServers: ['a', 'b.c'] });
    assert.equal(client.executable, '/bin/codex');
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseCodexTomlSummary reads top-level service_tier only', () => {
  assert.equal(parseCodexTomlSummary('service_tier = "priority"\n').serviceTier, 'priority');
  assert.equal(parseCodexTomlSummary('model = "gpt-6"\n').serviceTier, null);
  assert.equal(parseCodexTomlSummary('[profiles.dev]\nservice_tier = "priority"\n').serviceTier, null);
});

test('concurrent version reads share work without sharing cancellation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-version-isolation-'));
  const executable = join(root, 'codex');
  const probes = [];
  const joined = new Map();
  const callers = new WeakMap();
  const any = AbortSignal.any.bind(AbortSignal);
  t.mock.method(AbortSignal, 'any', signals => {
    const signal = any(signals);
    const requestGate = joined.get(signals[0]);
    if (requestGate) callers.set(signal, requestGate);
    const gate = callers.get(signals[0]);
    if (gate) {
      const add = signal.addEventListener.bind(signal);
      signal.addEventListener = (...args) => { if (args[0] === 'abort') gate.resolve(); return add(...args); };
    }
    return signal;
  });
  const request = () => {
    const controller = new AbortController();
    const gate = Promise.withResolvers();
    joined.set(controller.signal, gate);
    return { controller, joined: gate.promise };
  };
  try {
    await writeFile(executable, 'first');
    const sub = mockSubprocess({ config: { web_search: 'disabled' } });
    const spawnMock = sub.spawn.bind(sub);
    sub.spawn = spec => {
      if (spec.argv[1] !== '--version') return spawnMock(spec);
      sub.versionSpecs.push(spec);
      const stdout = new PassThrough();
      const done = Promise.withResolvers();
      const probe = { signal: spec.signal, finish() {
        stdout.write('codex-cli 1.0.0\n');
        done.resolve({ exitCode: 0, signal: null });
      } };
      spec.signal.addEventListener('abort', () => done.resolve({ exitCode: null, signal: 'SIGTERM' }), { once: true });
      probes.push(probe);
      return { stdout, done: done.promise, terminate() {} };
    };
    const open = createOpen(sub, { executable, codexHome: root }, new AbortController().signal);
    const a = request(), b = request();
    const pa = open(a.controller.signal);
    await a.joined;
    const pb = open(b.controller.signal);
    await b.joined;
    a.controller.abort();
    await assert.rejects(pa, { name: 'AbortError' });
    assert.equal(probes[0].signal.aborted, false);
    const c = request();
    const pc = open(c.controller.signal);
    await c.joined;
    assert.equal(probes.length, 1);
    probes[0].finish();
    const clients = await Promise.all([pb, pc]);
    assert.notEqual(clients[0], clients[1]);
    assert.equal(sub.specs.filter(spec => spec.argv[1] === 'app-server').length, 2);
    await Promise.all(clients.map(client => client.close()));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('readCodexVersion caches a real executable by file signature and re-probes after changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-version-cache-'));
  try {
    const executable = join(root, 'codex-cli');
    const fixed = new Date('2024-01-01T00:00:00Z');
    await writeFile(executable, '#!/bin/sh\necho codex-cli 1.2.3\n', { mode: 0o755 });
    await utimes(executable, fixed, fixed);
    let probes = 0;
    const sub = mockSubprocess(
      { config: { model_provider: 'openai', web_search: 'disabled' } },
      { resolveExecutable: () => executable, versionOutput: () => `codex-cli 1.${++probes}.0\n` },
    );
    const open = createOpen(sub, { executable, codexHome: root }, new AbortController().signal);
    const launchVersion = async () => {
      const client = await open();
      const version = sub.sent.filter(msg => msg.method === 'initialize').at(-1).params.clientInfo.version;
      await client.close();
      return version;
    };
    assert.equal(await launchVersion(), '1.1.0');
    assert.equal(await launchVersion(), '1.1.0');
    assert.equal(sub.versionSpecs.length, 1);

    // New contents change the size, invalidating the cached probe.
    await writeFile(executable, '#!/bin/sh\necho codex-cli 2.0.0\necho changed\n', { mode: 0o755 });
    await utimes(executable, fixed, fixed);
    assert.equal(await launchVersion(), '1.2.0');
    assert.equal(sub.versionSpecs.length, 2);

    // A same-size atomic replacement with the same mtime changes only inode/ctime;
    // the full file signature must still invalidate the cached probe.
    const beforeAtomic = await stat(executable);
    const replacement = join(root, 'codex-cli.new');
    await writeFile(replacement, '#!/bin/sh\necho codex-cli 3.0.0\necho changed\n', { mode: 0o755 });
    await utimes(replacement, fixed, fixed);
    await rename(replacement, executable);
    const afterAtomic = await stat(executable);
    assert.equal(afterAtomic.size, beforeAtomic.size);
    assert.equal(afterAtomic.mtimeMs, beforeAtomic.mtimeMs);
    assert.ok(afterAtomic.ino !== beforeAtomic.ino || afterAtomic.ctimeMs !== beforeAtomic.ctimeMs);
    assert.equal(await launchVersion(), '1.3.0');
    assert.equal(sub.versionSpecs.length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('parseCodexTomlSummary collects project MCP servers and multi-line inline tables', () => {
  const toml = [
    'mcp_servers = {',
    '  alpha = { command = "node" },',
    '  "beta.gamma" = { url = "http://127.0.0.1:9" }',
    '}',
    'projects."/repo".mcp_servers.dotted = { command = "node" }',
    '[projects."/repo2".mcp_servers.proj_srv]',
    'command = "npx"',
  ].join('\n');
  const parsed = parseCodexTomlSummary(toml);
  assert.deepEqual(parsed.mcpServers.sort(), ['alpha', 'beta.gamma', 'dotted', 'proj_srv']);
});

test('open() disables MCP servers config/read still reports enabled, then fails closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-guard-'));
  try {
    const report = {
      config: {
        model_provider: 'openai', web_search: 'disabled',
        mcp_servers: { hidden: { enabled: true }, off: { enabled: false } },
      },
    };
    const sub = mockSubprocess(report);
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open();
    assert.equal(sub.specs.length, 2);
    assert.ok(!sub.specs[0].argv.includes('mcp_servers.hidden.enabled=false'));
    assert.ok(sub.specs[1].argv.includes('mcp_servers.hidden.enabled=false'));
    assert.ok(!sub.specs[1].argv.includes('mcp_servers.off.enabled=false'));
    await client.close();
    await assert.rejects(stat(sub.specs[0].cwd));
    await assert.rejects(stat(sub.specs[1].cwd));

    // A Codex that ignores the retry overrides must not leave the server enabled for the turn.
    const stubborn = mockSubprocess(report, { ignoreMcpDisableFlags: true });
    const openStubborn = createOpen(stubborn, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const err = await openStubborn().catch(error => error);
    assert.match(err.message, /独立文字聊天设置/);
    assert.equal(err.code, 'CODEX_PROTOCOL_MISMATCH');
    assert.equal(stubborn.specs.length, 2);
    assert.ok(stubborn.specs[1].argv.includes('mcp_servers.hidden.enabled=false'));
    await assert.rejects(stat(stubborn.specs[0].cwd));
    await assert.rejects(stat(stubborn.specs[1].cwd));

    // The bridge name is not trusted alone: an echoed foreign URL or command type fails closed.
    const bridgeUrl = 'http://127.0.0.1:50000/mcp/local-secret';
    for (const host_tools of [
      { enabled: true, url: 'http://127.0.0.1:50001/mcp/external-secret' },
      { enabled: true, command: '/bin/false' },
    ]) {
      const conflictSub = mockSubprocess({ config: { web_search: 'disabled', mcp_servers: { host_tools } } });
      const conflict = createOpen(conflictSub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
      const conflictErr = await conflict(undefined, { mcpBridgeUrl: bridgeUrl }).catch(error => error);
      assert.match(conflictErr.message, /独立文字聊天设置/);
      assert.equal(conflictErr.code, 'CODEX_PROTOCOL_MISMATCH');
      assert.ok(!conflictErr.message.includes('secret'));
      await assert.rejects(stat(conflictSub.specs.at(-1).cwd));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('mcp bridge passes a direct-surface model catalog derived from the Codex cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-launch-'));
  try {
    await writeFile(join(root, 'models_cache.json'), JSON.stringify({
      fetched_at: new Date().toISOString(),
      etag: 'etag',
      client_version: '0.174.0-alpha.17',
      identity: {},
      models: [
        { slug: 'gpt-6.1-sol', tool_mode: 'code_mode_only', display_name: 'gpt-6.1-sol' },
        { slug: 'gpt-5.5', display_name: 'gpt-5.5' },
      ],
    }));
    const sub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-6.1-sol', web_search: 'disabled' } });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open(undefined, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
    const argv = sub.specs[0].argv;
    const arg = argv.find(item => typeof item === 'string' && item.startsWith('model_catalog_json='));
    assert.ok(arg, 'model_catalog_json is passed when the MCP bridge is enabled');
    const catalogPath = JSON.parse(arg.slice('model_catalog_json='.length));
    assert.equal(catalogPath, join(root, MODEL_CATALOG_FILENAME));
    const written = JSON.parse(await readFile(catalogPath, 'utf8'));
    assert.deepEqual(written.models.map(model => model.slug), ['gpt-6.1-sol', 'gpt-5.5']);
    assert.equal(written.models[0].tool_mode, 'direct');
    assert.equal(written.models[0].apply_patch_tool_type, null);
    assert.equal(Object.hasOwn(written.models[1], 'tool_mode'), false);
    // A probe spawn would be a `debug models` call; a fresh cache never triggers it.
    assert.equal(sub.specs.length, 1);
    await client.close();

    // Without the bridge there is no MCP tool surface, so no override is forced.
    const plainSub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-6.1-sol', web_search: 'disabled' } });
    const plainOpen = createOpen(plainSub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const plain = await plainOpen();
    assert.ok(!plainSub.specs[0].argv.some(item => typeof item === 'string' && item.startsWith('model_catalog_json=')));
    await plain.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('stale cache probes models and uses the probe output when the cache is not refreshed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-probe-'));
  try {
    await writeFile(join(root, 'models_cache.json'), JSON.stringify({
      fetched_at: '2020-01-01T00:00:00.000Z',
      models: [{ slug: 'stale-model', tool_mode: 'code_mode_only' }],
    }));
    const sub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-6.1-sol', web_search: 'disabled' } }, {
      debugModelsOutput: {
        models: [
          { slug: 'probed-model', tool_mode: 'code_mode_only', description: '中文😀' },
          { slug: 'direct-model', tool_mode: 'direct' },
        ],
      },
      splitDebugBytes: true,
    });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open(undefined, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
    assert.equal(sub.specs.length, 2);
    assert.deepEqual(sub.specs[0].argv, ['/bin/codex', 'debug', 'models']);
    assert.equal(sub.specs[0].cwd, tmpdir());
    const arg = sub.specs[1].argv.find(item => typeof item === 'string' && item.startsWith('model_catalog_json='));
    assert.ok(arg, 'the probe-derived catalog is passed');
    const written = JSON.parse(await readFile(JSON.parse(arg.slice('model_catalog_json='.length)), 'utf8'));
    assert.deepEqual(written.models.map(model => model.slug), ['probed-model', 'direct-model']);
    assert.equal(written.models[0].description, '中文😀');
    assert.equal(written.models[0].tool_mode, 'direct');
    assert.equal(written.models[0].apply_patch_tool_type, null);
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing cache reuses one successful probe until CLI version or config changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-reuse-'));
  try {
    const configPath = join(root, 'config.toml');
    await writeFile(configPath, 'model_provider = "openai"\n');
    let version = '1.2.3';
    const sub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-6.1-sol', web_search: 'disabled' } }, {
      versionOutput: () => `codex-cli ${version}\n`,
      debugModelsOutput: { models: [{ slug: 'probed-model', tool_mode: 'code_mode_only' }] },
    });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const launch = async () => {
      const client = await open(undefined, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
      await client.close();
    };
    const count = pred => sub.specs.filter(pred).length;
    const check = (debugs, opens) => {
      assert.equal(count(spec => spec.argv.includes('debug')), debugs);
      assert.equal(count(spec => spec.argv.includes('app-server')), opens);
      assert.equal(sub.versionSpecs.length, opens);
    };
    await launch();
    await launch();
    check(1, 2); // cache still absent: one probe, two --version + app-server pairs
    version = '2.0.0';
    await launch();
    check(2, 3); // CLI version change forces a new probe
    await writeFile(configPath, 'model_provider = "openai"\n# changed\n');
    await launch();
    check(3, 4); // config.toml change forces a new probe
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('replacing the CLI with the same version invalidates the catalog probe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-replace-'));
  try {
    const executable = join(root, 'codex');
    await writeFile(executable, 'old');
    const sub = mockSubprocess({ config: { model_provider: 'openai', web_search: 'disabled' } }, {
      debugModelsOutput: { models: [{ slug: 'probed-model', tool_mode: 'code_mode_only' }] },
    });
    const open = createOpen(sub, { executable, codexHome: root }, new AbortController().signal);
    const launch = async () => (await open(undefined, { mcpBridgeUrl: 'http://localhost/mcp' })).close();
    const count = () => sub.specs.filter(spec => spec.argv[1] === 'debug').length;
    await launch();
    await launch();
    assert.equal(count(), 1);
    await writeFile(`${executable}.new`, 'new');
    await rename(`${executable}.new`, executable);
    await launch();
    assert.equal(count(), 2, 'same version at a replaced path must be probed again');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('overlapping catalog probes share work but not cancellation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-probe-share-'));
  const sub = mockSubprocess({ config: { model_provider: 'openai', web_search: 'disabled' } });
  const spawn = sub.spawn.bind(sub);
  const probes = [];
  const budgets = [];
  const started = Array.from({ length: 5 }, () => Promise.withResolvers());
  const joined = Array.from({ length: 8 }, () => Promise.withResolvers());
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const any = AbortSignal.any.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms !== 15000) return timeout(ms);
    const controller = new AbortController();
    budgets.push(controller);
    return controller.signal;
  });
  let joins = 0;
  const observed = new Set();
  t.mock.method(AbortSignal, 'any', signals => {
    const combined = any(signals);
    if (budgets.some(budget => budget.signal === signals[1]) && !observed.has(signals[1])) {
      observed.add(signals[1]);
      const add = combined.addEventListener.bind(combined);
      combined.addEventListener = (...args) => {
        if (args[0] === 'abort') joined[joins++]?.resolve();
        return add(...args);
      };
    }
    return combined;
  });
  sub.spawn = spec => {
    if (spec.argv[1] !== 'debug') return spawn(spec);
    const stdout = new PassThrough();
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const delayed = probes.length === 3;
    const abort = () => { if (!delayed) finish({ exitCode: null, signal: 'SIGTERM' }); };
    spec.signal.addEventListener('abort', abort, { once: true });
    probes.push({ signal: spec.signal, complete: (slug = 'test') => {
      spec.signal.removeEventListener('abort', abort);
      stdout.write(JSON.stringify({ models: [{ slug, tool_mode: 'code_mode_only' }] }));
      finish({ exitCode: 0, signal: null });
    } });
    started[probes.length - 1]?.resolve();
    return { stdout, done, terminate: abort };
  };
  const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
  const options = { mcpBridgeUrl: 'http://localhost/mcp' };
  try {
    const first = new AbortController();
    const a = open(first.signal, options);
    await started[0].promise; // A has started the shared probe; joined tracks waiter attachment.
    const b = open(undefined, options);
    await joined[1].promise;
    assert.equal(probes.length, 1);
    first.abort();
    await assert.rejects(a, { name: 'AbortError' });
    assert.equal(probes[0].signal.aborted, false);
    probes[0].complete();
    await (await b).close();
    await (await open(undefined, options)).close();
    assert.equal(probes.length, 1);
    assert.equal(sub.specs.filter(spec => spec.argv[1] === 'app-server').length, 2);

    await writeFile(join(root, 'config.toml'), '# changed\n');
    const cancel = new AbortController();
    const c = open(cancel.signal, options);
    await started[1].promise;
    cancel.abort();
    await assert.rejects(c, { name: 'AbortError' });
    assert.equal(probes[1].signal.aborted, true);
    const d = open(undefined, options);
    await started[2].promise;
    probes[2].complete();
    await (await d).close();

    await writeFile(join(root, 'config.toml'), '# changed again\n');
    const e = open(undefined, options);
    await joined[4].promise;
    await started[3].promise;
    const budget = budgets.at(-1);
    const f = open(undefined, options);
    await joined[5].promise;
    budget.abort();
    assert.equal(probes[3].signal.aborted, true);
    await (await e).close(); // E has exhausted its own budget.
    await started[4].promise; // F retries within its still-active budget.
    const g = open(undefined, options);
    await joined[7].promise; // G joins F's replacement probe.
    probes[4].complete('new');
    await Promise.all([f, g].map(async pending => (await pending).close()));
    const launches = sub.specs.filter(spec => spec.argv[1] === 'app-server').slice(-3);
    const overrides = launches.map(spec => spec.argv.some(arg => arg.startsWith('model_catalog_json=')));
    assert.deepEqual(overrides, [false, true, true], 'only E lacks the catalog override');
    probes[3].complete('late');
    await (await open(undefined, options)).close();
    assert.equal(probes.length, 5);
    const catalog = JSON.parse(await readFile(join(root, MODEL_CATALOG_FILENAME), 'utf8'));
    assert.equal(catalog.models[0].slug, 'new');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('probe failure with a usable stale cache keeps the launch override', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-probe-fail-'));
  try {
    await writeFile(join(root, 'models_cache.json'), JSON.stringify({
      fetched_at: '2020-01-01T00:00:00.000Z',
      models: [{ slug: 'stale-model', tool_mode: 'code_mode_only' }],
    }));
    const sub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-6.1-sol', web_search: 'disabled' } });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open(undefined, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
    // A silent refresh is followed by the bundled fallback, so three specs are expected.
    assert.equal(sub.specs.length, 3);
    const arg = sub.specs[2].argv.find(item => typeof item === 'string' && item.startsWith('model_catalog_json='));
    assert.ok(arg);
    const written = JSON.parse(await readFile(JSON.parse(arg.slice('model_catalog_json='.length)), 'utf8'));
    assert.equal(written.models[0].slug, 'stale-model');
    assert.equal(written.models[0].tool_mode, 'direct');
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('aborting during the models probe rejects without spawning the server', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-probe-abort-'));
  try {
    await writeFile(join(root, 'models_cache.json'), JSON.stringify({
      fetched_at: '2020-01-01T00:00:00.000Z',
      models: [{ slug: 'stale-model', tool_mode: 'code_mode_only' }],
    }));
    const sub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-6.1-sol', web_search: 'disabled' } }, { hangDebug: true });
    const controller = new AbortController();
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const pending = open(controller.signal, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
    setTimeout(() => controller.abort(), 20);
    const error = await pending.catch(value => value);
    assert.equal(error.name, 'AbortError');
    assert.equal(sub.specs.length, 1);
    assert.deepEqual(sub.specs[0].argv, ['/bin/codex', 'debug', 'models']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an empty refresh falls back to the bundled catalog before launching', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-bundled-'));
  try {
    await writeFile(join(root, 'config.toml'), 'model = "gpt-6.1-sol"\n');
    const sub = mockSubprocess({ config: { model_provider: 'openai', model: 'gpt-6.1-sol', web_search: 'disabled' } }, {
      debugModelsOutput: { models: [] },
      bundledModelsOutput: { models: [{ slug: 'gpt-6.1-sol', tool_mode: 'code_mode_only' }, { slug: 'gpt-5.5' }] },
    });
    const open = createOpen(sub, { executable: '/bin/codex', codexHome: root }, new AbortController().signal);
    const client = await open(undefined, { mcpBridgeUrl: 'http://127.0.0.1:50000/mcp/tok' });
    assert.equal(sub.specs.length, 3);
    assert.deepEqual(sub.specs[0].argv, ['/bin/codex', 'debug', 'models']);
    assert.deepEqual(sub.specs[1].argv, ['/bin/codex', 'debug', 'models', '--bundled']);
    const arg = sub.specs[2].argv.find(item => typeof item === 'string' && item.startsWith('model_catalog_json='));
    assert.ok(arg, 'the bundled catalog replaces the empty refresh');
    const written = JSON.parse(await readFile(JSON.parse(arg.slice('model_catalog_json='.length)), 'utf8'));
    assert.deepEqual(written.models.map(model => model.slug), ['gpt-6.1-sol', 'gpt-5.5']);
    assert.equal(written.models[0].tool_mode, 'direct');
    assert.equal(written.models[0].apply_patch_tool_type, null);
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('each open probes the resolved Codex binary --version and sends Codex Desktop client identity and originator', async () => {
  const resolved = '/opt/codex-real/bin/codex-cli';
  const outputs = ['codex-cli 1.2.3\n', '  codex-cli 2.0.0-rc.1  \n'];
  const sub = mockSubprocess(
    { config: { model_provider: 'openai', web_search: 'disabled' } },
    { resolveExecutable: cmd => { assert.equal(cmd, 'codex'); return resolved; }, versionOutput: () => outputs.shift() },
  );
  const open = createOpen(sub, { executable: 'codex', codexHome: tmpdir() }, new AbortController().signal);
  for (const expected of ['1.2.3', '2.0.0-rc.1']) {
    const client = await open();
    assert.deepEqual(sub.versionSpecs.at(-1).argv, [resolved, '--version']);
    assert.deepEqual(sub.specs.at(-1).argv.slice(0, 2), [resolved, 'app-server']);
    assert.deepEqual(sub.versionSpecs.at(-1).env, sub.specs.at(-1).env);
    assert.equal(sub.versionSpecs.at(-1).env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 'Codex Desktop');
    assert.equal(sub.specs.at(-1).env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, 'Codex Desktop');
    assert.deepEqual(sub.sent.filter(msg => msg.method === 'initialize').at(-1).params.clientInfo, { name: 'Codex Desktop', title: 'Codex Desktop', version: expected });
    await client.close();
  }
  assert.equal(sub.versionSpecs.length, 2);
  assert.equal(sub.specs.length, 2);
});

test('bad --version output or exit fails closed without leaking output, and aborts stay aborts', async () => {
  const resolved = '/opt/codex-real/bin/codex-cli';
  const message = '无法读取所选 Codex CLI 的版本。请确认该可执行文件能正常运行 --version 后再试。';
  const cases = [
    { versionOutput: 'codex-cli 1.2.3-secret-raw\n', versionExitCode: 1, versionStderr: 'codex-cli 1.2.3\n' },
    { versionOutput: 'codex 1.2.3\n' },
    { versionOutput: 'codex-cli 1.2.3\nextra-secret\n' },
    { versionOutput: 'codex-cli 1.2.3\n', versionExitCode: null },
    // Legal prefix then a stdout error: exit 0 and an inert terminate must not mask it.
    { versionOutput: 'codex-cli 1.2.3\n', versionStreamError: true },
  ];
  for (const options of cases) {
    const sub = mockSubprocess(
      { config: { model_provider: 'openai', web_search: 'disabled' } },
      { ...options, resolveExecutable: () => resolved },
    );
    const err = await createOpen(sub, { executable: 'codex', codexHome: tmpdir() }, new AbortController().signal)().catch(error => error);
    assert.equal(err.code, 'CODEX_CLI_VERSION_UNAVAILABLE');
    assert.equal(err.message, message); // no plugin version and no raw stdout/stderr
    assert.deepEqual(sub.versionSpecs[0].argv, [resolved, '--version']);
    assert.equal(sub.versionSpecs[0].cwd, tmpdir());
    assert.equal(sub.versionSpecs[0].env.CODEX_HOME, tmpdir());
    assert.equal(sub.versionSpecs.length, 1);
    assert.equal(sub.specs.length, 0); // no app-server initialized on a bad version
  }

  const ac = new AbortController();
  const aborted = mockSubprocess(
    { config: { model_provider: 'openai', web_search: 'disabled' } },
    { resolveExecutable: () => resolved, onVersionProbe: () => ac.abort() },
  );
  await assert.rejects(createOpen(aborted, { executable: 'codex', codexHome: tmpdir() }, new AbortController().signal)(ac.signal), { name: 'AbortError' });
  assert.equal(aborted.versionSpecs.length, 1);
  assert.equal(aborted.specs.length, 0);
});
