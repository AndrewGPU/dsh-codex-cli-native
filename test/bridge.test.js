import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridge, readBiliOriginSync } from '../src/bridge.js';
import { matchesImageReference } from '../src/image-coord.js';

const MAX_MCP_BODY_BYTES_EXPECTED = 8 * 1024 * 1024;
const STALE_BILI_RELAY_HEADERS = {
  'X-Bili-Plugin': 'stale-client',
  'X-Bili-Plugin-Conversation': 'stale-session',
  'X-Bili-Plugin-Max-Output': '200',
  'X-Bili-Plugin-Future': 'stale-future',
};

test('image references use original attachment IDs, not variants', () => {
  assert.equal(matchesImageReference('original', { attachment: { attachmentId: 'original' }, variantId: 'variant' }), true);
  assert.equal(matchesImageReference('original', { attachment: { attachmentId: 'other' } }), false);
  const attachment = { attachmentId: 'original' };
  assert.equal(matchesImageReference('original', {}, attachment), true);
  attachment.attachmentId = 'other';
  assert.equal(matchesImageReference('original', {}, attachment), false);
  assert.equal(matchesImageReference('original', { attachment: { attachmentId: 'original' } }, attachment), true);
  assert.equal(matchesImageReference(undefined, {}, attachment), false);
  assert.equal(matchesImageReference('original', { attachment: null }), false);
  assert.equal(matchesImageReference(undefined, { attachment: { attachmentId: 'original' } }), false);
});

function biliRelayHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => /^x-bili-plugin(?:-|$)/.test(name)));
}

function httpSend(url, { method = 'POST', body = '', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      headers: { 'Content-Length': data.length, ...headers },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function httpPostJson(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

// `ready` resolves on 100 Continue, which this server emits only after the POST handler is waiting
// in readRequestBody. Rebind after that, then finish(); no timer.
function httpPostHeld(url, body) {
  const data = Buffer.from(JSON.stringify(body));
  const u = new URL(url);
  let resolve;
  let reject;
  const done = new Promise((res, rej) => { resolve = res; reject = rej; });
  const req = http.request({
    hostname: u.hostname,
    port: u.port,
    path: `${u.pathname}${u.search}`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': data.length,
      Expect: '100-continue',
    },
  }, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(raw); } catch { /* non-json */ }
      resolve({ status: res.statusCode, raw, json });
    });
  });
  const ready = new Promise((res, rej) => {
    req.on('continue', res);
    req.on('error', rej);
  });
  req.on('error', reject);
  req.flushHeaders();
  return { ready, finish() { req.end(data); return done; } };
}

test('bridge drops all additional contexts when step changes during image formatting', async () => {
  const schemas = [{ name: 'image_tool', description: 'Image', parameters: { type: 'object', properties: {} } }];
  let started, release;
  const reading = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  let reads = 0;
  const tools = { schemas: () => schemas, async execute(input) {
    return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'main' }] } }],
      additionalContexts: ['old earlier', { role: 'user', content: [{ type: 'text', text: 'old secret' },
        { type: 'image', attachment: { name: 'old.png', attachmentId: 'old' } },
        { type: 'text', text: 'old trailing' }] }, 'old later'] };
  } };
  const bridge = createBridge({ getTools: () => tools, getAttachments: () => ({
    async readImageRequest() { reads++; started(); await blocked; return { data: Buffer.from('image'), mediaType: 'image/png' }; },
    imageHostPath: () => '/host/old.png',
  }), mapHostPath: p => p });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    const bind = () => bridge.bindRoute(route.token, { schemas, step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() } });
    bind();
    const call = () => httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'image_tool', arguments: {} } });
    const pending = call();
    await Promise.race([reading, pending]);
    assert.equal(reads, 1);
    bind();
    release();
    assert.deepEqual((await pending).json.result.content, [{ type: 'text', text: 'main' }]);
    const fresh = (await call()).json.result.content;
    assert.ok(fresh.some(x => x.type === 'image' && x.data === Buffer.from('image').toString('base64')));
    assert.ok(JSON.stringify(fresh).includes('old secret'));
    assert.ok(JSON.stringify(fresh).includes('old earlier'));
    assert.equal(reads, 2);
  } finally { release(); await bridge.close(); }
});

test('readBiliOriginSync parses JSON proxy-origin, passthrough flag, plain URL, and explicit override', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-bili-origin-'));
  try {
    const file = join(dir, 'proxy-origin');
    await writeFile(file, JSON.stringify({ origin: 'http://127.0.0.1:18787', passthrough: false }));
    assert.equal(readBiliOriginSync({ filePath: file, env: {} }), 'http://127.0.0.1:18787');
    assert.equal(readBiliOriginSync({ override: 'http://127.0.0.1:19999/', filePath: file, env: {} }), 'http://127.0.0.1:19999');

    // Non-loopback proxy origins would leak forwarded Authorization/Cookie headers: reject them.
    assert.equal(readBiliOriginSync({ override: 'http://10.0.0.5:9999', filePath: file, env: {} }), null);
    await writeFile(file, JSON.stringify({ origin: 'http://evil.example:18787' }));
    assert.equal(readBiliOriginSync({ filePath: file, env: {} }), null);
    assert.equal(readBiliOriginSync({ filePath: file, env: { BILLION_CONTEXT_PROXY: 'http://evil.example:9999' } }), null);

    await writeFile(file, JSON.stringify({ origin: 'http://127.0.0.1:18787', passthrough: true }));
    assert.equal(readBiliOriginSync({ filePath: file, env: {} }), null);

    await writeFile(file, 'http://127.0.0.1:18888\n');
    assert.equal(readBiliOriginSync({ filePath: file, env: {} }), 'http://127.0.0.1:18888');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bridge Streamable HTTP MCP executes DSH tools, handles deferred retry, and pushes list_changed on dynamic activation', async () => {
  const activeTools = [
    { name: 'ops_discover_tools', description: 'Activate tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'defer_execute_tool', description: 'Activate deferred tool', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
    { name: 'read_doc', description: 'Read doc', parameters: { type: 'object', properties: { id: { type: 'string' } } } },
  ];
  const executed = [];
  const mcpResults = [];
  let deferredActivated = false;
  let activationFails = false;
  let initiatorWrapped = 0;

  const toolsService = {
    schemas: () => activeTools,
    async execute(input) {
      executed.push(input);
      if (input.name === 'ops_discover_tools') {
        activeTools.push({ name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } });
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'activated bash' }] } }] };
      }
      if (input.name === 'read_doc' && !deferredActivated) {
        return { results: [{ callId: input.callId, result: { isError: true, code: 'TOOL_DEFERRED', content: [{ type: 'text', text: 'tool is deferred and not yet loaded' }] } }], additionalContexts: ['first context'] };
      }
      if (input.name === 'read_doc' && input.arguments.id === 'bad') {
        return { results: [{ callId: input.callId, result: { isError: true, content: [{ type: 'text', text: 'bad document' }] } }] };
      }
      if (input.name === 'defer_execute_tool') {
        if (activationFails) throw new Error('activation failed');
        deferredActivated = true;
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'activated' }] } }], additionalContexts: [{ role: 'user', content: [{ type: 'file', attachment: { name: 'note.txt' } }] }, 'first context'] };
      }
      if (input.name === 'read_doc') {
        if (input.arguments.id === 'throw') throw new Error('retry failed');
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: `doc:${input.arguments.id}` }] } }], additionalContexts: input.arguments.id === '42' ? ['last context'] : [] };
      }
      return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'ok' }] } }] };
    },
  };

  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      sessionId: 'sess_mcp_1',
      schemas: activeTools,
      step: {
        agent: { id: 'agent_1' },
        signal: new AbortController().signal,
        runInInitiator: fn => { initiatorWrapped++; return fn(); },
        recordMcpResult: success => mcpResults.push(success),
      },
    });

    const init = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.capabilities.tools.listChanged, true);

    const list1 = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(list1.json.result.tools.map(t => t.name), ['defer_execute_tool', 'ops_discover_tools', 'read_doc'], 'tools publish in original-name order');

    // Open SSE stream to receive notifications/tools/list_changed when ops_discover_tools activates bash.
    const sseEvents = [];
    const sseReq = http.get(route.mcpUrl);
    await new Promise(resolve => {
      sseReq.on('response', res => {
        res.on('data', chunk => {
          const text = chunk.toString('utf8');
          if (text.includes('notifications/tools/list_changed')) sseEvents.push(text);
        });
        resolve();
      });
    });

    const disc = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ops_discover_tools', arguments: { query: 'bash' } } });
    assert.equal(disc.json.result.content[0].text, 'activated bash');
    await new Promise(r => setTimeout(r, 30));
    assert.ok(sseEvents.length >= 1, 'expected notifications/tools/list_changed over SSE');

    const list2 = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    assert.ok(list2.json.result.tools.some(t => t.name === 'bash'));

    // Deferred tool transparent activation + retry.
    const doc = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'read_doc', arguments: { id: '42' } } });
    assert.equal(doc.json.result.isError, undefined);
    assert.equal(doc.json.result.content[0].text, 'doc:42');
    assert.deepEqual(doc.json.result.content, [
      { type: 'text', text: 'doc:42' },
      { type: 'text', text: 'first context' },
      { type: 'text', text: '[File "note.txt" (0 bytes)]' },
      { type: 'text', text: 'first context' },
      { type: 'text', text: 'last context' },
    ]);
    assert.ok(initiatorWrapped >= 4);
    const badDoc = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'read_doc', arguments: { id: 'bad' } } });
    assert.equal(badDoc.json.result.isError, true);
    assert.deepEqual(mcpResults, [true, true, false], 'deferred activation/retry counts once and final errors are classified as abnormal');
    assert.equal(badDoc.json.result.content.length, 1, 'contexts do not leak into a later call');
    deferredActivated = false;
    const failedRetry = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'read_doc', arguments: { id: 'throw' } } });
    assert.equal(failedRetry.json.result.isError, true);
    assert.deepEqual(failedRetry.json.result.content, [
      { type: 'text', text: 'retry failed' },
      { type: 'text', text: 'first context' },
      { type: 'text', text: '[File "note.txt" (0 bytes)]' },
      { type: 'text', text: 'first context' },
    ]);
    deferredActivated = false;
    activationFails = true;
    const failedActivation = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read_doc', arguments: { id: '42' } } });
    assert.equal(failedActivation.json.result.isError, true);
    assert.deepEqual(failedActivation.json.result.content, [
      { type: 'text', text: 'tool is deferred and not yet loaded' },
      { type: 'text', text: 'first context' },
    ]);

    // Unknown route fails closed.
    const bad = await httpPostJson(route.mcpUrl.replace(route.token, 'deadbeef'), { jsonrpc: '2.0', id: 6, method: 'ping' });
    assert.equal(bad.status, 404);
    sseReq.destroy();
  } finally {
    await bridge.close();
  }
});

test('bridge bili-relay injects DSH attribution headers, streams SSE, falls back direct when bili-proxy is down, and restores the proxy lane after recovery', async () => {
  const receivedByBili = [];
  const biliHandler = (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      receivedByBili.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: response.output_text.delta\ndata: {"delta":"hi"}\n\n');
      res.end();
    });
  };
  const biliServers = [];
  const addBiliServer = () => {
    const srv = http.createServer(biliHandler);
    biliServers.push(srv);
    return srv;
  };
  const biliServer = addBiliServer();
  const directReceived = [];
  const directServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      directReceived.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ direct: true }));
    });
  });

  await new Promise(r => biliServer.listen(0, '127.0.0.1', r));
  await new Promise(r => directServer.listen(0, '127.0.0.1', r));
  const biliPort = biliServer.address().port;
  const directPort = directServer.address().port;

  let biliClosed = false;
  const closeBili = async () => {
    if (biliClosed) return Promise.resolve();
    biliClosed = true;
    const srv = biliServers.pop();
    if (!srv) return Promise.resolve();
    srv.closeAllConnections?.();
    await new Promise(r => srv.close(r));
  };
  // Restart the proxy on its original port: the route must observe the same-origin success and hand
  // the compression surface back, with no added probe or retry.
  const restartBili = async () => {
    biliClosed = false;
    const srv = addBiliServer();
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(biliPort, '127.0.0.1', resolve);
    });
  };
  const closeDirect = () => {
    directServer.closeAllConnections?.();
    return new Promise(r => directServer.close(r));
  };
  let biliOrigin = `http://127.0.0.1:${biliPort}`;
  const acpSchemas = [
    { name: 'compress', description: 'Compress', parameters: { type: 'object', properties: {} } },
    { name: 'search_context', description: 'Search', parameters: { type: 'object', properties: {} } },
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
  ];
  // Exactly the outdated definitions Codex could have cached while the proxy was down: two
  // proxy-owned ACP tools under the current wire prefix plus legacy-prefixed leftovers from older
  // builds, one unowned bridge tool, one foreign-server tool that merely shares the `compress`
  // stem. Only the bridge-owned entries under either recognized prefix may disappear.
  const cachedToolDefs = [
    { type: 'function', name: 'mcp__host_tools__compress', description: 'cached', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'mcp__host_tools__search_context', description: 'cached', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'mcp__host_tools__read', description: 'keep', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'mcp__dsh_tools__compress', description: 'cached legacy', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'mcp__dsh_tools__search_context', description: 'cached legacy', parameters: { type: 'object', properties: {} } },
    { type: 'function', name: 'mcp__other__compress', description: 'foreign', parameters: { type: 'object', properties: {} } },
  ];
  const recoveryTurn = {
    model: 'gpt-6-astra',
    input: [],
    tools: cachedToolDefs,
    tool_choice: { type: 'function', name: 'mcp__host_tools__compress' },
  };
  const logs = [];
  const bridge = createBridge({
    discoverBiliOrigin: () => biliOrigin,
    getTools: () => ({ schemas: () => acpSchemas }),
    log: message => logs.push(message),
  });
  let sseReq = null;
  try {
    const route = await bridge.createRoute({
      upstreamBaseUrl: `http://127.0.0.1:${directPort}/v1`,
      useBili: true,
    });
    bridge.bindRoute(route.token, {
      sessionId: 'dsh-sess-99',
      model: 'gpt-6-astra',
      contextWindow: 272000,
      purpose: 'conversation',
      schemas: acpSchemas,
    });

    const sseEvents = [];
    let sseBuffer = '';
    const listedNames = async () => {
      const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 90, method: 'tools/list', params: {} });
      return list.json.result.tools.map(tool => tool.name);
    };
    const waitForSseEvents = async count => {
      const deadline = Date.now() + 2000;
      while (sseEvents.length < count) {
        if (Date.now() > deadline) assert.fail(`timed out waiting for ${count} list_changed frame(s)`);
        await new Promise(r => setTimeout(r, 10));
      }
    };
    // A discovered proxy claims the compression surface before any relay proves it is live.
    assert.deepEqual(await listedNames(), ['read']);

    const relayHeaders = {
      ...STALE_BILI_RELAY_HEADERS,
      Authorization: 'Bearer sk-test',
      Cookie: 'test_cookie=synthetic',
      'X-Request-Id': 'upstream-test',
      'X-Bili-Pluginish': 'not-reserved',
    };
    const rawTurn = `{ "model":"gpt-6-astra", "input":"${'汉🚀'.repeat(100_000)}" }\n`;
    const resp = await httpSend(`${route.relayBaseUrl}/responses`, {
      body: rawTurn,
      headers: { ...relayHeaders, 'Content-Type': 'application/json', 'Content-Digest': 'fixture' },
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers['x-dsh-codex-bili-routed'], '1');
    assert.match(resp.raw, /response\.output_text\.delta/);
    assert.equal(receivedByBili.length, 1);
    assert.equal(receivedByBili[0].url, `/bili/http://127.0.0.1:${directPort}/v1/responses`);
    assert.equal(receivedByBili[0].headers['x-bili-plugin'], 'Codex Desktop');
    assert.equal(receivedByBili[0].headers['x-bili-plugin-conversation'], 'dsh-sess-99');
    assert.equal(receivedByBili[0].headers['x-bili-plugin-model'], 'gpt-6-astra');
    assert.equal(receivedByBili[0].headers['x-bili-plugin-context-window'], '272000');
    assert.equal(receivedByBili[0].headers.authorization, 'Bearer sk-test');
    assert.equal(receivedByBili[0].headers.cookie, 'test_cookie=synthetic');
    assert.equal(receivedByBili[0].headers['x-request-id'], 'upstream-test');
    assert.equal(receivedByBili[0].headers['x-bili-pluginish'], 'not-reserved');
    assert.equal(receivedByBili[0].headers['content-length'], String(Buffer.byteLength(rawTurn)));
    assert.equal(receivedByBili[0].headers['transfer-encoding'], undefined);
    assert.equal(receivedByBili[0].headers['content-digest'], 'fixture');
    assert.equal(receivedByBili[0].body === rawTurn, true, 'large unmodified body must be byte-identical');

    // Open the SSE control channel first so the restored surface can be observed as a push.
    sseReq = http.get(route.mcpUrl);
    await new Promise((resolve, reject) => {
      sseReq.on('response', res => {
        res.on('data', chunk => {
          sseBuffer += chunk.toString('utf8');
          const marker = 'notifications/tools/list_changed';
          while (sseBuffer.includes(marker)) {
            sseEvents.push(marker);
            sseBuffer = sseBuffer.slice(sseBuffer.indexOf(marker) + marker.length);
          }
        });
        resolve();
      });
      sseReq.on('error', reject);
    });

    // Shut down mock bili-proxy: relay degrades cleanly to direct upstream instead of failing, and
    // the fallback keeps Codex's cached tools (including the forced tool_choice) byte-for-byte.
    await closeBili();
    const fallback = await httpPostJson(`${route.relayBaseUrl}/responses`, recoveryTurn, relayHeaders);
    assert.equal(fallback.status, 200);
    assert.deepEqual(fallback.json, { direct: true });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^bili-relay fallback to direct upstream: (?:ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ENOENT)$/);
    assert.equal(directReceived.length, 1);
    assert.equal(directReceived[0].url, '/v1/responses');
    assert.deepEqual(JSON.parse(directReceived[0].body), recoveryTurn);
    assert.deepEqual(biliRelayHeaders(directReceived[0].headers), {});
    assert.equal(directReceived[0].headers.authorization, 'Bearer sk-test');
    assert.equal(directReceived[0].headers.cookie, 'test_cookie=synthetic');
    assert.equal(directReceived[0].headers['x-request-id'], 'upstream-test');
    assert.equal(directReceived[0].headers['x-bili-pluginish'], 'not-reserved');
    assert.equal(bridge.status().stats.biliFallbacks, 1);
    // A truly unreachable proxy immediately returns the ACP tools and announces the change once.
    await waitForSseEvents(1);
    assert.deepEqual(await listedNames(), ['compress', 'read', 'search_context']);
    assert.equal(bridge.status().stats.biliRequests, 1);
    assert.equal(bridge.status().stats.mcpListChangedPushes, 1);

    // Metadata-only re-binds with identical ownership values keep the unreachable evidence and do
    // not rebuild or push the surface again.
    bridge.bindRoute(route.token, {
      sessionId: 'dsh-sess-99',
      upstreamBaseUrl: `http://127.0.0.1:${directPort}/v1`,
      biliOriginOverride: '',
    });
    assert.deepEqual(await listedNames(), ['compress', 'read', 'search_context']);
    assert.equal(bridge.status().stats.mcpListChangedPushes, 1);

    // A real same-origin relay success (not a new probe) hands the surface back and pushes again.
    // Boundary: the relay that proves recovery is also the refresh trigger, so a tools/list racing
    // that same request can still see the pre-recovery surface until the push arrives. No extra
    // probe or retry is introduced for this window.
    await restartBili();
    const recovered = await httpPostJson(`${route.relayBaseUrl}/responses`, recoveryTurn, relayHeaders);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers['x-dsh-codex-bili-routed'], '1');
    assert.equal(receivedByBili.length, 2);
    assert.deepEqual(biliRelayHeaders(receivedByBili[1].headers), {
      'x-bili-plugin': 'Codex Desktop',
      'x-bili-plugin-conversation': 'dsh-sess-99',
      'x-bili-plugin-purpose': 'conversation',
      'x-bili-plugin-compression': 'proxy',
      'x-bili-plugin-model': 'gpt-6-astra',
      'x-bili-plugin-context-window': '272000',
    });
    // The recovery packet must not forward the stale DSH wire definitions to Bili: only the
    // unowned bridge tool and the foreign same-stem tool survive, and the forced tool_choice is
    // dropped because the definition it named no longer exists. Everything else stays identical.
    const proxiedBody = JSON.parse(receivedByBili[1].body);
    assert.deepEqual(proxiedBody.tools.map(tool => tool.name), ['mcp__host_tools__read', 'mcp__other__compress']);
    assert.equal(proxiedBody.tool_choice, undefined);
    const proxiedRest = { ...proxiedBody };
    delete proxiedRest.tools;
    delete proxiedRest.tool_choice;
    assert.deepEqual(proxiedRest, { model: 'gpt-6-astra', input: [] });
    assert.equal(bridge.status().stats.biliRequests, 2);
    await waitForSseEvents(2);
    assert.deepEqual(await listedNames(), ['read']);
  } finally {
    sseReq?.destroy();
    await bridge.close();
    await closeBili();
    await closeDirect();
  }
});

test('bridge relays to IPv6 loopback with the correct Host and path', async t => {
  const received = [];
  const upstream = http.createServer((req, res) => {
    received.push({ host: req.headers.host, path: req.url });
    res.end('ipv6');
  });
  try {
    upstream.listen(0, '::1');
    await once(upstream, 'listening');
  } catch (err) {
    if (!['EAFNOSUPPORT', 'EPROTONOSUPPORT', 'EADDRNOTAVAIL'].includes(err.code)) throw err;
    t.skip(`IPv6 loopback unavailable (${err.code})`);
    return;
  }
  const host = `[::1]:${upstream.address().port}`;
  const origin = `http://${host}`;
  const bridge = createBridge({ discoverBiliOrigin: () => origin });
  try {
    const suffix = '/responses?stream=true';
    for (const useBili of [true, false]) {
      const route = await bridge.createRoute({ upstreamBaseUrl: `${origin}/v1`, useBili });
      const res = await httpSend(`${route.relayBaseUrl}${suffix}`);
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.raw, 'ipv6');
      assert.equal(res.headers['x-dsh-codex-bili-routed'], useBili ? '1' : undefined);
    }
    assert.deepEqual(received, [
      { host, path: `/bili/${origin}/v1${suffix}` },
      { host, path: `/v1${suffix}` },
    ]);
  } finally {
    await bridge.close();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('bridge guards loopback Host/Origin, rejects idle tool calls, and normalizes tool names/schemas/images', async () => {
  const longName = `tool_${'x'.repeat(70)}`;
  const executed = [];
  const toolsService = {
    schemas: () => [
      {
        name: longName,
        description: 'Long name tool',
        parameters: { $schema: 'http://json-schema.org/draft-07/schema#', type: undefined, properties: undefined },
      },
      { name: 'img_tool', description: 'Image tool', parameters: { type: 'object', properties: { url: { type: 'string' } } } },
    ],
    async execute(input) {
      executed.push(input.name);
      if (input.name === 'img_tool') {
        return { results: [{ callId: input.callId, result: { content: [{ type: 'image', url: 'data:image/png;base64,QUJD' }] } }] };
      }
      return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: `ran:${input.name}` }] } }] };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: toolsService.schemas(),
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });

    const listed = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const tools = listed.json.result.tools;
    const longTool = tools.find(t => t.description === 'Long name tool');
    assert.ok(longTool, 'long tool name must still be listed');
    assert.ok(longTool.name.length <= 64, `tool name too long: ${longTool.name.length}`);
    assert.deepEqual(longTool.inputSchema, { type: 'object', properties: {} }, '$schema stripped, properties normalized');

    const ran = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: longTool.name, arguments: {} } });
    assert.equal(ran.json.result.content[0].text, `ran:${longName}`);
    assert.ok(executed.includes(longName), 'truncated MCP name must map back to the original DSH tool');

    const img = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'img_tool', arguments: {} } });
    assert.deepEqual(img.json.result.content, [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }]);

    // Idle resident bridge (no active DSH turn) must not execute tools.
    bridge.unbindStep(route.token);
    const idle = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'img_tool', arguments: {} } });
    assert.equal(idle.json.result.isError, true);
    assert.equal(idle.json.result.content[0].text, 'No active host turn for tool execution.');

    const originBlocked = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'https://evil.example' });
    assert.equal(originBlocked.status, 403);
    assert.equal(originBlocked.json.error, 'forbidden origin');
    const hostBlocked = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 6, method: 'ping' }, { host: 'evil.example' });
    assert.equal(hostBlocked.status, 403);
    assert.equal(hostBlocked.json.error, 'forbidden host');
  } finally {
    await bridge.close();
  }
});

test('bridge bili-relay destroys the upstream response when the client cancels mid-stream', async () => {
  let closeUpstream;
  const upstreamClosed = new Promise(resolve => { closeUpstream = resolve; });
  const biliServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: response.output_text.delta\ndata: {"delta":"hi"}\n\n');
      res.on('close', () => closeUpstream());
    });
  });
  await new Promise(r => biliServer.listen(0, '127.0.0.1', r));
  const port = biliServer.address().port;
  const bridge = createBridge({ discoverBiliOrigin: () => `http://127.0.0.1:${port}` });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: `http://127.0.0.1:${port}/v1`, useBili: true });
    bridge.bindRoute(route.token, { sessionId: 'sess-cancel', model: 'gpt-6-astra', purpose: 'conversation' });

    const cancelled = new Promise((resolve, reject) => {
      const req = http.request(route.relayBaseUrl + '/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }, res => {
        res.once('data', () => {
          res.destroy(); // simulate the user cancelling a streamed reply
          resolve();
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'gpt-6-astra', input: [] }));
    });
    await cancelled;
    let timer;
    await Promise.race([
      upstreamClosed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('upstream response was not destroyed after client cancel')), 1000);
      }),
    ]).finally(() => clearTimeout(timer));
  } finally {
    await bridge.close();
    biliServer.closeAllConnections?.();
    await new Promise(r => biliServer.close(r));
  }
});

test('bridge does not forward a relay revoked during Bili discovery', { timeout: 5000 }, async t => {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.once('end', () => res.end('upstream'));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening', { signal: t.signal });
  t.after(async () => {
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
  });
  const host = `127.0.0.1:${upstream.address().port}`;
  const origin = `http://${host}`;
  let route;
  const bridge = createBridge({ discoverBiliOrigin: key => {
    if (key === 'withdraw') bridge.deleteRoute(route.token);
    return origin;
  } });
  t.after(() => bridge.close());
  const warm = await bridge.createRoute({ upstreamBaseUrl: origin });
  route = await bridge.createRoute({ upstreamBaseUrl: origin, biliOriginOverride: 'withdraw' });

  // Observe HTTP request starts without replacing the transport or racing server receipt.
  const channelStart = channel('http.client.request.start');
  const paths = [];
  const observe = ({ request }) => {
    if (request.getHeader('host') === host) paths.push(request.path);
  };
  channelStart.subscribe(observe);
  t.after(() => { channelStart.unsubscribe(observe); });
  assert.equal((await httpSend(`${warm.relayBaseUrl}/warm`)).raw, 'upstream');
  assert.deepEqual(paths, [`/bili/${origin}/warm`]);

  const url = `${route.relayBaseUrl}/responses`;
  await assert.rejects(httpPostJson(url, { input: ['synthetic'] }), { code: 'ECONNRESET' });
  assert.equal((await httpSend(url)).status, 404);
  assert.deepEqual(paths, [`/bili/${origin}/warm`]);
});

test('bridge deleteRoute interrupts an active relay stream on both sides', { timeout: 5000 }, async ({ signal }) => {
  let upstreamClosed;
  const upstream = http.createServer((_req, res) => {
    upstreamClosed = once(res, 'close', { signal });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: started\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening', { signal });
  const bridge = createBridge();
  try {
    const origin = `http://127.0.0.1:${upstream.address().port}`;
    const route = await bridge.createRoute({ upstreamBaseUrl: origin, useBili: false });
    const url = `${route.relayBaseUrl}/responses`;
    const response = await new Promise((resolve, reject) => {
      http.get(url, { signal, agent: false }, resolve).on('error', reject);
    });
    assert.equal(response.statusCode, 200);
    assert.equal((await once(response, 'data', { signal }))[0].toString(), 'data: started\n\n');
    // The interrupted HTTP message emits an error and closes instead of ending successfully.
    const interrupted = once(response, 'error', { signal });
    bridge.deleteRoute(route.token);
    const [[err]] = await Promise.all([interrupted, upstreamClosed]);
    assert.equal(err.code, 'ECONNRESET');
    assert.equal(response.complete, false);
    assert.equal((await httpSend(url)).status, 404);
  } finally {
    await bridge.close();
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('bridge scopes schemas via step.toolSet, normalizes nested/oneOf/array schemas, resolves image attachments & additionalContexts, fires onToolStart/onToolEnd, and broadcasts notifyAllToolsChanged', { timeout: 5000 }, async () => {
  const scopedTools = [
    {
      name: 'create_note',
      description: 'Create note',
      parameters: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        title: 'CreateNoteParams',
        type: 'object',
        properties: {
          title: { type: 'string', title: 'NoteTitle' },
          tags: { type: 'array' },
        },
      },
    },
    {
      name: 'union_tool',
      description: 'Union schema',
      parameters: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        title: 'UnionParams',
        oneOf: [
          { type: 'object', title: 'A', properties: { a: { type: 'string', title: 'AField' } } },
          { type: 'object', properties: { b: { type: 'number' } } },
        ],
      },
    },
  ];
  const hiddenTools = [
    ...scopedTools,
    { name: 'gated_secret_tool', description: 'Should not leak', parameters: { type: 'object', properties: {} } },
  ];
  const schemaCalls = [];
  const stepToolSet = { id: 'ts_scoped' };
  let failImage = false;
  const events = [];
  const imageReads = [];

  const toolsService = {
    schemas(agent, toolSet) {
      schemaCalls.push({ agent, toolSet });
      return toolSet === stepToolSet ? scopedTools : hiddenTools;
    },
    async execute(input) {
      if (input.name === 'create_note') {
        return {
          results: [{
            callId: input.callId,
            result: {
              content: [
                { type: 'text', text: 'note created' },
                { type: 'image', attachment: { attachmentId: 'att_img_1' } },
                { type: 'image', attachment: { attachmentId: 'att_offloaded' }, offloaded: true },
              ],
            },
          }],
          additionalContexts: [
            { type: 'text', text: 'extra context note' },
            'plain context string',
            { role: 'user', content: [{ type: 'image', url: 'https://example.test/skip.png' }] },
            { role: 'user', content: [{ type: 'text', text: 'user msg context' }, { type: 'image', url: 'https://example.test/skip2.png' }] },
            { role: 'user', content: [
              { type: 'text', text: 'native before' },
              { type: 'image', attachment: { attachmentId: 'att_ctx_img', name: 'ctx.png', bytes: 3, width: 2, height: 2, mediaType: 'image/png' } },
              { type: 'text', text: 'native after' },
            ] },
            { role: 'user', content: [
              { type: 'image', attachment: { attachmentId: 'att_ctx_fail', name: 'ctx-fail.png' } },
              { type: 'text', text: 'after failure' },
            ] },
            { role: 'user', content: [
              { type: 'image', attachment: { attachmentId: 'att_ctx_hang', name: 'hang.png' } },
              { type: 'image', attachment: { attachmentId: 'att_ctx_later', name: 'later.png' } },
              { type: 'text', text: 'after timeout' },
            ] },
          ],
        };
      }
      throw new Error('boom');
    },
  };
  const attachmentsService = {
    imageHostPath(ref) {
      return ref?.attachmentId === 'att_ctx_img' ? '/host/images/ctx.png' : undefined;
    },
    async readImageRequest(ref, target) {
      assert.deepEqual(target, {
        width: 2048,
        height: 2048,
        maxBytes: 1_048_576,
        maxImageBytes: 1_048_576,
        imageTargetBytes: 1_048_576,
      });
      imageReads.push(ref?.attachmentId);
      if (ref?.attachmentId === 'att_ctx_fail') throw new Error('ctx read failed /host/private.png');
      if (failImage) throw new Error('storage down');
      if (ref?.attachmentId === 'att_ctx_hang') return new Promise(() => {});
      return { mediaType: 'image/webp', data: new Uint8Array([99, 1, 2, 3, 88]).subarray(1, 4) };
    },
  };

  const bridge = createBridge({
    getTools: () => toolsService,
    getAttachments: () => attachmentsService,
    mapHostPath: hostPath => hostPath === '/host/images/ctx.png' ? '/exec/images/ctx.png' : undefined,
  });
  try {
    const activeRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    const idleRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(activeRoute.token, {
      sessionId: 'sess_scoped',
      toolTimeoutMs: 300,
      schemas: [{ name: 'fallback_only', description: 'Fallback', parameters: { type: 'object', properties: {} } }],
      step: {
        agent: { id: 'agent_scoped' },
        toolSet: stepToolSet,
        signal: new AbortController().signal,
        onToolStart: () => events.push('start'),
        onToolEnd: () => events.push('end'),
      },
    });
    // Idle route has no step (step == null); notifyAllToolsChanged must skip it.
    bridge.bindRoute(idleRoute.token, {
      schemas: [{ name: 'idle_tool', description: 'Idle', parameters: { type: 'object', properties: {} } }],
    });

    const list1 = await httpPostJson(activeRoute.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = list1.json.result.tools.map(t => t.name);
    assert.deepEqual(names, ['create_note', 'union_tool']);
    assert.ok(!names.includes('gated_secret_tool'), 'unscoped tools must not leak when step.toolSet is set');
    assert.ok(schemaCalls.some(c => c.toolSet === stepToolSet));

    const noteTool = list1.json.result.tools.find(t => t.name === 'create_note');
    assert.deepEqual(noteTool.inputSchema, {
      type: 'object',
      properties: {
        title: { type: 'string' },
        tags: { type: 'array', items: {} },
      },
    });
    const unionTool = list1.json.result.tools.find(t => t.name === 'union_tool');
    // Root oneOf/anyOf is flattened to a plain object schema: OpenAI /v1/responses rejects a
    // top-level union without `type: "object"`.
    assert.deepEqual(unionTool.inputSchema, {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
    });

    // tools/call resolves image attachments, handles offloaded fallback, appends additionalContexts, and calls onToolStart/onToolEnd.
    const callOk = await httpPostJson(activeRoute.mcpUrl, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'create_note', arguments: {} },
    });
    assert.deepEqual(callOk.json.result.content, [
      { type: 'text', text: 'note created' },
      { type: 'image', data: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/webp' },
      { type: 'text', text: '[image unavailable]' },
      { type: 'text', text: 'extra context note' },
      { type: 'text', text: 'plain context string' },
      // Image context blocks are marked by name only (an image-only context never becomes a no-op).
      { type: 'text', text: '[Image "image"]' },
      { type: 'text', text: 'user msg context\n[Image "image"]' },
      { type: 'text', text: 'native before\n[Image "ctx.png"; read-only at "/exec/images/ctx.png"]' },
      { type: 'image', data: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/webp' },
      { type: 'text', text: 'native after' },
      { type: 'text', text: '[Image "ctx-fail.png"]\nafter failure' },
      { type: 'text', text: '[Image "hang.png"]\n[Image "later.png"]\nafter timeout' },
    ]);
    assert.deepEqual(imageReads, ['att_img_1', 'att_ctx_img', 'att_ctx_fail', 'att_ctx_hang']);
    assert.ok(!['/host/images/ctx.png', '/host/private.png', 'ctx read failed', 'storage down'].some(text => callOk.raw.includes(text)));
    assert.deepEqual(events, ['start', 'end']);

    // onToolEnd still fires when tool throws, and failed attachment lookup falls back cleanly.
    const callErr = await httpPostJson(activeRoute.mcpUrl, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'union_tool', arguments: {} },
    });
    assert.equal(callErr.json.result.isError, true);
    assert.deepEqual(events, ['start', 'end', 'start', 'end']);

    failImage = true;
    const callImgFail = await httpPostJson(activeRoute.mcpUrl, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'create_note', arguments: {} },
    });
    assert.equal(callImgFail.json.result.content[1].text, '[image unavailable]');

    // notifyAllToolsChanged pushes list_changed to active SSE clients when scoped tools change.
    const sseEvents = [];
    const sseReq = http.get(activeRoute.mcpUrl);
    await new Promise(resolve => {
      sseReq.on('response', res => {
        res.on('data', chunk => {
          const text = chunk.toString('utf8');
          if (text.includes('notifications/tools/list_changed')) sseEvents.push(text);
        });
        resolve();
      });
    });
    scopedTools.push({ name: 'added_tool', description: 'Added', parameters: { type: 'object', properties: {} } });
    bridge.notifyAllToolsChanged();
    await new Promise(r => setTimeout(r, 30));
    assert.ok(sseEvents.length >= 1, 'expected notifyAllToolsChanged to push list_changed');
    sseReq.destroy();
  } finally {
    await bridge.close();
  }
});

test('bridge normalizes tuple items, flattens root anyOf, and dedupes duplicate tool names', async () => {
  const schemas = [
    { name: 'dup_tool', description: 'first', parameters: { type: 'object', properties: { x: { type: 'string' } } } },
    { name: 'dup_tool', description: 'second', parameters: { type: 'object', properties: { y: { type: 'string' } } } },
    {
      name: 'tuple_tool',
      description: 'Tuple items',
      parameters: {
        type: 'object',
        properties: {
          list: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] },
          bare: { type: 'array', items: [] },
          single: { type: 'array', items: [{ type: 'string' }] },
        },
      },
    },
    {
      name: 'anyof_tool',
      description: 'Root anyOf',
      parameters: {
        anyOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'number' } }, required: ['a'] },
        ],
        description: 'Root anyOf',
      },
    },
  ];
  const bridge = createBridge({ getTools: () => ({ schemas: () => schemas }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas,
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const tools = list.json.result.tools;
    const byName = new Map(tools.map(t => [t.name, t]));
    assert.deepEqual(tools.map(t => t.name), ['anyof_tool', 'dup_tool', 'tuple_tool']);
    assert.equal(byName.get('dup_tool').description, 'first', 'duplicate tool names keep the first declaration');

    // Tuple `items` arrays make Codex CLI silently drop the tool, so they normalize to one schema.
    const tupleProps = byName.get('tuple_tool').inputSchema.properties;
    assert.deepEqual(tupleProps.list.items, { anyOf: [{ type: 'string' }, { type: 'number' }] });
    assert.deepEqual(tupleProps.bare.items, {});
    assert.deepEqual(tupleProps.single.items, { type: 'string' });

    // OpenAI /v1/responses rejects a top-level union without `type: "object"`.
    // The matching root description is deduplicated against the outer tool description.
    assert.equal(byName.get('anyof_tool').description, 'Root anyOf');
    assert.deepEqual(byName.get('anyof_tool').inputSchema, {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'number' } },
      required: ['a'],
    });
  } finally {
    await bridge.close();
  }
});

test('bridge prefers live tools service schemas when the step has no toolSet', async () => {
  const liveTools = [{ name: 'live_one', description: 'Live one', parameters: { type: 'object', properties: {} } }];
  const staleTools = [{ name: 'stale_tool', description: 'Bind-time', parameters: { type: 'object', properties: {} } }];
  const toolsService = { schemas: () => liveTools };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: staleTools,
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const list1 = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(list1.json.result.tools.map(t => t.name), ['live_one'], 'live schemas beat bind-time schemas');

    // Dynamic additions must reach Codex without a toolSet (tools/change path).
    liveTools.push({ name: 'live_two', description: 'Live two', parameters: { type: 'object', properties: {} } });
    bridge.notifyToolsChanged(route.token);
    const list2 = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(list2.json.result.tools.map(t => t.name), ['live_one', 'live_two']);
  } finally {
    await bridge.close();
  }
});

test('bridge formats file blocks, remote image URLs, offloaded image paths, and never leaks binary base64', async () => {
  const binaryPayload = 'QUJD'.repeat(2000);
  const bigPayload = 'A'.repeat(5 * 1024 * 1024 + 1), hostFallback = '/host/images/fallback.png', execFallback = '/exec/images/fallback.png';
  const hostFile = '/host/files/notes.txt';
  const execFile = '/exec/files/notes.txt';
  const hostImage = '/host/images/extra.png';
  const execImage = '/exec/images/extra.png';
  const hostShot = '/host/images/shot.png';
  const execShot = '/exec/images/shot.png';
  const unmappedShot = '/host/images/not-mapped.png';
  const throwPath = '/host/private/do-not-leak.png';
  const quotedName = 'q"name';
  const imageReads = [], imagePathReads = [], cancelAc = new AbortController(); let imagePathGets = 0, cancelledCall = false;
  const toolsService = {
    schemas: () => [{ name: 'content_tool', description: 'Content', parameters: { type: 'object', properties: {} } }],
    async execute(input) {
      return {
        results: [{
          callId: input.callId,
          result: {
            value: { secret: 'do-not-show' },
            content: cancelledCall ? [{ type: 'image', attachment: { attachmentId: 'att_abort', name: 'abort.png' } }] : [
              { type: 'file', attachment: { name: 'report.pdf', bytes: 2048 } },
              { type: 'file', attachment: { attachmentId: 'ok', name: 'notes.txt', bytes: 12, path: '/block/notes' } },
              { type: 'file', attachment: { attachmentId: 'bad', name: 'bad.bin', bytes: 4, path: '/block/bad' } },
              { type: 'image', url: 'https://example.test/pic.png' },
              { type: 'image', attachment: { attachmentId: 'att_inline', name: 'inline.png' }, data: 'AQID', mimeType: 'image/png' },
              ...['fail', 'empty', 'mismatch', 'big', 'fallback_unmap', 'fallback_throw'].map(id => ({
                type: 'image', attachment: { attachmentId: `att_${id}`, name: `${id}.png` }, ...(id === 'big' ? { data: bigPayload, mimeType: 'image/png' } : {}),
              })),
              { type: 'image', attachment: { attachmentId: 'att_known', name: quotedName }, offloaded: true },
              { type: 'image', attachment: { attachmentId: 'att_unknown' }, offloaded: true },
              { type: 'image', attachment: { attachmentId: 'att_unmap', name: 'plain.png' }, offloaded: true },
              { type: 'image', attachment: { attachmentId: 'att_throw', name: 'bad.png' }, offloaded: true },
              { type: 'audio', data: binaryPayload },
              { type: 'blob', data: binaryPayload },
            ],
          },
        }],
        additionalContexts: [{
          role: 'user',
          content: [
            { type: 'reasoning', text: 'private-reasoning' },
            { type: 'image', attachment: { attachmentId: 'img', name: 'extra.png', path: '/block/img' }, data: binaryPayload },
          ],
        }],
      };
    },
  };
  const attachments = {
    hostFiles: { ok: hostFile },
    hostImages: { att_known: hostShot, att_unmap: unmappedShot, img: hostImage, att_fail: hostFallback,
      att_empty: hostFallback, att_mismatch: hostFallback, wrong: hostImage, att_big: hostFallback, att_fallback_unmap: unmappedShot },
    fileHostPath(ref) {
      if (ref?.attachmentId === 'bad') throw new Error('bad ref');
      return this.hostFiles[ref?.attachmentId];
    },
    get imageHostPath() {
      imagePathGets += 1;
      return ref => {
        imagePathReads.push(ref?.attachmentId);
        if (['att_throw', 'att_fallback_throw'].includes(ref?.attachmentId)) throw new Error(`lookup failed ${throwPath}`);
        return this.hostImages[ref?.attachmentId];
      };
    },
    async readImageRequest(ref) {
      const id = ref?.attachmentId;
      imageReads.push(id);
      if (id === 'att_abort') cancelAc.abort();
      if (id === 'att_abort' || ['att_fail', 'att_fallback_unmap', 'att_fallback_throw'].includes(id)) throw new Error(`read failed ${throwPath}`);
      if (id === 'att_mismatch') {
        ref.attachmentId = 'wrong';
        return { attachment: ref, mediaType: 'image/png', data: new Uint8Array([9, 9, 9]) };
      }
      return { mediaType: 'image/png', data: id === 'att_empty' ? new Uint8Array(0) : new Uint8Array([1, 2, 3]) };
    },
  };
  const bridge = createBridge({
    getTools: () => toolsService,
    getAttachments: () => attachments,
    mapHostPath: hostPath => hostPath === hostFile ? execFile : hostPath === hostImage ? execImage : hostPath === hostShot ? execShot : hostPath === hostFallback ? execFallback : undefined,
  });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: toolsService.schemas(),
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const call = await httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'content_tool', arguments: {} },
    });
    assert.deepEqual(call.json.result.content, [
      { type: 'text', text: '[File "report.pdf" (2048 bytes)]' },
      { type: 'text', text: `[File "notes.txt" (12 bytes); read-only at ${JSON.stringify(execFile)}]` },
      { type: 'text', text: '[File "bad.bin" (4 bytes)]' },
      { type: 'text', text: '[Image URL: https://example.test/pic.png]' },
      { type: 'image', data: 'AQID', mimeType: 'image/png' },
      { type: 'text', text: `[Image "fail.png"; read-only at ${JSON.stringify(execFallback)}]` }, { type: 'text', text: `[Image "empty.png"; read-only at ${JSON.stringify(execFallback)}]` },
      { type: 'text', text: '[image unavailable]' },
      { type: 'text', text: `[Image "big.png"; read-only at ${JSON.stringify(execFallback)}]` },
      { type: 'text', text: '[image unavailable]' }, { type: 'text', text: '[image unavailable]' },
      { type: 'text', text: `[Image ${JSON.stringify(quotedName)} offloaded; read-only copy at ${JSON.stringify(execShot)}]` },
      { type: 'text', text: '[image unavailable]' },
      { type: 'text', text: '[image unavailable]' },
      { type: 'text', text: '[image unavailable]' },
      { type: 'text', text: '[audio content omitted]' },
      { type: 'text', text: '[blob content omitted]' },
      { type: 'text', text: `[Image "extra.png"; read-only at ${JSON.stringify(execImage)}]` },
    ]);
    // A JSON.stringify fallback would push the whole base64 payload into the model context.
    assert.ok(!call.raw.includes('QUJDQUJD'), 'binary payload must not leak into the tool result');
    assert.deepEqual([imageReads, imagePathReads.includes('att_inline'), imagePathGets], [['att_fail', 'att_empty', 'att_mismatch', 'att_fallback_unmap', 'att_fallback_throw'], false, imagePathReads.length]);
    assert.ok(![hostFile, hostImage, hostShot, hostFallback, unmappedShot, throwPath, '/block/', 'do-not-show', 'private-reasoning', 'lookup failed', 'read failed'].some(text => call.raw.includes(text)));

    cancelledCall = true;
    bridge.bindRoute(route.token, { schemas: toolsService.schemas(),
      step: { agent: { id: 'agent_cancel' }, signal: cancelAc.signal, runInInitiator: fn => fn() } });
    const cancelled = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'content_tool', arguments: {} } });
    assert.ok(cancelled.json.result.isError && ![throwPath, 'read failed'].some(text => cancelled.raw.includes(text)) && !imagePathReads.includes('att_abort'));
  } finally {
    await bridge.close();
  }
});

test('bridge fires onToolEnd after unbindStep removes the step mid-call', async () => {
  let release;
  const released = new Promise(resolve => { release = resolve; });
  const events = [];
  const toolsService = {
    schemas: () => [{ name: 'slow_tool', description: 'Slow', parameters: { type: 'object', properties: {} } }],
    async execute(input) {
      await released;
      return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'done' }] } }] };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: toolsService.schemas(),
      step: {
        agent: { id: 'agent_1' },
        signal: new AbortController().signal,
        runInInitiator: fn => fn(),
        onToolStart: () => events.push('start'),
        onToolEnd: () => events.push('end'),
      },
    });
    const pending = httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow_tool', arguments: {} },
    });
    for (let i = 0; i < 100 && events.length === 0; i++) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(events, ['start'], 'call must be in flight before unbindStep');
    bridge.unbindStep(route.token);
    release();
    const res = await pending;
    assert.equal(res.json.result.content[0].text, 'done');
    assert.deepEqual(events, ['start', 'end'], 'onToolEnd must still fire so active tool calls reach zero');
  } finally {
    await bridge.close();
  }
});

test('bridge pins tools/call to the step captured before the body and before execute', async () => {
  const schemas = [
    { name: 'defer_execute_tool', description: 'Activate', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
    { name: 'plugin_tool', description: 'Plugin', parameters: { type: 'object', properties: {} } },
    { name: 'other_tool', description: 'Other', parameters: { type: 'object', properties: {} } },
  ];
  const idle = 'No active host turn for tool execution.';
  const call = (id, name) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });
  const makeStep = id => {
    const events = [];
    return {
      agent: { id },
      signal: new AbortController().signal,
      events,
      onToolStart() { events.push('start'); },
      onToolEnd() { events.push('end'); },
      runInInitiator: fn => fn(),
    };
  };
  const ok = input => ({ results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'ok' }] } }] });

  {
    const executed = [];
    const bridge = createBridge({
      getTools: () => ({
        schemas: () => schemas,
        async execute(input) {
          executed.push(`${input.name}@${input.agent?.id ?? ''}`);
          return ok(input);
        },
      }),
    });
    try {
      const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
      const oldStep = makeStep('old');
      const newStep = makeStep('new');
      bridge.bindRoute(route.token, { schemas, step: oldStep });
      const held = httpPostHeld(route.mcpUrl, [call(1, 'plugin_tool'), call(2, 'other_tool')]);
      await held.ready;
      bridge.bindRoute(route.token, { step: newStep });
      const rebound = await held.finish();
      assert.deepEqual(executed, []);
      assert.deepEqual(rebound.json.map(item => item.result.content[0].text), [idle, idle]);
      assert.deepEqual(oldStep.events, []);
      assert.deepEqual(newStep.events, []);
      const listed = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
      assert.ok(listed.json.result.tools.some(tool => tool.name === 'plugin_tool'));

      const meta = httpPostHeld(route.mcpUrl, call(4, 'plugin_tool'));
      await meta.ready;
      assert.equal(bridge.bindRoute(route.token, { model: 'gpt-test' }), true);
      const kept = await meta.finish();
      assert.equal(kept.json.result.content[0].text, 'ok');
      assert.deepEqual(executed, ['plugin_tool@new']);
      assert.deepEqual(newStep.events, ['start', 'end']);

      bridge.unbindStep(route.token);
      const idleHeld = httpPostHeld(route.mcpUrl, [
        call(5, 'plugin_tool'),
        { jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} },
      ]);
      await idleHeld.ready;
      bridge.bindRoute(route.token, { step: newStep });
      const fromIdle = await idleHeld.finish();
      assert.equal(fromIdle.json[0].result.content[0].text, idle);
      assert.ok(fromIdle.json[1].result.tools.some(tool => tool.name === 'other_tool'));
      assert.deepEqual(executed, ['plugin_tool@new']);
      assert.deepEqual(newStep.events, ['start', 'end']);
    } finally {
      await bridge.close();
    }
  }

  {
    let release;
    const released = new Promise(resolve => { release = resolve; });
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const executed = [];
    const bridge = createBridge({
      getTools: () => ({
        schemas: () => schemas,
        async execute(input) {
          executed.push(`${input.name}@${input.agent?.id ?? ''}`);
          if (input.name === 'plugin_tool') {
            markStarted();
            await released;
          }
          return ok(input);
        },
      }),
    });
    try {
      const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
      const oldStep = makeStep('old');
      const newStep = makeStep('new');
      bridge.bindRoute(route.token, { schemas, step: oldStep });
      const pending = httpPostJson(route.mcpUrl, [call(1, 'plugin_tool'), call(2, 'other_tool')]);
      await started;
      bridge.bindRoute(route.token, { step: newStep });
      release();
      const res = await pending;
      assert.deepEqual(executed, ['plugin_tool@old']);
      assert.equal(res.json[0].result.content[0].text, 'ok');
      assert.equal(res.json[0].result.isError, undefined);
      assert.equal(res.json[1].result.content[0].text, idle);
      assert.deepEqual(oldStep.events, ['start', 'end']);
      assert.deepEqual(newStep.events, []);
    } finally {
      await bridge.close();
    }
  }

  {
    let release;
    const released = new Promise(resolve => { release = resolve; });
    let markParked;
    const parked = new Promise(resolve => { markParked = resolve; });
    const executed = [];
    const bridge = createBridge({
      getTools: () => ({
        schemas: () => schemas,
        async execute(input) {
          executed.push(input.name);
          if (input.name === 'plugin_tool' && executed.length === 1) {
            return {
              results: [{
                callId: input.callId,
                result: { isError: true, code: 'TOOL_DEFERRED', content: [{ type: 'text', text: 'tool is deferred and not yet loaded' }] },
              }],
            };
          }
          return ok(input);
        },
      }),
    });
    try {
      const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
      const oldStep = makeStep('old');
      const newStep = makeStep('new');
      let wraps = 0;
      oldStep.runInInitiator = fn => {
        wraps += 1;
        if (wraps === 1) {
          markParked();
          return released.then(() => fn());
        }
        return fn();
      };
      bridge.bindRoute(route.token, { schemas, step: oldStep });
      const pending = httpPostJson(route.mcpUrl, call(1, 'plugin_tool'));
      await parked;
      bridge.bindRoute(route.token, { step: newStep });
      release();
      const res = await pending;
      assert.deepEqual(executed, []);
      assert.equal(res.json.result.content[0].text, 'MCP tool call was cancelled.');
      assert.deepEqual(oldStep.events, ['start', 'end']);
      assert.deepEqual(newStep.events, []);

      wraps = 0;
      let markDefer;
      const deferParked = new Promise(resolve => { markDefer = resolve; });
      let releaseDefer;
      const deferReleased = new Promise(resolve => { releaseDefer = resolve; });
      oldStep.runInInitiator = fn => {
        wraps += 1;
        if (wraps === 2) {
          markDefer();
          return deferReleased.then(() => fn());
        }
        return fn();
      };
      bridge.bindRoute(route.token, { schemas, step: oldStep });
      const deferred = httpPostJson(route.mcpUrl, call(2, 'plugin_tool'));
      await deferParked;
      bridge.bindRoute(route.token, { step: newStep });
      releaseDefer();
      const deferredRes = await deferred;
      assert.deepEqual(executed, ['plugin_tool']);
      assert.equal(deferredRes.json.result.isError, true);
      assert.match(deferredRes.json.result.content[0].text, /deferred and not yet loaded/);
      assert.deepEqual(newStep.events, []);
      assert.ok(oldStep.events.includes('end'));
    } finally {
      await bridge.close();
    }
  }
});

test('bridge aborts an in-flight tool call on notifications/cancelled', async () => {
  const signals = [];
  let started = 0;
  let markStarted = () => {};
  const untilStarted = () => new Promise(resolve => { markStarted = resolve; });
  let gate = untilStarted();
  const toolsService = {
    schemas: () => [{ name: 'slow_tool', description: 'Slow', parameters: { type: 'object', properties: {} } }],
    execute(input) {
      const index = started++;
      if (index === 2) {
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'reused' }] } }] };
      }
      signals[index] = input.signal;
      markStarted();
      return new Promise((resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: toolsService.schemas(),
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const call = id => httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'slow_tool', arguments: {} },
    });
    const cancel = requestId => httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId },
    });
    const numeric = call(7);
    await gate;
    gate = untilStarted();
    const textual = call('7');
    await gate;
    const duplicate = await call(7);
    assert.equal(started, 2, 'a same-type in-flight id must not execute again');
    assert.equal(duplicate.json.error.code, -32600);
    assert.equal(signals[0].aborted, false);
    const cancelNumeric = await cancel(7);
    assert.equal(cancelNumeric.status, 202);
    const res = await numeric;
    assert.equal(res.json.result.isError, true);
    assert.equal(res.json.result.content[0].text, 'MCP tool call was cancelled.');
    assert.equal(signals[0].aborted, true, 'cancelled call must abort the request-scoped signal');
    assert.equal(signals[1].aborted, false);
    assert.equal((await cancel('7')).status, 202);
    const textualRes = await textual;
    assert.equal(textualRes.json.id, '7');
    assert.equal(textualRes.json.result.content[0].text, 'MCP tool call was cancelled.');
    assert.equal(signals[1].aborted, true);
    assert.equal((await call(7)).json.result.content[0].text, 'reused');

    const oldStep = { agent: { id: 'old' }, signal: new AbortController().signal, runInInitiator: fn => fn() };
    const newStep = { agent: { id: 'new' }, signal: new AbortController().signal, runInInitiator: fn => fn() };
    bridge.bindRoute(route.token, { step: oldStep });
    const heldCancel = httpPostHeld(route.mcpUrl, {
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 8 },
    });
    await heldCancel.ready;
    bridge.bindRoute(route.token, { step: newStep });
    gate = untilStarted();
    const crossStep = call(8);
    await gate;
    assert.equal((await heldCancel.finish()).status, 202);
    assert.equal(signals[3].aborted, false, 'old-step cancellation must not abort a new-step call');
    assert.equal((await cancel(8)).status, 202);
    assert.equal((await crossStep).json.result.content[0].text, 'MCP tool call was cancelled.');
    assert.equal(signals[3].aborted, true, 'current-step cancellation must still abort its call');
    gate = untilStarted();
    const closing = call(9);
    await gate;
    bridge.deleteRoute(route.token);
    assert.equal(signals[4].aborted, true, 'route deletion must still abort in-flight calls');
    assert.equal((await closing).json.result.content[0].text, 'MCP tool call was cancelled.');
  } finally {
    await bridge.close();
  }
});

test('bridge rejects repeated tool request ids only within one batch', async () => {
  let executions = 0;
  const bridge = createBridge({ getTools: () => ({
    execute: async input => ({ results: [{ callId: input.callId, result: {
      content: [{ type: 'text', text: String(++executions) }],
    } }] }),
  }) });
  try {
    const route = await bridge.createRoute({ useBili: false });
    bridge.bindRoute(route.token, {
      schemas: [{ name: 'batch_tool', parameters: { type: 'object', properties: {} } }],
      step: { agent: { id: 'agent' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const call = id => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'batch_tool', arguments: {} } });
    const batch = await httpPostJson(route.mcpUrl, [call(7), call(7), call('7'), call(8)]);
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.json.map(reply => reply.id), [7, 7, '7', 8]);
    assert.equal(batch.json[1].error.code, -32600);
    assert.deepEqual([0, 2, 3].map(i => batch.json[i].result.content[0].text), ['1', '2', '3']);
    assert.equal(executions, 3);
    const reused = await httpPostJson(route.mcpUrl, call(7));
    assert.equal(reused.json.result.content[0].text, '4');
    assert.equal(executions, 4);
  } finally {
    await bridge.close();
  }
});

test('bridge stops MCP batch dispatch when onToolStart deletes the route', async () => {
  let calls = 0;
  const bridge = createBridge({ getTools: () => ({ execute: () => { calls++; } }) });
  try {
    const route = await bridge.createRoute({ useBili: false });
    bridge.bindRoute(route.token, {
      schemas: [{ name: 'batch_tool', parameters: { type: 'object', properties: {} } }],
      step: { onToolStart: () => bridge.deleteRoute(route.token) },
    });
    const res = await httpPostJson(route.mcpUrl, [1, 2].map(id => ({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'batch_tool' },
    })));
    assert.equal(calls, 0);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.map(reply => reply.id), [1]);
    assert.equal(res.json[0].result.isError, true);
  } finally {
    await bridge.close();
  }
});

test('bridge appends a next-turn hint when a tool reports CAPABILITY_NOT_SELECTED', async () => {
  const hint = '(Newly discovered host tools become callable on the next host turn; finish this turn before invoking them.)';
  const toolsService = {
    schemas: () => [{ name: 'cap_tool', description: 'Cap', parameters: { type: 'object', properties: {} } }],
    async execute(input) {
      if (input.arguments?.mode === 'throw') throw new Error('CAPABILITY_NOT_SELECTED: tool not available');
      if (input.arguments?.mode === 'throw-hint') throw new Error(`CAPABILITY_NOT_SELECTED: tool not available\n${hint}`);
      if (['context', 'image', 'existing'].includes(input.arguments?.mode)) {
        const mode = input.arguments.mode;
        return {
          results: [{ callId: input.callId, result: {
            isError: true, code: 'CAPABILITY_NOT_SELECTED',
            content: mode === 'image' ? [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }]
              : [{ type: 'text', text: mode === 'existing' ? `failed\n${hint}` : 'failed' },
                { type: 'file', attachment: { name: 'main.txt', bytes: 3 } }],
          } }],
          additionalContexts: [{ content: [{ type: 'text', text: 'context unchanged' },
            { type: 'file', attachment: { name: 'extra.txt', bytes: 4 } }] }],
        };
      }
      if (input.arguments?.mode === 'info' || input.arguments?.mode === 'reason-only') {
        return {
          results: [{
            callId: input.callId,
            result: {
              isError: true,
              content: [],
              error: {
                message: 'not selected',
                info: input.arguments.mode === 'info'
                  ? { name: 'X', code: 'CAPABILITY_NOT_SELECTED', reason: 'PRIVATE' }
                  : { name: 'X', code: 'OTHER', reason: 'CAPABILITY_NOT_SELECTED' },
              },
            },
          }],
        };
      }
      return {
        results: [{
          callId: input.callId,
          result: { isError: true, code: 'CAPABILITY_NOT_SELECTED', content: [{ type: 'text', text: 'tool not selected' }] },
        }],
      };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: toolsService.schemas(),
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const settled = await httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cap_tool', arguments: {} },
    });
    assert.equal(settled.json.result.isError, true);
    const texts = settled.json.result.content.filter(c => c.type === 'text').map(c => c.text);
    assert.ok(texts.some(t => t.endsWith(hint)), 'hint must be appended to the model-visible error text');

    const thrown = await httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cap_tool', arguments: { mode: 'throw' } },
    });
    assert.equal(thrown.json.result.isError, true);
    assert.ok(thrown.json.result.content[0].text.endsWith(hint));

    const info = await httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cap_tool', arguments: { mode: 'info' } },
    });
    assert.equal(info.json.result.isError, true);
    assert.equal(info.json.result.content[0].text, `not selected\n${hint}`);
    assert.ok(!info.raw.includes('PRIVATE'));

    const reasonOnly = await httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cap_tool', arguments: { mode: 'reason-only' } },
    });
    assert.equal(reasonOnly.json.result.isError, true);
    assert.equal(reasonOnly.json.result.content[0].text, 'not selected');

    for (const [index, mode] of ['context', 'image', 'existing', 'throw-hint'].entries()) {
      const res = await httpPostJson(route.mcpUrl, {
        jsonrpc: '2.0', id: 10 + index, method: 'tools/call', params: { name: 'cap_tool', arguments: { mode } },
      });
      const content = res.json.result.content;
      assert.equal(content.filter(c => c.type === 'text').map(c => c.text).join('\n').split(hint).length - 1, 1, `${mode}: ${JSON.stringify(content)}`);
      if (mode === 'context' || mode === 'image' || mode === 'existing') {
        assert.equal(content.at(-1).text, 'context unchanged\n[File "extra.txt" (4 bytes)]', mode);
      }
      if (mode === 'context') {
        assert.equal(content[0].text, 'failed');
        assert.equal(content[1].text, '[File "main.txt" (3 bytes)]');
        assert.equal(content[2].text, hint);
      }
      if (mode === 'image') {
        assert.deepEqual(content[0], { type: 'image', data: 'QUJD', mimeType: 'image/png' });
        assert.equal(content[1].text, hint);
      }
      if (mode === 'existing') assert.ok(content[1].text.includes('main.txt'));
    }
  } finally {
    await bridge.close();
  }
});

test('bridge does not auto-activate when info.code outranks a deferred signal', async () => {
  const hint = '(Newly discovered host tools become callable on the next host turn; finish this turn before invoking them.)';
  const schemas = [
    { name: 'defer_execute_tool', description: 'Activate', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
    { name: 'plugin_tool', description: 'Plugin', parameters: { type: 'object', properties: { code: { type: 'string' } } } },
  ];
  const calls = [];
  let armed = false;
  const bridge = createBridge({
    getTools: () => ({
      schemas: () => schemas,
      async execute(input) {
        calls.push(input.name);
        if (input.name === 'defer_execute_tool') {
          armed = true;
          return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'activated' }] } }] };
        }
        if (armed) {
          armed = false;
          return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'loaded' }] } }] };
        }
        const code = input.arguments?.code;
        const info = code === 'reason-only' ? { reason: 'SECRET' }
          : code === 'plain' ? null
            : { code, reason: 'SECRET' };
        return {
          results: [{
            callId: input.callId,
            result: {
              isError: true,
              deferred: true,
              code: 'TOOL_DEFERRED',
              content: [{ type: 'text', text: 'tool is deferred and not yet loaded' }],
              error: { code: 'TOOL_DEFERRED', ...(info ? { info } : {}) },
            },
          }],
        };
      },
    }),
  });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas,
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const blocking = [
      'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE',
      'ABORTED', 'ABORTED_BEFORE_DISPATCH', 'PERMISSION_DENIED', 'CAPABILITY_NOT_SELECTED',
    ];
    for (const [index, code] of blocking.entries()) {
      const before = calls.length;
      const res = await httpPostJson(route.mcpUrl, {
        jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: { name: 'plugin_tool', arguments: { code } },
      });
      assert.equal(calls.length, before + 1, code);
      assert.equal(calls.at(-1), 'plugin_tool', code);
      assert.equal(res.json.result.isError, true, code);
      assert.equal(res.json.result.content[0].text.includes('tool is deferred and not yet loaded'), true, code);
      assert.equal(res.raw.includes('SECRET'), false, code);
      assert.equal(res.json.result.content[0].text.includes(hint), code === 'CAPABILITY_NOT_SELECTED', code);
    }
    for (const [offset, code] of ['plain', 'unknown', 'reason-only'].entries()) {
      const res = await httpPostJson(route.mcpUrl, {
        jsonrpc: '2.0', id: blocking.length + offset + 1, method: 'tools/call',
        params: { name: 'plugin_tool', arguments: { code } },
      });
      assert.equal(res.json.result.content[0].text, 'loaded', code);
      assert.equal(res.json.result.isError, undefined, code);
      assert.equal(res.raw.includes('SECRET'), false, code);
    }
    assert.equal(calls.filter(name => name === 'defer_execute_tool').length, 3);
  } finally {
    await bridge.close();
  }
});

test('bridge.createRoute rejects when close() races the pending listen', async () => {
  const bridge = createBridge({ getTools: () => ({ schemas: () => [], execute: async () => ({ results: [] }) }) });
  const pending = bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
  await bridge.close();
  await assert.rejects(pending, /Bridge has been closed/);
  assert.equal(bridge.status().listening, false, 'a raced close() must not resurrect the bridge');
});

test('bridge rejects oversized MCP bodies immediately and closes the connection', async () => {
  const bridge = createBridge({ getTools: () => ({ schemas: () => [], execute: async () => ({ results: [] }) }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    const u = new URL(route.mcpUrl);
    // Raw socket: the bridge must answer before the declared 20MB body arrives, so the HTTP client's
    // own EPIPE/RST handling would race the response. Here we stop writing right at the 8MB limit.
    const res = await new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.connect({ host: u.hostname, port: Number(u.port) }, () => {
        sock.write(`POST ${u.pathname} HTTP/1.1\r\nHost: ${u.hostname}:${u.port}\r\nContent-Type: application/json\r\nContent-Length: ${20 * 1024 * 1024}\r\nConnection: keep-alive\r\n\r\n`);
        const chunk = Buffer.alloc(1024 * 1024, 'x');
        for (let i = 0; i < 8; i++) sock.write(chunk);
        sock.write('x'); // one byte past the 8MB limit
      });
      sock.setEncoding('utf8');
      let raw = '';
      const finish = (value, err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) { sock.destroy(); reject(err); return; }
        sock.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null, new Error('413 was not sent before the slow body finished')), 5000);
      sock.on('data', chunk => {
        raw += chunk;
        const headEnd = raw.indexOf('\r\n\r\n');
        if (headEnd === -1) return;
        const head = raw.slice(0, headEnd).split('\r\n');
        const status = Number(head[0].split(' ')[1]);
        const headers = {};
        for (const line of head.slice(1)) {
          const idx = line.indexOf(':');
          if (idx > 0) headers[line.slice(0, idx).toLowerCase()] = line.slice(idx + 1).trim();
        }
        const body = raw.slice(headEnd + 4);
        const expected = Number(headers['content-length'] || 0);
        if (body.length >= expected) finish({ status, headers, body });
      });
      sock.on('error', () => { finish(null, new Error('connection errored before the 413 response')); });
      sock.on('close', () => finish(null, new Error('connection closed without a 413 response')));
    });
    assert.equal(res.status, 413);
    assert.equal(res.headers.connection, 'close');
    assert.deepEqual(JSON.parse(res.body), { error: 'request body too large' });
  } finally {
    await bridge.close();
  }
});

test('bridge toolSet scoped failure falls back to bind-time schemas without leaking unscoped tools', async () => {
  const hidden = [{ name: 'gated_secret', description: 'gated', parameters: { type: 'object', properties: {} } }];
  const fallback = [{ name: 'fallback_tool', description: 'fallback', parameters: { type: 'object', properties: {} } }];
  const stepToolSet = { id: 'ts_failing' };
  let scopedBehavior = 'throw';
  const schemaCalls = [];
  const toolsService = {
    schemas(agent, toolSet) {
      schemaCalls.push(toolSet);
      if (!toolSet) return hidden;
      if (scopedBehavior === 'throw') throw new Error('scoped lookup failed');
      return { not: 'an array' };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: fallback,
      step: { agent: {}, toolSet: stepToolSet, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(list.json.result.tools.map(t => t.name), ['fallback_tool']);

    scopedBehavior = 'non-array';
    const list2 = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(list2.json.result.tools.map(t => t.name), ['fallback_tool']);
    assert.ok(schemaCalls.every(toolSet => toolSet === stepToolSet), 'failed scoped queries must never call the unscoped live schema list');
  } finally {
    await bridge.close();
  }
});

test('bridge negotiates MCP protocolVersion against a whitelist and reports the package version', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const bridge = createBridge({ getTools: () => ({ schemas: () => [], execute: async () => ({ results: [] }) }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    const cases = [
      ['2025-06-18', '2025-06-18'],
      ['2024-11-05', '2024-11-05'],
      ['2099-01-01', '2025-03-26'],
      [undefined, '2025-03-26'],
    ];
    for (const [index, [requested, expected]] of cases.entries()) {
      const init = await httpPostJson(route.mcpUrl, {
        jsonrpc: '2.0',
        id: index + 1,
        method: 'initialize',
        params: requested === undefined ? {} : { protocolVersion: requested },
      });
      assert.equal(init.json.result.protocolVersion, expected, `protocolVersion for ${requested}`);
      assert.equal(init.json.result.serverInfo.name, 'host_tools');
      assert.equal(init.json.result.serverInfo.version, pkg.version, 'serverInfo.version must track package.json');
    }
  } finally {
    await bridge.close();
  }
});

test('bridge refreshRouteTools shallow snapshot short-circuits unchanged schemas but still detects in-place push', async () => {
  const liveTools = [{ name: 'one', description: 'One', parameters: { type: 'object', properties: {} } }];
  const bridge = createBridge({ getTools: () => ({ schemas: () => liveTools }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: liveTools,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const sseEvents = [];
    const sseReq = http.get(route.mcpUrl);
    await new Promise(resolve => {
      sseReq.on('response', res => {
        res.on('data', chunk => {
          if (chunk.toString('utf8').includes('notifications/tools/list_changed')) sseEvents.push(chunk.toString('utf8'));
        });
        resolve();
      });
    });

    bridge.notifyToolsChanged(route.token);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sseEvents.length, 0, 'unchanged schemas must short-circuit without a bogus list_changed');

    liveTools.push({ name: 'two', description: 'Two', parameters: { type: 'object', properties: {} } });
    bridge.notifyToolsChanged(route.token);
    await new Promise(r => setTimeout(r, 30));
    assert.ok(sseEvents.length >= 1, 'an in-place push must still push list_changed');
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.ok(list.json.result.tools.some(t => t.name === 'two'));
    sseReq.destroy();
  } finally {
    await bridge.close();
  }
});

test('bridge trims schema metadata, deduplicates matching root description, normalizes nullable, and drops dangling root-union required keys', async () => {
  const liveTools = [{
    name: 'schema_tool',
    description: 'Schema edge cases',
    parameters: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      title: 'Root',
      $id: 'urn:example:root',
      $comment: 'token noise',
      description: 'Schema edge cases',
      examples: [{ a: 1 }],
      type: 'object',
      properties: {
        examples: { type: 'string', title: 'Examples property', examples: ['x'] },
        title: { type: 'string' },
        description: { type: 'string', description: 'Schema edge cases' },
        maybe: { type: 'string', nullable: true },
        maybeList: { type: ['string', 'number'], nullable: true },
      },
    },
  }, {
    name: 'diff_desc_tool', description: 'Outer description',
    parameters: { type: 'object', description: 'Outer description ', properties: {} },
  }, {
    name: 'empty_outer_tool', description: '',
    parameters: { type: 'object', description: 'empty_outer_tool', properties: {} },
  }, {
    name: 'union_tool',
    description: 'Root union',
    parameters: {
      oneOf: [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['ghost', 'a'] },
        { type: 'object', properties: { b: { type: 'string' } }, required: ['a', 'ghost'] },
      ],
    },
  }];
  const bridge = createBridge({ getTools: () => ({ schemas: () => liveTools }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, { schemas: liveTools });
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const schemaEntry = list.json.result.tools.find(t => t.name === 'schema_tool');
    const schemaTool = schemaEntry.inputSchema;
    for (const key of ['$schema', '$id', '$comment', 'examples', 'title', 'nullable', 'description']) {
      assert.equal(schemaTool[key], undefined, `${key} metadata must be stripped at the root`);
    }
    assert.equal(schemaEntry.description, 'Schema edge cases');
    assert.equal(liveTools[0].parameters.description, 'Schema edge cases');
    assert.equal(schemaTool.properties.description.description, 'Schema edge cases');
    assert.equal(list.json.result.tools.find(t => t.name === 'diff_desc_tool').inputSchema.description, 'Outer description ');
    const emptyOuterEntry = list.json.result.tools.find(t => t.name === 'empty_outer_tool');
    assert.deepEqual([emptyOuterEntry.description, emptyOuterEntry.inputSchema.description], ['empty_outer_tool', 'empty_outer_tool']);
    assert.equal(schemaTool.properties.examples.type, 'string', 'a property named examples must survive');
    assert.equal(schemaTool.properties.examples.title, undefined, 'title metadata is stripped inside a schema');
    assert.equal(schemaTool.properties.examples.examples, undefined, 'examples keyword is stripped inside a schema');
    assert.equal(schemaTool.properties.title.type, 'string', 'a property named title must survive');
    assert.deepEqual(schemaTool.properties.maybe.type, ['string', 'null'], 'nullable:true widens a scalar type');
    assert.equal(schemaTool.properties.maybe.nullable, undefined, 'raw nullable must not reach the published schema');
    assert.deepEqual(schemaTool.properties.maybeList.type, ['string', 'number', 'null'], 'nullable:true appends to a type array');

    const unionTool = list.json.result.tools.find(t => t.name === 'union_tool').inputSchema;
    assert.deepEqual(unionTool, {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      required: ['a'],
    }, 'dangling required keys must be filtered while a common declared key survives');
  } finally {
    await bridge.close();
  }
});

test('bridge returns structuredContent directly instead of an empty content wrapper', async () => {
  const liveTools = [
    { name: 'structured_obj', description: 'Obj', parameters: { type: 'object', properties: {} } },
    { name: 'structured_str', description: 'Str', parameters: { type: 'object', properties: {} } },
  ];
  const toolsService = {
    schemas: () => liveTools,
    async execute(input) {
      const structuredContent = input.name === 'structured_str' ? 'plain text result' : { ok: true, count: 2 };
      return { results: [{ callId: input.callId, result: { content: [], structuredContent } }] };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: liveTools,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const obj = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'structured_obj', arguments: {} } });
    assert.deepEqual(obj.json.result.content, [{ type: 'text', text: '{"ok":true,"count":2}' }]);
    assert.ok(!obj.raw.includes('structuredContent'), 'the empty content/structuredContent wrapper must not leak');
    const str = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'structured_str', arguments: {} } });
    assert.deepEqual(str.json.result.content, [{ type: 'text', text: 'plain text result' }]);
  } finally {
    await bridge.close();
  }
});

test('bridge forces a schema refresh after ops_discover_tools mutates an existing schema in place', async () => {
  const liveTools = [
    { name: 'ops_discover_tools', description: 'Activate tools', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'plugin_tool', description: 'Plugin tool', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
  ];
  const toolsService = {
    schemas: () => liveTools,
    async execute(input) {
      if (input.name === 'ops_discover_tools') {
        // Same array length and element identity: only a forced rebuild can observe this mutation.
        liveTools[1].parameters.properties.b = { type: 'number' };
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'activated' }] } }] };
      }
      return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'ok' }] } }] };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: liveTools,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const sseEvents = [];
    const sseReq = http.get(route.mcpUrl);
    await new Promise(resolve => {
      sseReq.on('response', res => {
        res.on('data', chunk => {
          if (chunk.toString('utf8').includes('notifications/tools/list_changed')) sseEvents.push(chunk.toString('utf8'));
        });
        resolve();
      });
    });
    const call = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ops_discover_tools', arguments: { query: 'plugin' } } });
    assert.equal(call.json.result.content[0].text, 'activated');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sseEvents.length, 1, 'in-place schema mutation must push exactly one list_changed');
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const plugin = list.json.result.tools.find(t => t.name === 'plugin_tool');
    assert.equal(plugin.inputSchema.properties.b.type, 'number', 'mutated property must be republished');
    sseReq.destroy();
  } finally {
    await bridge.close();
  }
});

test('bridge honors imageDetail low and renders file/binary additionalContexts without base64 leakage', async () => {
  const binaryPayload = 'QUJD'.repeat(2000);
  let targetSeen = null;
  const attachments = {
    async readImageRequest(ref, target) {
      targetSeen = target;
      return { mediaType: 'image/webp', data: new Uint8Array([1, 2, 3]) };
    },
  };
  const toolsService = {
    schemas: () => [{ name: 'img_ctx', description: 'Img', parameters: { type: 'object', properties: {} } }],
    async execute(input) {
      return {
        results: [{
          callId: input.callId,
          result: {
            content: [
              { type: 'text', text: 'ok' },
              { type: 'image', attachment: { attachmentId: 'att_low' } },
            ],
          },
        }],
        additionalContexts: [
          { role: 'user', content: [{ type: 'text', text: 'ctx text' }, { type: 'file', attachment: { name: 'report.bin', bytes: 4096 } }] },
          { type: 'blob', data: binaryPayload },
          { type: 'blob', data: new Uint8Array([1, 2, 3]) },
          { type: 'audio', url: `data:audio/wav;base64,${binaryPayload}` },
          { type: 'resource', resource: { uri: 'file:///x', blob: binaryPayload } },
          { type: 'resource', resource: { uri: 'file:///r', text: 'kept' } },
          { type: 'image', attachment: { name: 'bare.png' }, url: `data:image/png;base64,${binaryPayload}` },
          { type: 'image', data: new Uint8Array([1, 2, 3]) },
          { type: 'image', url: 'https://example.test/pic.png' },
          { type: 'image', text: 'caption', url: `data:image/png;base64,${binaryPayload}` },
          { url: `  data:image/png;base64,${binaryPayload}` },
          { note: 'keep', data: 'ordinary-value' },
          'user note mentioning data:image/png;base64,inline-user-text',
        ],
      };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService, getAttachments: () => attachments });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      imageDetail: 'low',
      schemas: toolsService.schemas(),
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const call = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'img_ctx', arguments: {} } });
    assert.deepEqual(targetSeen, {
      width: 512,
      height: 512,
      maxBytes: 262_144,
      maxImageBytes: 262_144,
      imageTargetBytes: 262_144,
    });
    assert.deepEqual(call.json.result.content, [
      { type: 'text', text: 'ok' },
      { type: 'image', data: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/webp' },
      { type: 'text', text: 'ctx text\n[File "report.bin" (4096 bytes)]' },
      { type: 'text', text: '[blob content omitted]' },
      { type: 'text', text: '[blob content omitted]' },
      { type: 'text', text: '[audio content omitted]' },
      { type: 'text', text: '[resource content omitted]' },
      { type: 'text', text: '{"type":"resource","resource":{"uri":"file:///r","text":"kept"}}' },
      { type: 'text', text: '[Image "bare.png"]' },
      { type: 'text', text: '[Image "image"]' },
      { type: 'text', text: '{"type":"image","url":"https://example.test/pic.png"}' },
      { type: 'text', text: 'caption' },
      { type: 'text', text: '[image content omitted]' },
      { type: 'text', text: '{"note":"keep","data":"ordinary-value"}' },
      { type: 'text', text: 'user note mentioning data:image/png;base64,inline-user-text' },
    ]);
    assert.ok(!call.raw.includes('QUJDQUJD'), 'binary additionalContexts must not leak base64');
  } finally {
    await bridge.close();
  }
});

test('bridge bili routes always request the proxy compression lane and hide the duplicate ACP tools', async () => {
  const received = [];
  const biliServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      received.push(req.headers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => biliServer.listen(0, '127.0.0.1', r));
  const bridge = createBridge({ discoverBiliOrigin: () => `http://127.0.0.1:${biliServer.address().port}` });
  const acpSchemas = [
    { name: 'compress', description: 'Compress', parameters: { type: 'object', properties: {} } },
    { name: 'decompress', description: 'Decompress', parameters: { type: 'object', properties: {} } },
    { name: 'search_context', description: 'Search', parameters: { type: 'object', properties: {} } },
    { name: 'acp_status', description: 'Status', parameters: { type: 'object', properties: {} } },
    { name: 'acp_cache', description: 'Cache', parameters: { type: 'object', properties: {} } },
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
  ];
  const listedToolNames = async route => {
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    return list.json.result.tools.map(t => t.name);
  };
  try {
    const biliRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
    const directRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(biliRoute.token, { sessionId: 'sess_bili', schemas: acpSchemas });
    bridge.bindRoute(directRoute.token, { sessionId: 'sess_direct', schemas: acpSchemas });

    // Bili owns the compression surface in its proxy lane; the bridge must not expose a second
    // copy of the ACP tools under Codex's namespaced MCP names.
    assert.deepEqual(await listedToolNames(biliRoute), ['read']);
    // Direct routes keep the unchanged DSH tool surface, route-level compress included.
    assert.deepEqual(
      (await listedToolNames(directRoute)).sort(),
      ['acp_cache', 'acp_status', 'compress', 'decompress', 'read', 'search_context'],
    );

    await httpPostJson(`${biliRoute.relayBaseUrl}/responses`, { input: [] });
    // Even with a DSH compress schema on the route, Codex would only ever declare it as
    // `mcp__host_tools__compress`, which Bili 0.1.219 never matches: the relay must always ask
    // for the proxy lane or the whole compression surface stays off.
    assert.equal(received[0]['x-bili-plugin-compression'], 'proxy');
    assert.equal(received[0]['x-bili-plugin-conversation'], 'sess_bili');

    // Toggling useBili rebuilds the route surface, and each direction is symmetric.
    bridge.bindRoute(biliRoute.token, { useBili: false });
    assert.deepEqual(
      (await listedToolNames(biliRoute)).sort(),
      ['acp_cache', 'acp_status', 'compress', 'decompress', 'read', 'search_context'],
    );
    bridge.bindRoute(biliRoute.token, { useBili: true });
    assert.deepEqual(await listedToolNames(biliRoute), ['read']);

    // Without a conversation session there is no plugin identity and the relay sends no plugin
    // headers, so the host surface must stay whole instead of losing search_context & friends.
    const noSessionRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
    bridge.bindRoute(noSessionRoute.token, { schemas: acpSchemas });
    assert.deepEqual(
      (await listedToolNames(noSessionRoute)).sort(),
      ['acp_cache', 'acp_status', 'compress', 'decompress', 'read', 'search_context'],
    );
    await httpPostJson(`${noSessionRoute.relayBaseUrl}/responses`, { input: [] }, STALE_BILI_RELAY_HEADERS);
    assert.deepEqual(biliRelayHeaders(received.at(-1)), {});

    // MCP-only routes have no physical relay, so a discovered proxy must not claim the compression
    // surface; the relay rejects the request before any Bili attempt is made.
    const mcpOnlyRoute = await bridge.createRoute({ upstreamBaseUrl: '', useBili: true });
    bridge.bindRoute(mcpOnlyRoute.token, { sessionId: 'sess_mcp_only', schemas: acpSchemas });
    assert.deepEqual(
      (await listedToolNames(mcpOnlyRoute)).sort(),
      ['acp_cache', 'acp_status', 'compress', 'decompress', 'read', 'search_context'],
    );
    const mcpOnlyRelay = await httpPostJson(`${mcpOnlyRoute.relayBaseUrl}/responses`, { input: [] });
    assert.equal(mcpOnlyRelay.status, 502);
    assert.equal(received.length, 2);

    // Ownership also depends on the relay base URL; a real change flips the surface and the digest
    // drives exactly one list_changed per active SSE route, while identical re-binds stay silent.
    const sseReq = http.get(biliRoute.mcpUrl);
    await new Promise((resolve, reject) => {
      sseReq.on('response', res => {
        res.on('data', () => {});
        resolve();
      });
      sseReq.on('error', reject);
    });
    const pushesBefore = bridge.status().stats.mcpListChangedPushes;
    bridge.bindRoute(biliRoute.token, { upstreamBaseUrl: '' });
    assert.deepEqual(
      (await listedToolNames(biliRoute)).sort(),
      ['acp_cache', 'acp_status', 'compress', 'decompress', 'read', 'search_context'],
    );
    assert.equal(bridge.status().stats.mcpListChangedPushes, pushesBefore + 1);
    bridge.bindRoute(biliRoute.token, { upstreamBaseUrl: 'https://example.test/v1' });
    assert.deepEqual(await listedToolNames(biliRoute), ['read']);
    assert.equal(bridge.status().stats.mcpListChangedPushes, pushesBefore + 2);
    bridge.bindRoute(biliRoute.token, {
      sessionId: 'sess_bili',
      upstreamBaseUrl: 'https://example.test/v1',
      biliOriginOverride: '',
    });
    assert.deepEqual(await listedToolNames(biliRoute), ['read']);
    assert.equal(bridge.status().stats.mcpListChangedPushes, pushesBefore + 2);
    sseReq.destroy();

    // An unreachable proxy leaves the relay on the direct path, so filtering here would remove a
    // working host tool (search_context) without any Bili replacement.
    const offlineBridge = createBridge({ discoverBiliOrigin: () => null });
    try {
      const offlineRoute = await offlineBridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
      offlineBridge.bindRoute(offlineRoute.token, { sessionId: 'sess_offline', schemas: acpSchemas });
      const offlineList = await httpPostJson(offlineRoute.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      assert.deepEqual(
        offlineList.json.result.tools.map(t => t.name).sort(),
        ['acp_cache', 'acp_status', 'compress', 'decompress', 'read', 'search_context'],
      );
    } finally {
      await offlineBridge.close();
    }
  } finally {
    await bridge.close();
    biliServer.closeAllConnections?.();
    await new Promise(r => biliServer.close(r));
  }
});

test('bridge keeps route-lifetime aliases across reorder, collision add/remove, and rejects retired aliases', async () => {
  const make = name => ({ name, description: name, parameters: { type: 'object', properties: {} } });
  const executed = [];
  const live = [make('plain'), make('a_b'), make('a.b')];
  const toolsService = {
    schemas: () => live,
    async execute(input) {
      executed.push(input.name);
      return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: `ran:${input.name}` }] } }] };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  const aliasMap = async mcpUrl => {
    const listed = await httpPostJson(mcpUrl, { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} });
    return Object.fromEntries(listed.json.result.tools.map(t => [t.name, t.description]));
  };
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: live,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    assert.deepEqual(await aliasMap(route.mcpUrl), { a_b: 'a.b', a_b__2: 'a_b', plain: 'plain' });

    live.reverse();
    bridge.notifyToolsChanged(route.token);
    assert.deepEqual(await aliasMap(route.mcpUrl), { a_b: 'a.b', a_b__2: 'a_b', plain: 'plain' }, 'reorder must not reassign aliases');

    live.push(make('a b'));
    bridge.notifyToolsChanged(route.token);
    let aliases = await aliasMap(route.mcpUrl);
    assert.equal(aliases.a_b__3, 'a b', 'a newly colliding tool takes a fresh, never-used alias');
    assert.equal(aliases.a_b, 'a.b', 'an existing alias must not move to the new colliding tool');
    assert.equal(aliases.a_b__2, 'a_b');

    live.splice(live.findIndex(tool => tool.name === 'a_b'), 1);
    bridge.notifyToolsChanged(route.token);
    aliases = await aliasMap(route.mcpUrl);
    assert.equal(Object.hasOwn(aliases, 'a_b__2'), false, 'a removed tool is no longer published');
    const retired = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'a_b__2', arguments: {} } });
    assert.equal(retired.json.result.isError, true, 'a retired alias must fail closed');
    assert.match(retired.json.result.content[0].text, /no longer available/);

    live.push(make('a:b'));
    bridge.notifyToolsChanged(route.token);
    aliases = await aliasMap(route.mcpUrl);
    assert.equal(aliases.a_b__4, 'a:b', 'the retired alias stays reserved instead of being recycled');
    assert.equal(Object.hasOwn(aliases, 'a_b__2'), false);

    // A tool whose original name equals a retired alias must not resurrect that alias either.
    live.push(make('a_b__2'));
    bridge.notifyToolsChanged(route.token);
    aliases = await aliasMap(route.mcpUrl);
    assert.equal(aliases.a_b__2__2, 'a_b__2', 'a tool named like a retired alias gets its own fresh alias');
    const shadow = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'a_b__2', arguments: {} } });
    assert.equal(shadow.json.result.isError, true, 'the retired alias must not execute a tool whose original name equals it');
    assert.match(shadow.json.result.content[0].text, /no longer available/);

    live.push(make('a_b'));
    bridge.notifyToolsChanged(route.token);
    aliases = await aliasMap(route.mcpUrl);
    assert.equal(aliases.a_b__2, 'a_b', 'a re-added tool reuses its original alias');

    // A tool that is not published by the live schema must fail closed, not fall back to its raw name.
    const ghost = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'not_published', arguments: {} } });
    assert.equal(ghost.json.result.isError, true, 'an unpublished tool name must fail closed');
    assert.match(ghost.json.result.content[0].text, /not available/);
    assert.equal(executed.includes('not_published'), false, 'an unpublished tool must never reach toolsSvc.execute');

    const call = async name => {
      const reply = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name, arguments: {} } });
      assert.equal(reply.json.result.isError, undefined, `call ${name}`);
      return reply.json.result.content[0].text;
    };
    assert.equal(await call('a_b'), 'ran:a.b');
    assert.equal(await call('a_b__2'), 'ran:a_b');
    assert.equal(await call('a_b__3'), 'ran:a b');
    assert.equal(await call('a_b__4'), 'ran:a:b');
    assert.equal(await call('a_b__2__2'), 'ran:a_b__2');
    assert.deepEqual(executed, ['a.b', 'a_b', 'a b', 'a:b', 'a_b__2'], 'aliases always execute the original DSH tool name');
  } finally {
    await bridge.close();
  }
});

test('bridge root oneOf/anyOf flattening preserves conflicting property alternatives', async () => {
  const branches = [
    {
      type: 'object',
      properties: {
        action: { const: 'read' },
        value: { type: 'string' },
        shared: { type: 'string', minLength: 1 },
      },
      required: ['action', 'value'],
    },
    {
      type: 'object',
      properties: {
        action: { const: 'write' },
        value: { type: 'number' },
        shared: { minLength: 1, type: 'string' },
      },
      required: ['action'],
    },
  ];
  const tools = [
    { name: 'action_oneof', description: 'Root oneOf', parameters: { oneOf: branches } },
    { name: 'action_anyof', description: 'Root anyOf', parameters: { anyOf: branches } },
  ];
  const expected = {
    type: 'object',
    properties: {
      action: { anyOf: [{ const: 'read' }, { const: 'write' }] },
      value: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      shared: { type: 'string', minLength: 1 },
    },
    required: ['action'],
  };
  const bridge = createBridge({ getTools: () => ({ schemas: () => tools }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: tools,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const listed = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(listed.json.result.tools.map(t => t.name), ['action_anyof', 'action_oneof']);
    for (const tool of listed.json.result.tools) {
      assert.deepEqual(tool.inputSchema, expected, `${tool.name} must keep both legal branches`);
      assert.equal(Object.hasOwn(tool.inputSchema.properties.shared, 'anyOf'), false, 'identical schemas are not wrapped twice');
    }
  } finally {
    await bridge.close();
  }
});

test('bridge explicit notify rebuilds in-place nested schema/description changes and is silent when unchanged', async () => {
  const live = [{
    name: 'evolve',
    description: 'Old',
    parameters: {
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: { mode: { type: 'string' }, other: { type: 'string' } },
          required: ['mode', 'other'],
        },
        sibling: { type: 'string', enum: ['b', 'a'], default: 'b' },
      },
      required: ['nested', 'sibling'],
    },
  }];
  const bridge = createBridge({ getTools: () => ({ schemas: () => live }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: live,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const first = (await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).json.result.tools[0];
    assert.equal(first.description, 'Old');
    assert.equal(first.inputSchema.properties.nested.properties.mode.type, 'string');

    const sseEvents = [];
    const sseReq = http.get(route.mcpUrl);
    await new Promise(resolve => {
      sseReq.on('response', res => {
        res.on('data', chunk => {
          if (chunk.toString('utf8').includes('notifications/tools/list_changed')) sseEvents.push(chunk.toString('utf8'));
        });
        resolve();
      });
    });

    live[0].description = 'New';
    live[0].parameters.properties.nested.properties.mode.type = 'number';
    bridge.notifyToolsChanged(route.token);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sseEvents.length, 1, 'an explicit notification must see in-place nested mutations');
    const updated = (await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).json.result.tools[0];
    assert.equal(updated.description, 'New');
    assert.equal(updated.inputSchema.properties.nested.properties.mode.type, 'number');

    bridge.notifyToolsChanged(route.token);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sseEvents.length, 1, 'an explicit no-change notification must not push a false list_changed');

    live[0].description = 'Newest';
    bridge.notifyAllToolsChanged();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sseEvents.length, 2, 'notifyAllToolsChanged also forces an in-place rebuild');

    const pushes = () => bridge.status().stats.mcpListChangedPushes;
    let expected = pushes();
    live[0].parameters.required = ['sibling', 'nested'];
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), expected, 'top-level string required reorder must not push');
    const reordered = (await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} })).json.result.tools[0];
    assert.deepEqual(reordered.inputSchema, { ...updated.inputSchema, required: ['sibling', 'nested'] }, 'wire keeps caller order and other fields');
    live[0].parameters.required = ['nested'];
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), ++expected, 'changed required set must push');
    live[0].parameters.properties.nested.required = ['other', 'mode'];
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), ++expected, 'nested required reorder must push');
    live[0].parameters.properties['2'] = { type: 'string' };
    live[0].parameters.required = ['nested', 2];
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), ++expected, 'non-string required must push');
    live[0].parameters.required = [2, 'nested'];
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), ++expected, 'non-string required reorder must push');
    live[0].parameters.properties.sibling.minLength = 0;
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), expected, 'explicit zero minLength on string is normalized away');
    live[0].parameters.properties.sibling.minLength = 1;
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), ++expected, 'real minLength change must push');
    live[0].parameters.properties.nested.minLength = 0;
    bridge.notifyToolsChanged(route.token);
    assert.equal(pushes(), ++expected, 'zero minLength on an object type is not dropped');
    sseReq.destroy();
  } finally {
    await bridge.close();
  }
});

test('bridge accepts an authoritative empty live schema list and only falls back on non-array', async () => {
  const stale = [{ name: 'stale_tool', description: 'stale', parameters: { type: 'object', properties: {} } }];
  let live = [{ name: 'live_one', description: 'live', parameters: { type: 'object', properties: {} } }];
  const bridge = createBridge({ getTools: () => ({ schemas: () => live }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: stale,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const first = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(first.json.result.tools.map(t => t.name), ['live_one']);

    live = [];
    bridge.notifyToolsChanged(route.token);
    const empty = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(empty.json.result.tools, [], 'an authoritative empty list must revoke bind-time tools');

    live = { not: 'an array' };
    const fallback = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    assert.deepEqual(fallback.json.result.tools.map(t => t.name), ['stale_tool'], 'non-array live schemas keep the existing fallback');
  } finally {
    await bridge.close();
  }
});

test('bridge publishes the PTC model face (run_code) instead of the registry projection', async () => {
  // ops-ptc presents only the reserved run_code transport while the registry still lists the tools
  // the program body may call. Publishing the registry face hides run_code and every direct call
  // fails with "only `run_code` is callable directly".
  const runCodeSchema = {
    name: 'run_code',
    description: 'Execute a program that calls DSH tools',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  };
  const registryTools = [
    { name: 'create_note', description: 'Create note', parameters: { type: 'object', properties: {} } },
    { name: 'update_memory', description: 'Update memory', parameters: { type: 'object', properties: {} } },
  ];
  const schemaCalls = [];
  const executions = [];
  const stepToolSet = { id: 'ts_ptc' };
  const toolsService = {
    schemas(agent, toolSet) {
      schemaCalls.push({ agent, toolSet });
      return registryTools;
    },
    async execute(input) {
      executions.push(input);
      return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'program ran' }] } }] };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: [runCodeSchema],
      step: {
        agent: { id: 'agent_ptc' },
        toolSet: stepToolSet,
        signal: new AbortController().signal,
        runInInitiator: fn => fn(),
      },
    });

    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(list.json.result.tools.map(t => t.name), ['run_code'], 'the model face wins over the registry projection');

    const call = await httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'run_code', arguments: { code: 'return await tools.create_note({})' } },
    });
    assert.equal(call.json.result.isError, undefined);
    assert.equal(executions.length, 1);
    assert.equal(executions[0].name, 'run_code');
    assert.deepEqual(executions[0].toolSet, stepToolSet, 'the PTC gate must travel with the bridged call');
    assert.equal(executions[0].arguments.code, 'return await tools.create_note({})');
  } finally {
    await bridge.close();
  }
});

test('bridge narrows a step-gated live face to the authorized model face and publishes nothing after revocation', async () => {
  const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } });
  const authorized = [tool('alpha_tool'), tool('beta_tool')];
  const gate = { id: 'ts_narrow' };
  let live = [tool('alpha_tool'), tool('beta_tool'), tool('gamma_tool')];
  const schemaCalls = [];
  const bridge = createBridge({
    getTools: () => ({
      schemas: (agent, toolSet) => {
        schemaCalls.push({ agent, toolSet });
        return live;
      },
    }),
  });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      sessionId: 'sess_narrow_1',
      schemas: authorized,
      step: { agent: { id: 'agent_1' }, toolSet: gate, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });

    const first = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(first.json.result.tools.map(t => t.name), ['alpha_tool', 'beta_tool'], 'a gated live face may only narrow the authorized face');
    assert.equal(schemaCalls.at(-1).toolSet, gate, 'the gated query must carry the step toolSet');

    live = [tool('gamma_tool')];
    bridge.notifyToolsChanged(route.token);
    const revoked = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(revoked.json.result.tools, [], 'once narrowed, losing every authorized tool must publish nothing instead of leaking hidden tools');

    live = [tool('alpha_tool')];
    bridge.notifyToolsChanged(route.token);
    const restored = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    assert.deepEqual(restored.json.result.tools.map(t => t.name), ['alpha_tool'], 'a surviving authorized tool stays published');
  } finally {
    await bridge.close();
  }
});

test('bridge keeps a step-gated face live only when the bind was disjoint from the start', async () => {
  // A stale bind (server rebind while the step toolSet is gone) shares no name with the live list;
  // the route never narrowed, so the live list stays authoritative exactly as before this change.
  const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } });
  let live = [tool('gamma_tool')];
  const bridge = createBridge({ getTools: () => ({ schemas: (agent, toolSet) => live }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      sessionId: 'sess_stale_bind',
      schemas: [tool('alpha_tool')],
      step: { agent: { id: 'agent_1' }, toolSet: { id: 'ts_stale' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });

    const disjoint = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(disjoint.json.result.tools.map(t => t.name), ['gamma_tool'], 'a never-matching bind keeps the live list');

    live = [tool('gamma_tool'), tool('alpha_tool')];
    bridge.notifyToolsChanged(route.token);
    const matched = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(matched.json.result.tools.map(t => t.name), ['alpha_tool'], 'the first match starts narrowing');
  } finally {
    await bridge.close();
  }
});

test('bridge keeps the live registry face authoritative when no step toolSet gates the turn', async () => {
  // Without a toolSet the bridge is the only path for tools a plugin loads mid-turn, so the
  // unscoped live list must stay visible instead of being pinned to the bind-time face.
  const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } });
  const authorized = [tool('alpha_tool')];
  let live = [tool('hot_tool')];
  const bridge = createBridge({ getTools: () => ({ schemas: () => live }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      sessionId: 'sess_ungated_1',
      schemas: authorized,
      step: { agent: { id: 'agent_1' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });

    const first = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(first.json.result.tools.map(t => t.name), ['hot_tool'], 'an ungated turn publishes the live registry face');

    live = [tool('hot_tool'), tool('alpha_tool')];
    bridge.notifyToolsChanged(route.token);
    const hot = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(hot.json.result.tools.map(t => t.name), ['alpha_tool', 'hot_tool'], 'a tool loaded mid-turn becomes visible again');
  } finally {
    await bridge.close();
  }
});

test('bridge publishes the PTC face verbatim even without a step toolSet', async () => {
  // A PTC turn can arrive without a toolSet while the registry is still scoped elsewhere; the
  // transport face must survive so run_code stays callable.
  const runCodeSchema = {
    name: 'run_code',
    description: 'Execute a program that calls DSH tools',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  };
  const registryTools = [{ name: 'create_note', description: 'Create note', parameters: { type: 'object', properties: {} } }];
  const bridge = createBridge({ getTools: () => ({ schemas: () => registryTools }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      sessionId: 'sess_ptc_ungated',
      schemas: [runCodeSchema],
      step: { agent: { id: 'agent_ptc' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });

    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(list.json.result.tools.map(t => t.name), ['run_code'], 'the transport face is published without a toolSet');
  } finally {
    await bridge.close();
  }
});

test('bridge keeps the PTC transport through the Bili compression-lane filter', async () => {
  const biliServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => biliServer.listen(0, '127.0.0.1', r));
  const bridge = createBridge({ discoverBiliOrigin: () => `http://127.0.0.1:${biliServer.address().port}` });
  const tool = (name, description) => ({ name, description, parameters: { type: 'object', properties: {} } });
  try {
    // The lane is live under Bili's names: the duplicate ACP compression tools are still filtered out.
    const compressRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
    bridge.bindRoute(compressRoute.token, { sessionId: 'sess_ptc_bili_compress', schemas: [tool('compress', 'Compress')] });
    const filtered = await httpPostJson(compressRoute.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(filtered.json.result.tools, [], 'the Bili lane owns the compression surface');

    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
    bridge.bindRoute(route.token, {
      sessionId: 'sess_ptc_bili',
      schemas: [tool('run_code', 'Execute a program that calls DSH tools')],
      step: { agent: { id: 'agent_ptc' }, toolSet: { id: 'ts_ptc_bili' }, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.deepEqual(list.json.result.tools.map(t => t.name), ['run_code'], 'the PTC transport is not a compression tool and survives the filter');
  } finally {
    await bridge.close();
    biliServer.closeAllConnections?.();
    await new Promise(r => biliServer.close(r));
  }
});

test('bridge trims empty schema bloat, flattens root allOf with a required union, and filters dangling required', async () => {
  const keptLowerBounds = {
    wrongType: { type: 'array', minLength: 0, items: { type: 'string' } },
    noType: { minLength: 0 },
    nonZero: { type: 'string', minLength: 1 },
    minimumZero: { type: 'number', minimum: 0 },
    maxZero: { type: 'string', maxLength: 0 },
    minContainsZero: { type: 'array', minContains: 0, items: { type: 'string' } },
    uniqueItemsFalse: { type: 'array', uniqueItems: false, items: { type: 'string' } },
    literal: { type: 'string', enum: [0], const: 0, default: { type: 'string', minLength: 0 } },
    minLength: { type: 'string' },
    minItems: { type: 'string' },
    minProperties: { type: 'string' },
  };
  const tools = [
    {
      name: 'trim_tool',
      description: 'Trim',
      parameters: {
        type: 'object',
        description: '',
        additionalProperties: true,
        required: [],
        properties: {
          description: { type: 'string', description: '' },
          additionalProperties: { type: 'string' },
          required: { type: 'array', items: { type: 'string' } },
          strict: { type: 'object', additionalProperties: false, properties: { inner: { type: 'string' } } },
          open: { type: 'object', additionalProperties: { type: 'string' } },
          plain: { type: 'string', description: 'kept description' },
          zeroString: { type: 'string', minLength: 0 },
          zeroArray: { type: 'array', minItems: 0, items: { type: 'string' } },
          zeroObject: { type: 'object', minProperties: 0 },
          ...keptLowerBounds,
        },
      },
    },
    {
      name: 'intersect_tool',
      description: 'Intersect',
      parameters: {
        allOf: [
          { type: 'object', properties: { a: { type: 'string' }, shared: { type: 'string' } }, required: ['a', 'ghost'] },
          { type: 'object', properties: { b: { type: 'number' }, shared: { type: 'string' } }, required: ['a', 'b', 'ghost'] },
        ],
      },
    },
    {
      name: 'dangling_tool',
      description: 'Dangling',
      parameters: { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'ghost'] },
    },
    {
      name: 'all_dangling_tool',
      description: 'All dangling',
      parameters: { type: 'object', properties: { b: { type: 'string' } }, required: ['ghost'] },
    },
  ];
  const bridge = createBridge({ getTools: () => ({ schemas: () => tools }) });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, { schemas: tools });
    const list = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const byName = new Map(list.json.result.tools.map(t => [t.name, t.inputSchema]));

    // Zero-semantic keys are dropped; named properties and real object constraints survive.
    const trim = byName.get('trim_tool');
    assert.deepEqual(trim, {
      type: 'object',
      properties: {
        description: { type: 'string' },
        additionalProperties: { type: 'string' },
        required: { type: 'array', items: { type: 'string' } },
        strict: { type: 'object', additionalProperties: false, properties: { inner: { type: 'string' } } },
        open: { type: 'object', additionalProperties: { type: 'string' } },
        plain: { type: 'string', description: 'kept description' },
        zeroString: { type: 'string' },
        zeroArray: { type: 'array', items: { type: 'string' } },
        zeroObject: { type: 'object' },
        ...keptLowerBounds,
      },
    });
    for (const key of ['description', 'additionalProperties', 'required']) {
      assert.equal(Object.hasOwn(trim, key), false, `${key} bloat must be stripped at the schema node level`);
    }

    // Zod `.and()` / intersection roots flatten to one object schema with the union of requirements.
    assert.deepEqual(byName.get('intersect_tool'), {
      type: 'object',
      properties: {
        a: { type: 'string' },
        shared: { type: 'string' },
        b: { type: 'number' },
      },
      required: ['a', 'b'],
    });
    // A dangling root `required` entry is filtered; an entirely dangling list is omitted.
    assert.deepEqual(byName.get('dangling_tool'), {
      type: 'object',
      properties: { a: { type: 'string' } },
      required: ['a'],
    });
    assert.deepEqual(byName.get('all_dangling_tool'), {
      type: 'object',
      properties: { b: { type: 'string' } },
    });
  } finally {
    await bridge.close();
  }
});

test('bridge surfaces structuredContent beside empty text and marks additionalContexts images without base64', async () => {
  const imagePayload = 'QUJD'.repeat(64);
  const prose = 'data: 季度说明不是编码载荷';
  const longB64 = `data:application/octet-stream;base64,${imagePayload}`;
  const foldedB64 = `data:text/plain;charset=utf-8;base64,\n${imagePayload.slice(0, 76)}\n${imagePayload.slice(76)}  `;
  const wrappedPayload = imagePayload.match(/.{1,76}/g).join('\r\n');
  const otherPayload = 'Zm9v'.repeat(64);
  const otherDataUrl = `data:image/png;base64,${otherPayload}`;
  const omit = { type: 'text', text: '[resource content omitted]' };
  const binaryResult = Buffer.from([1, 2, 3]);
  binaryResult.additionalContexts = ['binary context'];
  const hiddenSerializerResult = { additionalContexts: ['hidden context'] };
  Object.defineProperty(hiddenSerializerResult, 'toJSON', { value: () => ({ ok: 'hidden serializer' }) });
  const cases = [
    { result: { content: [{ type: 'text', text: ' \t\n' }], structuredContent: { ok: 1 } }, additionalContexts: ['extra'], expected: [{ type: 'text', text: '{"ok":1}' }, { type: 'text', text: 'extra' }] },
    { result: { content: [{ type: 'text', text: ' ' }, { type: 'text', text: 'kept' }], structuredContent: { ok: 1 } }, expected: [{ type: 'text', text: ' ' }, { type: 'text', text: 'kept' }] },
    { result: { isError: true, content: [{ type: 'text', text: ' \t\n' }], structuredContent: { ok: 1 } }, expected: [{ type: 'text', text: '{"ok":1}' }] },
    { result: { isError: true, content: [{ type: 'text', text: ' \t\n' }], structuredContent: { ok: 1 }, error: { message: 'real failure' } }, expected: [{ type: 'text', text: 'real failure' }] },
    { result: { isError: true, content: [{ type: 'text', text: ' \t' }], error: { message: 'real failure', info: { reason: 'PRIVATE' } } }, expected: [{ type: 'text', text: 'real failure' }] },
    { result: { isError: true, content: [{ type: 'text', text: '' }], structuredContent: { detail: 'kept' }, error: { message: 'real failure' } }, expected: [{ type: 'text', text: '{"detail":"kept"}' }] },
    { result: { isError: true, content: [], structuredContent: {}, error: { message: 'real failure' } }, expected: [{ type: 'text', text: '{}' }] },
    { result: { content: [{ type: 'text', text: '' }], structuredContent: { ok: 1 } }, additionalContexts: [{ role: 'user', content: [{ type: 'image', attachment: { name: 'diagram.png' }, data: imagePayload }] }], expected: [{ type: 'text', text: '{"ok":1}' }, { type: 'text', text: '[Image "diagram.png"]' }] },
    { direct: true, result: { ok: true, note: 'kept', additionalContexts: [{ content: [{ type: 'text', text: 'extra' }] }] }, expected: [{ type: 'text', text: '{"ok":true,"note":"kept"}' }, { type: 'text', text: 'extra' }] },
    { direct: true, result: Object.assign(Object.create(null), { ok: true, additionalContexts: [{ content: [{ type: 'image', attachment: { name: 'direct.png' }, data: imagePayload }] }] }), expected: [{ type: 'text', text: '{"ok":true}' }, { type: 'text', text: '[Image "direct.png"]' }] },
    { result: { ok: true, additionalContexts: [{ content: [{ type: 'text', text: 'business' }] }] }, expected: [{ type: 'text', text: '{"ok":true,"additionalContexts":[{"content":[{"type":"text","text":"business"}]}]}' }] },
    { direct: true, result: { ok: true, additionalContexts: [{ content: [{ type: 'text', text: '' }], text: 'context text' }, { content: [{ type: 'text', text: ' ' }], text: '   ', output: 'context output' }, { content: [], text: '   ', output: '\t', structuredContent: { context: 'structured' } }, { text: '  ', output: 'kept' }, { text: '', structuredContent: { n: 1 } }, { content: [], structuredContent: { type: 'image', data: imagePayload, attachment: { name: 'structured.png' } } }, { structuredContent: { type: 'image', data: imagePayload, attachment: { name: 'bare-structured.png' } } }] }, expected: [{ type: 'text', text: '{"ok":true}' }, { type: 'text', text: 'context text' }, { type: 'text', text: 'context output' }, { type: 'text', text: '{"context":"structured"}' }, { type: 'text', text: 'kept' }, { type: 'text', text: '{"n":1}' }, { type: 'text', text: '[Image "structured.png"]' }, { type: 'text', text: '[Image "bare-structured.png"]' }] },
    { direct: true, result: { ok: true, additionalContexts: [{ content: [], structuredContent: { type: 'image', data: 'id', ok: 1 } }, { structuredContent: { type: 'image', data: 'id', ok: 2 } }] }, expected: [{ type: 'text', text: '{"ok":true}' }, { type: 'text', text: '{"type":"image","data":"id","ok":1}' }, { type: 'text', text: '{"type":"image","data":"id","ok":2}' }] },
    { direct: true, result: { ok: true, additionalContexts: [{ content: [], structuredContent: { type: 'image', data: 'id' } }, { content: [], structuredContent: { type: 'resource', resource: { blob: 'id', text: 'useful' } } }] }, expected: [{ type: 'text', text: '{"ok":true}' }, { type: 'text', text: '{"type":"image","data":"id"}' }, { type: 'text', text: '{"type":"resource","resource":{"blob":"id","text":"useful"}}' }] },
    { result: { content: [{ type: 'text', text: 'ok' }], isError: false, value: { ok: true } }, additionalContexts: [{ structuredContent: { type: 'image', data: 'id' } }, { structuredContent: { type: 'resource', resource: { blob: 'id', text: 'useful' } } }], expected: [{ type: 'text', text: 'ok' }, { type: 'text', text: '{"type":"image","data":"id"}' }, { type: 'text', text: '{"type":"resource","resource":{"blob":"id","text":"useful"}}' }] },
    { direct: true, result: { ok: true, additionalContexts: [{ structuredContent: { type: 'image', data: imagePayload, attachment: { name: 'ctx.png', id: 'att-1', bytes: 192 } } }, { structuredContent: { type: 'resource', resource: { uri: 'file:///x', blob: imagePayload } } }] }, expected: [{ type: 'text', text: '{"ok":true}' }, { type: 'text', text: '[Image "ctx.png"]' }, { type: 'text', text: '[resource content omitted]' }] },
    {
      result: { content: [{ type: 'text', text: 'ok' }] },
      additionalContexts: [
        { structuredContent: { type: 'resource', resource: { blob: imagePayload, text: 'IMPORTANT' } } },
        { structuredContent: { type: 'resource', resource: { blob: imagePayload, text: '   \t' } } },
        { structuredContent: { type: 'resource', resource: { blob: imagePayload, text: `  data:text/plain;base64,${imagePayload}` } } },
        { structuredContent: { type: 'resource', resource: { data: imagePayload, text: 'from data' } } },
        { structuredContent: { type: 'resource', resource: { blob: new Uint8Array([1, 2, 3]), text: 'from bytes' } } },
        { text: 'outer', structuredContent: { type: 'resource', resource: { blob: imagePayload, text: 'shadowed' } } },
        { output: 'outer output', structuredContent: { type: 'resource', resource: { blob: imagePayload, text: 'shadowed' } } },
        { content: [{ type: 'text', text: 'normal' }] },
      ],
      expected: [
        { type: 'text', text: 'ok' },
        { type: 'text', text: 'IMPORTANT' },
        { type: 'text', text: '[resource content omitted]' },
        { type: 'text', text: '[resource content omitted]' },
        { type: 'text', text: 'from data' },
        { type: 'text', text: 'from bytes' },
        { type: 'text', text: 'outer' },
        { type: 'text', text: 'outer output' },
        { type: 'text', text: 'normal' },
      ],
    },
    { direct: true, result: { ok: true, additionalContexts: [{ toJSON: () => undefined }] }, expected: [{ type: 'text', text: '{"ok":true}' }] },
    { direct: true, result: binaryResult, expected: [{ type: 'text', text: '[binary content omitted]' }, { type: 'text', text: 'binary context' }] },
    { direct: true, result: hiddenSerializerResult, expected: [{ type: 'text', text: '{"ok":"hidden serializer"}' }, { type: 'text', text: 'hidden context' }] },
    { result: { content: [{ type: 'image', url: `data:image/svg+xml,<svg>${imagePayload}</svg>` }] }, expected: [{ type: 'text', text: '[image unavailable]' }] },
    { result: { content: [{ type: 'text', text: 'kept' }, { type: 'image', url: `data:image/png;base64,` }] }, expected: [{ type: 'text', text: 'kept' }, { type: 'text', text: '[image unavailable]' }] },
    { result: { content: [{ type: 'text', text: '' }, { type: 'image', url: `  data:text/plain;base64,${imagePayload}` }], structuredContent: { ok: 2 } }, expected: [{ type: 'text', text: '{"ok":2}' }, { type: 'text', text: '[image unavailable]' }] },
    { result: { content: [{ type: 'image', url: 'data:image/png;base64,' }], output: 'fallback output' }, expected: [{ type: 'text', text: 'fallback output' }, { type: 'text', text: '[image unavailable]' }] },
    { result: 'plain "quoted"\nline', expected: [{ type: 'text', text: 'plain "quoted"\nline' }] },
    { result: Buffer.from('QUJDQUJD'), additionalContexts: [new Uint8Array([1, 2, 3])], expected: [{ type: 'text', text: '[binary content omitted]' }, { type: 'text', text: '[binary content omitted]' }] },
    { result: new Uint8Array([1, 2, 3]), additionalContexts: [{ type: 'resource', url: `data:application/octet-stream;base64,${imagePayload}` }, { type: 'blob', blob: new Uint8Array([4, 5]) }], expected: [{ type: 'text', text: '[binary content omitted]' }, { type: 'text', text: '[resource content omitted]' }, { type: 'text', text: '[blob content omitted]' }] },
    { result: { content: [{ type: 'image', data: Buffer.from([1, 2, 3]) }] }, expected: [{ type: 'text', text: '[image unavailable]' }] },
    { result: { content: [{ type: 'image', data: new Uint8Array([1, 2, 3]) }], structuredContent: { ok: 3, data: 'ordinary-value' } }, expected: [{ type: 'text', text: '{"ok":3,"data":"ordinary-value"}' }, { type: 'text', text: '[image unavailable]' }] },
    { result: { content: [{ type: 'text', text: '' }], structuredContent: Buffer.from([1, 2, 3]) }, expected: [{ type: 'text', text: '[binary content omitted]' }] },
    { result: { content: [], structuredContent: { type: 'image', data: imagePayload, attachment: { name: 'main.png' } } }, expected: [{ type: 'text', text: '[Image "main.png"]' }] },
    { result: { content: [{ type: 'text', text: 'kept text' }], structuredContent: { type: 'image', data: imagePayload } }, expected: [{ type: 'text', text: 'kept text' }] },
    { result: { structuredContent: new Uint8Array([1, 2, 3]) }, expected: [{ type: 'text', text: '[binary content omitted]' }] },
    { result: { structuredContent: { type: 'resource', resource: { blob: new Uint8Array([1, 2, 3]) } } }, expected: [{ type: 'text', text: '[resource content omitted]' }] },
    { result: { structuredContent: { type: 'resource', resource: { blob: 'id', text: 'useful' } } }, expected: [{ type: 'text', text: '{"type":"resource","resource":{"blob":"id","text":"useful"}}' }] },
    { result: { structuredContent: Object.assign(Object.create({ toJSON() { return { business: true }; } }), { type: 'image', data: 'id' }) }, expected: [{ type: 'text', text: '{"business":true}' }] },
    { result: { structuredContent: { type: 'image', url: 'https://example.test/photo.png' } }, expected: [{ type: 'text', text: '{"type":"image","url":"https://example.test/photo.png"}' }] },
    { result: { structuredContent: { type: 'image', data: 'id', url: 'https://example.test/photo.png' } }, expected: [{ type: 'text', text: '{"type":"image","data":"id","url":"https://example.test/photo.png"}' }] },
    { result: { structuredContent: { data: 'ordinary-value', url: 'https://example.test/api' } }, expected: [{ type: 'text', text: '{"data":"ordinary-value","url":"https://example.test/api"}' }] },
    { result: { structuredContent: { type: 'image', data: 'id' } }, expected: [{ type: 'text', text: '{"type":"image","data":"id"}' }] },
    { result: { structuredContent: { type: 'image', data: 'id', ok: 1 } }, expected: [{ type: 'text', text: '{"type":"image","data":"id","ok":1}' }] },
    { result: { url: 'data:image/png;base64,abc', id: 1 }, expected: [{ type: 'text', text: '{"url":"data:image/png;base64,abc","id":1}' }] },
    { result: { type: 'image', data: imagePayload, attachment: { name: 'bare.png' } }, expected: [{ type: 'text', text: '[Image "bare.png"]' }] },
    { result: { type: 'image', data: 'asset-42', ok: true }, expected: [{ type: 'text', text: '{"type":"image","data":"asset-42","ok":true}' }] },
    { result: { type: 'resource', resource: { uri: 'file:///doc', blob: 'id', text: 'important' } }, expected: [{ type: 'text', text: '{"type":"resource","resource":{"uri":"file:///doc","blob":"id","text":"important"}}' }] },
    { result: { isError: true, type: 'image', data: 'short', message: 'failure' }, expected: [{ type: 'text', text: '{"isError":true,"type":"image","data":"short","message":"failure"}' }] },
    { direct: true, result: { ok: true, additionalContexts: [{ structuredContent: { type: 'image', data: imagePayload, attachment: { name: 'ctx.png', id: 'att-1', bytes: 192, mimeType: 'image/png', size: 192 } } }] }, expected: [{ type: 'text', text: '{"ok":true}' }, { type: 'text', text: '[Image "ctx.png"]' }] },
    { direct: true, result: { type: 'image', data: 'A_\n'.repeat(90), additionalContexts: [{ structuredContent: { type: 'image', data: 'A_\n'.repeat(90), attachment: { name: 'wrapped.png', size: 270 } } }] }, expected: [{ type: 'text', text: '[Image "image"]' }, { type: 'text', text: '[Image "wrapped.png"]' }] },
    { result: { type: 'audio', data: imagePayload }, expected: [{ type: 'text', text: '[audio content omitted]' }] },
    { result: { type: 'resource', resource: { uri: 'file:///x', blob: new Uint8Array([1, 2, 3]) } }, expected: [{ type: 'text', text: '[resource content omitted]' }] },
    { result: { data: 'ordinary-value', url: 'https://example.test/api' }, expected: [{ type: 'text', text: '{"data":"ordinary-value","url":"https://example.test/api"}' }] },
    { result: { content: [{ type: 'text', text: '' }], structuredContent: { type: 'resource', resource: { uri: 'file:///x', blob: imagePayload, text: '有效文本' } } }, expected: [{ type: 'text', text: '有效文本' }] },
    { result: { content: [{ type: 'resource', resource: { uri: 'file:///x', blob: imagePayload, text: '有效文本' } }] }, expected: [{ type: 'text', text: '有效文本' }] },
    { result: { structuredContent: { type: 'resource', resource: { uri: 'file:///x', blob: imagePayload } } }, expected: [{ type: 'text', text: '[resource content omitted]' }] },
    { result: { content: [
      { type: 'text', text: 'before' },
      { type: 'resource', resource: { uri: 'file:///x', text: '  中文正文  ' } },
      { type: 'resource', resource: { text: 'β' } },
      { type: 'resource', resource: { uri: 'file:///z', blob: imagePayload, text: '仅正文' } },
      { type: 'resource', resource: { text: ' \t' } },
      { type: 'resource', resource: { text: prose } },
      { type: 'resource', resource: { blob: imagePayload, text: prose } },
      { type: 'resource', resource: { text: `  ${prose}` } },
      { type: 'resource', resource: { text: 'data: 见下, 详细说明' } },
      { type: 'resource', resource: { text: 'data:text/plain;base64,YQ==' } },
      { type: 'resource', resource: { text: '  data:text/plain;base64,YQ==' } },
      { type: 'resource', resource: { text: 'data:text/plain,hi' } },
      { type: 'resource', resource: { blob: imagePayload, text: '  data:text/plain;base64,YQ==' } },
      { type: 'resource', resource: { text: longB64 } },
      { type: 'resource', resource: { text: foldedB64 } },
    ] }, expected: [
      { type: 'text', text: 'before' },
      { type: 'text', text: '  中文正文  ' },
      { type: 'text', text: 'β' },
      { type: 'text', text: '仅正文' },
      omit,
      { type: 'text', text: prose },
      { type: 'text', text: prose },
      { type: 'text', text: `  ${prose}` },
      { type: 'text', text: 'data: 见下, 详细说明' },
      omit, omit, omit, omit, omit, omit,
    ] },
    { result: { content: [{ type: 'text', text: 'main' }] }, additionalContexts: [
      { content: [
        { type: 'text', text: '可见' },
        { type: 'resource', resource: { uri: 'file:///x', text: '  中文正文  ' } },
        { type: 'resource', resource: { blob: imagePayload, text: '仅正文' } },
        { type: 'file', attachment: { name: 'a.bin', bytes: 3 } },
        { type: 'resource', resource: { blob: imagePayload, text: prose } },
        { type: 'resource', resource: { text: '  data:text/plain;base64,YQ==' } },
        { type: 'text', text: '尾' },
      ] },
      { content: [
        { type: 'resource', resource: { text: ' \t' } },
        { type: 'resource', resource: { text: longB64 } },
        { type: 'resource', resource: { blob: imagePayload, text: foldedB64 } },
      ], text: 'fallback text' },
      { type: 'resource', resource: { uri: 'file:///bin', blob: imagePayload, text: '直接正文' } },
      { type: 'resource', resource: { blob: imagePayload, text: prose } },
      { type: 'resource', resource: { text: foldedB64 } },
      { type: 'resource', resource: { uri: 'file:///only', blob: imagePayload } },
    ], expected: [
      { type: 'text', text: 'main' },
      { type: 'text', text: `可见\n  中文正文  \n仅正文\n[File "a.bin" (3 bytes)]\n${prose}\n尾` },
      { type: 'text', text: 'fallback text' },
      { type: 'text', text: '直接正文' },
      { type: 'text', text: prose },
      omit,
      omit,
    ] },
    { result: { content: [{ type: 'text', text: '' }], structuredContent: { type: 'resource', mimeType: 'application/octet-stream', resource: { uri: 'file:///x', text: foldedB64 } } }, expected: [omit] },
    { result: { type: 'resource', resource: { text: longB64 } }, expected: [omit] },
    { result: { structuredContent: { type: 'resource', resource: { text: prose } } }, expected: [{ type: 'text', text: JSON.stringify({ type: 'resource', resource: { text: prose } }) }] },
    { result: { structuredContent: { type: 'resource', resource: { uri: 'file:///x', text: '语'.repeat(130) } } }, expected: [{ type: 'text', text: `{"type":"resource","resource":{"uri":"file:///x","text":"${'语'.repeat(130)}"}}` }] },
    { result: { structuredContent: { type: 'resource', resource: { text: 'data:text/plain;base64,YQ==' } } }, expected: [{ type: 'text', text: '{"type":"resource","resource":{"text":"data:text/plain;base64,YQ=="}}' }] },
    { result: { structuredContent: { type: 'resource', note: 'keep-me', resource: { text: `data:application/octet-stream;base64,${'QQQQ'.repeat(80)}` } } }, expected: [{ type: 'text', text: JSON.stringify({ type: 'resource', note: 'keep-me', resource: { text: `data:application/octet-stream;base64,${'QQQQ'.repeat(80)}` } }) }] },
    { result: { structuredContent: { type: 'resource', resource: { uri: 'file:///x', blob: imagePayload, text: ' \t' } } }, expected: [omit] },
    { result: { structuredContent: { type: 'resource', resource: { uri: 'file:///x', blob: imagePayload, text: prose } } }, expected: [{ type: 'text', text: prose }] },
    { result: { content: [{ type: 'text', text: '' }], structuredContent: ` \ndata:image/png;base64,\n${imagePayload.slice(0, 76)}\r\n${imagePayload.slice(76)}\n` }, expected: [{ type: 'text', text: '[Image "image"]' }] },
    { result: { content: [], structuredContent: `data:video/mp4;codecs=avc1;base64,${wrappedPayload}` }, expected: [{ type: 'text', text: '[video content omitted]' }] },
    { result: { content: [{ type: 'text', text: 'kept' }] }, additionalContexts: [{ structuredContent: `data:image/png;base64,${imagePayload}` }], expected: [{ type: 'text', text: 'kept' }, { type: 'text', text: '[Image "image"]' }] },
    { result: { content: [{ type: 'text', text: 'kept' }] }, additionalContexts: [{ content: [], structuredContent: `data:audio/wav;base64,${wrappedPayload}` }], expected: [{ type: 'text', text: 'kept' }, { type: 'text', text: '[audio content omitted]' }] },
    { result: { structuredContent: 'data:image/png;base64,QUJD' }, expected: [{ type: 'text', text: 'data:image/png;base64,QUJD' }] },
    { result: { structuredContent: `data:text/plain;base64,${otherPayload}` }, expected: [{ type: 'text', text: `data:text/plain;base64,${otherPayload}` }] },
    { result: { structuredContent: `${otherDataUrl} caption text` }, expected: [{ type: 'text', text: `${otherDataUrl} caption text` }] },
    { result: { structuredContent: `data:image/png;base64,${otherPayload.replace(/(.{4})/g, '$1 ').trim()}` }, expected: [{ type: 'text', text: `data:image/png;base64,${otherPayload.replace(/(.{4})/g, '$1 ').trim()}` }] },
    { result: { structuredContent: `data:image/;base64,${otherPayload}` }, expected: [{ type: 'text', text: `data:image/;base64,${otherPayload}` }] },
    { result: { structuredContent: JSON.stringify({ image: otherDataUrl, note: 'keep' }) }, expected: [{ type: 'text', text: JSON.stringify({ image: otherDataUrl, note: 'keep' }) }] },
    { result: { structuredContent: { type: 'image', url: otherDataUrl, note: 'keep' } }, expected: [{ type: 'text', text: JSON.stringify({ type: 'image', url: otherDataUrl, note: 'keep' }) }] },
    { result: { content: [{ type: 'text', text: 'kept' }] }, additionalContexts: [otherDataUrl, { text: otherDataUrl }, { output: otherDataUrl }], expected: [{ type: 'text', text: 'kept' }, { type: 'text', text: otherDataUrl }, { type: 'text', text: otherDataUrl }, { type: 'text', text: otherDataUrl }] },
    { result: { isError: false, value: null, content: [], meta: { secret: 'HOST_META' } }, expected: [{ type: 'text', text: '' }] },
    { result: { isError: false, value: 'HOST_VALUE', content: [{ type: 'reasoning', text: 'REASON_SECRET' }, { type: 'tool-call', id: 'c', name: 'bash', arguments: '{"a":"TOOL_CALL_SECRET"}' }, { type: 'tool-addition', toolName: 'added' }, { type: 'tool-removal', toolName: 'removed' }] }, expected: [{ type: 'text', text: '' }] },
    { result: { isError: true, error: { message: 'readable failure', info: { reason: 'INFO_REASON', code: 'OTHER' } }, content: [], meta: { secret: 'HOST_META' } }, expected: [{ type: 'text', text: 'readable failure' }], isError: true },
    { result: { isError: true, error: { message: 'from-error', info: { reason: 'INFO_REASON' } }, content: [], text: 'from-text', output: 'from-output' }, expected: [{ type: 'text', text: 'from-text' }], isError: true },
    { result: { isError: true, error: { message: 'from-error', info: { reason: 'INFO_REASON' } }, content: [{ type: 'text', text: '   ' }] }, expected: [{ type: 'text', text: 'from-error' }], isError: true },
    { result: { isError: true, error: { message: 'from-error', info: { reason: 'INFO_REASON' } }, content: [{ type: 'text', text: 'shown' }] }, expected: [{ type: 'text', text: 'shown' }], isError: true },
    { result: { content: [], value: 'BUSINESS_VALUE', metadata: { secret: 'BIZ_META' }, label: 'custom' }, expected: [{ type: 'text', text: JSON.stringify({ content: [], value: 'BUSINESS_VALUE', metadata: { secret: 'BIZ_META' }, label: 'custom' }) }] },
  ];
  let idx = 0;
  const liveTools = [{ name: 'empty_text_tool', description: 'Empty', parameters: { type: 'object', properties: {} } }];
  const toolsService = {
    schemas: () => liveTools,
    async execute(input) {
      const c = cases[idx++];
      if (c.direct) return c.result;
      return { results: [{ callId: input.callId, result: c.result }], ...(c.additionalContexts ? { additionalContexts: c.additionalContexts } : {}) };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: liveTools,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });
    for (const [i, c] of cases.entries()) {
      const call = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'empty_text_tool', arguments: {} } });
      assert.deepEqual(call.json.result.content, c.expected);
      if (c.isError) assert.equal(call.json.result.isError, true, `case ${i} must stay a tool error`);
      assert.ok(!call.raw.includes(imagePayload), `case ${i} must never leak image base64`);
      assert.ok(!call.raw.includes('QUJD'.repeat(8)), `case ${i} must never leak folded image base64`);
      assert.ok(!call.raw.includes('HOST_META') && !call.raw.includes('HOST_VALUE') && !call.raw.includes('REASON_SECRET') && !call.raw.includes('TOOL_CALL_SECRET') && !call.raw.includes('INFO_REASON'), `case ${i} leaked a host-only field`);
    }
  } finally {
    await bridge.close();
  }
});

test('bridge resolves a hot-added live tool before tools/list refresh and defer activation forces list_changed on in-place mutation', async () => {
  const liveTools = [
    { name: 'defer_execute_tool', description: 'Activate deferred tool', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
    { name: 'plugin_tool', description: 'Deferred plugin tool', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
  ];
  let deferredActivated = false;
  const toolsService = {
    schemas: () => liveTools,
    async execute(input) {
      if (input.name === 'defer_execute_tool') {
        deferredActivated = true;
        // Same array length and element identity as the bind-time snapshot: only a forced rebuild
        // can observe this in-place schema mutation.
        liveTools[1].parameters.properties.b = { type: 'number' };
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'activated' }] } }] };
      }
      if (input.name === 'plugin_tool' && !deferredActivated) {
        return { results: [{ callId: input.callId, result: { isError: true, code: 'TOOL_DEFERRED', content: [{ type: 'text', text: 'tool is deferred and not yet loaded' }] } }] };
      }
      if (input.name === 'plugin_tool') {
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'plugin ok' }] } }] };
      }
      return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'hot ok' }] } }] };
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    bridge.bindRoute(route.token, {
      schemas: liveTools,
      step: { agent: {}, signal: new AbortController().signal, runInInitiator: fn => fn() },
    });

    // SSE must be listening before the hot call so the on-demand refresh's list_changed is observed.
    const sseEvents = [];
    const sseReq = http.get(route.mcpUrl);
    await new Promise(resolve => {
      sseReq.on('response', res => {
        res.on('data', chunk => {
          if (chunk.toString('utf8').includes('notifications/tools/list_changed')) sseEvents.push(chunk.toString('utf8'));
        });
        resolve();
      });
    });

    // A plugin hot-loads a tool after tools/list was published; the call still resolves on demand
    // and must announce the newly published tool instead of letting the post-call refresh swallow it.
    liveTools.push({ name: 'hot_tool', description: 'Hot added', parameters: { type: 'object', properties: {} } });
    const hot = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hot_tool', arguments: {} } });
    assert.equal(hot.json.result.isError, undefined, 'hot-added tool must execute before tools/list is re-fetched');
    assert.equal(hot.json.result.content[0].text, 'hot ok');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sseEvents.length, 1, 'the on-demand refresh must push list_changed for the hot-added tool');
    const listed = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.ok(listed.json.result.tools.some(t => t.name === 'hot_tool'), 'the on-demand refresh publishes the new tool');

    // Transparent defer activation mutates plugin_tool's schema in place; the retry must force a
    // digest rebuild that pushes notifications/tools/list_changed.
    const deferred = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'plugin_tool', arguments: {} } });
    assert.equal(deferred.json.result.isError, undefined, 'the deferred tool call is retried after activation');
    assert.equal(deferred.json.result.content[0].text, 'plugin ok');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(sseEvents.length, 2, 'defer auto-activation must push exactly one more list_changed');
    const after = (await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} })).json.result.tools;
    const plugin = after.find(t => t.name === 'plugin_tool');
    assert.equal(plugin.inputSchema.properties.b.type, 'number', 'the in-place schema mutation must be republished');
    sseReq.destroy();
  } finally {
    await bridge.close();
  }
});

test('bridge bili-relay injects Fast service_tier into relayed JSON turns in bili-proxy mode', async () => {
  const received = [];
  const biliServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => biliServer.listen(0, '127.0.0.1', r));
  const biliOrigin = `http://127.0.0.1:${biliServer.address().port}`;
  const bridge = createBridge({ discoverBiliOrigin: () => biliOrigin });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
    bridge.bindRoute(route.token, { serviceTier: 'priority', sessionId: 'sess-fast-tier' });
    const last = () => received.at(-1);
    const sendJson = (path, bodyText, headers = {}) => httpSend(`${route.relayBaseUrl}${path}`, {
      body: bodyText,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    });
    const assertInjected = (entry, sent, message) => {
      assert.equal(entry.method, 'POST');
      const parsed = JSON.parse(entry.body);
      assert.equal(parsed.service_tier, 'priority', message || 'missing service_tier must be injected');
      assert.deepEqual(parsed, { ...JSON.parse(sent), service_tier: 'priority' }, 'only service_tier may change');
      assert.equal(Number(entry.headers['content-length']), Buffer.byteLength(entry.body), 'content-length must match the rewritten body');
    };
    const assertUnchanged = (entry, sent) => {
      assert.equal(entry.body, sent, 'body must be forwarded byte-for-byte');
      assert.equal(Number(entry.headers['content-length']), Buffer.byteLength(sent), 'content-length must match the forwarded body');
    };

    // Absent/null/default service_tier gets the Fast tier, including query-string paths.
    let sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await sendJson('/responses?stream=true', sent);
    assertInjected(last(), sent, 'absent service_tier on /responses must be injected');
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [], service_tier: null });
    await sendJson('/responses', sent);
    assertInjected(last(), sent);
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [], service_tier: 'default' });
    await sendJson('/responses', sent);
    assertInjected(last(), sent);
    sent = JSON.stringify({ model: 'gpt-6-astra', messages: [{ role: 'user', content: 'hi' }] });
    await sendJson('/chat/completions', sent);
    assertInjected(last(), sent, 'absent service_tier on /chat/completions must be injected');

    // An absent content-type is accepted (only a present, non-JSON type blocks injection).
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${route.relayBaseUrl}/responses`, { body: sent });
    assertInjected(last(), sent);

    // An explicit non-default service_tier is never overwritten.
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [], service_tier: 'ultrafast' });
    await sendJson('/responses', sent);
    assertUnchanged(last(), sent);
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [], service_tier: 'priority' });
    await sendJson('/responses', sent);
    assertUnchanged(last(), sent);

    // Other endpoints, non-POST methods, non-JSON payloads, and encoded bodies stay untouched.
    sent = JSON.stringify({ model: 'gpt-6-astra' });
    await sendJson('/models', sent);
    assertUnchanged(last(), sent);
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [], service_tier: null });
    await sendJson('/responses/compact', sent);
    assertUnchanged(last(), sent);
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${route.relayBaseUrl}/responses`, { method: 'PUT', body: sent, headers: { 'Content-Type': 'application/json' } });
    assertUnchanged(last(), sent);
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${route.relayBaseUrl}/responses`, { body: sent, headers: { 'Content-Type': 'text/plain' } });
    assertUnchanged(last(), sent);
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${route.relayBaseUrl}/responses`, { body: sent, headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' } });
    assertUnchanged(last(), sent);
    sent = '[]';
    await sendJson('/responses', sent);
    assertUnchanged(last(), sent);
    sent = '{';
    await sendJson('/responses', sent);
    assertUnchanged(last(), sent);

    // `fast` normalizes to `priority`; unknown values clear the tier.
    const fastRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://fast.test/v1', useBili: true });
    bridge.bindRoute(fastRoute.token, { serviceTier: 'fast' });
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${fastRoute.relayBaseUrl}/responses`, { body: sent, headers: { 'Content-Type': 'application/json' } });
    assertInjected(last(), sent, "'fast' must normalize to priority");

    bridge.bindRoute(fastRoute.token, { serviceTier: 'turbo' });
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${fastRoute.relayBaseUrl}/responses`, { body: sent, headers: { 'Content-Type': 'application/json' } });
    assertUnchanged(last(), sent);

    bridge.bindRoute(fastRoute.token, { serviceTier: 'priority' });
    bridge.unbindStep(fastRoute.token);
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${fastRoute.relayBaseUrl}/responses`, { body: sent, headers: { 'Content-Type': 'application/json' } });
    assertUnchanged(last(), sent, 'unbindStep must clear the service tier');

    bridge.bindRoute(fastRoute.token, { serviceTier: 'priority' });
    bridge.bindRoute(fastRoute.token, { serviceTier: null });
    sent = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await httpSend(`${fastRoute.relayBaseUrl}/responses`, { body: sent, headers: { 'Content-Type': 'application/json' } });
    assertUnchanged(last(), sent, 'serviceTier: null must disable injection');
  } finally {
    await bridge.close();
    biliServer.closeAllConnections?.();
    await new Promise(r => biliServer.close(r));
  }
});

test('bridge bili-relay keeps Fast service_tier injection through direct upstream fallback', async () => {
  const directReceived = [];
  const directServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      directReceived.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => directServer.listen(0, '127.0.0.1', r));
  // Reserve a loopback port and free it again so the bili origin is guaranteed unreachable.
  const deadServer = http.createServer();
  await new Promise(r => deadServer.listen(0, '127.0.0.1', r));
  const deadPort = deadServer.address().port;
  await new Promise(r => deadServer.close(r));

  const bridge = createBridge({ discoverBiliOrigin: () => `http://127.0.0.1:${deadPort}` });
  try {
    const route = await bridge.createRoute({
      upstreamBaseUrl: `http://127.0.0.1:${directServer.address().port}/v1`,
      useBili: true,
    });
    bridge.bindRoute(route.token, { serviceTier: 'priority' });
    const last = () => directReceived.at(-1);
    const sendJson = (path, bodyText) => httpSend(`${route.relayBaseUrl}${path}`, {
      body: bodyText,
      headers: { 'Content-Type': 'application/json' },
    });

    const injected = JSON.stringify({ model: 'gpt-6-astra', input: [] });
    await sendJson('/responses', injected);
    assert.equal(last().url, '/v1/responses', 'traffic must actually fall back to the direct upstream');
    assert.deepEqual(JSON.parse(last().body), { ...JSON.parse(injected), service_tier: 'priority' });

    const explicit = JSON.stringify({ model: 'gpt-6-astra', input: [], service_tier: 'ultrafast' });
    await sendJson('/responses', explicit);
    assert.equal(last().body, explicit, 'an explicit tier must be forwarded byte-for-byte');

    const stats = bridge.status().stats;
    assert.ok(stats.biliFallbacks >= 1, 'each request must have exercised the bili fallback path');
    assert.equal(stats.directRequests, directReceived.length);
  } finally {
    await bridge.close();
    directServer.closeAllConnections?.();
    await new Promise(r => directServer.close(r));
  }
});

test('bridge bili-relay combines service_tier injection with Bili tool stripping and keeps full tools on direct fallback', async () => {
  const biliReceived = [];
  const directReceived = [];
  const readBody = req => new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  const biliServer = http.createServer((req, res) => {
    readBody(req).then(body => {
      biliReceived.push({ headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  const directServer = http.createServer((req, res) => {
    readBody(req).then(body => {
      directReceived.push({ headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => biliServer.listen(0, '127.0.0.1', r));
  await new Promise(r => directServer.listen(0, '127.0.0.1', r));
  const biliOrigin = `http://127.0.0.1:${biliServer.address().port}`;
  let biliClosed = false;
  const closeBili = async () => {
    if (biliClosed) return;
    biliClosed = true;
    biliServer.closeAllConnections?.();
    await new Promise(r => biliServer.close(r));
  };
  const bridge = createBridge({ discoverBiliOrigin: () => biliOrigin });
  try {
    const route = await bridge.createRoute({
      upstreamBaseUrl: `http://127.0.0.1:${directServer.address().port}/v1`,
      useBili: true,
    });
    const schemas = [
      { name: 'compress', description: 'Compress', parameters: { type: 'object', properties: {} } },
      { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
    ];
    // Register the route-lifetime alias first (as a prior direct turn would), then enable the
    // Bili lane for the combined injection + stripping request.
    bridge.bindRoute(route.token, { useBili: false, schemas });
    bridge.bindRoute(route.token, { useBili: true, sessionId: 'sess-one-pass', serviceTier: 'priority', schemas });
    const fullTools = [
      { type: 'function', name: 'mcp__host_tools__compress', description: 'cached', parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'mcp__host_tools__read', description: 'keep', parameters: { type: 'object', properties: {} } },
    ];
    const requestBody = {
      model: 'gpt-6-astra',
      input: [],
      tools: fullTools,
      tool_choice: { type: 'function', name: 'mcp__host_tools__compress' },
    };
    const sendWithStaleDigest = (body = requestBody) => httpSend(`${route.relayBaseUrl}/responses`, {
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'Content-MD5': 'stale-md5', Digest: 'sha-256=stale' },
    });

    const proxied = await sendWithStaleDigest();
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers['x-dsh-codex-bili-routed'], '1');
    const proxiedBody = JSON.parse(biliReceived[0].body);
    assert.equal(proxiedBody.service_tier, 'priority');
    assert.deepEqual(proxiedBody.tools.map(tool => tool.name), ['mcp__host_tools__read']);
    assert.equal(proxiedBody.tool_choice, undefined);
    assert.equal(biliReceived[0].headers['content-md5'], undefined, 'rewritten Bili body must drop stale digests');
    assert.equal(biliReceived[0].headers.digest, undefined);
    assert.equal(Number(biliReceived[0].headers['content-length']), Buffer.byteLength(biliReceived[0].body));

    const largePinned = await sendWithStaleDigest({
      model: 'gpt-5.5',
      stream: true,
      service_tier: 'priority',
      input: 'a'.repeat(260 * 1024),
      tools: fullTools,
      tool_choice: requestBody.tool_choice,
    });
    assert.equal(largePinned.status, 200);
    const largeProxiedBody = JSON.parse(biliReceived[1].body);
    assert.equal(largeProxiedBody.service_tier, 'priority');
    assert.deepEqual(largeProxiedBody.tools.map(tool => tool.name), ['mcp__host_tools__read']);
    assert.equal(largeProxiedBody.tool_choice, undefined);
    assert.equal(biliReceived[1].headers['content-md5'], undefined, 'large tool-stripping body must drop stale digests');
    assert.equal(biliReceived[1].headers.digest, undefined);

    await closeBili();
    const fallback = await sendWithStaleDigest();
    assert.equal(fallback.status, 200);
    assert.deepEqual(fallback.json, {});
    assert.equal(directReceived.length, 1);
    const directBody = JSON.parse(directReceived[0].body);
    assert.equal(directBody.service_tier, 'priority', 'direct fallback must keep the injected tier');
    assert.deepEqual(directBody.tools, fullTools, 'direct fallback must keep every cached tool definition');
    assert.deepEqual(directBody.tool_choice, requestBody.tool_choice);
    assert.equal(directReceived[0].headers['content-md5'], undefined, 'rewritten direct body must drop stale digests');
    assert.equal(directReceived[0].headers.digest, undefined);
    assert.equal(Number(directReceived[0].headers['content-length']), Buffer.byteLength(directReceived[0].body));
  } finally {
    await bridge.close();
    await closeBili();
    directServer.closeAllConnections?.();
    await new Promise(r => directServer.close(r));
  }
});

test('createRoute with useBili false still injects the Fast tier on the direct upstream', async () => {
  const received = [];
  const directServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => directServer.listen(0, '127.0.0.1', r));

  const bridge = createBridge();
  try {
    const route = await bridge.createRoute({
      upstreamBaseUrl: `http://127.0.0.1:${directServer.address().port}/v1`,
      useBili: false,
    });
    bridge.bindRoute(route.token, { serviceTier: 'priority' });
    const sendJson = (bodyText, headers = {}) => httpSend(`${route.relayBaseUrl}/responses`, {
      body: bodyText,
      headers: { 'Content-Type': 'application/json', ...headers },
    });

    const injected = JSON.stringify({ model: 'gpt-5.4', input: [] });
    await sendJson(injected);
    assert.equal(received.at(-1).url, '/v1/responses');
    assert.deepEqual(JSON.parse(received.at(-1).body), { model: 'gpt-5.4', input: [], service_tier: 'priority' });

    const explicit = JSON.stringify({ model: 'gpt-5.4', input: [], service_tier: 'ultrafast' });
    await sendJson(explicit);
    assert.equal(received.at(-1).body, explicit);

    const pad = 'a'.repeat(260 * 1024);
    const digestHeader = { 'Content-Digest': 'sha-256=:stub:' };
    const head = '{"model":"gpt-5.5","stream":true,"service_tier":"priority",';
    const pinnedLarge = `${head}"input":"${pad}\\u001b[0m"}`;
    await sendJson(pinnedLarge, digestHeader);
    assert.equal(received.at(-1).body, pinnedLarge);
    assert.equal(received.at(-1).headers['content-digest'], 'sha-256=:stub:');

    const nestedSame = `${head}"meta":{"service_tier":"default"},"input":"${pad}"}`;
    await sendJson(nestedSame, digestHeader);
    assert.equal(received.at(-1).body, nestedSame);
    assert.equal(received.at(-1).headers['content-digest'], 'sha-256=:stub:');

    for (const [i, bodyText] of [
      `${head}"input":"${pad}","service_tier":null}`,
      `${head}"input":"${pad}","service_tier":"default"}`,
      `${head}"service_\\u0074ier":"default","input":"${pad}"}`,
      `${head}"input":"${pad}","service_\\u0074ier":"default"}`,
      `{"model":"gpt-5.5","stream":true,"input":"${pad}","meta":{"service_tier":"priority"}}`,
      `{"model":"gpt-5.5","stream":true,"input":"${pad}","note":",\\"service_tier\\":\\"priority\\""}`,
    ].entries()) {
      await sendJson(bodyText, digestHeader);
      const got = received.at(-1);
      assert.equal(JSON.parse(got.body).service_tier, 'priority', `large fallback case ${i} must inject priority`);
      assert.equal(got.headers['content-digest'], undefined, `large fallback case ${i} must drop digest header`);
    }
    assert.equal(bridge.status().stats.directRequests, received.length);
  } finally {
    await bridge.close();
    directServer.closeAllConnections?.();
    await new Promise(r => directServer.close(r));
  }
});

test('relay rejects non-HTTP(S) upstream protocols and strips hop-by-hop response headers', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      Connection: 'keep-alive',
      'Keep-Alive': 'timeout=5',
      'Proxy-Authenticate': 'Basic realm="upstream"',
      Trailer: 'X-Checksum',
    });
    res.end('{"ok":true}');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const bridge = createBridge();
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, useBili: false });
    bridge.bindRoute(route.token, {});
    const ok = await httpPostJson(`${route.relayBaseUrl}/responses`, { model: 'm', input: [] });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { ok: true });
    for (const name of ['proxy-authenticate', 'proxy-connection', 'trailer']) {
      assert.equal(ok.headers[name], undefined, `hop-by-hop response header ${name} must not be forwarded`);
    }
    assert.equal(ok.headers['content-type'], 'application/json');

    const bad = await bridge.createRoute({ upstreamBaseUrl: 'ftp://upstream.test/v1', useBili: false });
    bridge.bindRoute(bad.token, {});
    const rejected = await httpPostJson(`${bad.relayBaseUrl}/responses`, { model: 'm', input: [] });
    assert.equal(rejected.status, 502);
    assert.deepEqual(rejected.json, { error: 'Relay request failed: Unsupported upstream protocol' });

    const malformed = await bridge.createRoute({ upstreamBaseUrl: 'http://[synthetic-canary/v1', useBili: false });
    const invalid = await httpPostJson(`${malformed.relayBaseUrl}/responses`, { model: 'm', input: [] });
    assert.equal(invalid.status, 502);
    assert.deepEqual(invalid.json, { error: 'Relay request failed' });
  } finally {
    await bridge.close();
    upstream.closeAllConnections?.();
    await new Promise(r => upstream.close(r));
  }
});

test('bridge keeps only original root declarations, including run_code, on one route', async () => {
  const tool = (name, description = name) => ({ name, description, parameters: { type: 'object', properties: {} } });
  const alpha = { name: 'alpha_tool' };
  const beta = { name: 'beta_tool' };
  const betaReplacement = { name: 'beta_tool' };
  const gamma = { name: 'gamma_tool' };
  const runCode = { name: 'run_code' };
  const runCodeReplacement = { name: 'run_code' };
  const runCodeSchema = tool('run_code', 'Execute a program');
  const agent = { id: 'agent_root' };
  const declared = new Set([alpha, beta, gamma]);
  const ptcDeclared = new Set([runCode]);
  let root = [beta, gamma, alpha];
  let legacy = false;
  const queries = [];
  const executions = [];
  const bridge = createBridge({
    getTools: () => ({
      ...(legacy ? { schemas: () => [tool('legacy_tool')] } : {}),
      getAll(queried) {
        queries.push(queried);
        return root;
      },
      async execute(input) {
        executions.push(input.name);
        return { results: [{ callId: input.callId, result: { content: [{ type: 'text', text: 'ran' }] } }] };
      },
    }),
  });
  const step = (extra = {}) => ({
    agent,
    signal: new AbortController().signal,
    runInInitiator: fn => fn(),
    ...extra,
  });
  const declares = definition => declared.has(definition);
  let id = 0;
  const namesOf = async mcpUrl => {
    const listed = await httpPostJson(mcpUrl, { jsonrpc: '2.0', id: ++id, method: 'tools/list', params: {} });
    return listed.json.result.tools.map(entry => entry.name);
  };
  const call = (mcpUrl, name) => httpPostJson(mcpUrl, {
    jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: {} },
  });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    const { mcpUrl } = route;
    bridge.bindRoute(route.token, {
      schemas: [tool('alpha_tool', 'alpha face'), tool('beta_tool', 'beta face')],
      step: step({ toolStep: { agent, declares } }),
    });
    const listed = await httpPostJson(mcpUrl, { jsonrpc: '2.0', id: ++id, method: 'tools/list', params: {} });
    assert.deepEqual(listed.json.result.tools.map(entry => entry.name), ['alpha_tool', 'beta_tool']);
    assert.equal(listed.json.result.tools[0].description, 'alpha face');
    assert.equal(queries.length, 2, 'one root query per refresh, not per tool');
    assert.equal((await call(mcpUrl, 'alpha_tool')).json.result.isError, undefined);
    assert.deepEqual(executions, ['alpha_tool']);
    assert.equal((await call(mcpUrl, 'gamma_tool')).json.result.isError, true, 'a declared tool outside the requested face is not callable');

    root = [betaReplacement, alpha, gamma];
    assert.deepEqual(await namesOf(mcpUrl), ['alpha_tool']);
    assert.equal((await call(mcpUrl, 'beta_tool')).json.result.isError, true, 'a same-name replacement is not callable');
    root = [betaReplacement, gamma];
    assert.deepEqual(await namesOf(mcpUrl), []);
    assert.equal((await call(mcpUrl, 'alpha_tool')).json.result.isError, true, 'an original removed from the root is not callable');
    assert.deepEqual(executions, ['alpha_tool']);

    root = [runCode];
    bridge.bindRoute(route.token, {
      schemas: [runCodeSchema],
      step: step({ toolStep: { agent, declares: definition => ptcDeclared.has(definition) } }),
    });
    assert.deepEqual(await namesOf(mcpUrl), ['run_code']);
    assert.equal((await call(mcpUrl, 'run_code')).json.result.isError, undefined);
    root = [gamma];
    assert.deepEqual(await namesOf(mcpUrl), [], 'replacing run_code with an ordinary tool publishes nothing');
    root = [runCodeReplacement];
    assert.deepEqual(await namesOf(mcpUrl), [], 'a same-name run_code entry does not keep the old schema');
    assert.equal((await call(mcpUrl, 'run_code')).json.result.isError, true);
    assert.deepEqual(executions, ['alpha_tool', 'run_code']);

    bridge.bindRoute(route.token, { schemas: [tool('alpha_tool'), tool('beta_tool')], step: step() });
    assert.deepEqual(await namesOf(mcpUrl), ['alpha_tool', 'beta_tool'], 'an incomplete root interface keeps the requested face');
    bridge.bindRoute(route.token, { schemas: [runCodeSchema], step: step() });
    assert.deepEqual(await namesOf(mcpUrl), ['run_code'], 'an incomplete interface keeps the transport shortcut');

    const beforeLegacy = queries.length;
    legacy = true;
    bridge.bindRoute(route.token, { schemas: [tool('stale_tool')], step: step() });
    assert.deepEqual(await namesOf(mcpUrl), ['legacy_tool']);
    bridge.bindRoute(route.token, { schemas: [runCodeSchema], step: step({ toolSet: { id: 'ts_old' } }) });
    assert.deepEqual(await namesOf(mcpUrl), ['run_code'], 'schemas() hosts keep the transport shortcut');
    assert.equal(queries.length, beforeLegacy, 'legacy schemas() does not query the root');
  } finally {
    await bridge.close();
  }
});

test('bridge bounds a hung MCP tool call by route toolTimeoutMs and swallows its late rejection', async () => {
  let rejectExecute;
  let execSignal;
  const hangTool = { name: 'hang_tool', description: 'Hang', parameters: { type: 'object', properties: {} } };
  const toolsService = {
    schemas: () => [hangTool],
    execute: input => {
      execSignal = input.signal;
      return new Promise((_, reject) => { rejectExecute = reject; });
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    let toolEnds = 0;
    bridge.bindRoute(route.token, {
      sessionId: 'sess-tool-timeout',
      schemas: [hangTool],
      toolTimeoutMs: 40,
      step: {
        agent: { id: 'agent_tool_timeout' },
        signal: new AbortController().signal,
        onToolEnd: () => { toolEnds++; },
      },
    });

    const started = Date.now();
    const res = await httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hang_tool', arguments: {} },
    });
    assert.ok(Date.now() - started < 2000, 'the timeout must not wait for the 600s default');
    assert.equal(res.json.result.isError, true);
    assert.match(res.json.result.content[0].text, /timed out/);
    assert.equal(toolEnds, 1, 'onToolEnd fires once for the timed-out call');
    assert.equal(execSignal?.aborted, true, 'timeout must abort the signal passed to execute');

    assert.equal(typeof rejectExecute, 'function', 'the host execute call must have started');
    rejectExecute(new Error('late failure after timeout'));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, [], 'a late rejection from the abandoned execute must not go unhandled');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await bridge.close();
  }
});

test('bridge cancels a hung MCP tool call as soon as the step signal aborts', async () => {
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  let execSignal;
  const hangTool = { name: 'hang_tool', description: 'Hang', parameters: { type: 'object', properties: {} } };
  const toolsService = {
    schemas: () => [hangTool],
    execute: input => {
      execSignal = input.signal;
      markStarted();
      return new Promise(() => {});
    },
  };
  const bridge = createBridge({ getTools: () => toolsService });
  try {
    const route = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: false });
    const stepAbort = new AbortController();
    bridge.bindRoute(route.token, {
      sessionId: 'sess-tool-cancel',
      schemas: [hangTool],
      toolTimeoutMs: 60000,
      step: {
        agent: { id: 'agent_tool_cancel' },
        signal: stepAbort.signal,
        onToolEnd: () => {},
      },
    });

    const startAt = Date.now();
    const pending = httpPostJson(route.mcpUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hang_tool', arguments: {} },
    });
    await started;
    stepAbort.abort();
    const res = await pending;
    assert.ok(Date.now() - startAt < 2000, 'cancellation must not wait for toolTimeoutMs');
    assert.equal(res.json.result.isError, true);
    assert.match(res.json.result.content[0].text, /cancelled/);
    assert.equal(execSignal?.aborted, true, 'aborting the step signal must abort the signal passed to execute');
  } finally {
    await bridge.close();
  }
});

test('bridge bili-relay turns a response headers timeout into a 502 without replaying the POST directly', async () => {
  let biliConnections = 0;
  const biliSockets = new Set();
  const biliServer = net.createServer(socket => {
    biliConnections++;
    biliSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => biliSockets.delete(socket));
    // Accept the request and read it, but never write response headers.
    socket.resume();
  });
  const directReceived = [];
  const directServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      directReceived.push({
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ direct: true }));
    });
  });
  await new Promise(resolve => biliServer.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => directServer.listen(0, '127.0.0.1', resolve));
  const biliPort = biliServer.address().port;
  const directPort = directServer.address().port;
  const logs = [];
  const acpSchemas = [
    { name: 'compress', description: 'Compress', parameters: { type: 'object', properties: {} } },
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } },
  ];
  const bridge = createBridge({
    discoverBiliOrigin: () => `http://127.0.0.1:${biliPort}`,
    biliHeadersTimeoutMs: 40,
    getTools: () => ({ schemas: () => acpSchemas }),
    log: message => logs.push(message),
  });
  try {
    const route = await bridge.createRoute({
      upstreamBaseUrl: `http://127.0.0.1:${directPort}/v1`,
      useBili: true,
    });
    bridge.bindRoute(route.token, { sessionId: 'sess-bili-headers-timeout', model: 'gpt-test', schemas: acpSchemas });

    const started = Date.now();
    const res = await httpPostJson(`${route.relayBaseUrl}/responses`, { model: 'gpt-test', input: [] });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `timeout must not wait for the default 10s headers timeout (took ${elapsed}ms)`);
    assert.equal(res.status, 502);
    assert.notDeepEqual(res.json, { direct: true });
    assert.match(res.json.error ?? '', /BILI_HEADERS_TIMEOUT/);
    assert.equal(res.headers['x-dsh-codex-bili-routed'], undefined);
    assert.equal(directReceived.length, 0, 'a response-header timeout must not replay the POST to direct upstream');
    assert.equal(bridge.status().stats.biliRequests, 0);
    assert.equal(bridge.status().stats.biliFallbacks, 0);
    assert.equal(bridge.status().stats.directRequests, 0);
    assert.equal(logs.length, 0, 'a slow proxy is not a fallback');
    const listed = await httpPostJson(route.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(listed.json.result.tools.map(t => t.name), ['read'], 'a slow proxy must not refresh the tool surface');

    // No circuit breaker: the next request still tries Bili and is not replayed directly either.
    const second = await httpPostJson(`${route.relayBaseUrl}/responses`, { model: 'gpt-test', input: [] });
    assert.equal(second.status, 502);
    assert.notDeepEqual(second.json, { direct: true });
    assert.equal(biliConnections, 2);
    assert.equal(directReceived.length, 0);
    assert.equal(bridge.status().stats.biliFallbacks, 0);
    assert.equal(bridge.status().stats.directRequests, 0);
  } finally {
    for (const socket of biliSockets) socket.destroy();
    await bridge.close();
    await new Promise(resolve => biliServer.close(resolve));
    directServer.closeAllConnections?.();
    await new Promise(resolve => directServer.close(resolve));
  }
});

test('bridge bili-relay sends the plugin purpose for sessionless compaction requests', async () => {
  const received = [];
  const biliServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      received.push(req.headers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => biliServer.listen(0, '127.0.0.1', r));
  const bridge = createBridge({ discoverBiliOrigin: () => `http://127.0.0.1:${biliServer.address().port}` });
  try {
    const compactionRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
    bridge.bindRoute(compactionRoute.token, { purpose: 'compaction' });
    const compacted = await httpPostJson(`${compactionRoute.relayBaseUrl}/responses`, { model: 'gpt-test', input: [] });
    assert.equal(compacted.status, 200);
    assert.equal(received[0]['x-bili-plugin'], 'Codex Desktop');
    assert.equal(received[0]['x-bili-plugin-purpose'], 'compaction');
    assert.equal(received[0]['x-bili-plugin-conversation'], undefined);

    const normalRoute = await bridge.createRoute({ upstreamBaseUrl: 'https://example.test/v1', useBili: true });
    bridge.bindRoute(normalRoute.token, { sessionId: 'sess-purpose-check', purpose: 'conversation' });
    const normal = await httpPostJson(`${normalRoute.relayBaseUrl}/responses`, { model: 'gpt-test', input: [] });
    assert.equal(normal.status, 200);
    assert.equal(received[1]['x-bili-plugin-conversation'], 'sess-purpose-check');
    assert.equal(received[1]['x-bili-plugin-purpose'], 'conversation');
  } finally {
    await bridge.close();
    biliServer.closeAllConnections?.();
    await new Promise(r => biliServer.close(r));
  }
});
