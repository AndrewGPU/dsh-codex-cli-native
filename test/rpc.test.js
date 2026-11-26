import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { connectCodex } from '../src/rpc.js';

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
const connect = f => connectCodex({ subprocess: f.subprocess, argv: ['codex', 'app-server'], cwd: '/', env: {} });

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
  assert.equal(f.sent[0].params.clientInfo.name, 'dsh_codex_cli_native');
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
  const client = await connectCodex({ subprocess: f.subprocess, argv: ['x'], cwd: '/', signal: controller.signal });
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
  await assert.rejects(connect({ subprocess: slowSub }), /initialization failed/);
  assert.equal(exited, true);
  assert.equal(stdinEnded, true);

  const pre = new AbortController(); pre.abort();
  await assert.rejects(connectCodex({ subprocess: { spawn() { throw new Error('unexpected'); } }, argv: ['x'], cwd: '/', signal: pre.signal }), { name: 'AbortError' });

  const onSpawn = new AbortController();
  await assert.rejects(connectCodex({
    subprocess: { spawn() { onSpawn.abort(); throw new Error('spawn failed'); } },
    argv: ['x'], cwd: '/', signal: onSpawn.signal,
  }), { name: 'AbortError' });

  const duringInit = new AbortController();
  const f = fixture(() => {});
  setTimeout(() => duringInit.abort(), 10);
  await assert.rejects(connectCodex({ subprocess: f.subprocess, argv: ['x'], cwd: '/', signal: duringInit.signal }), { name: 'AbortError' });
});

test('JSON-RPC error rejects sanitized without closing transport and error: null resolves', async () => {
  const f = fixture((message, stdout) => {
    init(message, stdout);
    if (message.method === 'fail') stdout.write(JSON.stringify({ id: message.id, error: { code: -32000, message: 'secret' } }) + '\n');
    if (message.method === 'ok') stdout.write(JSON.stringify({ id: message.id, result: { ok: true }, error: null }) + '\n');
  });
  const client = await connect(f);
  await assert.rejects(client.request('fail'), err => {
    assert.match(err.message, /Codex RPC failed \(-32000\)/);
    assert.doesNotMatch(err.message, /secret/);
    return true;
  });
  assert.deepEqual(await client.request('ok'), { ok: true });
  await client.close();
});

test('bounds: outbound MAX_LINE / writableLength, inbound MAX_LINE, MAX_PENDING, MAX_QUEUED_NOTIFICATIONS', async () => {
  const a = fixture(init); const ca = await connect(a);
  await assert.rejects(ca.request('big', { data: 'a'.repeat(8 * 1024 * 1024) }), /write limit exceeded/);
  await ca.close();

  const b = fixture(init); const cb = await connect(b);
  Object.defineProperty(b.handle.stdin, 'writableLength', { get: () => 8 * 1024 * 1024 });
  await assert.rejects(cb.request('backpressure'), /write limit exceeded/);
  await cb.close();

  const c = fixture(init); const cc = await connect(c);
  c.stdout.write('a'.repeat(8 * 1024 * 1024 + 1) + '\n');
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
});
