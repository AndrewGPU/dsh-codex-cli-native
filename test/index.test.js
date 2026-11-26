import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const APP_NM = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/';
if (typeof registerHooks === 'function' && existsSync(APP_NM)) {
  const base = pathToFileURL(`${APP_NM}_`).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.startsWith('@deepseek-ai/')) return nextResolve(specifier, { ...context, parentURL: base });
        throw err;
      }
    },
  });
}

const [{ LlmAdapter }, { Config, apply, inject, name }] = await Promise.all([
  import('@deepseek-ai/dsh-llm'),
  import('../index.js'),
]);

function mockSubprocess(handler) {
  let spawns = 0;
  let terminates = 0;
  return {
    get spawns() { return spawns; },
    get terminates() { return terminates; },
    async resolveExecutable(cmd) { return cmd; },
    spawn(spec) {
      spawns++;
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      let buf = '';
      stdin.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          if (msg.method === 'initialize') stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          else if (msg.method === 'config/read') stdout.write(JSON.stringify({ id: msg.id, result: { config: { model_provider: 'openai', web_search: 'disabled' } } }) + '\n');
          else handler?.(msg, stdout, spec);
        }
      });
      return {
        stdin, stdout, stderr, done,
        terminate() { terminates++; finish({ exitCode: 0, signal: null }); },
      };
    },
  };
}

function mockCtx(subprocess, { failCommandRegister = false } = {}) {
  const effects = [];
  const adapters = [];
  const commands = [];
  const emitted = [];
  let adapterDisposed = 0;
  let commandDisposed = 0;
  const ctx = {
    subprocess,
    emit(event, ...args) { emitted.push([event, ...args]); },
    effect(fn, label) {
      const cleanup = fn();
      effects.push({ label, cleanup });
      return cleanup;
    },
    llm: {
      registerAdapter(providers, adapter) {
        adapters.push({ providers, adapter });
        return () => { adapterDisposed++; };
      },
    },
    commands: {
      register(cmd) {
        if (failCommandRegister) throw new Error('register failed');
        commands.push(cmd);
        return () => { commandDisposed++; };
      },
    },
  };
  return {
    ctx,
    effects,
    adapters,
    commands,
    emitted,
    dispose() { while (effects.length) effects.pop().cleanup(); },
    get adapterDisposed() { return adapterDisposed; },
    get commandDisposed() { return commandDisposed; },
  };
}

test('plugin exports metadata and validates volatile Config schema', () => {
  assert.equal(name, 'codex-cli-native');
  assert.deepEqual(inject, ['llm', 'subprocess', 'commands']);
  const def = Config({});
  assert.equal(def.executable.get(), '');
  assert.equal(def.codexHome.get(), '');
  const filled = Config({ executable: '/bin/codex', codexHome: '/tmp/codex' });
  assert.equal(filled.executable.get(), '/bin/codex');
  assert.equal(filled.codexHome.get(), '/tmp/codex');
  const cleared = Config({ executable: '', codexHome: '' });
  assert.equal(cleared.executable.get(), '');
  assert.equal(cleared.codexHome.get(), '');
  assert.throws(() => Config({ executable: 123 }));
});

test('apply registers adapter and status command, cleans up on dispose and command failure', async () => {
  const env = mockCtx(mockSubprocess());
  apply(env.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' });
  assert.equal(env.effects.length, 1);
  assert.equal(env.effects[0].label, 'native Codex CLI route');
  assert.equal(env.adapters.length, 1);
  assert.deepEqual(env.adapters[0].providers, ['codex-cli-native']);
  assert.ok(env.adapters[0].adapter instanceof LlmAdapter);
  assert.equal(env.commands.length, 1);
  assert.equal(env.commands[0].name, 'codex-cli-status');
  assert.equal(env.commands[0].recordInput, false);

  env.dispose();
  assert.equal(env.commandDisposed, 1);
  assert.equal(env.adapterDisposed, 1);
  await assert.rejects(env.commands[0].handler({ signal: new AbortController().signal }), { name: 'AbortError' });

  const failing = mockCtx(mockSubprocess(), { failCommandRegister: true });
  assert.throws(() => apply(failing.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' }), /register failed/);
  assert.equal(failing.adapterDisposed, 1);
  assert.equal(failing.commandDisposed, 0);
});

test('/codex-cli-status reports chatgpt quota, missing quota fallback, apiKey, unauthenticated, and abort', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-idx-'));
  try {
    // 1. ChatGPT with primary + secondary quota windows
    const subOk = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt', planType: 'plus' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') {
        stdout.write(JSON.stringify({
          id: msg.id,
          result: {
            rateLimits: {
              primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 },
              secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1700500000 },
            },
          },
        }) + '\n');
      }
    });
    const envOk = mockCtx(subOk);
    apply(envOk.ctx, { executable: '/bin/codex', codexHome: home });
    const resOk = await envOk.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(resOk.kind, 'success');
    assert.match(resOk.text, /已使用 ChatGPT 订阅登录（plus）/);
    assert.match(resOk.text, /主要额度（300 分钟）：已用 25%；重置：2023-11-14T/);
    assert.match(resOk.text, /次要额度（10080 分钟）：已用 10%；重置：2023-11-20T/);
    assert.equal(subOk.terminates, 1);
    assert.deepEqual(envOk.emitted, [['llm/models-updated', 'codex-cli-native']]);
    envOk.dispose();

    // 2. ChatGPT when rateLimits has no valid windows or fails gracefully
    const subEmptyQuota = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') stdout.write(JSON.stringify({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 150 } } } }) + '\n');
    });
    const envEmptyQuota = mockCtx(subEmptyQuota);
    apply(envEmptyQuota.ctx, { executable: '/bin/codex', codexHome: home });
    const resEmptyQuota = await envEmptyQuota.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(resEmptyQuota.kind, 'success');
    assert.match(resEmptyQuota.text, /Codex 没有返回可显示的额度窗口。/);
    envEmptyQuota.dispose();

    const subNoQuota = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'unavailable' } }) + '\n');
    });
    const envNoQuota = mockCtx(subNoQuota);
    apply(envNoQuota.ctx, { executable: '/bin/codex', codexHome: home });
    const resNoQuota = await envNoQuota.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(resNoQuota.kind, 'success');
    assert.match(resNoQuota.text, /已使用 ChatGPT 订阅登录/);
    assert.match(resNoQuota.text, /Codex 暂未返回额度。/);
    envNoQuota.dispose();

    // 3. API key, custom third-party provider (sub2api), and unauthenticated default openai
    for (const [account, expected] of [
      [{ type: 'apiKey' }, /已使用 Codex API Key 配置/],
      [null, /尚未检测到可用登录或第三方配置/],
    ]) {
      const env = mockCtx(mockSubprocess((msg, stdout) => {
        if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account } }) + '\n');
      }));
      apply(env.ctx, { executable: '/bin/codex', codexHome: home });
      const res = await env.commands[0].handler({ signal: new AbortController().signal });
      assert.equal(res.kind, 'success');
      assert.match(res.text, expected);
      env.dispose();
    }

    const subCustom = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } }) + '\n');
    });
    const origSpawn = subCustom.spawn;
    subCustom.spawn = spec => {
      const h = origSpawn(spec);
      h.stdin.removeAllListeners('data');
      let buf = '';
      h.stdin.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, idx)); buf = buf.slice(idx + 1);
          if (msg.method === 'initialize') h.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          else if (msg.method === 'config/read') h.stdout.write(JSON.stringify({ id: msg.id, result: { config: { model_provider: 'sub2api', model: 'gpt-5.4', web_search: 'disabled' } } }) + '\n');
          else if (msg.method === 'account/read') h.stdout.write(JSON.stringify({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } }) + '\n');
        }
      });
      return h;
    };
    const envCustom = mockCtx(subCustom);
    apply(envCustom.ctx, { executable: '/bin/codex', codexHome: home });
    const resCustom = await envCustom.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(resCustom.kind, 'success');
    assert.match(resCustom.text, /已使用 Codex 自定义 Provider：sub2api/);
    assert.match(resCustom.text, /默认模型：gpt-5\.4/);
    envCustom.dispose();

    // 4. Aborted signal propagates instead of returning quota fallback
    const ac = new AbortController();
    const envAbort = mockCtx(mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') ac.abort(new Error('user cancelled'));
    }));
    apply(envAbort.ctx, { executable: '/bin/codex', codexHome: home });
    await assert.rejects(envAbort.commands[0].handler({ signal: ac.signal }), /user cancelled/);
    envAbort.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
