import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { connectCodex } from '../src/rpc.js';

// Deliberately synthetic: proves the launcher-provided version is forwarded verbatim.
const CODEX_VERSION = '9.8.7-synthetic-fixture';

function fixture(handler) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const sent = [];
  let input = '';
  stdin.on('data', chunk => {
    input += chunk;
    let index;
    while ((index = input.indexOf('\n')) >= 0) {
      const message = JSON.parse(input.slice(0, index)); input = input.slice(index + 1);
      sent.push(message); handler?.(message, stdout);
    }
  });
  const handle = { stdin, stdout, stderr, done, terminate() { finish({ exitCode: 0, signal: null }); } };
  return { subprocess: { spawn(spec) { assert.equal(spec.stdio.stdout, 'pipe'); return handle; } }, stdout, stderr, sent, handle };
}
const init = (message, stdout) => {
  if (message.method === 'initialize') stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\n');
};
const connect = f => connectCodex({ subprocess: f.subprocess, argv: ['codex', 'app-server'], cwd: '/', env: {}, codexVersion: CODEX_VERSION });

test('initialize, early ordered UTF-8 notifications and response', async () => {
  const f = fixture((message, stdout) => {
    if (message.method === 'initialize') {
      const bytes = Buffer.from(JSON.stringify({ method: 'event', params: { text: '你好' } }) + '\n' + JSON.stringify({ id: message.id, result: {} }) + '\n');
      const i = bytes.indexOf(Buffer.from('你')) + 1;
      stdout.write(bytes.subarray(0, i)); stdout.write(bytes.subarray(i));
    } else if (message.method === 'turn/start') {
      stdout.write(JSON.stringify({ method: 'event', params: { text: 'next' } }) + '\n');
      stdout.write(JSON.stringify({ id: message.id, result: { ok: true } }) + '\n');
    }
  });
  const client = await connect(f);
  const got = []; client.subscribe(n => got.push(n.params.text));
  assert.deepEqual(await client.request('turn/start'), { ok: true });
  assert.deepEqual(got, ['你好', 'next']);
  assert.deepEqual(f.sent[0].params.clientInfo, { name: 'Codex Desktop', title: 'Codex Desktop', version: CODEX_VERSION });
  assert.equal(f.sent[1].method, 'initialized');
  await client.close(); assert.match((await client.closed).message, /closed/);
  await client.close();
});

test('unsolicited server request is denied and fails closed immediately', async () => {
  const f = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'turn/start') {
      stdout.write(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 'server-1', params: {} }) + '\n');
    }
  });
  const client = await connect(f);
  await assert.rejects(client.request('turn/start'), /unsupported interactive action/);
  assert.equal(f.sent.find(x => x.id === 'server-1').error.code, -32601);
  assert.match((await client.closed).message, /unsupported interactive action/);
});

test('malformed output and timeout safely close pending requests', async () => {
  const f = fixture(init); const client = await connect(f);
  const pending = client.request('test'); f.stdout.write('{secret\n');
  await assert.rejects(pending, /Invalid Codex protocol/);
  assert.doesNotMatch((await client.closed).message, /secret/);
  const g = fixture(init); const other = await connect(g);
  await assert.rejects(other.request('slow', {}, 10), /timed out/);
  assert.match((await other.closed).message, /timed out/);
});

test('abort, stream failure and spawn failure are sanitized', async () => {
  const controller = new AbortController(); const f = fixture(init);
  const client = await connectCodex({ subprocess: f.subprocess, argv: ['x'], cwd: '/', codexVersion: CODEX_VERSION, signal: controller.signal });
  const pending = client.request('pending'); controller.abort();
  await assert.rejects(pending, /cancelled/); assert.match((await client.closed).message, /cancelled/);
  const g = fixture(init); const c = await connect(g);
  g.handle.stdin.emit('error', new Error('secret')); assert.doesNotMatch((await c.closed).message, /secret/);
  await assert.rejects(connect({ subprocess: { spawn() { throw new Error('secret'); } } }), /failed to start/);
});

test('initialize failure awaits child exit before rejecting, and aborts are not masked', async () => {
  let exited = false, stdinEnded = false;
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  stdin.on('end', () => { stdinEnded = true; });
  stdin.on('data', chunk => {
    const line = chunk.toString().trim();
    if (!line) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') stdout.write(JSON.stringify({ id: msg.id, error: { code: -1 } }) + '\n');
  });
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const slowSub = {
    spawn() {
      return {
        stdin, stdout, stderr, done,
        terminate() { setTimeout(() => { exited = true; finish({ exitCode: 1, signal: null }); }, 20); },
      };
    },
  };
  await assert.rejects(connect({ subprocess: slowSub }), err => {
    assert.match(err.message, /Codex RPC failed/);
    assert.equal(err.code, 'CODEX_REQUEST_REJECTED');
    return true;
  });
  assert.equal(exited, true);
  assert.equal(stdinEnded, true);

  const pre = new AbortController(); pre.abort();
  await assert.rejects(connectCodex({ subprocess: { spawn() { throw new Error('unexpected'); } }, argv: ['x'], cwd: '/', signal: pre.signal }), { name: 'AbortError' });

  let spawnedWithoutVersion = false;
  await assert.rejects(connectCodex({ subprocess: { spawn() { spawnedWithoutVersion = true; throw new Error('unexpected'); } }, argv: ['x'], cwd: '/', env: {} }), /Codex CLI version is required/);
  assert.equal(spawnedWithoutVersion, false);

  const onSpawn = new AbortController();
  await assert.rejects(connectCodex({
    subprocess: { spawn() { onSpawn.abort(); throw new Error('spawn failed'); } },
    argv: ['x'], cwd: '/', codexVersion: CODEX_VERSION, signal: onSpawn.signal,
  }), { name: 'AbortError' });

  const duringInit = new AbortController();
  const f = fixture(() => {});
  setTimeout(() => duringInit.abort(), 10);
  await assert.rejects(connectCodex({ subprocess: f.subprocess, argv: ['x'], cwd: '/', codexVersion: CODEX_VERSION, signal: duringInit.signal }), { name: 'AbortError' });
});

test('JSON-RPC error rejects sanitized without closing transport and error: null resolves', async () => {
  const f = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'fail') stdout.write(JSON.stringify({ id: message.id, error: { code: -32000, message: 'secret' } }) + '\n');
    if (message.method === 'tooLarge') stdout.write(JSON.stringify({ id: message.id, error: { code: -32602, message: 'secret', data: { input_error_code: 'input_too_large' } } }) + '\n');
    if (message.method === 'ok') stdout.write(JSON.stringify({ id: message.id, result: { ok: true }, error: null }) + '\n');
  });
  const client = await connect(f);
  await assert.rejects(client.request('fail'), err => {
    assert.match(err.message, /Codex RPC failed \(-32000\)/);
    assert.equal(err.rpcCode, -32000);
    assert.equal(err.inputErrorCode, undefined);
    assert.match(err.message, /secret/);
    return true;
  });
  await assert.rejects(client.request('tooLarge'), err => {
    assert.match(err.message, /Codex RPC failed \(-32602\)/);
    assert.equal(err.rpcCode, -32602);
    assert.equal(err.inputErrorCode, 'input_too_large');
    assert.match(err.message, /secret/);
    return true;
  });
  assert.deepEqual(await client.request('ok'), { ok: true });
  await client.close();
});

test('bounds: outbound MAX_LINE / writableLength, inbound MAX_LINE, MAX_PENDING, MAX_QUEUED_NOTIFICATIONS', async () => {
  const a = fixture(init); const ca = await connect(a);
  await assert.rejects(ca.request('big', { data: 'a'.repeat(24 * 1024 * 1024) }), /write limit exceeded/);
  await ca.close();

  const b = fixture(init); const cb = await connect(b);
  Object.defineProperty(b.handle.stdin, 'writableLength', { get: () => 24 * 1024 * 1024 });
  await assert.rejects(cb.request('backpressure'), /write limit exceeded/);
  await cb.close();

  const c = fixture(init); const cc = await connect(c);
  c.stdout.write('a'.repeat(24 * 1024 * 1024 + 1) + '\n');
  assert.match((await cc.closed).message, /line limit exceeded/);

  const d = fixture(init); const cd = await connect(d);
  const pending = Array.from({ length: 256 }, () => cd.request('hold').catch(() => {}));
  await assert.rejects(cd.request('overflow'), /request limit exceeded/);
  await cd.close();
  await Promise.all(pending);

  const e = fixture(init); const ce = await connect(e);
  for (let i = 0; i < 1024; i++) e.stdout.write('{"method":"n"}\n');
  e.stdout.write('{"method":"n"}\n');
  assert.match((await ce.closed).message, /notification limit exceeded/);
});

test('invalid UTF-8 bytes and stdout EOF with partial buffered JSON fail closed', async () => {
  const f = fixture(init); const cf = await connect(f);
  f.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));
  assert.match((await cf.closed).message, /Invalid Codex protocol encoding/);

  const g = fixture(init); const cg = await connect(g);
  g.stdout.write('{"id":1');
  g.stdout.end();
  assert.match((await cg.closed).message, /Invalid Codex protocol/);
});

test('early child.done exit rejects pending requests and throwing subscriber is isolated', async () => {
  const f = fixture(init); const cf = await connect(f);
  const pending = cf.request('wait');
  f.handle.terminate();
  await assert.rejects(pending, /Codex subprocess exited/);

  const g = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'ok') stdout.write(JSON.stringify({ id: message.id, result: true }) + '\n');
  });
  const cg = await connect(g);
  const seen = [];
  cg.subscribe(() => { throw new Error('boom'); });
  cg.subscribe(n => seen.push(n.method));
  g.stdout.write(JSON.stringify({ method: 'ping', params: {} }) + '\n');
  assert.deepEqual(seen, ['ping']);
  assert.equal(await cg.request('ok'), true);
  await cg.close();

  const h = fixture(init); const ch = await connect(h);
  const afterClose = [];
  ch.subscribe(() => { ch.close(); });
  ch.subscribe(n => afterClose.push(n.method));
  h.stdout.write(JSON.stringify({ method: 'stop-here', params: {} }) + '\n');
  assert.deepEqual(afterClose, []);
  await ch.close();
});

test('capabilities are passed in initialize and item/tool/call routes via setToolCallHandler', async () => {
  const f = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'turn/start') {
      stdout.write(JSON.stringify({ method: 'item/tool/call', id: 'tc-1', params: { tool: 'read_file' } }) + '\n');
    } else if (message.id === 'tc-1') {
      stdout.write(JSON.stringify({ id: f.sent.find(m => m.method === 'turn/start').id, result: { done: true } }) + '\n');
    }
  });
  const client = await connectCodex({
    subprocess: f.subprocess,
    argv: ['codex', 'app-server'],
    cwd: '/',
    env: {},
    codexVersion: CODEX_VERSION,
    capabilities: { experimentalApi: true },
  });
  assert.deepEqual(f.sent[0].params.capabilities, { experimentalApi: true });
  assert.throws(() => client.setToolCallHandler('invalid'), TypeError);

  const calls = [];
  client.setToolCallHandler(({ id, params, reply }) => {
    calls.push({ id, params });
    assert.equal(reply({ contentItems: [{ type: 'inputText', text: 'ok' }], success: true }), true);
    assert.equal(reply({ contentItems: [], success: false }), false);
  });

  assert.deepEqual(await client.request('turn/start'), { done: true });
  assert.deepEqual(calls, [{ id: 'tc-1', params: { tool: 'read_file' } }]);
  assert.deepEqual(f.sent.find(m => m.id === 'tc-1'), {
    id: 'tc-1',
    result: { contentItems: [{ type: 'inputText', text: 'ok' }], success: true },
  });

  // Clearing handler causes subsequent item/tool/call to fail closed.
  client.setToolCallHandler(null);
  f.stdout.write(JSON.stringify({ method: 'item/tool/call', id: 'tc-2', params: {} }) + '\n');
  assert.match((await client.closed).message, /unsupported interactive action/);
  assert.equal(f.sent.find(m => m.id === 'tc-2').error.code, -32601);
});

test('throwing toolCallHandler and non-tool server requests still fail closed', async () => {
  const f = fixture(init);
  const client = await connectCodex({
    subprocess: f.subprocess,
    argv: ['codex', 'app-server'],
    cwd: '/',
    env: {},
    codexVersion: CODEX_VERSION,
    onToolCall: () => { throw new Error('boom'); },
  });
  f.stdout.write(JSON.stringify({ method: 'item/tool/call', id: 'tc-err', params: {} }) + '\n');
  assert.match((await client.closed).message, /unsupported interactive action/);
  assert.equal(f.sent.find(m => m.id === 'tc-err').error.code, -32601);

  const g = fixture(init);
  const client2 = await connectCodex({
    subprocess: g.subprocess,
    argv: ['codex', 'app-server'],
    cwd: '/',
    env: {},
    codexVersion: CODEX_VERSION,
    onToolCall: ({ reply }) => reply({ ok: true }),
  });
  g.stdout.write(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 'srv-1', params: {} }) + '\n');
  assert.match((await client2.closed).message, /unsupported interactive action/);
  assert.equal(g.sent.find(m => m.id === 'srv-1').error.code, -32601);

  // A handler that replies and then throws must not kill the transport.
  const h = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'still-alive') stdout.write(JSON.stringify({ id: message.id, result: { alive: true } }) + '\n');
  });
  const client3 = await connectCodex({
    subprocess: h.subprocess,
    argv: ['codex', 'app-server'],
    cwd: '/',
    env: {},
    codexVersion: CODEX_VERSION,
    onToolCall: ({ reply }) => { reply({ ok: true }); throw new Error('after reply'); },
  });
  h.stdout.write(JSON.stringify({ method: 'item/tool/call', id: 'tc-after', params: {} }) + '\n');
  assert.deepEqual(h.sent.find(m => m.id === 'tc-after').result, { ok: true });
  assert.deepEqual(await client3.request('still-alive'), { alive: true });
  await client3.close();
});

test('reply() fails closed on undefined, non-serializable, and oversized results', async () => {
  const circular = {};
  circular.self = circular;
  const cases = [
    ['tc-undef', undefined, /Invalid Codex request/],
    ['tc-circ', circular, /Invalid Codex request/],
    ['tc-bigint', { n: 1n }, /Invalid Codex request/],
    ['tc-big', { data: 'a'.repeat(24 * 1024 * 1024) }, /write limit exceeded/],
  ];
  for (const [id, payload, pattern] of cases) {
    const f = fixture(init);
    let capturedReply;
    const client = await connectCodex({
      subprocess: f.subprocess,
      argv: ['codex', 'app-server'],
      cwd: '/',
      env: {},
      codexVersion: CODEX_VERSION,
      onToolCall: ({ reply }) => { capturedReply = reply; },
    });
    f.stdout.write(JSON.stringify({ method: 'item/tool/call', id, params: {} }) + '\n');
    assert.equal(typeof capturedReply, 'function');
    assert.throws(() => capturedReply(payload), pattern);
    assert.equal(capturedReply({ ok: true }), false);
    assert.match((await client.closed).message, pattern);
    assert.equal(f.sent.find(m => m.id === id), undefined);
  }
});

test('JSON-RPC error responses reject with CODEX_REQUEST_REJECTED and keep rpcCode', async () => {
  const f = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'fail') stdout.write(JSON.stringify({ id: message.id, error: { code: -32602 } }) + '\n');
  });
  const client = await connect(f);
  const err = await client.request('fail').catch(error => error);
  assert.deepEqual([err.code, err.failure.code, err.rpcCode], ['CODEX_REQUEST_REJECTED', 'CODEX_REQUEST_REJECTED', -32602]);
  await client.close();
});

test('JSON-RPC error message is sanitized and appended; missing message keeps original format', async () => {
  const f = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'detailed') stdout.write(JSON.stringify({ id: message.id, error: { code: -32000, message: 'pre \u001b[31mred\u001b[0m ' + 'x'.repeat(2000) + ' CLEAN-TAIL' } }) + '\n');
    if (message.method === 'nomsg') stdout.write(JSON.stringify({ id: message.id, error: { code: -32603 } }) + '\n');
  });
  const client = await connect(f);
  await assert.rejects(client.request('detailed'), err => {
    assert.match(err.message, /Codex RPC failed \(-32000\): /);
    assert.match(err.message, /CLEAN-TAIL/);
    assert.doesNotMatch(err.message, /\u001b/);
    assert.doesNotMatch(err.message, /[\u0000-\u001f\u007f]/);
    assert.ok(err.message.length <= 227);
    return true;
  });
  await assert.rejects(client.request('nomsg'), err => {
    assert.equal(err.message, 'Codex RPC failed (-32603)');
    return true;
  });
  await client.close();
});

test('child exit closes with STREAM_CLOSED and a bounded sanitized stderr tail', async () => {
  const f = fixture(init); const client = await connect(f);
  const pending = client.request('wait');
  f.handle.terminate();
  await assert.rejects(pending, /Codex subprocess exited/);
  const closedError = await client.closed;
  assert.deepEqual([closedError.code, closedError.failure.code], ['STREAM_CLOSED', 'STREAM_CLOSED']);

  const g = fixture(init); const noisy = await connect(g);
  g.stderr.write('\u001b[31mboom\u001b[0m\n' + 'x'.repeat(2000) + '\u0007\n');
  g.handle.terminate();
  const { stderrTail } = await noisy.closed;
  assert.ok(stderrTail.length > 0 && stderrTail.length <= 200);
  assert.doesNotMatch(stderrTail, /\u001b|\n/);
});

test('a chunk with several complete lines plus a trailing partial line is dispatched correctly', async () => {
  const f = fixture(init); const client = await connect(f);
  const seen = []; client.subscribe(n => seen.push(n.method));
  f.stdout.write('{"method":"a","params":{"n":1}}\n{"method":"b","params":{}}\n{"method":"c"');
  assert.deepEqual(seen, ['a', 'b']);
  f.stdout.write(',"params":{"n":2}}\n');
  assert.deepEqual(seen, ['a', 'b', 'c']);
  await client.close();
  assert.match((await client.closed).message, /closed/);
});

test('many tiny chunks are reassembled line by line without a spurious line limit', async () => {
  const f = fixture(init); const client = await connect(f);
  const seen = []; client.subscribe(n => seen.push(n.method));
  const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ method: `m${i}`, params: { i, text: `汉字${i}` } }));
  const bytes = Buffer.from(lines.join('\n') + '\n');
  for (let i = 0; i < bytes.length; i += 3) f.stdout.write(bytes.subarray(i, i + 3));
  assert.deepEqual(seen, lines.map((_, i) => `m${i}`));
  await client.close();
  assert.match((await client.closed).message, /closed/);
});

test('an oversized residual buffer without a newline still fails closed on the line limit', async () => {
  const f = fixture(init); const client = await connect(f);
  f.stdout.write('a'.repeat(24 * 1024 * 1024 + 1));
  const closedError = await client.closed;
  assert.match(closedError.message, /line limit exceeded/);
  assert.deepEqual([closedError.code, closedError.failure.code], ['CODEX_PROTOCOL_MISMATCH', 'CODEX_PROTOCOL_MISMATCH']);
});

test('stderr escapes are stripped, the tail stays bounded, and late stderr refreshes the closed error', async () => {
  const f = fixture(init); const client = await connect(f);
  const pending = client.request('wait');
  f.stderr.write('\u001b]0;secret title\u0007error: bad sign-in\n');
  f.handle.terminate();
  await assert.rejects(pending, /Codex subprocess exited/);
  const closedError = await client.closed;
  assert.doesNotMatch(closedError.stderrTail, /\u0007|\u001b|secret title/);
  assert.match(closedError.stderrTail, /bad sign-in/);

  const g = fixture(init); const noisy = await connect(g);
  g.stderr.write('y'.repeat(10 * 1024) + 'last line\n');
  g.stderr.end();
  g.handle.terminate();
  const { stderrTail } = await noisy.closed;
  assert.ok(stderrTail.length <= 200);
  assert.match(stderrTail, /last line/);

  const h = fixture(init); const late = await connect(h);
  h.handle.terminate();
  const lateError = await late.closed;
  h.stderr.write('error: after close\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(lateError.stderrTail, /after close/);
  assert.ok(lateError.stderrTail.length <= 200);
});
