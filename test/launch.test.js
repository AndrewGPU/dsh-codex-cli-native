import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createOpen, nativeEnvironment } from '../src/launch.js';

const APP_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

function mockSubprocess(configResult, options = {}) {
  const specs = [];
  return {
    specs,
    async resolveExecutable(cmd, env, signal) {
      if (options.resolveExecutable) return options.resolveExecutable(cmd, env, signal);
      return cmd;
    },
    spawn(spec) {
      specs.push(spec);
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      let buf = '';
      stdin.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, idx)); buf = buf.slice(idx + 1);
          if (msg.method === 'initialize') {
            if (!options.hangInit) stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          }
          if (msg.method === 'config/read') {
            if (!options.hangConfig) stdout.write(JSON.stringify({ id: msg.id, result: configResult }) + '\n');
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
    HOME: '/user', PATH: '/bin',
  });
  assert.equal(overrides.CODEX_HOME, '/selected');
  for (const key of [
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_HOME_FALLBACK', 'LD_PRELOAD',
    'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'ELECTRON_RUN_AS_NODE', 'HTTP_PROXY', 'NODE_USE_ENV_PROXY',
  ]) {
    assert.ok(Object.hasOwn(overrides, key));
    assert.equal(overrides[key], undefined);
  }
  assert.ok(!Object.hasOwn(overrides, 'HOME'));
  assert.ok(!Object.hasOwn(overrides, 'PATH'));
  assert.throws(() => createOpen({}, { codexHome: '~/.codex' }, new AbortController().signal), /绝对路径/);
});

test('createOpen rejects missing/non-directory home, invalid config, cleans up cwd, and propagates aborts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-cfg-'));
  try {
    const missing = createOpen(mockSubprocess({}), { executable: '/bin/codex', codexHome: join(root, 'missing') }, new AbortController().signal);
    await assert.rejects(missing(), /目录不存在/);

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
      await assert.rejects(open(), pattern);
      await assert.rejects(stat(sub.specs[0].cwd));
    }

    // Accepts custom third-party providers (e.g. sub2api), custom endpoints, and existing MCP config without forcing openai.
    const validSub = mockSubprocess({
      config: {
        model_provider: 'sub2api', model: 'gpt-5.4', web_search: 'disabled',
        mcp_servers: { demo: { enabled: true } },
        openai_base_url: 'https://sub2api.example/v1',
      },
    });
    let dynHome = root;
    const volatileConfig = {
      executable: { get: () => ' /bin/codex ' },
      codexHome: { get: () => dynHome },
    };
    const openVolatile = createOpen(validSub, volatileConfig, new AbortController().signal);
    const client = await openVolatile();
    const spec = validSub.specs[0];
    assert.deepEqual(spec.argv.slice(0, 4), ['/bin/codex', 'app-server', '--listen', 'stdio://']);
    assert.ok(!spec.argv.includes('--disable'));
    assert.ok(!spec.argv.includes('model_provider="openai"'));
    assert.ok(spec.argv.includes('features.apps=false'));
    assert.equal(spec.env.NODE_USE_ENV_PROXY, undefined);
    assert.deepEqual(client.config, { modelProvider: 'sub2api', model: 'gpt-5.4' });
    assert.ok((await stat(spec.cwd)).isDirectory());
    await client.close();
    await assert.rejects(stat(spec.cwd));

    // Volatile setting change takes effect dynamically and changes cacheKey.
    const key1 = openVolatile.cacheKey();
    dynHome = join(root, 'other');
    assert.notEqual(openVolatile.cacheKey(), key1);
    await assert.rejects(openVolatile(), /目录不存在/);

    const ac = new AbortController();
    const abortSub = mockSubprocess({}, { hangConfig: true });
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(createOpen(abortSub, { executable: '/bin/codex', codexHome: root }, ac.signal)(), { name: 'AbortError' });
    await assert.rejects(stat(abortSub.specs[0].cwd));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveCodex supports explicit executable, macOS fallback, and stops on abort', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-res-'));
  try {
    const seenExplicit = [];
    const subExplicit = mockSubprocess(
      { config: { model_provider: 'openai', web_search: 'disabled' } },
      { resolveExecutable: cmd => { seenExplicit.push(cmd); return cmd; } },
    );
    const client1 = await createOpen(subExplicit, { executable: '/custom/codex', codexHome: root }, new AbortController().signal)();
    await client1.close();
    assert.deepEqual(seenExplicit, ['/custom/codex']);

    if (process.platform === 'darwin') {
      const seenFallback = [];
      const subFallback = mockSubprocess(
        { config: { model_provider: 'openai', web_search: 'disabled' } },
        {
          resolveExecutable: cmd => {
            seenFallback.push(cmd);
            if (cmd === APP_CODEX) throw new Error('missing');
            return '/usr/local/bin/codex';
          },
        },
      );
      const client2 = await createOpen(subFallback, { codexHome: root }, new AbortController().signal)();
      await client2.close();
      assert.deepEqual(seenFallback, [APP_CODEX, 'codex']);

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
      cwdTracker.push(cwd);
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
  const client = await open(AbortSignal.timeout(15000));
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
