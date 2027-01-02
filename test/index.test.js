import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

function modelProviderFromArgv(argv) {
  const raw = argv.find(arg => typeof arg === 'string' && arg.startsWith('model_provider='))?.slice('model_provider='.length);
  return raw ? raw.replace(/^["']|["']$/g, '') : 'openai';
}

function mockSubprocess(handler) {
  let spawns = 0;
  let terminates = 0;
  const specs = [];
  return {
    specs,
    get spawns() { return spawns; },
    get terminates() { return terminates; },
    async resolveExecutable(cmd) { return cmd; },
    spawn(spec) {
      const isVersion = spec.argv[1] === '--version';
      // Version probes are one-shot commands, not app-server or catalog launches.
      if (!isVersion) {
        spawns++;
        specs.push(spec);
      }
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      const handle = {
        stdin, stdout, stderr, done,
        terminate() { terminates++; finish({ exitCode: 0, signal: null }); },
      };
      if (isVersion) {
        queueMicrotask(() => {
          stdout.end('codex-cli 1.2.3\n', () => stderr.end(() => finish({ exitCode: 0, signal: null })));
        });
        return handle;
      }
      if (spec.argv[1] === 'debug' && spec.argv[2] === 'models') {
        // The pre-launch catalog probe is a one-shot CLI command, not app-server JSON-RPC.
        // Complete it asynchronously so createOpen can attach its output listeners first.
        queueMicrotask(() => {
          stdout.end(JSON.stringify({ models: [{
            slug: 'gpt-5-codex', tool_mode: 'code_mode_only',
            apply_patch_tool_type: 'freeform', multi_agent_version: 'v1',
          }] }));
          stderr.end();
          finish({ exitCode: 0, signal: null });
        });
        return handle;
      }
      let buf = '';
      const modelProvider = modelProviderFromArgv(spec.argv);
      stdin.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          if (msg.method === 'initialize') stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          else if (msg.method === 'config/read') stdout.write(JSON.stringify({ id: msg.id, result: { config: { model_provider: modelProvider, web_search: 'disabled' } } }) + '\n');
          else handler?.(msg, stdout, spec);
        }
      });
      return handle;
    },
  };
}

function mockCtx(subprocess, { failCommandRegister = false, attachments, tools, agents, subagents } = {}) {
  const effects = [];
  const adapters = [];
  const commands = [];
  const emitted = [];
  const listeners = new Map();
  let adapterDisposed = 0;
  let commandDisposed = 0;
  const ctx = {
    subprocess,
    get(service) {
      if (service === 'tools') return tools;
      if (service === 'agents') return agents;
      if (service === 'subagents') return subagents;
      return service === 'attachments' ? attachments : undefined;
    },
    emit(event, ...args) { emitted.push([event, ...args]); },
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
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
    listeners,
    dispose() { while (effects.length) effects.pop().cleanup(); },
    get adapterDisposed() { return adapterDisposed; },
    get commandDisposed() { return commandDisposed; },
  };
}

// Hosts without a commands service (cua-mcp / minimal profiles) and hosts that expose
// `ctx.inject` must both keep the adapter route usable. This mock can attach the commands
// service synchronously, later, or never so the optional registration path is exercised.
function mockInjectCtx(subprocess, { attachCommands = 'sync', failCommandRegister = false } = {}) {
  const effects = [];
  const adapters = [];
  const commands = [];
  const injected = [];
  const listeners = new Map();
  const emitted = [];
  const subscriberQueue = [];
  let adapterDisposed = 0;
  let commandDisposed = 0;
  let commandsService;
  let commandRegistrationError;

  const registerCommands = () => {
    commandsService = {
      register(cmd) {
        if (failCommandRegister) throw new Error('injected register failed');
        commands.push(cmd);
        return () => { commandDisposed++; };
      },
    };
  };

  const ctx = {
    subprocess,
    get() { return undefined; },
    emit(event, ...args) { emitted.push([event, ...args]); },
    on(event, fn) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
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
    inject(deps, callback) {
      const state = { disposed: false, scope: null, cleanups: [] };
      const provide = () => {
        if (state.disposed || state.scope) return;
        const scope = {
          commands: commandsService,
          effect(fn, label) {
            const cleanup = fn();
            state.cleanups.push({ label, cleanup });
            return cleanup;
          },
        };
        state.scope = scope;
        try { callback(scope); } catch (error) { commandRegistrationError = error; }
      };
      injected.push(state);
      if (attachCommands === 'sync') {
        registerCommands();
        provide();
      } else if (attachCommands === 'later') {
        subscriberQueue.push(provide);
      }
      return {
        dispose() {
          state.disposed = true;
          while (state.cleanups.length) {
            const { cleanup } = state.cleanups.pop();
            try { cleanup(); } catch { /* ignore */ }
          }
        },
      };
    },
  };

  return {
    ctx,
    effects,
    adapters,
    commands,
    injected,
    get adapterDisposed() { return adapterDisposed; },
    get commandDisposed() { return commandDisposed; },
    get commandRegistrationError() { return commandRegistrationError; },
    provideCommands() {
      registerCommands();
      for (const provide of subscriberQueue) provide();
    },
    dispose() { while (effects.length) effects.pop().cleanup(); },
  };
}

function httpPostJson(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(raw); } catch { json = undefined; }
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('plugin exports metadata and validates volatile Config schema', () => {
  assert.equal(name, 'codex-cli-native');
  assert.deepEqual(inject, ['llm', 'subprocess']);
  const def = Config({});
  assert.equal(def.executable.get(), '');
  assert.equal(def.codexHome.get(), '');
  assert.equal(def.speedMode.get(), 'fast');
  assert.equal(def.outputVerbosity.get(), 'default');
  assert.equal(def.reasoningSummary.get(), 'auto');
  assert.equal(def.imageDetail.get(), 'auto');
  assert.equal(def.transport.get(), 'auto');
  assert.equal(def.followUpMode.get(), 'queue');
  assert.equal(def.idleTimeoutSec.get(), 600);
  assert.equal(def.toolUsageWaitMs.get(), 1500);

  const filled = Config({
    executable: '/bin/codex',
    codexHome: '/tmp/codex',
    speedMode: 'fast',
    outputVerbosity: 'high',
    reasoningSummary: 'detailed',
    imageDetail: 'original',
    transport: 'websocket',
    followUpMode: 'steer',
    idleTimeoutSec: 120,
    toolUsageWaitMs: 900,
  });
  assert.equal(filled.executable.get(), '/bin/codex');
  assert.equal(filled.codexHome.get(), '/tmp/codex');
  assert.equal(filled.speedMode.get(), 'fast');
  assert.equal(filled.outputVerbosity.get(), 'high');
  assert.equal(filled.reasoningSummary.get(), 'detailed');
  assert.equal(filled.imageDetail.get(), 'original');
  assert.equal(filled.transport.get(), 'websocket');
  assert.equal(filled.followUpMode.get(), 'steer');
  assert.equal(filled.idleTimeoutSec.get(), 120);
  assert.equal(filled.toolUsageWaitMs.get(), 900);

  const cleared = Config({ executable: '', codexHome: '' });
  assert.equal(cleared.executable.get(), '');
  assert.equal(cleared.codexHome.get(), '');
  assert.throws(() => Config({ executable: 123 }));
  assert.throws(() => Config({ speedMode: 'turbo' }));
  assert.throws(() => Config({ outputVerbosity: 'verbose' }));
  assert.throws(() => Config({ reasoningSummary: 'full' }));
  assert.throws(() => Config({ imageDetail: 'ultra' }));
  for (const transport of ['auto', 'sse', 'websocket']) assert.equal(Config({ transport }).transport.get(), transport);
  for (const followUpMode of ['queue', 'steer']) assert.equal(Config({ followUpMode }).followUpMode.get(), followUpMode);
  assert.throws(() => Config({ transport: 'ws' }));
  assert.throws(() => Config({ transport: 'http' }));
  assert.throws(() => Config({ followUpMode: 'interrupt' }));
  assert.throws(() => Config({ idleTimeoutSec: 10 }));
  assert.throws(() => Config({ idleTimeoutSec: 4000 }));
  assert.throws(() => Config({ idleTimeoutSec: 60.5 }));
  assert.throws(() => Config({ toolUsageWaitMs: 200 }));
  assert.throws(() => Config({ toolUsageWaitMs: 1600 }));
  assert.throws(() => Config({ toolUsageWaitMs: 900.5 }));
});

test('apply registers adapter with getAttachments, calls adapter.dispose() on cleanup, and handles command failure', async () => {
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

  let disposed = 0;
  const origDispose = env.adapters[0].adapter.dispose.bind(env.adapters[0].adapter);
  env.adapters[0].adapter.dispose = () => { disposed++; return origDispose(); };

  env.dispose();
  assert.equal(disposed, 1);
  assert.equal(env.commandDisposed, 1);
  assert.equal(env.adapterDisposed, 1);
  await assert.rejects(env.commands[0].handler({ signal: new AbortController().signal }), { name: 'AbortError' });

  const failing = mockCtx(mockSubprocess(), { failCommandRegister: true });
  assert.throws(() => apply(failing.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' }), /register failed/);
  assert.equal(failing.adapterDisposed, 1);
  assert.equal(failing.commandDisposed, 0);
});

test('apply keeps the adapter route usable when no commands service or ctx.inject exists', async () => {
  const env = mockCtx(mockSubprocess());
  delete env.ctx.commands;
  apply(env.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' });
  assert.equal(env.effects.length, 1);
  assert.equal(env.adapters.length, 1);
  assert.deepEqual(env.adapters[0].providers, ['codex-cli-native']);
  assert.equal(env.commands.length, 0);
  env.dispose();
  assert.equal(env.adapterDisposed, 1);
});

test('apply registers and disposes the status command through ctx.inject when commands is present synchronously', async () => {
  const env = mockInjectCtx(mockSubprocess(), { attachCommands: 'sync' });
  apply(env.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' });
  assert.equal(env.effects.length, 1);
  assert.equal(env.adapters.length, 1);
  assert.equal(env.commands.length, 1);
  assert.equal(env.commands[0].name, 'codex-cli-status');
  assert.equal(env.commands[0].recordInput, false);
  env.dispose();
  assert.equal(env.commandDisposed, 1);
  assert.equal(env.adapterDisposed, 1);
});

test('apply registers the status command through ctx.inject when commands becomes available later and disposes it on unload', async () => {
  const env = mockInjectCtx(mockSubprocess(), { attachCommands: 'later' });
  apply(env.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' });
  assert.equal(env.adapters.length, 1);
  assert.equal(env.commands.length, 0);
  env.provideCommands();
  assert.equal(env.commands.length, 1);
  assert.equal(env.commands[0].name, 'codex-cli-status');
  env.dispose();
  assert.equal(env.commandDisposed, 1);
  assert.equal(env.adapterDisposed, 1);
});

test('apply keeps main resources healthy when ctx.inject never supplies commands', async () => {
  const env = mockInjectCtx(mockSubprocess(), { attachCommands: 'never' });
  apply(env.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' });
  assert.equal(env.effects.length, 1);
  assert.equal(env.adapters.length, 1);
  assert.equal(env.commands.length, 0);
  env.dispose();
  assert.equal(env.adapterDisposed, 1);
});

test('apply wires ctx.get("attachments") to adapter stream without adding attachments to inject', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-att-'));
  try {
    let seenRequestTarget;
    let seenTurnInput;
    const sub = mockSubprocess((msg, stdout, spec) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
      if (msg.method === 'model/list') {
        stdout.write(JSON.stringify({
          id: msg.id,
          result: { data: [{ model: 'gpt-5-codex', inputModalities: ['text', 'image'] }], nextCursor: null },
        }) + '\n');
      }
      if (msg.method === 'thread/start') {
        stdout.write(JSON.stringify({
          id: msg.id,
          result: { thread: { id: 'thr_att', ephemeral: true }, model: msg.params.model, modelProvider: modelProviderFromArgv(spec.argv), approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } },
        }) + '\n');
      }
      if (msg.method === 'turn/start') {
        seenTurnInput = msg.params.input;
        stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_att', status: 'inProgress', items: [] } } }) + '\n');
        queueMicrotask(() => {
          stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_att', turnId: 'turn_att', itemId: 'm1', delta: 'ok' } }) + '\n');
          stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_att', turn: { id: 'turn_att', status: 'completed', items: [] } } }) + '\n');
        });
      }
    });
    const env = mockCtx(sub, {
      attachments: {
        async readImageRequest(ref, target) {
          seenRequestTarget = { ref, target };
          return { mediaType: 'image/png', data: new Uint8Array([4, 5, 6]) };
        },
      },
    });
    apply(env.ctx, { executable: '/bin/codex', codexHome: home, imageDetail: 'low' });
    const chunks = [];
    for await (const c of env.adapters[0].adapter.stream({
      provider: 'codex-cli-native',
      model: 'gpt-5-codex',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'att_1', name: 'pic.png' } }] }],
    })) chunks.push(c);
    assert.equal(chunks.at(-1).type, 'finish');
    assert.equal(seenRequestTarget.ref.attachmentId, 'att_1');
    assert.equal(seenTurnInput[1].type, 'image');
    assert.equal(seenTurnInput[1].url, `data:image/png;base64,${Buffer.from([4, 5, 6]).toString('base64')}`);
    env.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('apply integrates Track A experimentalApi persistent tool-call loop and closes on env.dispose()', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-tool-'));
  try {
    let seenExperimental = false;
    let seenDynamicTools;
    let seenToolReply;
    const sub = mockSubprocess((msg, stdout, spec) => {
      if (msg.method === 'initialize') return;
      if (msg.method === 'config/read') return;
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
      else if (msg.method === 'model/list') {
        stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: 'gpt-5-codex', inputModalities: ['text', 'image'] }], nextCursor: null } }) + '\n');
      } else if (msg.method === 'thread/start') {
        seenDynamicTools = msg.params.dynamicTools;
        stdout.write(JSON.stringify({
          id: msg.id,
          result: { thread: { id: 'thr_t', ephemeral: msg.params.ephemeral !== false }, model: msg.params.model, modelProvider: modelProviderFromArgv(spec.argv), approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } },
        }) + '\n');
      } else if (msg.method === 'thread/delete') {
        stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
      } else if (msg.method === 'turn/start') {
        seenExperimental = spec.argv.includes('-c');
        stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_t', status: 'inProgress', items: [] } } }) + '\n');
        queueMicrotask(() => {
          stdout.write(JSON.stringify({ id: 'srv_1', method: 'item/tool/call', params: { threadId: 'thr_t', turnId: 'turn_t', callId: 'call_t1', tool: 'ping', arguments: { q: 'hi' } } }) + '\n');
        });
      } else if (msg.id === 'srv_1') {
        seenToolReply = msg.result;
        stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_t', turnId: 'turn_t', itemId: 'm_t', delta: 'pong' } }) + '\n');
        stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_t', turn: { id: 'turn_t', status: 'completed', items: [] } } }) + '\n');
      }
    });
    const env = mockCtx(sub);
    apply(env.ctx, { executable: '/bin/codex', codexHome: home });
    const tools = [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];
    const step1 = [];
    const step1Ac = new AbortController();
    for await (const c of env.adapters[0].adapter.stream({
      provider: 'codex-cli-native',
      model: 'gpt-5-codex',
      sessionId: 'sess_e2e',
      tools,
      signal: step1Ac.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping please' }] }],
    })) step1.push(c);
    assert.equal(step1.at(-1).reason.kind, 'tool-calls');
    assert.equal(seenExperimental, true);
    assert.equal(seenDynamicTools.length, 1);
    assert.equal(sub.terminates, 0);

    // Aborting step 1's request signal after parking must NOT kill the persistent transport!
    step1Ac.abort();
    const step2 = [];
    for await (const c of env.adapters[0].adapter.stream({
      provider: 'codex-cli-native',
      model: 'gpt-5-codex',
      sessionId: 'sess_e2e',
      tools,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'ping please' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_t1', name: 'ping', arguments: '{"q":"hi"}' }] },
        { role: 'tool', toolCallId: 'call_t1', isError: false, content: [{ type: 'text', text: 'ok' }] },
      ],
    })) step2.push(c);
    assert.equal(sub.spawns, 1);
    assert.deepEqual(seenToolReply, { contentItems: [{ type: 'inputText', text: 'ok' }], success: true });
    assert.equal(step2.find(c => c.type === 'text-delta').text, 'pong');
    assert.equal(step2.at(-1).reason.kind, 'stop');
    const teardown = env.adapters[0].adapter.dispose();
    env.dispose();
    await teardown;
    assert.equal(sub.terminates, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('apply reports the current agent accumulated native usage and speed without double counting', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-meter-'));
  try {
    const agent = { id: 'agent_meter', session: { id: 'sess_meter' } };
    const other = { id: 'agent_meter_other', session: { id: 'sess_meter_other' } };
    const updates = [
      { last: { inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 0, totalTokens: 140 }, total: { inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 0, totalTokens: 140 } },
      { last: { inputTokens: 60, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0, totalTokens: 80 }, total: { inputTokens: 160, cachedInputTokens: 30, cacheWriteInputTokens: 0, outputTokens: 60, reasoningOutputTokens: 0, totalTokens: 220 } },
    ];
    const sub = mockSubprocess((msg, stdout, spec) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
      else if (msg.method === 'model/list') stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: 'gpt-5-codex', inputModalities: ['text'] }], nextCursor: null } }) + '\n');
      else if (msg.method === 'thread/start') stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_meter', ephemeral: true }, model: msg.params.model, modelProvider: modelProviderFromArgv(spec.argv), approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } } }) + '\n');
      else if (msg.method === 'turn/start') {
        stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_meter', status: 'inProgress', items: [] } } }) + '\n');
        queueMicrotask(() => {
          for (const tokenUsage of updates) stdout.write(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr_meter', turnId: 'turn_meter', tokenUsage } }) + '\n');
          stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_meter', turnId: 'turn_meter', itemId: 'msg_meter', delta: 'done' } }) + '\n');
          stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_meter', turn: { id: 'turn_meter', status: 'completed', items: [] } } }) + '\n');
        });
      }
    });
    const env = mockCtx(sub, { agents: { get: sid => (sid === agent.session.id ? agent : undefined) } });
    apply(env.ctx, { executable: '/bin/codex', codexHome: home });
    env.adapters[0].adapter.refreshCatalog = async () => {};
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'measure me' }] }];
    const runStep = async (turn, signal) => {
      const admitted = await env.listeners.get('agent/pre-step')({ agent, modelSelection: { provider: 'codex-cli-native' }, turn, signal }, () => ({ kind: 'enter', messages }));
      assert.deepEqual(admitted, { kind: 'enter', messages });
      const chunks = [];
      for await (const chunk of env.adapters[0].adapter.stream({ provider: 'codex-cli-native', model: 'gpt-5-codex', sessionId: agent.session.id, signal, messages })) chunks.push(chunk);
      assert.deepEqual(chunks.filter(chunk => chunk.type === 'usage').map(chunk => [chunk.usage.totalTokens, chunk.usage.outputTokens]), [[140, 40], [220, 60]]);
    };
    const assertMeter = async (signal, total, output, cacheRead, step) => {
      const res = await env.commands[0].handler({ agent, signal });
      assert.equal(res.kind, 'success');
      const meter = new RegExp(`最近原生轮次实测：合计 ${total} token · 输出 ${output} token · 均速 (\\d+\\.\\d) tok\\/s（输出 token ÷ 首步至最近回执耗时，含工具等待，非纯生成速率） · 最近真实回执：\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z`).exec(res.text);
      assert.ok(meter && Number(meter[1]) > 0, res.text);
      assert.doesNotMatch(res.text, /可选实时视图私有接收端|token-monitor-codex-live/);
      // These samples are 30/160 and 60/320; both display as 18.8%.
      assert.ok(res.text.includes(`输入缓存读取 ${cacheRead} token（命中 18.8%）`), res.text);
      assert.ok(res.text.includes('最近单次请求输入（含缓存）60 token'), res.text);
      assert.doesNotMatch(res.text, /最近单次请求输入（含缓存）160 token/);
      assert.doesNotMatch(res.text, /本会话全部模型（已结算）|最近请求窗口：/);
      assert.equal(/最近记账步骤：([^·\n]+)/.exec(res.text)?.[1]?.trim(), step, res.text);
    };
    const firstSignal = new AbortController().signal;
    await runStep(1, firstSignal);
    await assertMeter(firstSignal, 220, 60, 30, '新线程');
    // A second step in the same turn re-reports 140→220 on a fresh thread: add it to the 220 already measured.
    const secondSignal = new AbortController().signal;
    await runStep(1, secondSignal);
    await assertMeter(secondSignal, 440, 120, 60, '新线程');
    const nextTurnSignal = new AbortController().signal;
    await runStep(2, nextTurnSignal);
    await assertMeter(nextTurnSignal, 220, 60, 30, '新线程');
    const otherRes = await env.commands[0].handler({ agent: other, signal: nextTurnSignal });
    assert.equal(otherRes.kind, 'success');
    assert.doesNotMatch(otherRes.text, /最近原生轮次实测|最近记账步骤/);
    let projectionSnapshot;
    const projectionValues = { tokenUsage: { uncachedInputTokens: 30, cacheReadTokens: 5, cacheWriteTokens: 7, outputTokens: 11, reasoningTokens: 99 }, sessionStats: { decodeTokens: 10, decodeMs: 250 }, contextPressure: { contextWindow: 128000, pressureTokens: 42, projectedTokens: 48 } };
    const projectionMeta = { tokenUsage: { error: false }, sessionStats: { error: false }, contextPressure: { error: false } };
    projectionSnapshot = { values: projectionValues, meta: projectionMeta };
    const getService = env.ctx.get;
    let projectionKeys, projectionReads = 0;
    env.ctx.get = service => service === 'sessionProjections' ? { getProjections(session, keys) { projectionReads++; projectionKeys = keys; if (projectionSnapshot instanceof Error) throw projectionSnapshot; return projectionSnapshot; } } : getService(service);
    const projectStatus = async () => {
      const res = await env.commands[0].handler({ agent, signal: nextTurnSignal });
      assert.equal(res.kind, 'success');
      return res.text;
    };
    const projected = await projectStatus();
    assert.match(projected, /最近原生轮次实测：合计 220 token/);
    assert.match(projected, /最近记账步骤：新线程/);
    assert.ok(projected.includes('本会话全部模型（已结算）用量：合计 53 token · 未缓存输入 30 · 缓存读取 5 · 缓存写入 7 · 输出 11'), projected);
    assert.match(projected, /本会话全部模型（已结算）解码均速：40\.0 tok\/s（首个增量至消息提交，可能含工具等待）/);
    assert.match(projected, /最近请求窗口：128000 token/);
    assert.match(projected, /宿主最近上报输入（含缓存）：42 token/);
    assert.match(projected, /宿主下次输入估算：48 token/);
    assert.deepEqual(projectionKeys, ['tokenUsage', 'sessionStats', 'contextPressure', 'inbox', 'admitting']);
    assert.equal(projectionReads, 1);
    assert.doesNotMatch(projected, /下一步待处理|下一轮待处理|已接收待写入/);
    agent.ctx = {};
    let preset = 'preset-live';
    const getProjectionsService = env.ctx.get;
    env.ctx.get = service => service === 'agentPresets' ? { composedPreset(ctx) {
      assert.equal(ctx, agent.ctx);
      if (preset instanceof Error) throw preset;
      return preset;
    } } : getProjectionsService(service);
    assert.match(await projectStatus(), /当前代理预设：preset-live/);
    for (preset of ['', 'bad\nline', 123, new Error('unavailable')]) {
      assert.doesNotMatch(await projectStatus(), /当前代理预设：/);
    }
    delete agent.ctx;
    env.ctx.get = getProjectionsService;
    projectionSnapshot = { values: { contextPressure: { contextWindow: 128000, pressureTokens: -1, projectedTokens: 1.5 } }, meta: projectionMeta };
    const invalidPressure = await projectStatus();
    assert.match(invalidPressure, /最近请求窗口：128000 token/);
    assert.doesNotMatch(invalidPressure, /宿主最近上报输入|宿主下次输入估算/);
    projectionSnapshot = {
      values: { ...projectionValues, inbox: { 'next-step': ['private-step'], 'next-turn': ['private-turn', 'private-turn2'] }, admitting: { admitting: ['private-admit'], settled: ['private-settled'] } },
      meta: { ...projectionMeta, inbox: { error: false }, admitting: { error: false } },
    };
    const queued = await projectStatus();
    assert.match(queued, /下一步待处理：1/);
    assert.match(queued, /下一轮待处理：2/);
    assert.match(queued, /已接收待写入：1/);
    assert.doesNotMatch(queued, /private-/);
    projectionSnapshot = { ...projectionSnapshot, meta: { ...projectionSnapshot.meta, inbox: { error: true } } };
    const partialQueue = await projectStatus();
    assert.doesNotMatch(partialQueue, /下一步待处理|下一轮待处理|private-/);
    assert.match(partialQueue, /已接收待写入：1/);
    projectionSnapshot = { ...projectionSnapshot, meta: { ...projectionSnapshot.meta, inbox: { error: false }, admitting: { error: true } } };
    const failedAdmitting = await projectStatus();
    assert.match(failedAdmitting, /下一步待处理：1/);
    assert.doesNotMatch(failedAdmitting, /已接收待写入|private-/);
    projectionSnapshot = { values: { inbox: { 'next-step': [], 'next-turn': 'private-invalid' }, admitting: { admitting: [], settled: ['private-settled'] } }, meta: { inbox: { error: false }, admitting: { error: false } } };
    assert.doesNotMatch(await projectStatus(), /下一步待处理|下一轮待处理|已接收待写入|private-/);
    projectionSnapshot = { values: { tokenUsage: { uncachedInputTokens: Number.MAX_SAFE_INTEGER, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 }, sessionStats: { decodeTokens: 10, decodeMs: 0 }, contextPressure: { contextWindow: -1 } }, meta: projectionMeta };
    assert.doesNotMatch(await projectStatus(), /本会话全部模型（已结算）|最近请求窗口：/);
    projectionSnapshot = { values: projectionValues, meta: { ...projectionMeta, tokenUsage: { error: true } } };
    const partial = await projectStatus();
    assert.doesNotMatch(partial, /本会话全部模型（已结算）用量：/);
    assert.match(partial, /本会话全部模型（已结算）解码均速：40\.0 tok\/s（首个增量至消息提交，可能含工具等待）/);
    projectionSnapshot = new Error('projection failed');
    assert.doesNotMatch(await projectStatus(), /本会话全部模型（已结算）|最近请求窗口：/);
    await env.adapters[0].adapter.dispose?.();
    env.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('apply gates MCP tools/call by the assembled toolSet and runs the initiator context end to end', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-mcp-'));
  const ac = new AbortController();
  let env;
  let making;
  try {
    const agent = { id: 'agent_mcp', session: { id: 'sess_mcp' } };
    const otherAgent = { id: 'agent_mcp_other', session: { id: 'sess_mcp_other' } };
    const allowedDecl = { name: 'allowed_tool', description: 'Allowed', parameters: { type: 'object', properties: {} } };
    const hiddenDecl = { name: 'not_in_toolset', description: 'Hidden', parameters: { type: 'object', properties: {} } };
    const executed = [];
    const initiatorCalls = [];
    const tools = {
      schemas(_agent, toolSet) {
        const declared = toolSet?.view ? toolSet.view(agent) : undefined;
        return [allowedDecl, hiddenDecl].filter(t => !declared || declared.has(t.name));
      },
      async execute(input) {
        executed.push(input.name);
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: `ran:${input.name}` }] } }] };
      },
    };
    const agents = {
      get: sid => (sid === 'sess_mcp' ? agent : sid === 'sess_mcp_other' ? otherAgent : undefined),
      withInitiator(target, fn) {
        initiatorCalls.push(target);
        return fn();
      },
    };
    let stdoutRef;
    let mcpUrl;
    const sub = mockSubprocess((msg, stdout, spec) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
      else if (msg.method === 'model/list') {
        stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: 'gpt-5-codex', inputModalities: ['text'] }], nextCursor: null } }) + '\n');
      } else if (msg.method === 'thread/start') {
        stdout.write(JSON.stringify({
          id: msg.id,
          result: { thread: { id: 'thr_mcp', ephemeral: msg.params.ephemeral !== false }, model: msg.params.model, modelProvider: modelProviderFromArgv(spec.argv), approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } },
        }) + '\n');
      } else if (msg.method === 'turn/start') {
        const prefix = 'mcp_servers.host_tools.url=';
        const arg = spec.argv.find(a => a.startsWith(prefix));
        if (arg) mcpUrl = JSON.parse(arg.slice(prefix.length));
        stdoutRef = stdout;
        stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_mcp', status: 'inProgress', items: [] } } }) + '\n');
      }
    });
    env = mockCtx(sub, { tools, agents });
    apply(env.ctx, { executable: '/bin/codex', codexHome: home, mcpBridge: true });
    const stepSignal = ac.signal;
    await env.listeners.get('agent/pre-step')({
      agent, modelSelection: { provider: 'codex-cli-native' }, turn: 1, signal: stepSignal,
    }, () => ({ kind: 'enter', messages: [{ id: 'mcp-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'use tools' }] }] }));
    await env.listeners.get('system-prompt/assemble')(
      {},
      { agent, signal: ac.signal, toolStep: { declarations: [allowedDecl] } },
      () => {},
    );
    making = (async () => {
      for await (const c of env.adapters[0].adapter.stream({
        provider: 'codex-cli-native',
        model: 'gpt-5-codex',
        sessionId: 'sess_mcp',
        tools: [allowedDecl, hiddenDecl],
        signal: ac.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'use tools' }] }],
      })) { /* drain: MCP mode hosts tool calls through the bridge */ }
    })();
    making.catch(() => {}); // Observe startup failures even if the readiness assertion fails first.

    for (let i = 0; i < 500 && !mcpUrl; i++) await new Promise(r => setTimeout(r, 10));
    assert.match(mcpUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[^/]+$/);
    assert.deepEqual(sub.specs.map(spec => spec.argv.slice(1, 3)), [
      ['debug', 'models'], ['app-server', '--listen'],
    ], 'a missing cache is probed to completion before the MCP app-server starts');
    const catalogPrefix = 'model_catalog_json=';
    const catalogArg = sub.specs[1].argv.find(arg => arg.startsWith(catalogPrefix));
    assert.ok(catalogArg, 'the MCP app-server must receive the probe-derived catalog');
    const catalogPath = JSON.parse(catalogArg.slice(catalogPrefix.length));
    assert.equal(catalogPath, join(home, 'dsh-model-catalog.json'));
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
    assert.deepEqual(catalog.models, [{
      slug: 'gpt-5-codex', tool_mode: 'direct', apply_patch_tool_type: null,
      multi_agent_version: null, multi_agent_reasoning_effort: null,
    }], 'MCP tools stay directly callable without native patch or collaboration tools');
    let listed;
    for (let i = 0; i < 500; i++) {
      try {
        listed = await httpPostJson(mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
        break;
      } catch {
        await new Promise(r => setTimeout(r, 10));
      }
    }
    assert.ok(listed, 'the MCP bridge must answer tools/list');
    assert.deepEqual(listed.json.result.tools.map(t => t.name), ['allowed_tool'], 'only the assembled toolSet tool is published');

    const hidden = await httpPostJson(mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'not_in_toolset', arguments: {} } });
    assert.equal(hidden.json.result.isError, true, 'an unpublished tool must fail closed');
    assert.match(hidden.json.result.content[0].text, /not available/);
    assert.deepEqual(executed, [], 'an unpublished tool must never reach tools.execute');

    const allowed = await httpPostJson(mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'allowed_tool', arguments: {} } });
    assert.equal(allowed.json.result.isError, undefined);
    assert.equal(allowed.json.result.content[0].text, 'ran:allowed_tool');
    assert.deepEqual(executed, ['allowed_tool']);
    assert.ok(initiatorCalls.length >= 1, 'tool execution must run inside the initiator context');
    assert.equal(initiatorCalls[0], agent);

    stdoutRef.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_mcp', turnId: 'turn_mcp', itemId: 'm_mcp', delta: 'ok' } }) + '\n');
    stdoutRef.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_mcp', turn: { id: 'turn_mcp', status: 'completed', items: [] } } }) + '\n');
    await making;
    const statusOf = async (target, signal) => {
      const beforeSpawns = sub.spawns;
      const beforeTerminates = sub.terminates;
      const result = await env.commands[0].handler({ agent: target, signal });
      assert.equal(sub.spawns, beforeSpawns + 1, 'status opens one probe process');
      assert.equal(sub.terminates, beforeTerminates + 1, 'status closes its probe process');
      return result;
    };
    const status = await statusOf(agent, stepSignal);
    assert.match(status.text, /插件全局累计受理 1 次/);
    assert.match(status.text, /最近原生轮次 MCP 已受理调用：正常返回 1、异常 0（仅本代理，不含准入拒绝，不代表交付）/);
    const otherStatus = await statusOf(otherAgent, stepSignal);
    assert.doesNotMatch(otherStatus.text, /最近原生轮次 MCP 已受理调用/);
    const nextSignal = new AbortController().signal;
    await env.listeners.get('agent/pre-step')({
      agent, modelSelection: { provider: 'codex-cli-native' }, turn: 2, signal: nextSignal,
    }, () => ({ kind: 'enter', messages: [{ id: 'mcp-user-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }] }));
    const resetStatus = await statusOf(agent, nextSignal);
    assert.doesNotMatch(resetStatus.text, /最近原生轮次 MCP 已受理调用/);
    const appServerTerminates = sub.terminates;
    const teardown = env.adapters[0].adapter.dispose();
    env.dispose();
    await teardown;
    assert.equal(sub.terminates, appServerTerminates + 1, 'teardown closes the app-server exactly once');
  } finally {
    ac.abort();
    const teardown = env?.adapters[0]?.adapter.dispose();
    env?.dispose();
    await teardown;
    await making?.catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test('/codex-cli-status reports chatgpt quota, preferences, missing quota fallback, apiKey, unauthenticated, and abort', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-idx-'));
  try {
    // 1. ChatGPT with primary + secondary quota windows and default outputVerbosity omitted
    let accountReadsOk = 0, modelListsOk = 0, quotaReads = 0, grouped;
    const subOk = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') {
        accountReadsOk++;
        stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt', planType: 'plus' } } }) + '\n');
      }
      if (msg.method === 'model/list') {
        modelListsOk++;
        stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: 'gpt-5-codex', inputModalities: ['text'] }], nextCursor: null } }) + '\n');
      }
      if (msg.method === 'account/rateLimits/read') {
        quotaReads++;
        stdout.write(JSON.stringify({
          id: msg.id,
          result: {
            rateLimitsByLimitId: grouped,
            limitId: 'private-id',
            rateLimits: {
              primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1700000000 },
              secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1700500000 },
            },
          },
        }) + '\n');
      }
    });
    const envOk = mockCtx(subOk);
    apply(envOk.ctx, {
      executable: '/bin/codex',
      codexHome: home,
      outputVerbosity: 'default',
      reasoningSummary: 'concise',
      imageDetail: 'high',
      idleTimeoutSec: 300,
    });
    const resOk = await envOk.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(resOk.kind, 'success');
    assert.equal(accountReadsOk, 1, 'status account read is reused by the real catalog refresh');
    assert.equal(modelListsOk, 1, 'the catalog refresh still runs');
    assert.match(resOk.text, /已使用 ChatGPT 订阅登录（plus）/);
    assert.match(resOk.text, /主要额度（300 分钟）：已用 25%；重置：2023-11-14T/);
    assert.match(resOk.text, /次要额度（10080 分钟）：已用 10%；重置：2023-11-20T/);
    assert.doesNotMatch(resOk.text, /输出详略/);
    assert.match(resOk.text, /推理摘要：concise/);
    assert.match(resOk.text, /图片细节：high/);
    assert.match(resOk.text, /速度模式：加速/);
    assert.match(resOk.text, /传输协议：自动/);
    assert.match(resOk.text, /后续消息处理：排队/);
    assert.match(resOk.text, /配置偏好，非已运行连接的实际结果/);
    assert.match(resOk.text, /反向 MCP 桥接：/);
    assert.match(resOk.text, /billion-context 中继：已启用/);
    assert.match(resOk.text, /空闲超时：300 秒/);
    assert.match(resOk.text, /CLI 路径：\/bin\/codex/);
    assert.equal(subOk.terminates, 1);
    assert.deepEqual(envOk.emitted, [['llm/models-updated', 'codex-cli-native']]);
    const current = { provider: 'codex-cli-native', model: 'private-model' };
    const statusAgent = { model: { current: () => current } };
    const getService = envOk.ctx.get;
    let routes, parent;
    envOk.ctx.get = service => service === 'subagentModelSelection'
      ? { allowedRoutes(value) { parent = value; if (routes instanceof Error) throw routes; return routes; } }
      : getService(service);
    const selectionStatus = async () => (await envOk.commands[0].handler({ agent: statusAgent, signal: new AbortController().signal })).text;
    routes = [current];
    const authorized = await selectionStatus();
    assert.deepEqual(parent, current);
    assert.match(authorized, /子代理显式选模：当前模型已授权/);
    assert.doesNotMatch(authorized, /子代理默认模型|private-model/);
    for (routes of [[{ provider: 'other', model: current.model }], [{ provider: current.provider, model: 'private-other' }]]) {
      assert.match(await selectionStatus(), /子代理显式选模：当前模型未授权/);
    }
    for (routes of [undefined, new Error('unavailable')]) {
      const degraded = await selectionStatus();
      assert.doesNotMatch(degraded, /子代理显式选模|private-/);
      assert.match(degraded, /已使用 ChatGPT 订阅登录/);
    }
    for (const [defaultRoute, expected] of [
      [() => undefined, /子代理默认模型：继承当前模型/],
      [() => current, /子代理默认模型：固定当前模型/],
      [() => ({ provider: 'private-provider', model: 'private-other' }), /子代理默认模型：固定其他模型/],
      [() => null, null], [() => ({ provider: 'private-provider' }), null],
      [() => { throw new Error('private-error'); }, null],
    ]) {
      envOk.ctx.get = service => service === 'subagentModelSelection'
        ? { defaultRoute, allowedRoutes: () => [] } : getService(service);
      const text = await selectionStatus();
      if (expected) assert.match(text, expected);
      else assert.doesNotMatch(text, /子代理默认模型/);
      assert.match(text, /子代理显式选模：当前模型未授权/);
      assert.doesNotMatch(text, /private-/);
    }
    envOk.ctx.get = service => service === 'subagentModelSelection'
      ? { defaultRoute: () => undefined, allowedRoutes() { throw new Error('private-error'); } } : getService(service);
    const independent = await selectionStatus();
    assert.match(independent, /子代理默认模型：继承当前模型/);
    assert.doesNotMatch(independent, /子代理显式选模|private-/);
    envOk.ctx.get = service => service === 'subagentModelSelection'
      ? { defaultRoute: () => current, allowedRoutes: () => undefined } : getService(service);
    const disabled = await selectionStatus();
    assert.match(disabled, /子代理默认模型：固定当前模型/);
    assert.doesNotMatch(disabled, /子代理显式选模|private-/);
    envOk.ctx.get = getService;
    for (const [codex, expected] of [
      [{ primary: { usedPercent: 42 } }, 42],
      [{ primary: { usedPercent: 150 } }, 25],
      [undefined, 25],
    ]) {
      grouped = { codex, secretPool: { secondary: { usedPercent: 87 } } };
      const before = quotaReads;
      const text = await selectionStatus();
      assert.match(text, new RegExp(`主要额度(?:（300 分钟）)?：已用 ${expected}%`));
      assert.doesNotMatch(text, /87%|secretPool|private-id/);
      if (expected === 42) assert.doesNotMatch(text, /次要额度/);
      else assert.match(text, /次要额度（10080 分钟）：已用 10%/);
      assert.equal(quotaReads, before + 1);
    }
    envOk.dispose();

    // Explicit WebSocket + steer: report bypass while retaining reverse MCP; auto stays on relay.
    const subWs = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt', planType: 'plus' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') stdout.write(JSON.stringify({ id: msg.id, result: { rateLimits: {} } }) + '\n');
    });
    const envWs = mockCtx(subWs);
    apply(envWs.ctx, { executable: '/bin/codex', codexHome: home, transport: 'websocket', followUpMode: 'steer' });
    envWs.adapters[0].adapter.refreshCatalog = async () => {};
    const resWs = await envWs.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(resWs.kind, 'success');
    assert.match(resWs.text, /传输协议：WebSocket 直连，绕过 billion-context 与 Fast HTTP 补写/);
    assert.match(resWs.text, /仍保留原生 Fast \/ priority serviceTier/);
    assert.match(resWs.text, /后续消息处理：引导插话/);
    assert.match(resWs.text, /反向 MCP 桥接：/);
    assert.match(resWs.text, /billion-context 中继：已绕过/);
    assert.doesNotMatch(resWs.text, /billion-context 中继：已中继|billion-context 中继：已启用/);
    envWs.dispose();
    const envAuto = mockCtx(mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
    }));
    apply(envAuto.ctx, { executable: '/bin/codex', codexHome: home, transport: 'auto' });
    envAuto.adapters[0].adapter.refreshCatalog = async () => {};
    const resAuto = await envAuto.commands[0].handler({ signal: new AbortController().signal });
    assert.match(resAuto.text, /传输协议：自动/);
    assert.match(resAuto.text, /billion-context 中继：已启用/);
    envAuto.dispose();

    // 2. ChatGPT when rateLimits has no valid windows or fails gracefully
    const subEmptyQuota = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') stdout.write(JSON.stringify({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 150 } } } }) + '\n');
    });
    const envEmptyQuota = mockCtx(subEmptyQuota);
    apply(envEmptyQuota.ctx, { executable: '/bin/codex', codexHome: home });
    envEmptyQuota.adapters[0].adapter.refreshCatalog = async () => {};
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
    envNoQuota.adapters[0].adapter.refreshCatalog = async () => {};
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
      env.adapters[0].adapter.refreshCatalog = async () => {};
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
    apply(envCustom.ctx, { executable: '/bin/codex', codexHome: home, speedMode: 'fast', outputVerbosity: 'low' });
    envCustom.adapters[0].adapter.refreshCatalog = async () => {};
    const resCustom = await envCustom.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(resCustom.kind, 'success');
    assert.match(resCustom.text, /已使用 Codex 自定义 Provider：sub2api/);
    assert.match(resCustom.text, /默认模型：gpt-5\.4/);
    assert.match(resCustom.text, /速度模式：加速/);
    assert.match(resCustom.text, /输出详略：low/);
    envCustom.dispose();

    // 4. Aborted signal propagates instead of returning quota fallback
    const ac = new AbortController();
    const envAbort = mockCtx(mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') ac.abort(new Error('user cancelled'));
    }));
    apply(envAbort.ctx, { executable: '/bin/codex', codexHome: home });
    envAbort.adapters[0].adapter.refreshCatalog = async () => {};
    await assert.rejects(envAbort.commands[0].handler({ signal: ac.signal }), /user cancelled/);
    envAbort.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('/codex-cli-status reuses one client: open once, refresh before close, refresh failure tolerated, early-return still closes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-idx2-'));
  try {
    // 1. Refresh runs on the SAME live client BEFORE close; exactly one process spawn.
    const sub = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
      if (msg.method === 'model/list') stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: 'gpt-5-codex', inputModalities: ['text', 'image'] }], nextCursor: null } }) + '\n');
    });
    const env = mockCtx(sub);
    apply(env.ctx, { executable: '/bin/codex', codexHome: home });
    const adapter = env.adapters[0].adapter;
    let gateResolve;
    const gate = new Promise(r => { gateResolve = r; });
    let notifyStart;
    const refreshStarted = new Promise(r => { notifyStart = r; });
    let seenClient;
    const order = [];
    adapter.refreshCatalog = async (client) => {
      order.push('refresh-start');
      seenClient = client;
      notifyStart();
      await gate;
      order.push('refresh-end');
    };
    const handlerPromise = env.commands[0].handler({ signal: new AbortController().signal });
    handlerPromise.catch(() => {}); // avoid unhandled rejection if the race below times out
    await Promise.race([
      refreshStarted,
      new Promise((_, rej) => setTimeout(() => rej(new Error('refreshCatalog was not called before close')), 5000)),
    ]);
    assert.deepEqual(order, ['refresh-start']);
    assert.equal(typeof seenClient?.request, 'function');
    assert.ok(seenClient.config && typeof seenClient.config === 'object');
    assert.equal(sub.terminates, 0); // client is still open while refresh is pending
    await seenClient.request('model/list', {}, 5000); // same client serves another request
    gateResolve();
    const res = await handlerPromise;
    assert.equal(res.kind, 'success');
    assert.match(res.text, /已使用 Codex API Key 配置/);
    assert.equal(sub.spawns, 1); // one status => exactly one open
    assert.equal(sub.terminates, 1); // closed exactly once, after refresh completed
    assert.deepEqual(env.emitted, [['llm/models-updated', 'codex-cli-native']]);
    env.dispose();

    // 2. refreshCatalog throwing must not fail status; client is still closed.
    const sub2 = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
    });
    const env2 = mockCtx(sub2);
    env2.ctx.fiber = { isDisposed: false };
    apply(env2.ctx, { executable: '/bin/codex', codexHome: home });
    env2.adapters[0].adapter.refreshCatalog = async () => { throw new Error('refresh boom'); };
    const res2 = await env2.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(res2.kind, 'success');
    assert.match(res2.text, /已使用 Codex API Key 配置/);
    assert.equal(sub2.spawns, 1);
    assert.equal(sub2.terminates, 1);
    assert.deepEqual(env2.emitted, [['llm/models-updated', 'codex-cli-native']]);
    env2.adapters[0].adapter.refreshCatalog = async () => { env2.ctx.fiber.isDisposed = true; };
    assert.equal((await env2.commands[0].handler({ signal: new AbortController().signal })).kind, 'success');
    assert.deepEqual(env2.emitted, [['llm/models-updated', 'codex-cli-native']]);
    env2.dispose();

    // 3. Early-return branch (no login) still closes the client (and still refreshes, as before).
    const sub3 = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: null } }) + '\n');
    });
    const env3 = mockCtx(sub3);
    apply(env3.ctx, { executable: '/bin/codex', codexHome: home });
    let refreshed3 = 0;
    env3.adapters[0].adapter.refreshCatalog = async () => { refreshed3++; };
    const res3 = await env3.commands[0].handler({ signal: new AbortController().signal });
    assert.equal(res3.kind, 'success');
    assert.match(res3.text, /尚未检测到可用登录或第三方配置/);
    assert.equal(sub3.spawns, 1);
    assert.equal(sub3.terminates, 1);
    assert.equal(refreshed3, 1);
    env3.dispose();

    // 4. Aborted signal: refresh is skipped, but the client is still closed.
    const ac4 = new AbortController();
    const sub4 = mockSubprocess((msg, stdout) => {
      if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' } } }) + '\n');
      if (msg.method === 'account/rateLimits/read') ac4.abort(new Error('user cancelled'));
    });
    const env4 = mockCtx(sub4);
    apply(env4.ctx, { executable: '/bin/codex', codexHome: home });
    let refreshed4 = 0;
    env4.adapters[0].adapter.refreshCatalog = async () => { refreshed4++; };
    await assert.rejects(env4.commands[0].handler({ signal: ac4.signal }), /user cancelled/);
    assert.equal(sub4.terminates, 1);
    assert.equal(refreshed4, 0);
    env4.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('apply subscribes to system-prompt/assemble without leaking gated tools and disposes tools/change listener', async () => {
  const listeners = new Map();
  let disposedEvents = [];
  const fakeAgent = { id: 'agent_idx' };
  const toolsService = {
    schemas: () => [
      { name: 'declared_tool', description: 'Declared', parameters: { type: 'object', properties: {} } },
      { name: 'gated_when_false', description: 'Gated', parameters: { type: 'object', properties: {} } },
    ],
  };
  const agentsService = {
    get: sid => (sid === 'sess_idx' ? fakeAgent : undefined),
  };
  let capturedAdapter;
  const cleanups = [];
  let failRegister = false;
  const ctx = {
    subprocess: mockSubprocess(),
    get(service) {
      if (service === 'tools') return toolsService;
      if (service === 'agents') return agentsService;
      return undefined;
    },
    on(event, fn) {
      listeners.set(event, fn);
      return () => {
        disposedEvents.push(event);
        listeners.delete(event);
      };
    },
    emit() {},
    effect(fn) {
      cleanups.push(fn());
    },
    llm: {
      registerAdapter(_providers, adapter) {
        capturedAdapter = adapter;
        return () => {};
      },
    },
    commands: {
      register() {
        if (failRegister) throw new Error('cmd fail');
        return () => {};
      },
    },
  };

  apply(ctx, { executable: '/bin/codex', codexHome: '/tmp' });
  assert.ok(listeners.has('system-prompt/assemble'));
  assert.ok(listeners.has('agent/pre-step'));
  assert.ok(listeners.has('session/before-append'));
  assert.ok(listeners.has('tools/change'));
  assert.ok(listeners.has('session/disposed'));
  assert.ok(listeners.has('workspace/session-stop'));
  assert.ok(listeners.has('workspace/session-deleted'));
  const dispatched = [];
  const parked = new Set(['sess_ok', 'sess_a', 'sess_b', 'sess_legacy', 'sess_del_a', 'sess_del_b']);
  capturedAdapter.disposeSession = async id => {
    if (parked.delete(id)) dispatched.push(id);
  };
  listeners.get('session/disposed')({ id: 'sess_ok' });
  listeners.get('session/disposed')({ id: '' });
  await Promise.resolve();
  assert.deepEqual(dispatched, ['sess_ok']);
  await listeners.get('workspace/session-stop')({ sessionIds: ['sess_a', 'sess_b', 'sess_a', ''] });
  assert.deepEqual(dispatched, ['sess_ok', 'sess_a', 'sess_b']);
  await listeners.get('workspace/session-stop')({ sessionId: 'sess_legacy' });
  await listeners.get('workspace/session-stop')({ sessionIds: ['sess_legacy'] });
  await listeners.get('workspace/session-stop')({ sessionIds: ['sess_active', ''] });
  assert.deepEqual(dispatched, ['sess_ok', 'sess_a', 'sess_b', 'sess_legacy']);
  await listeners.get('workspace/session-deleted')({ sessionIds: ['sess_del_a', 'sess_del_b', 'sess_del_a', ''] });
  assert.deepEqual(dispatched, ['sess_ok', 'sess_a', 'sess_b', 'sess_legacy', 'sess_del_a', 'sess_del_b']);

  let nextCalled = 0;
  await listeners.get('system-prompt/assemble')(
    {},
    {
      agent: fakeAgent,
      signal: new AbortController().signal,
      toolStep: { declarations: [{ name: 'declared_tool', description: 'Declared' }] },
    },
    () => { nextCalled++; return 'ok'; },
  );
  assert.equal(nextCalled, 1);

  // Some host assembly contexts carry the agent on toolStep only; the tracker must still
  // record it with that fallback agent.
  let fallbackNextCalled = 0;
  await listeners.get('system-prompt/assemble')(
    {},
    {
      signal: new AbortController().signal,
      toolStep: { agent: fakeAgent, declarations: [{ name: 'declared_tool', description: 'Declared' }] },
    },
    () => { fallbackNextCalled++; return 'ok'; },
  );
  assert.equal(fallbackNextCalled, 1);

  assert.ok(capturedAdapter);
  while (cleanups.length) await cleanups.pop()();
  assert.ok(disposedEvents.includes('tools/change'));
  assert.ok(disposedEvents.includes('session/disposed'));
  assert.ok(disposedEvents.includes('workspace/session-stop'));
  assert.ok(disposedEvents.includes('workspace/session-deleted'));
  assert.ok(disposedEvents.includes('system-prompt/assemble'));
  assert.ok(disposedEvents.includes('agent/pre-step'));
  assert.ok(disposedEvents.includes('session/before-append'));

  // Rollback when commands.register throws also disposes tools/change, session/disposed and system-prompt/assemble.
  disposedEvents = [];
  failRegister = true;
  assert.throws(() => apply(ctx, { executable: '/bin/codex', codexHome: '/tmp' }), /cmd fail/);
  assert.ok(disposedEvents.includes('tools/change'));
  assert.ok(disposedEvents.includes('session/disposed'));
  assert.ok(disposedEvents.includes('workspace/session-stop'));
  assert.ok(disposedEvents.includes('workspace/session-deleted'));
  assert.ok(disposedEvents.includes('system-prompt/assemble'));
  assert.ok(disposedEvents.includes('agent/pre-step'));
  assert.ok(disposedEvents.includes('session/before-append'));

  // A close started while the fiber is active is tracked; after unload aborts the fiber
  // signal, later session events leave parked sessions for adapter.dispose().
  const fiberListeners = new Map(), fiberCleanups = [], routed = [], tracked = [];
  const abort = new AbortController();
  let taskCalls = 0, capturedByFiber;
  const fiberCtx = {
    subprocess: mockSubprocess(),
    fiber: {
      signal: abort.signal,
      task(callback) { taskCalls++; const promise = Promise.resolve(callback()); tracked.push(promise); return promise; },
    },
    get() { return undefined; },
    on(event, fn) { fiberListeners.set(event, fn); return () => fiberListeners.delete(event); },
    emit() {},
    effect(fn) { fiberCleanups.push(fn()); },
    llm: { registerAdapter(_providers, adapter) { capturedByFiber = adapter; return () => {}; } },
    commands: { register() { return () => {}; } },
  };
  apply(fiberCtx, { executable: '/bin/codex', codexHome: '/tmp' });
  let finishClose;
  const closePending = new Promise(resolve => { finishClose = resolve; });
  capturedByFiber.disposeSession = async id => { routed.push(id); await closePending; };
  const onFiberSessionDisposed = fiberListeners.get('session/disposed');
  onFiberSessionDisposed({ id: 'sess_tracked' });
  onFiberSessionDisposed({ id: '' });
  assert.equal(taskCalls, 1);
  assert.equal(tracked.length, 1);
  assert.deepEqual(routed, ['sess_tracked']);
  const stopPromise = fiberListeners.get('workspace/session-stop')({ sessionIds: ['sess_multi_a', 'sess_multi_b', 'sess_multi_a'] });
  await Promise.resolve();
  assert.equal(taskCalls, 2);
  assert.deepEqual(routed, ['sess_tracked', 'sess_multi_a', 'sess_multi_b']);
  abort.abort();
  onFiberSessionDisposed({ id: 'sess_unloading' });
  await fiberListeners.get('workspace/session-stop')({ sessionIds: ['sess_unloading', 'sess_multi_c'] });
  assert.equal(taskCalls, 2);
  assert.deepEqual(routed, ['sess_tracked', 'sess_multi_a', 'sess_multi_b']);
  finishClose();
  await tracked[0];
  await stopPromise;
  await fiberCleanups.pop()();

  // An inactive fiber.task() may throw synchronously; the listener must not throw and
  // falls back to the ordinary close path when its signal has not aborted.
  fiberListeners.clear(); fiberCleanups.length = 0; routed.length = 0;
  let syncTaskThrows = 0;
  fiberCtx.fiber = { signal: new AbortController().signal, task() { syncTaskThrows++; throw new Error('INACTIVE_EFFECT'); } };
  apply(fiberCtx, { executable: '/bin/codex', codexHome: '/tmp' });
  capturedByFiber.disposeSession = async id => { routed.push(id); };
  assert.doesNotThrow(() => fiberListeners.get('session/disposed')({ id: 'sess_fallback' }));
  assert.equal(syncTaskThrows, 1);
  assert.deepEqual(routed, ['sess_fallback']);
  await fiberCleanups.pop()();
});

test('system-prompt/assemble neutralizes only the exact identity section on the Codex route', async () => {
  const env = mockCtx(mockSubprocess());
  apply(env.ctx, { executable: '/bin/codex', codexHome: '/tmp/codex' });
  const assemble = env.listeners.get('system-prompt/assemble');
  const identity = 'You are an AI agent powered by DeepSeek Harness.';
  const nextResult = {
    tools: ['read_file'],
    variables: { mode: 'keep' },
    sections: [
      { name: 'harness:intro', text: 'Intro' },
      { name: 'harness:identity', text: identity },
      { name: 'harness:other', text: identity },
      { name: 'harness:identity', text: `${identity} Extra` },
      { name: 'harness:identity', text: 'Custom identity.' },
    ],
  };
  const snapshot = structuredClone(nextResult), context = { modelSelection: { provider: 'codex-cli-native' } };
  const decoy = { sections: [{ name: 'harness:identity', text: identity }] };
  const out = await assemble(decoy, context, () => nextResult);
  const expected = structuredClone(nextResult); expected.sections[1].text = 'You are an AI agent.';
  assert.deepEqual(out, expected);
  assert.ok(out.tools === nextResult.tools && out.variables === nextResult.variables && out.sections[0] === nextResult.sections[0]);
  assert.deepEqual(nextResult, snapshot);
  assert.deepEqual(decoy, { sections: [{ name: 'harness:identity', text: identity }] });
  assert.equal(await assemble({}, { modelSelection: { provider: 'other' } }, () => nextResult), nextResult);
  assert.equal(await assemble({}, {}, () => 'legacy'), 'legacy');
  assert.equal(await assemble({}, context, () => undefined), undefined);
  context.modelSelection.provider = 'other';
  assert.equal(await assemble({}, context, () => nextResult), nextResult);
  env.dispose();
});

test('agent/pre-step notice leases gate silent endings by sender and active children', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-notice-'));
  const running = (id, parentId) => ({ kind: 'child', id, parentId, activity: 'running' });
  const inactive = (id, parentId = 'sess_parent') => ({ ...running(id, parentId), activity: 'inactive' });
  const body = 'a human-sounding body that must never decide';
  const notice = sender => ({
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: { kind: 'subagent-settled', form: 'notice', summary: 'x', stopReason: 'completed', senderSessionId: sender },
  });
  const relay = sender => ({
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: sender },
  });
  const snapshot = (kind = 'runtime-context') => ({
    role: 'user',
    content: [{ type: 'text', text: body }],
    source: { kind, form: 'snapshot' },
  });
  const human = text => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  const omittedText = 'It sent you a message just before finishing, so its closing message is omitted.';
  const omitted = (sender, id, extra = []) => ({
    id, role: 'user',
    content: [{ type: 'text', text: `${sender} finished` }, { type: 'text', text: omittedText }, ...extra],
    source: { kind: 'subagent-settled', form: 'notice', summary: `${sender} finished`, stopReason: 'completed', senderSessionId: sender },
  });
  const answer = (text = 'committed answer', id = 'm_notice_answer') => ({
    id, role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }],
  });
  const relayA = { ...relay('child_a'), id: 'm_notice_relay' };
  const relayB = { ...relay('child_b'), id: 'm_notice_relay_b' };
  const answerA = answer();
  const omittedA = omitted('child_a', 'm_notice_omitted');
  const omittedB = omitted('child_b', 'm_notice_omitted_b');
  const omittedBad = omitted('child_a', 'm_notice_bad', [{ type: 'text', text: 'diagnostic' }]);
  const paired = ({ relays = [relayA, relayB], omissions = [omittedB, omittedA], ...extra } = {}) => ({
    messages: [...relays, answerA, ...omissions],
    priorSteps: [{ admitted: relays }], finalAdmitted: omissions,
    descendants: [inactive('child_a'), inactive('child_b')], ...extra,
  });
  const longAddress = 'parent-with-a-long-name/worker-with-a-long-name';
  const longSummary = `Background subagent ${longAddress} finished and will do no further work unless you send it more.`;
  const longBoundSummary = `${longSummary.slice(0, 119)}…`;
  const omittedLong = {
    id: 'm_notice_long_omitted', role: 'user',
    content: [{ type: 'text', text: longSummary }, { type: 'text', text: omittedText }],
    source: { kind: 'subagent-settled', form: 'notice', summary: longBoundSummary, stopReason: 'completed', senderSessionId: 'child_a' },
  };
  const omittedLongMismatch = {
    ...omittedLong, id: 'm_notice_long_mismatch',
    source: { ...omittedLong.source, summary: `${longBoundSummary.slice(0, -1)}x` },
  };
  const omittedLongExtra = {
    ...omittedLong, id: 'm_notice_long_extra',
    content: [{ type: 'text', text: `${longSummary} diagnostic` }, omittedLong.content[1]],
  };
  const earlierHuman = { ...human('earlier human request'), id: 'earlier_human' };
  const settlementCase = (label, expected, { messages, descendants, omittedMessage = omittedA, childStatus = 'idle', ...extra } = {}) => [
    label,
    messages ?? [relayA, answerA, omittedMessage],
    descendants ?? [inactive('child_a')],
    childStatus, undefined, expected,
    {
      priorSteps: [{ admitted: [relayA] }],
      finalAdmitted: [omittedMessage],
      turnTexts: ['committed answer'],
      ...extra,
    },
  ];
  const noticesAB = () => [notice('child_a'), notice('child_b')];
  const endedABC = () => [inactive('child_a'), inactive('child_b'), inactive('child_c')];
  const queued = (...messages) => messages.map((message, index) => ({ ...message, id: `pending_${index}` }));
  const pendingC = () => queued(relay('child_c'), notice('child_c'));
  const request = { ...human('delegate and wait'), id: 'human_delegate' };
  const start = (id = 'child_a', parentSessionId = 'sess_parent', local = true) => ({ id, parentSessionId, local, runId: `run_${id}` });
  const delegated = (starts = [start()], commentary = 'Working on it', extra = {}) => ({
    starts, turnCommentary: [commentary], ...extra,
  });
  try {
    for (const [label, messages, descendants, childStatus, listError, expected, continuation = {}] of [
      ['relay, notice and snapshot from the same sender', [relay('child_a'), notice('child_a'), snapshot()], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], 'running', undefined, 'stop'],
      ['external relay without a matching notice', [notice('child_a'), relay('child_c')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE'],
      ['external relay with same-sender notice and an active child', [relay('grandchild'), notice('grandchild')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent'), running('grandchild', 'child_a')], 'running', undefined, 'EMPTY_RESPONSE'],
      ['unsettled direct relay sender with another running child', [notice('child_a'), relay('child_b')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent'), running('child_c', 'sess_parent')], 'running', undefined, 'stop'],
      ['inactive direct relay and snapshots with another running child', [relay('child_a'), snapshot(), snapshot('time-context')], [{ ...running('child_a', 'sess_parent'), activity: 'inactive' }, running('child_b', 'sess_parent')], 'running', undefined, 'stop'],
      ['direct relay only itself', [relay('child_a')], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE'],
      ['another child running', [notice('child_a')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], 'running', undefined, 'stop'],
      ['another child idle with pending inbox', [notice('child_a')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], 'idle', undefined, 'EMPTY_RESPONSE'],
      ['only the sender', [notice('child_a')], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE'],
      ['A+B notices with ended C relay and notice queued on parent next-step', noticesAB(), endedABC(), 'idle', undefined, 'stop', { nextStep: pendingC() }],
      ['same sender notice queued on parent next-step', [notice('child_a')], [inactive('child_a')], 'idle', undefined, 'stop', { nextStep: queued(notice('child_a')) }],
      ['unlisted sender relay queued on parent next-step', noticesAB(), endedABC(), 'idle', undefined, 'EMPTY_RESPONSE', { nextStep: queued(relay('child_outside')) }],
      ['human input queued on parent next-step', noticesAB(), endedABC(), 'idle', undefined, 'EMPTY_RESPONSE', { nextStep: queued(human('pending human')) }],
      ['ended C notice queued only on parent next-turn', noticesAB(), endedABC(), 'idle', undefined, 'EMPTY_RESPONSE', { nextTurn: queued(notice('child_c')) }],
      ['same-turn prior human input blocks queued-child continuation', noticesAB(), endedABC(), 'idle', undefined, 'EMPTY_RESPONSE', { nextStep: pendingC(), priorHuman: true }],
      ['non-notice input', [human('hello')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE'],
      ['12/1 new direct child and older running child after two progress messages', [request], [running('child_a', 'sess_parent'), running('old_child', 'sess_parent')], 'running', undefined, 'stop', delegated([start()], '', {
        turn: 12, step: 1, progress: ['已委派子任务。', '正在等待结果。'], preStepBeforeCatalog: true,
      })],
      ['new direct child settled and relay queued after start', [request], [inactive('child_a')], 'idle', undefined, 'stop', delegated([start()], 'Working', { queueAfterStart: queued(relay('child_a')) })],
      ['new direct child settled and notice queued after start', [request], [inactive('child_a')], 'idle', undefined, 'stop', delegated([start()], 'Working', { queueAfterStart: queued(notice('child_a')) })],
      ['new result queued after child disposal', [request], [inactive('child_a')], 'idle', undefined, 'stop', delegated([start()], 'Working', { queueAfterStart: queued(relay('child_a')), removeOnList: 'child_a' })],
      ['same id replaced while listing descendants', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { replaceOnList: 'child_a' })],
      ['queued result with replaced child instance', [request], [inactive('child_a')], 'idle', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { queueAfterStart: queued(relay('child_a')), replaceOnList: 'child_a' })],
      ['old relay already queued before same child start', [request], [inactive('child_a')], 'idle', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { nextStep: queued(relay('child_a')) })],
      ['old notice already queued before same child start', [request], [inactive('child_a')], 'idle', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { nextStep: queued(notice('child_a')) })],
      ['old next-turn result moved to next-step after start', [request], [inactive('child_a')], 'idle', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { nextTurn: queued(relay('child_a')), moveAfterStart: true })],
      ['existing running child without new start', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([])],
      ['cold resume start without new catalog', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { coldResume: true })],
      ['child canceled while still running', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { abortChildOnList: 'child_a' })],
      ['assembly before child pre-step', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'stop', delegated([start()], '', { assemblyOnly: true, progress: ['First', 'Second'] })],
      ['tool-step assembly before child pre-step', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'stop', delegated([start()], 'Working', { assemblyOnly: true, assemblyToolStep: true })],
      ['assembly child canceled while still running', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { assemblyOnly: true, abortChildOnList: 'child_a' })],
      ['assembly without signal', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { assemblyOnly: true, noAssemblySignal: true })],
      ['preview assembly is not execution evidence', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { assemblyOnly: true, previewAssembly: true })],
      ['canceled child relay alone is not success', [request], [inactive('child_a')], 'idle', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { abortChildOnList: 'child_a', queueAfterStart: queued(relay('child_a')) })],
      ...['aborted', 'error', 'refusal', 'max-tokens', undefined].map(stopReason => [
        `queued ${stopReason} settlement cannot authorize silence`, [request], [inactive('child_a')], 'idle', undefined, 'EMPTY_RESPONSE',
        delegated([start()], 'Working', { queueAfterStart: queued(relay('child_a'), {
          ...notice('child_a'), source: { ...notice('child_a').source, stopReason },
        }) }),
      ]),
      ['no progress after new start', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], '')],
      ['reasoning alone after new start', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], '', { turnReasoning: ['thinking'] })],
      ['whitespace progress after new start', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], '   ')],
      ['explicit final needs no child evidence', [request], [], 'idle', undefined, 'answer', { turnFinal: ['done'] }],
      ['new child idle without a queued result', [request], [inactive('child_a')], 'idle', undefined, 'EMPTY_RESPONSE', delegated()],
      ['catalog running but live agent idle', [request], [running('child_a', 'sess_parent')], 'idle', undefined, 'EMPTY_RESPONSE', delegated()],
      ['other running child is not the started child', [request], [running('child_b', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated()],
      ['grandchild start is not direct', [request], [running('child_a', 'other_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start('child_a', 'other_parent')])],
      ['listed child has a different parent', [request], [running('child_a', 'other_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated()],
      ['nonlocal start is not evidence', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start('child_a', 'sess_parent', false)])],
      ['unrelated queued child is not evidence', [request], [inactive('child_a'), inactive('child_b')], 'idle', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { nextStep: queued(relay('child_b')) })],
      ['queued human blocks a matching running child', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { nextStep: queued(relay('child_a'), human('interrupt')) })],
      ['human interrupts after child starts', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { queueAfterStart: queued(human('interrupt')) })],
      ['next-turn human blocks a matching running child', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated([start()], 'Working', { nextTurn: queued(human('interrupt')) })],
      ['start from previous step is not reused', [request], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', {
        priorSteps: [{ admitted: [request] }], startsByTurn: [[start()], []], turnTexts: ['prior answer'], turnCommentary: ['', 'Working'],
      }],
      ['mixed human and notice remains an error', [request, notice('child_a')], [running('child_a', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE', delegated()],
      ['listing failure after start remains an error', [request], [running('child_a', 'sess_parent')], 'running', new Error('listing failed'), 'EMPTY_RESPONSE', delegated()],
      ['mixed human and notice', [notice('child_a'), human('hello')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE'],
      ['mixed human with relay and notice from the same sender', [notice('child_a'), relay('child_a'), human('hello')], [running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], 'running', undefined, 'EMPTY_RESPONSE'],
      ['query failure', [notice('child_a')], [], 'running', new Error('listing failed'), 'EMPTY_RESPONSE'],
      settlementCase('relay answer then standard omitted settlement', 'stop', {
        messages: [relayA, answerA, omittedA, snapshot()],
        finalAdmitted: [omittedA, snapshot()],
      }),
      settlementCase('two relays and reverse-order standard settlements', 'stop', {
        messages: [{ ...relayA, id: 'older_relay' }, relayA, snapshot(), relayB, answerA, omittedB, snapshot(), omittedA, snapshot()],
        priorSteps: [{ admitted: [relayA, snapshot(), relayB] }],
        finalAdmitted: [omittedB, snapshot(), omittedA],
        descendants: [inactive('child_a'), inactive('child_b')],
      }),
      settlementCase('two relays across adjacent turns', 'stop', paired({
        turn: 6, step: 1, finalSignal: new AbortController().signal,
      })),
      settlementCase('missing settlement from paired batch', 'EMPTY_RESPONSE', paired({
        omissions: [omittedA],
      })),
      settlementCase('duplicate relay sender', 'EMPTY_RESPONSE', paired({
        relays: [relayA, { ...relayB, source: relayA.source }],
      })),
      settlementCase('duplicate relay id', 'EMPTY_RESPONSE', paired({
        relays: [relayA, { ...relayB, id: relayA.id }],
      })),
      settlementCase('settlement reuses prior relay id', 'EMPTY_RESPONSE', paired({
        omissions: [omittedB, { ...omittedA, id: relayA.id }],
      })),
      settlementCase('missing relay id', 'EMPTY_RESPONSE', paired({
        relays: [relayA, { ...relayB, id: '' }],
      })),
      settlementCase('duplicate settlement sender', 'EMPTY_RESPONSE', paired({
        omissions: [{ ...omittedB, source: omittedA.source, content: omittedA.content }, omittedA],
      })),
      settlementCase('diagnostic in paired settlement', 'EMPTY_RESPONSE', paired({
        omissions: [omittedB, omittedBad],
      })),
      settlementCase('request relay sender differs from admission', 'EMPTY_RESPONSE', paired({
        messages: [relayA, { ...relayB, source: relayA.source }, answerA, omittedB, omittedA],
      })),
      settlementCase('request has extra relay before answer', 'EMPTY_RESPONSE', paired({
        messages: [relayA, relayB, { ...relayA, id: 'extra_relay' }, answerA, omittedB, omittedA],
      })),
      settlementCase('request repeats adjacent paired relay id', 'EMPTY_RESPONSE', paired({
        messages: [relayA, relayA, relayB, answerA, omittedB, omittedA],
      })),
      settlementCase('request has intervening input after answer', 'EMPTY_RESPONSE', paired({
        messages: [relayA, relayB, answerA, human('intervening'), omittedB, omittedA],
      })),
      settlementCase('adjacent next-turn first step with new signal', 'stop', {
        turn: 6, step: 1, finalSignal: new AbortController().signal,
      }),
      settlementCase('commentary-only relay step does not back next omitted settlement', 'EMPTY_RESPONSE', {
        messages: [relayA, answer('progress'), omittedA], childStatus: 'running',
        descendants: [inactive('child_a'), inactive('child_b')],
        turnTexts: [], turnCommentary: ['progress'],
        priorDescendants: [[running('child_a', 'sess_parent'), running('child_b', 'sess_parent')], [inactive('child_a')]],
      }),
      settlementCase('omitted settlement without previous relay step', 'EMPTY_RESPONSE', { priorSteps: [], turnTexts: [] }),
      settlementCase('omitted settlement after whitespace answer', 'EMPTY_RESPONSE', { messages: [relayA, answer('   '), omittedA] }),
      settlementCase('omitted settlement from another direct child', 'EMPTY_RESPONSE', {
        omittedMessage: omittedB, descendants: [inactive('child_a'), inactive('child_b')],
      }),
      settlementCase('nonstandard omitted settlement with diagnostic', 'EMPTY_RESPONSE', { omittedMessage: omittedBad }),
      settlementCase('long-address standard omitted settlement uses official bound summary', 'stop', { omittedMessage: omittedLong }),
      settlementCase('long-address summary mismatch remains a real input', 'EMPTY_RESPONSE', { omittedMessage: omittedLongMismatch }),
      settlementCase('long-address omitted settlement with extra body remains a real input', 'EMPTY_RESPONSE', { omittedMessage: omittedLongExtra }),
      settlementCase('same-turn human blocks omitted settlement', 'EMPTY_RESPONSE', {
        messages: [earlierHuman, relayA, answerA, omittedA], priorHuman: true,
      }),
      settlementCase('cross-turn omitted settlement (only turn changed)', 'EMPTY_RESPONSE', { turn: 6, step: 1 }),
      settlementCase('cross-signal omitted settlement (only signal changed)', 'EMPTY_RESPONSE', {
        step: 1, finalSignal: new AbortController().signal,
      }),
      settlementCase('skipped-turn omitted settlement', 'EMPTY_RESPONSE', {
        turn: 7, step: 1, finalSignal: new AbortController().signal,
      }),
      settlementCase('aborted previous turn blocks next-turn omitted settlement', 'EMPTY_RESPONSE', {
        turn: 6, step: 1, finalSignal: new AbortController().signal, abortPriorSignal: true,
      }),
      settlementCase('previous turn with an extra new result', 'EMPTY_RESPONSE', {
        priorSteps: [{ admitted: [relayA, relay('child_b')] }],
        descendants: [inactive('child_a'), inactive('child_b')],
        turn: 6, step: 1, finalSignal: new AbortController().signal,
      }),
      settlementCase('previous-turn human blocks next-turn omitted settlement', 'EMPTY_RESPONSE', {
        messages: [earlierHuman, relayA, answerA, omittedA], priorHuman: true,
        turn: 6, step: 1, finalSignal: new AbortController().signal,
      }),
    ]) {
      let turnIndex = 0;
      const turnTexts = continuation.turnTexts ?? [];
      const turnCommentary = continuation.turnCommentary ?? [];
      const sub = mockSubprocess((msg, stdout) => {
        if (msg.method === 'account/read') stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'apiKey' } } }) + '\n');
        if (msg.method === 'model/list') stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: 'gpt-5-codex', inputModalities: ['text'] }], nextCursor: null } }) + '\n');
        if (msg.method === 'thread/start') stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_notice', ephemeral: true }, model: msg.params.model, modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } } }) + '\n');
        if (msg.method === 'thread/inject_items' || msg.method === 'thread/delete') stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
        if (msg.method === 'turn/start') {
          stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_notice', status: 'inProgress', items: [] } } }) + '\n');
          const index = turnIndex++;
          const text = turnTexts[index];
          const commentary = turnCommentary[index];
          queueMicrotask(() => {
            const item = (value) => stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'thr_notice', turnId: 'turn_notice', item: value } }) + '\n');
            for (const [i, progress] of (continuation.progress ?? []).entries()) {
              item({ type: 'agentMessage', id: `progress_${i}`, phase: 'commentary', text: progress });
            }
            for (const info of continuation.startsByTurn?.[index] ?? continuation.starts ?? []) {
              env.listeners.get('subagent/start')?.(info);
              const child = childAgents.get(info.id);
              const childStep = () => child && env.listeners.get('agent/pre-step')?.({ agent: child, signal: childSignals.get(info.id).signal }, async () => ({ kind: 'enter', messages: [] }));
              if (continuation.assemblyOnly && child) {
                const owner = continuation.assemblyToolStep ? { toolStep: { agent: child, declarations: [] } }
                  : { agent: child, ...(continuation.previewAssembly ? {} : { toolStep: { agent: child, declarations: [] } }) };
                const signal = continuation.noAssemblySignal ? undefined : childSignals.get(info.id).signal;
                // Assembly is entered but remains suspended before the child's pre-step.
                env.listeners.get('system-prompt/assemble')({}, { ...owner, signal }, () => new Promise(() => {}));
              }
              if (continuation.preStepBeforeCatalog) childStep();
              if (!continuation.coldResume && info.local) env.listeners.get('session/event')?.(
                { id: info.parentSessionId }, { type: 'subagent/catalog', data: { childId: info.id, mode: 'continuable' } },
              );
              if (!continuation.preStepBeforeCatalog && !continuation.assemblyOnly) childStep();
            }
            if (continuation.queueAfterStart) {
              inbox.nextStep = continuation.queueAfterStart;
              before.nextStep = structuredClone(inbox.nextStep);
            }
            if (continuation.moveAfterStart) {
              inbox.nextStep = inbox.nextTurn;
              inbox.nextTurn = [];
              before.nextStep = structuredClone(inbox.nextStep);
              before.nextTurn = [];
            }
            if (continuation.turnReasoning?.[index]) item({ type: 'reasoning', id: `r_${index}`, summary: [continuation.turnReasoning[index]] });
            if (continuation.turnFinal?.[index]) item({ type: 'agentMessage', id: `f_${index}`, phase: 'final_answer', text: continuation.turnFinal[index] });
            if (text) stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thr_notice', turnId: 'turn_notice', itemId: `m_notice_${index + 1}`, delta: text } }) + '\n');
            if (commentary) item({ type: 'agentMessage', id: `m_commentary_${index + 1}`, phase: 'commentary', text: commentary });
            stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_notice', turn: { id: 'turn_notice', status: 'completed', items: [] } } }) + '\n');
          });
        }
      });
      const inbox = { nextStep: continuation.nextStep ?? [], nextTurn: continuation.nextTurn ?? [] };
      const before = structuredClone(inbox);
      const agent = { id: 'agent_notice', session: { id: 'sess_parent' }, inbox };
      const childSignals = new Map(descendants.map(entry => [entry.id, new AbortController()]));
      const childAgents = new Map(descendants.map(entry => [entry.id, {
        status: childStatus, inbox: { hasPending: childStatus === 'idle' },
        session: { id: entry.id, header: { origin: 'subagent', parentSession: entry.parentId } },
      }]));
      const calls = [];
      let listCall = 0;
      const stepDescendants = continuation.priorDescendants ?? [];
      const env = mockCtx(sub, {
        agents: { get: sid => sid === 'sess_parent' ? agent : childAgents.get(sid) },
        subagents: { async listDescendants(rootId, signal) {
          calls.push([rootId, signal]);
          if (listError) throw listError;
          if (continuation.abortChildOnList) childSignals.get(continuation.abortChildOnList)?.abort();
          if (continuation.replaceOnList) {
            await Promise.resolve();
            childAgents.set(continuation.replaceOnList, { status: childStatus });
          }
          if (continuation.removeOnList) {
            await Promise.resolve();
            childAgents.delete(continuation.removeOnList);
          }
          return stepDescendants[listCall++] ?? descendants;
        } },
      });
      apply(env.ctx, { executable: '/bin/codex', codexHome: home, transport: 'auto' });
      const ac = new AbortController();
      let nextCalls = 0;
      const preStep = (admitted, turn = 5, stepSignal = ac.signal, step) => env.listeners.get('agent/pre-step')(
        { agent, modelSelection: { provider: 'codex-cli-native' }, signal: stepSignal, turn, step },
        async () => { nextCalls++; return { kind: 'enter', messages: admitted }; },
      );
      if (continuation.priorHuman) await preStep([{ ...human('earlier human request'), id: 'earlier_human' }]);
      const chunks = [];
      const stream = async (requestMessages = messages, streamSignal = ac.signal) => {
        for await (const chunk of env.adapters[0].adapter.stream({
          provider: 'codex-cli-native', model: 'gpt-5-codex', sessionId: 'sess_parent', signal: streamSignal, messages: requestMessages,
        })) chunks.push(chunk);
      };
      for (const prior of continuation.priorSteps ?? []) {
        const priorResult = await preStep(prior.admitted);
        assert.deepEqual(priorResult, { kind: 'enter', messages: prior.admitted }, label);
        await stream(prior.admitted);
        assert.equal(chunks.at(-1)?.type, 'finish', label);
        assert.equal(chunks.at(-1)?.reason.kind, 'stop', label);
        chunks.length = 0;
      }
      if (continuation.abortPriorSignal) ac.abort();
      const finalAdmitted = continuation.finalAdmitted ?? messages;
      const finalSignal = continuation.finalSignal ?? ac.signal;
      const result = await preStep(finalAdmitted, continuation.turn ?? 5, finalSignal, continuation.step);
      assert.deepEqual(result, { kind: 'enter', messages: finalAdmitted }, label);
      assert.equal(nextCalls, (continuation.priorHuman ? 1 : 0) + (continuation.priorSteps?.length ?? 0) + 1, label);
      if (expected === 'answer') {
        await assert.doesNotReject(() => stream(messages, finalSignal), label);
        assert.equal(chunks.at(-1)?.reason.kind, 'stop', label);
        assert.equal(calls.length, 0, label);
      } else if (expected === 'stop') {
        await assert.doesNotReject(() => stream(messages, finalSignal), label);
        assert.equal(chunks.at(-1)?.type, 'finish', label);
        assert.equal(chunks.at(-1)?.reason.kind, 'stop', label);
        assert.equal(calls.length, 1, label);
        assert.equal(calls[0][0], 'sess_parent', label);
        if (continuation.progress) {
          assert.equal(turnIndex, 1, label);
          assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), continuation.progress, label);
        }
      } else {
        await assert.rejects(() => stream(messages, finalSignal), err => err?.code === 'EMPTY_RESPONSE', label);
        if (listError) assert.equal(calls.length, 1, label);
      }
      assert.deepEqual(agent.inbox, before, label);
      await env.adapters[0].adapter.dispose?.();
      env.dispose();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('a same-step retry keeps live steering closed until a real pre-step', { timeout: 10000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-retry-seal-'));
  try {
    const steers = [], admitted = [];
    let currentTurnId, turns = 0;
    const releaseFirst = Promise.withResolvers();
    const sub = mockSubprocess((msg, stdout) => {
      const reply = result => stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
      const event = (method, params) => stdout.write(`${JSON.stringify({ method, params })}\n`);
      if (msg.method === 'account/read') reply({ account: { type: 'apiKey' } });
      else if (msg.method === 'model/list') reply({ data: [{ model: 'gpt-5-codex', inputModalities: ['text', 'image'] }], nextCursor: null });
      else if (msg.method === 'thread/start') reply({ thread: { id: 'thr_retry', ephemeral: true }, model: msg.params.model, modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } });
      else if (msg.method === 'thread/delete' || msg.method === 'thread/inject_items') reply({});
      else if (msg.method === 'turn/steer') { steers.push(msg.params); reply({ turnId: currentTurnId }); }
      else if (msg.method === 'turn/start') {
        const turnId = `turn_retry_${++turns}`;
        currentTurnId = turnId;
        reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
        queueMicrotask(() => {
          event('item/agentMessage/delta', { threadId: 'thr_retry', turnId, itemId: 'm_retry', delta: 'ok' });
          const done = () => event('turn/completed', { threadId: 'thr_retry', turn: { id: turnId, status: 'completed', items: [] } });
          if (turns === 1) releaseFirst.promise.then(done); else done();
        });
      }
    });
    const q = { 'next-turn': [], 'next-step': [] };
    const agent = {
      id: 'agent_retry',
      session: { id: 'sess_retry', append: (type, message) => admitted.push(message.id) },
      inbox: {
        get nextTurn() { return q['next-turn']; }, get nextStep() { return q['next-step']; },
        append(target, message) { const copy = structuredClone(message); q[target].push(copy); env.listeners.get('agent/inbox/inserted')?.({ agent, message: copy }); },
        remove(id) { for (const queue of [q['next-step'], q['next-turn']]) { const at = queue.findIndex(m => m.id === id); if (at >= 0) { queue.splice(at, 1); return true; } } return false; },
      },
    };
    const env = mockCtx(sub, { agents: { get: sid => (sid === 'sess_retry' ? agent : undefined) } });
    apply(env.ctx, { executable: '/bin/codex', codexHome: home, transport: 'auto' });
    const ac = new AbortController();
    const user = { id: 'm_user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] };
    const preStep = messages => env.listeners.get('agent/pre-step')(
      { agent, modelSelection: { provider: 'codex-cli-native' }, turn: 1, signal: ac.signal },
      async () => ({ kind: 'enter', messages }),
    );
    const options = { provider: 'codex-cli-native', model: 'gpt-5-codex', sessionId: 'sess_retry', signal: ac.signal, messages: [user] };
    const rpc = id => ({ id, role: 'user', source: { kind: 'user', rpcId: `rpc-${id}` }, content: [{ type: 'text', text: id }] });
    const run = async () => {
      const adapter = env.adapters.at(-1).adapter;
      for await (const chunk of adapter.stream(options)) void chunk;
    };

    await preStep([user]);
    const first = env.adapters[0].adapter.stream(options)[Symbol.asyncIterator]();
    for (let next = await first.next(); !next.done && next.value?.type !== 'block-start'; next = await first.next());
    agent.inbox.append('next-step', rpc('ui_steer'));
    releaseFirst.resolve();
    while (!(await first.next()).done) { /* drain */ }
    assert.equal(steers.length, 0);
    assert.deepEqual(q['next-step'].map(message => message.id), ['ui_steer']);

    await run(); // same-step retry (no new pre-step) must not reopen live steering
    assert.equal(steers.length, 0);
    assert.deepEqual(q['next-step'].map(message => message.id), ['ui_steer']);

    apply(env.ctx, { executable: '/bin/codex', codexHome: home, transport: 'auto' }); // simulate tracker reload
    await run(); // no pre-step in the new tracker must not reopen live steering
    assert.equal(steers.length, 0);
    assert.deepEqual(q['next-step'].map(message => message.id), ['ui_steer']);

    agent.inbox.remove('ui_steer');
    await preStep([]); // same turn/signal, empty batch, real pre-step opens a fresh step
    agent.inbox.append('next-step', rpc('next_steer'));
    await run();
    assert.equal(steers.length, 1);
    assert.match(JSON.stringify(steers[0].input), /next_steer/);
    assert.deepEqual(q['next-step'], []);
    assert.deepEqual(admitted, ['next_steer']); // confirmed and recorded exactly once
    await env.adapters[0].adapter.dispose?.();
    env.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('agent/pre-step admitted batch ids protect every current user message on a fresh replay', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-batch-'));
  try {
    const turns = [], injected = [], reads = [], readTargets = [];
    const sub = mockSubprocess((msg, stdout) => {
      const reply = result => stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
      const event = (method, params) => stdout.write(`${JSON.stringify({ method, params })}\n`);
      if (msg.method === 'account/read') reply({ account: { type: 'apiKey' } });
      else if (msg.method === 'model/list') reply({ data: [{ model: 'gpt-5-codex', inputModalities: ['text', 'image'] }], nextCursor: null });
      else if (msg.method === 'thread/start') {
        reply({
          thread: { id: 'thr_batch', ephemeral: true }, model: msg.params.model,
          modelProvider: 'openai', approvalPolicy: 'never',
          sandbox: { type: 'readOnly', networkAccess: false },
        });
      } else if (msg.method === 'thread/inject_items') {
        injected.push(...msg.params.items);
        reply({});
      } else if (msg.method === 'thread/delete') reply({});
      else if (msg.method === 'turn/start') {
        turns.push(msg.params);
        reply({ turn: { id: 'turn_batch', status: 'inProgress', items: [] } });
        queueMicrotask(() => {
          event('item/agentMessage/delta', { threadId: 'thr_batch', turnId: 'turn_batch', itemId: 'm_batch', delta: 'ok' });
          event('turn/completed', { threadId: 'thr_batch', turn: { id: 'turn_batch', status: 'completed', items: [] } });
        });
      }
    });
    const agent = { id: 'agent_batch', session: { id: 'sess_batch' } };
    const env = mockCtx(sub, {
      agents: {
        get: sid => (sid.startsWith('sess_batch')
          ? agent : undefined),
      },
      attachments: {
        imageHostPath: ref => (ref.attachmentId.startsWith('local') ? `/host/${ref.attachmentId}.png` : undefined),
        async readImageRequest(ref, target) {
          reads.push(ref.attachmentId);
          readTargets.push(target);
          if (ref.attachmentId.startsWith('local')) throw new Error('read unavailable');
          if (ref.attachmentId.startsWith('missing')) throw new Error('attachment gone');
          return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
        },
      },
    });
    apply(env.ctx, { executable: '/bin/codex', codexHome: home, transport: 'auto' });
    const reminder = '<system-reminder>runtime-context</system-reminder>';
    const user = (id, text, extra = []) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }, ...extra] });
    const notice = id => ({ id, role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: reminder }] });
    const preStep = (turn, signal, messages) => env.listeners.get('agent/pre-step')(
      { agent, modelSelection: { provider: 'codex-cli-native' }, turn, signal },
      async () => ({ kind: 'enter', messages }),
    );
    const stream = async (sessionId, signal, messages) => {
      injected.length = 0;
      reads.length = 0;
      const chunks = [];
      for await (const chunk of env.adapters[0].adapter.stream({
        provider: 'codex-cli-native', model: 'gpt-5-codex', sessionId, signal, messages,
      })) chunks.push(chunk);
      assert.equal(chunks.at(-1)?.reason?.kind, 'stop');
      return { text: turns.at(-1).input[0].text, injected: [...injected], reads: [...reads] };
    };
    const ac = new AbortController();
    const messages = [user('m_a', 'A请求文本'), user('m_b', 'B请求文本'), notice('m_r')];
    await preStep(1, ac.signal, messages);
    // Wrong step signal cannot reuse the admission batch; the matching signal keeps A+B+reminder.
    assert.equal((await stream('sess_batch_mismatch', new AbortController().signal, messages)).text,
      `B请求文本\n\n${reminder}`);
    assert.equal((await stream('sess_batch', ac.signal, messages)).text,
      `A请求文本\n\nB请求文本\n\n${reminder}`);
    // One merged tool continuation: A(image+long text) + B(/demo) + skill instructions +
    // model-switch notice + tool call/result + confirmed live-steer C + second tool call/result +
    // context snapshot, with batch ids A/B/C carried across the reminder-only continuation
    // pre-step. C sits after T1/result, so the open round must cross both tool rounds to keep A.
    const two = new AbortController();
    const longA = 'A长文：' + '中'.repeat(100_000);
    const skillText = '# skill instructions\nUse the checklist.';
    const modelText = '[model changed: assistant turns above this point were generated by openai/gpt-4o; the session continues with openai/gpt-5-codex]';
    const snapshotText = 'tmux pane context';
    const a2 = user('m_a2', longA, [{ type: 'image', attachment: { attachmentId: 'pic_a', name: 'a.png' } }]);
    const b2 = user('m_b2', '/demo');
    const c2 = user('m_c2', 'C插话文本');
    const skill = { id: 'm_s', role: 'user', source: { kind: 'skill-invocation', name: 'demo', form: 'instructions' }, content: [{ type: 'text', text: skillText }] };
    const modelSwitch = { id: 'm_n', role: 'user', source: { kind: 'model-selection', form: 'notice', summary: 'gpt-4o → gpt-5-codex' }, content: [{ type: 'text', text: modelText }] };
    const snapshot = { id: 'm_p', role: 'user', source: { kind: 'tmux-context', form: 'snapshot', sections: [{ name: 'tmux-context', text: snapshotText }] }, content: [{ type: 'text', text: snapshotText }] };
    const toolCall = { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] };
    const toolResult = { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'skill tool result' }] };
    const toolCall2 = { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"cmd":"pwd"}' }] };
    const toolResult2 = { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'second tool result' }] };
    // Seed the same-turn host admission ids A/B/C (C represents the live-steer input).
    await preStep(2, two.signal, [a2, b2, c2, skill, modelSwitch]);
    await preStep(2, two.signal, [snapshot]);
    const run = await stream('sess_batch_two', two.signal, [
      a2, b2, skill, modelSwitch, toolCall, toolResult, c2, toolCall2, toolResult2, snapshot,
    ]);
    assert.deepEqual(run.reads, ['pic_a']);
    assert.equal(run.injected[0].content[1].type, 'input_image');
    assert.deepEqual(run.injected.map(item => item.type === 'message'
      ? item.content[0].text
      : item.type === 'function_call' ? `call:${item.call_id}` : `result:${item.call_id}:${item.output}`), [
      `${longA}\n[Image #1: a.png]`,
      '/demo',
      skillText,
      modelText,
      'call:c1',
      'result:c1:skill tool result',
      'C插话文本',
      'call:c2',
      'result:c2:second tool result',
      snapshotText,
    ]);
    // A completed answer stays a boundary: the carried batch and generic notices are history only.
    const four = new AbortController();
    await preStep(4, four.signal, [a2, b2, skill, modelSwitch, snapshot]);
    const done = await stream('sess_batch_done', four.signal, [
      a2, b2, skill, modelSwitch, snapshot,
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, notice('m_r4'),
    ]);
    assert.deepEqual(done.reads, []);
    assert.equal(done.text, reminder);
    const doneHistory = JSON.stringify(done.injected);
    assert.ok(doneHistory.includes('[Image #1: a.png]'));
    for (const text of [skillText, modelText, snapshotText]) {
      assert.equal(done.injected.filter(item => item.type === 'message' && item.content[0]?.text === text).length, 1);
    }
    // Same-batch DSH subagent input rides with the admitted human image request without becoming
    // a system reminder; without admission or after a completed answer it stays a boundary.
    const relay = (text, extra = [], id = 'm_relay') => ({ id, role: 'user', content: [{ type: 'text', text: '[子代理消息]' }, { type: 'text', text }, ...extra],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sess_child' } });
    const settled = text => ({ id: 'm_settled', role: 'user', content: [{ type: 'text', text }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: 'sess_child' } });
    const time = { id: 'm_time', role: 'user', source: { kind: 'time-context', form: 'snapshot' }, content: [{ type: 'text', text: 'time' }] };
    const aSub = user('m_sub', '图片请求正文', [{ type: 'image', attachment: { attachmentId: 'pic_sub', name: 'sub.png' } }]);
    const noticeText = '子代理完成正文', relayText = '多块中继正文';
    for (const [name, message, body] of [['notice', settled(noticeText), noticeText], ['relay', relay(relayText), `[子代理消息]\n${relayText}`]]) {
      const messages = [aSub, message, time], signal = new AbortController();
      await preStep(5, signal.signal, messages);
      const out = await stream(`sess_batch_sub_${name}`, signal.signal, messages);
      assert.deepEqual([out.reads, out.injected, out.text, turns.at(-1).input.map(p => p.type)],
        [['pic_sub'], [], `图片请求正文\n[Image #1: sub.png]\n\n${body}\n\ntime`, ['text', 'image']], name);
    }
    const roundSignal = new AbortController();
    await preStep(6, roundSignal.signal, [aSub]);
    await preStep(6, roundSignal.signal, [settled(noticeText)]);
    const round = await stream('sess_batch_sub_round', roundSignal.signal, [aSub, settled(noticeText), toolCall, toolResult]);
    assert.deepEqual(round.reads, ['pic_sub']);
    assert.equal(round.text, 'Continue the conversation from the replayed history above.');
    assert.deepEqual(round.injected.map(item => item.type === 'message'
      ? item.content.map(part => part.type === 'input_text' ? part.text : part.type)
      : item.type === 'function_call' ? `call:${item.call_id}` : `result:${item.output}`), [
      ['图片请求正文\n[Image #1: sub.png]', 'input_image'], [noticeText], 'call:c1', 'result:skill tool result',
    ]);
    // A later relay after an unfinished admitted tool round stays current input: the protected
    // earlier round keeps A/tool images, while relay images use the tail serializer in order.
    const imageBlock = id => ({ type: 'image', attachment: { attachmentId: id, name: `${id}.png` } });
    const toolImage = { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'tool with image' }, imageBlock('pic_tool')] };
    const relaySignal = new AbortController();
    const tailRun = [aSub, toolCall, toolImage, relay('第一条中继', [imageBlock('pic_relay')], 'm_relay_1'), time, relay('第二条中继', [], 'm_relay_2')];
    await preStep(9, relaySignal.signal, [aSub]);
    await preStep(9, relaySignal.signal, [tailRun[3], time, tailRun[5]]);
    const relayed = await stream('sess_batch_sub_tail', relaySignal.signal, tailRun);
    assert.deepEqual([...relayed.reads].sort(), ['pic_relay', 'pic_sub', 'pic_tool']);
    assert.deepEqual(relayed.injected.map(item => item.type), ['message', 'function_call', 'function_call_output']);
    assert.deepEqual([relayed.injected[1].call_id, relayed.injected[2].call_id], ['c1', 'c1']);
    assert.equal(relayed.injected[0].content[1].type, 'input_image');
    assert.ok(relayed.injected[2].output.some(part => part.type === 'input_image'));
    assert.deepEqual(turns.at(-1).input.map(part => part.type), ['text', 'image']);
    assert.equal(turns.at(-1).input[0].text,
      '[子代理消息]\n第一条中继\n[Image #1: pic_relay.png]\n\ntime\n\n[子代理消息]\n第二条中继');
    assert.equal(JSON.stringify(relayed.injected).includes('第一条中继'), false);
    const localSignal = new AbortController();
    const localRelay = relay('本地图片中继', [imageBlock('local_relay')]);
    await preStep(10, localSignal.signal, [aSub, localRelay]);
    const localRun = await stream('sess_batch_sub_local', localSignal.signal, [aSub, toolCall, toolResult, localRelay, time]);
    assert.deepEqual([...localRun.reads].sort(), ['local_relay', 'pic_sub']);
    assert.equal(turns.at(-1).input.some(part => part.type === 'localImage' && part.path === '/host/local_relay.png'), true);
    const missingSignal = new AbortController();
    const missingRelay = relay('缺失图片中继', [imageBlock('missing_relay')]);
    await preStep(11, missingSignal.signal, [aSub, missingRelay]);
    await assert.rejects(stream('sess_batch_sub_missing', missingSignal.signal, [aSub, toolCall, toolResult, missingRelay, time]),
      err => err.code === 'CODEX_REQUEST_REJECTED' && /Image attachment could not be loaded/.test(err.message));
    // Same-batch leading relay + human, with trailing pure tool-registry metadata.
    const toolRegistryMeta = { role: 'developer', source: { kind: 'tool-registry' },
      content: [{ type: 'tool-addition', toolName: 'x' }, { type: 'tool-removal', toolName: 'y' }] };
    const oldRelay = relay('旧中继正文', [imageBlock('pic_old')], 'm_relay_old');
    const leadRelay = relay('前置中继正文', [imageBlock('pic_lead')], 'm_relay_lead');
    const leadHuman = user('m_human_lead', '同批真人正文', [imageBlock('pic_human')]);
    const leadSignal = new AbortController();
    await preStep(12, leadSignal.signal, [leadRelay, leadHuman]);
    const leadRun = await stream('sess_batch_sub_lead', leadSignal.signal, [oldRelay, leadRelay, leadHuman, toolRegistryMeta]);
    assert.deepEqual([...leadRun.reads].sort(), ['pic_human', 'pic_lead']);
    assert.equal(leadRun.text, '[子代理消息]\n前置中继正文\n[Image #1: pic_lead.png]\n\n同批真人正文\n[Image #2: pic_human.png]');
    assert.ok(JSON.stringify(leadRun.injected).includes('旧中继正文'));
    assert.equal(JSON.stringify(turns.at(-1).input).includes('旧中继正文'), false);
    const leadRoundSignal = new AbortController();
    await preStep(13, leadRoundSignal.signal, [leadRelay, leadHuman]);
    const leadRound = await stream('sess_batch_sub_lead_round', leadRoundSignal.signal, [leadRelay, leadHuman, toolCall, toolResult, toolRegistryMeta]);
    assert.deepEqual([...leadRound.reads].sort(), ['pic_human', 'pic_lead']);
    assert.deepEqual(leadRound.injected.map(item => item.type), ['message', 'message', 'function_call', 'function_call_output']);
    assert.equal(leadRound.injected[0].content[1].type, 'input_image');
    assert.equal(leadRound.injected[1].content[1].type, 'input_image');
    assert.deepEqual([leadRound.injected[2].call_id, leadRound.injected[3].call_id], ['c1', 'c1']);
    const realDeveloper = { role: 'developer', content: [{ type: 'text', text: '真实开发者文本' }] };
    const developerSignal = new AbortController();
    await preStep(15, developerSignal.signal, [aSub]);
    const developerBoundary = await stream('sess_batch_sub_developer', developerSignal.signal, [aSub, toolRegistryMeta, realDeveloper]);
    assert.deepEqual(developerBoundary.reads, []);
    assert.ok(JSON.stringify(developerBoundary.injected).includes('真实开发者文本'));
    const metaOnlySignal = new AbortController();
    await preStep(14, metaOnlySignal.signal, [aSub]);
    const metaOnly = await stream('sess_batch_sub_meta_only', metaOnlySignal.signal,
      [aSub, { role: 'assistant', content: [{ type: 'text', text: 'answered' }] }, toolRegistryMeta]);
    assert.deepEqual(metaOnly.reads, []);
    assert.ok(JSON.stringify(metaOnly.injected).includes('[Image #1: sub.png]'));
    const [noIdsSignal, answeredSignal] = [new AbortController(), new AbortController()];
    await preStep(7, noIdsSignal.signal, [settled(noticeText)]);
    const unadmitted = await stream('sess_batch_sub_unadmitted', noIdsSignal.signal, [aSub, settled(noticeText), time]);
    const answeredMessages = [aSub, { role: 'assistant', content: [{ type: 'text', text: 'answered' }] }, settled(noticeText), time];
    await preStep(8, answeredSignal.signal, answeredMessages);
    const answered = await stream('sess_batch_sub_answered', answeredSignal.signal, answeredMessages);
    for (const [name, out] of [
      ['unadmitted', unadmitted],
      ['answered', answered],
    ]) {
      assert.deepEqual([out.reads, out.text], [[], `${noticeText}\n\ntime`], name);
      assert.equal(out.injected.some(item => item.type === 'message' && item.content.some(part => part.type === 'input_image')), false, name);
      assert.ok(JSON.stringify(out.injected).includes('[Image #1: sub.png]'), name);
    }

    // A lone admitted relay after an old unadmitted human/tool round stays current; old tools stay history.
    const afterToolSignal = new AbortController();
    const afterToolRelay = relay('旧工具后新中继', [imageBlock('pic_after_tool')], 'm_relay_after_tool');
    await preStep(19, afterToolSignal.signal, [afterToolRelay]);
    const afterTool = await stream('sess_batch_sub_after_tool', afterToolSignal.signal,
      [aSub, toolCall, toolImage, afterToolRelay, time]);
    assert.deepEqual(afterTool.reads, ['pic_after_tool']);
    assert.equal(afterTool.text, '[子代理消息]\n旧工具后新中继\n[Image #1: pic_after_tool.png]\n\ntime');
    assert.ok(JSON.stringify(afterTool.injected).includes('tool with image') && JSON.stringify(afterTool.injected).includes('[Image #1: pic_tool.png]'));
    // A pure relay batch with settled notice and snapshot stays current; the old relay image stays history.
    const pureSignal = new AbortController();
    const pureRelay = relay('本批带图中继正文', [imageBlock('pic_pure_new')], 'm_relay_pure');
    const secondSettled = { ...settled('第二条完成通知'), id: 'm_settled_pure' };
    await preStep(16, pureSignal.signal, [pureRelay, secondSettled, time]);
    const pure = await stream('sess_batch_sub_pure_relay', pureSignal.signal,
      [oldRelay, pureRelay, secondSettled, snapshot, time]);
    assert.deepEqual(pure.reads, ['pic_pure_new']);
    assert.equal(pure.text, '[子代理消息]\n本批带图中继正文\n[Image #1: pic_pure_new.png]\n\n第二条完成通知\n\ntmux pane context\n\ntime');
    assert.ok(JSON.stringify(pure.injected).includes('旧中继正文') && !JSON.stringify(pure.injected).includes('本批带图中继正文'));
    // Tool-spanning pure batches protect front/tool images; trailing relay/settled or an admitted human tail stays current.
    const chainRelayFirst = relay('第一步纯中继正文', [imageBlock('pic_chain_first')], 'm_relay_chain_first');
    const chainToolCall = { role: 'assistant', content: [{ type: 'tool-call', id: 'c_chain', name: 'bash', arguments: '{"cmd":"echo chain"}' }] };
    const chainToolImage = { role: 'tool', toolCallId: 'c_chain', content: [{ type: 'text', text: 'chain tool with image' }, imageBlock('pic_chain_tool')] };
    const chainRelaySecond = relay('第二步纯中继正文', [imageBlock('pic_chain_back')], 'm_relay_chain_second');
    const chainSettled = { ...settled('第一条完成通知'), id: 'm_settled_chain' };
    const humanAfterTool = user('m_human_after_tool', '真人插入正文');
    const relayAfterHuman = relay('真人后相邻中继', [], 'm_relay_after_human');
    const toolRoundBase = [aSub, toolCall, toolImage, chainRelayFirst, chainToolCall, chainToolImage];
    for (const [name, turn, admittedTail, tail, expectedReads, expectedText, expectedInputTypes, excludedInjectedText] of [
      ['relay_after_tool', 18, [chainRelaySecond, chainSettled], [chainRelaySecond, chainSettled, time],
        ['pic_chain_back', 'pic_chain_first', 'pic_chain_tool'],
        '[子代理消息]\n第二步纯中继正文\n[Image #1: pic_chain_back.png]\n\n第一条完成通知\n\ntime',
        ['text', 'image'], '第二步纯中继正文'],
      ['human_after_tool', 21, [humanAfterTool, relayAfterHuman], [humanAfterTool, relayAfterHuman, snapshot, time],
        ['pic_chain_first', 'pic_chain_tool'],
        '真人插入正文\n\n[子代理消息]\n真人后相邻中继\n\ntmux pane context\n\ntime',
        ['text'], '真人插入正文'],
    ]) {
      const signal = new AbortController();
      await preStep(turn, signal.signal, [chainRelayFirst]);
      await preStep(turn, signal.signal, admittedTail);
      const run = await stream(`sess_batch_sub_${name}`, signal.signal, [...toolRoundBase, ...tail]);
      assert.deepEqual([...run.reads].sort(), expectedReads, name);
      assert.equal(run.text, expectedText, name);
      assert.deepEqual(turns.at(-1).input.map(part => part.type), expectedInputTypes, name);
      const injected = JSON.stringify(run.injected);
      assert.ok(injected.includes('[Image #1: sub.png]') && injected.includes('[Image #1: pic_tool.png]'), name);
      assert.ok(injected.includes('第一步纯中继正文') && injected.includes('chain tool with image'), name);
      assert.ok(injected.indexOf('第一步纯中继正文') < injected.indexOf('chain tool with image'), name);
      assert.equal(injected.match(/input_image/g)?.length, 2, name);
      assert.equal(injected.includes(excludedInjectedText), false, name);
    }
    // Same-turn nextStep relays after a completed answer stay current without reviving the earlier human.
    const sameTurnSignal = new AbortController();
    const sameTurnRelayFirst = relay('同回合新中继一', [imageBlock('pic_same_turn_first')], 'm_relay_same_turn_1');
    const sameTurnRelaySecond = relay('同回合新中继二', [], 'm_relay_same_turn_2');
    await preStep(20, sameTurnSignal.signal, [aSub]);
    await preStep(20, sameTurnSignal.signal, [sameTurnRelayFirst, sameTurnRelaySecond]);
    const sameTurn = await stream('sess_batch_sub_same_turn', sameTurnSignal.signal,
      [aSub, { role: 'assistant', content: [{ type: 'text', text: 'completed' }] }, sameTurnRelayFirst, sameTurnRelaySecond, snapshot]);
    assert.deepEqual(sameTurn.reads, ['pic_same_turn_first']);
    assert.equal(sameTurn.text,
      '[子代理消息]\n同回合新中继一\n[Image #1: pic_same_turn_first.png]\n\n[子代理消息]\n同回合新中继二\n\ntmux pane context');
    const sameInjected = JSON.stringify(sameTurn.injected);
    assert.ok(sameInjected.includes('completed') && sameInjected.includes('[Image #1: sub.png]') && !sameInjected.includes('同回合新中继一'));
    // Same-turn human follow-up after an unfinished admitted round keeps A/tool images protected.
    const followSignal = new AbortController();
    const followReminder = notice('m_follow_reminder');
    await preStep(30, followSignal.signal, [aSub]);
    await preStep(30, followSignal.signal, [leadHuman, followReminder]);
    const follow = await stream('sess_batch_follow', followSignal.signal,
      [oldRelay, aSub, toolCall, toolImage, leadHuman, followReminder]);
    assert.deepEqual([...follow.reads].sort(), ['pic_human', 'pic_sub', 'pic_tool']);
    assert.equal(follow.text, `同批真人正文\n[Image #1: pic_human.png]\n\n${reminder}`);
    assert.deepEqual(turns.at(-1).input.map(part => part.type), ['text', 'image']);
    const followInjected = JSON.stringify(follow.injected);
    assert.equal((followInjected.match(/"type":"input_image"/g) ?? []).length, 2);
    assert.ok(followInjected.includes('旧中继正文') && followInjected.includes('[Image #1: pic_old.png]')
      && !followInjected.includes('同批真人正文'));
    // A same-turn human supplement followed by more tools stays one protected round without resending B.
    const continued = await stream('sess_batch_follow_continue', followSignal.signal,
      [oldRelay, aSub, toolCall, toolImage, leadHuman, followReminder, chainToolCall, chainToolImage]);
    assert.deepEqual([...continued.reads].sort(), ['pic_chain_tool', 'pic_human', 'pic_sub', 'pic_tool']);
    assert.equal(continued.text, 'Continue the conversation from the replayed history above.');
    const continuedInjected = JSON.stringify(continued.injected);
    assert.equal((continuedInjected.match(/"type":"input_image"/g) ?? []).length, 4);
    assert.equal(continuedInjected.split('同批真人正文').length - 1, 1);
    // A completed answer stays a boundary: B alone is current and A's image is history only.
    const doneFollow = await stream('sess_batch_follow_done', followSignal.signal,
      [aSub, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, leadHuman, followReminder]);
    assert.deepEqual(doneFollow.reads, ['pic_human']);
    assert.equal((JSON.stringify(doneFollow.injected).match(/"type":"input_image"/g) ?? []).length, 0);
    // An unadmitted plugin-context image between admitted humans stays history and is never read.
    const pluginContext = { id: 'm_plugin_context', role: 'user', source: { kind: 'plugin-context' },
      content: [{ type: 'text', text: '插件上下文' }, imageBlock('pic_plugin_context')] };
    const pluginBlocked = await stream('sess_batch_plugin_context', followSignal.signal,
      [aSub, pluginContext, leadHuman]);
    assert.deepEqual(pluginBlocked.reads, ['pic_human']);
    assert.equal((JSON.stringify(pluginBlocked.injected).match(/"type":"input_image"/g) ?? []).length, 0);
    assert.ok(JSON.stringify(pluginBlocked.injected).includes('[Image #1: pic_plugin_context.png]'));
    // A recognized reminder between admitted humans still joins the current tail.
    const keptReminder = await stream('sess_batch_reminder_between', followSignal.signal,
      [aSub, notice('m_between_reminder'), leadHuman]);
    assert.deepEqual([...keptReminder.reads].sort(), ['pic_human', 'pic_sub']);
    // A new signal cannot inherit A's admission; B alone stays current and A's image stays history.
    await preStep(33, new AbortController().signal, [aSub]);
    const signalSplit = new AbortController();
    await preStep(33, signalSplit.signal, [leadHuman, followReminder]);
    const split = await stream('sess_batch_follow_signal', signalSplit.signal,
      [aSub, toolCall, toolImage, leadHuman, followReminder]);
    assert.deepEqual(split.reads, ['pic_human']);
    assert.equal((JSON.stringify(split.injected).match(/"type":"input_image"/g) ?? []).length, 0);
    // PTC deferred images are admitted context like relays: keep the current round's images once.
    const ptc = (id, image) => ({ id, role: 'user', source: { kind: 'ptc-mode' }, content: [imageBlock(image)] });
    const ptcTwo = [ptc('m_ptc_a', 'pic_ptc_a'), ptc('m_ptc_b', 'pic_ptc_b')];
    const ptcFollow = user('m_ptc_follow', 'PTC 后真人追问');
    const ptcSignal = new AbortController();
    await preStep(40, ptcSignal.signal, [aSub]);
    await preStep(40, ptcSignal.signal, [...ptcTwo, ptcFollow]);
    readTargets.length = 0;
    const ptcRun = await stream('sess_batch_ptc', ptcSignal.signal,
      [aSub, toolCall, toolImage, chainToolCall, chainToolImage, ...ptcTwo, ptcFollow]);
    assert.deepEqual([...ptcRun.reads].sort(), ['pic_chain_tool', 'pic_ptc_a', 'pic_ptc_b', 'pic_sub', 'pic_tool']);
    assert.equal(ptcRun.text, '[Image #1: pic_ptc_a.png]\n\n[Image #2: pic_ptc_b.png]\n\nPTC 后真人追问');
    assert.equal((JSON.stringify(ptcRun.injected).match(/"type":"input_image"/g) ?? []).length, 3);
    assert.equal(JSON.stringify(ptcRun.injected).includes('pic_ptc_a'), false);
    assert.ok(readTargets.every(target => target.maxImageBytes === 2_000_000));
    // Completed answers and unadmitted PTC sources stay history without reviving old images.
    for (const [name, batches, body, marker] of [
      ['done', [ptcTwo, [ptcFollow]], [aSub, toolCall, toolImage, ...ptcTwo, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, ptcFollow], '[Image #1: pic_ptc_a.png]'],
      ['unknown', [[ptcFollow]], [aSub, toolCall, toolImage, ptc('m_ptc_unknown', 'pic_ptc_unknown'), ptcFollow], '[Image #1: pic_ptc_unknown.png]'],
    ]) {
      const signal = new AbortController();
      await preStep(41, signal.signal, [aSub]);
      for (const batch of batches) await preStep(41, signal.signal, batch);
      const run = await stream(`sess_batch_ptc_${name}`, signal.signal, body);
      assert.deepEqual(run.reads, [], name);
      assert.equal((JSON.stringify(run.injected).match(/"type":"input_image"/g) ?? []).length, 0, name);
      assert.ok(JSON.stringify(run.injected).includes(marker), name);
    }
    await env.adapters[0].adapter.dispose?.();
    env.dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
