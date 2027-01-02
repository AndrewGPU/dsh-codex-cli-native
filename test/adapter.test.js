import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, utimes, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAdapter, PROVIDER, readAccount, readCodexModelsCache } from '../src/adapter.js';
import { imageResizeNotice } from '../src/image-coord.js';
import { createOpen } from '../src/launch.js';

class FakeLlmAdapter {}

function mockClient({
  account = { type: 'chatgpt', planType: 'plus' },
  requiresOpenaiAuth = true,
  config = { modelProvider: 'openai', model: null },
  pages,
  thread,
  turn,
  onRequest,
  onToolReply,
  closeGate,
} = {}) {
  const listeners = new Set();
  const requests = [];
  const toolReplies = [];
  const toolDenials = [];
  let toolCallHandler = null;
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  let isClosed = false;
  let closeCalls = 0;

  function closeWith(error) {
    if (isClosed) return;
    isClosed = true;
    resolveClosed(error);
  }

  return {
    requests,
    toolReplies,
    toolDenials,
    get closeCalls() { return closeCalls; },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
    emitToolCall({ id = `tc_req_${toolReplies.length + toolDenials.length + 1}`, params, isResolved }) {
      if (!toolCallHandler) {
        toolDenials.push({ id, code: -32601 });
        closeWith(new Error('Codex requested an unsupported interactive action'));
        return;
      }
      let replied = false;
      const reply = result => {
        if (replied || isClosed) return false;
        replied = true;
        toolReplies.push({ id, result });
        onToolReply?.({ id, result, totalReplies: toolReplies.length });
        return true;
      };
      try {
        toolCallHandler({ id, params, reply, isResolved });
      } catch (err) {
        toolDenials.push({ id, code: -32601, error: err });
        closeWith(new Error('Codex requested an unsupported interactive action'));
      }
    },
    closeWith,
    client: {
      config,
      closed,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      setToolCallHandler(handler) {
        toolCallHandler = handler;
      },
      async request(method, params) {
        requests.push({ method, params });
        if (onRequest) {
          const custom = await onRequest(method, params);
          if (custom !== undefined) return custom;
        }
        if (method === 'account/read') return { account, requiresOpenaiAuth };
        if (method === 'model/list') {
          if (pages) return pages.shift();
          return {
            data: [{
              model: 'gpt-5-codex',
              displayName: 'GPT-5 Codex',
              description: 'Coding model',
              inputModalities: ['text', 'image'],
              contextWindow: 200000,
              supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Fast' },
                { reasoningEffort: 'high', description: 'Deep' },
              ],
              defaultReasoningEffort: 'high',
            }],
            nextCursor: null,
          };
        }
        if (method === 'thread/start') {
          return thread ?? {
            thread: { id: 'thr_1', ephemeral: params.ephemeral !== false },
            model: params.model,
            modelProvider: config?.modelProvider ?? 'openai',
            approvalPolicy: 'never',
            sandbox: { type: 'readOnly', networkAccess: false },
            ...(params.serviceTier !== undefined ? { serviceTier: params.serviceTier } : {}),
          };
        }
        if (method === 'turn/start') {
          return turn ?? { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
        if (method === 'thread/delete') {
          return {};
        }
        if (method === 'thread/inject_items') {
          return {};
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      async close() {
        closeCalls++;
        if (closeGate) await closeGate;
        closeWith(new Error('Codex transport closed'));
      },
    },
  };
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

const baseOptions = (overrides = {}) => ({
  provider: PROVIDER,
  model: 'gpt-5-codex',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  ...overrides,
});

const toolSchema = (name = 'read_file', extra = {}) => ({
  name,
  description: `Run ${name}`,
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  ...extra,
});

test('readAccount sanitizes fields and strips unknown plan types', async () => {
  const cases = [
    [{ type: 'chatgpt', planType: 'pro', email: 'user@example.com', workspaceId: 'ws_123' }, { type: 'chatgpt', requiresOpenaiAuth: true, planType: 'pro' }],
    [{ type: 'chatgpt', planType: 'internal_secret_plan', email: 'x@y.z' }, { type: 'chatgpt', requiresOpenaiAuth: true }],
    [{ type: 'apiKey', email: 'x@y.z' }, { type: 'apiKey', requiresOpenaiAuth: true }],
    [null, { type: null, requiresOpenaiAuth: true }],
    [{ type: 'unknownVendor' }, { type: null, requiresOpenaiAuth: true }],
  ];
  for (const [account, expected] of cases) {
    const { client } = mockClient({ account });
    const result = await readAccount(client);
    assert.deepEqual(result, expected);
    assert.equal('email' in result, false);
    assert.equal('workspaceId' in result, false);
  }
});

test('listModels paginates, preserves image modality, strips reasoning/fastTier/context, supports custom providers and caching', async () => {
  let openCalls = 0;
  const pages = [
    {
      data: [
        { model: 'hidden-m', hidden: true, inputModalities: ['text'] },
        { model: 'vision-only', inputModalities: ['image'] },
        { model: 'bad-modalities', inputModalities: 'text' },
        {
          model: 'gpt-5-codex',
          displayName: 'GPT-5 Codex',
          inputModalities: ['text', 'image'],
          contextWindow: 256000,
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
          defaultReasoningEffort: 'medium',
        },
      ],
      nextCursor: 'page-2',
    },
    {
      data: [
        { model: 'gpt-5-mini', inputModalities: ['text'], context_window: 128000 },
        { model: 'gpt-5-codex', displayName: 'Duplicate', inputModalities: ['text'] },
      ],
      nextCursor: null,
    },
  ];
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() {
      openCalls++;
      return mockClient({ pages: [...pages] }).client;
    },
  });

  assert.deepEqual(adapter.providerInfo(), { id: PROVIDER, name: 'Codex CLI Native' });
  assert.deepEqual(adapter.providerRetryPolicy(), {
    mode: 'normal',
    maxRetries: 3,
    retryableCodes: ['CODEX_PLUGIN_INTERRUPTED_UNSENT'],
    initialDelayMs: 2000,
    maxDelayMs: 8000,
    jitterRatio: 0,
  });

  const [a, b] = await Promise.all([adapter.listModels(), adapter.listModels()]);
  assert.equal(openCalls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a, [
    { provider: PROVIDER, id: 'gpt-5-codex', name: 'GPT-5 Codex', inputModalities: ['text', 'image'], badge: { tone: 'neutral', text: { zh: '窗口 256k', en: 'Window 256k' } } },
    { provider: PROVIDER, id: 'gpt-5-mini', name: 'gpt-5-mini', inputModalities: ['text'], badge: { tone: 'neutral', text: { zh: '窗口 128k', en: 'Window 128k' } } },
  ]);
  assert.equal('reasoning' in a[0], false);
  assert.equal('context' in a[0], false);
  assert.equal('badge' in (await adapter.resolveModel(PROVIDER, 'gpt-5-codex')), false);

  const cached = await adapter.listModels();
  assert.equal(openCalls, 1);
  assert.deepEqual(cached, a);

  // Unauthenticated default openai returns []
  const unauth = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ account: null, config: { modelProvider: 'openai', model: null } }).client; },
  });
  assert.deepEqual(await unauth.listModels(), []);

  // API key and third-party custom provider (e.g. sub2api) are supported, including config.model fallback
  const apiKeyAdapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ account: { type: 'apiKey' } }).client; },
  });
  assert.equal((await apiKeyAdapter.listModels()).length, 1);

  const sub2apiAdapter = createAdapter(FakeLlmAdapter, {
    async open() {
      return mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4-custom', modelContextWindow: 400000 },
        onRequest(method) {
          if (method === 'model/list') {
            const err = new Error('unsupported');
            err.code = 'CODEX_REQUEST_REJECTED';
            throw err;
          }
        },
      }).client;
    },
  });
  assert.deepEqual(await sub2apiAdapter.listModels(), [
    { provider: PROVIDER, id: 'gpt-5.4-custom', name: 'gpt-5.4-custom', inputModalities: ['text', 'image'], badge: { tone: 'neutral', text: { zh: '窗口 400k', en: 'Window 400k' } } },
  ]);
  const resolvedCustom = await sub2apiAdapter.resolveModel(PROVIDER, 'gpt-5.4-custom');
  assert.deepEqual(resolvedCustom.context, { contextWindow: 400000 });
  assert.deepEqual(resolvedCustom.inputModalities, ['text', 'image']);
});

test('configured model contextWindow only applies to the configured model', async () => {
  const pages = [
    {
      data: [
        { model: 'other-model', displayName: 'Other', inputModalities: ['text'] },
        { model: 'config-model', displayName: 'Configured', inputModalities: ['text'] },
      ],
      nextCursor: null,
    },
  ];
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() {
      return mockClient({
        config: { modelProvider: 'openai', model: 'config-model', modelContextWindow: 400000 },
        pages: [...pages],
      }).client;
    },
  });
  const list = await adapter.listModels();
  assert.equal(list.some(m => m.id === 'other-model'), true);
  assert.equal(list.some(m => m.id === 'config-model'), true);
  const other = await adapter.resolveModel(PROVIDER, 'other-model');
  const configured = await adapter.resolveModel(PROVIDER, 'config-model');
  assert.equal('context' in other, false);
  assert.deepEqual(configured.context, { contextWindow: 400000 });
});

test('resolveModel backfills missing live contextWindow from models_cache.json without overriding live values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cache-'));
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'grok-4.7', display_name: 'Grok 4.7 Cached', description: 'cached description', context_window: 256000 },
        { slug: 'has-live', display_name: 'Has Live Cached', context_window: 111 },
      ],
    }));
    const open = async () => mockClient({
      pages: [{
        data: [
          { model: 'grok-4.7', displayName: 'Grok 4.7', inputModalities: ['text'] },
          { model: 'has-live', displayName: 'Has Live', inputModalities: ['text'], contextWindow: 272000 },
          { model: 'no-window', displayName: 'No Window', inputModalities: ['text'] },
        ],
        nextCursor: null,
      }],
    }).client;
    open.codexHome = () => dir;
    const adapter = createAdapter(FakeLlmAdapter, { open });

    const grok = await adapter.resolveModel(PROVIDER, 'grok-4.7');
    assert.deepEqual(grok.context, { contextWindow: 256000 });
    assert.equal(grok.name, 'Grok 4.7');
    assert.equal('description' in grok, false);
    const live = await adapter.resolveModel(PROVIDER, 'has-live');
    assert.deepEqual(live.context, { contextWindow: 272000 });
    const noWindow = await adapter.resolveModel(PROVIDER, 'no-window');
    assert.equal('context' in noWindow, false);
    const list = await adapter.listModels();
    assert.equal(list.length, 3);
    assert.equal(list.some(model => 'context' in model), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('custom provider only degrades on CODEX_REQUEST_REJECTED and rethrows other errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cache-'));
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'cached-m', display_name: 'Cached', input_modalities: ['text'] }],
    }));
    const makeAdapter = code => {
      const open = async () => mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'custom-m', modelContextWindow: 100000 },
        async onRequest(method) {
          if (method === 'model/list') {
            const err = new Error('model list failed');
            err.code = code;
            throw err;
          }
        },
      }).client;
      open.codexHome = () => dir;
      return createAdapter(FakeLlmAdapter, { open });
    };

    await assert.rejects(makeAdapter('CODEX_PROTOCOL_MISMATCH').listModels(), err => {
      assert.equal(err.code, 'CODEX_PROTOCOL_MISMATCH');
      return true;
    });

    const degraded = await makeAdapter('CODEX_REQUEST_REJECTED').listModels();
    const ids = degraded.map(m => m.id).sort();
    assert.deepEqual(ids, ['cached-m', 'custom-m']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveModel returns reasoning, context, and modalities and rejects unconfigured default openai or unlisted models', async () => {
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient().client; },
  });
  const model = await adapter.resolveModel(PROVIDER, 'gpt-5-codex');
  assert.deepEqual(model.inputModalities, ['text', 'image']);
  assert.deepEqual(model.context, { contextWindow: 200000 });
  assert.deepEqual(model.reasoning, {
    efforts: [
      { id: 'low', name: 'low', description: 'Fast' },
      { id: 'high', name: 'high', description: 'Deep' },
    ],
    defaultEffort: 'high',
  });
  await assert.rejects(adapter.resolveModel(PROVIDER, 'missing-model'), /Model not advertised/);

  const unauth = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ account: null }).client; },
  });
  await assert.rejects(unauth.resolveModel(PROVIDER, 'gpt-5-codex'), /Sign in or configure credentials/);
});

test('stream ignores unsupported sampling params, passes through projected attachments, and rejects invalid options/blocks/accounts', async () => {
  const okMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          okMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          okMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() { return okMock.client; },
  });

  // maxTokens, temperature, stop are ignored instead of throwing
  const samplingChunks = await collect(adapter.stream(baseOptions({ maxTokens: 100, temperature: 0.2, stop: ['END'] })));
  assert.equal(samplingChunks.at(-1).type, 'finish');

  // Projected file/image texts pass through cleanly
  const projectedTexts = [
    '[image omitted because this model accepts text only; user sent 1 image]',
    '[image omitted to fit request image limits; detail dropped]',
    '[File "notes.txt" (42 bytes, sha256:01234567): verbatim read-only copy saved at "/tmp/notes.txt"]',
    '[File "notes.txt" (42 bytes, sha256:01234567) was uploaded, but this model cannot read it]',
  ];
  const passthroughMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          passthroughMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'got it' } });
          passthroughMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const passthroughAdapter = createAdapter(FakeLlmAdapter, { async open() { return passthroughMock.client; } });
  const ptChunks = await collect(passthroughAdapter.stream(baseOptions({
    messages: [{ role: 'user', content: projectedTexts.map(text => ({ type: 'text', text })) }],
  })));
  assert.equal(ptChunks.at(-1).type, 'finish');
  const ptInput = passthroughMock.requests.find(r => r.method === 'turn/start').params.input[0].text;
  assert.equal(ptInput, projectedTexts.join('\n'));

  await assert.rejects(collect(adapter.stream(baseOptions({ provider: 'other' }))), /Select an exact Codex CLI Native model/);
  await assert.rejects(collect(adapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'unknown-block' }] }],
  }))), /Unsupported DSH content block/);
  await assert.rejects(collect(adapter.stream(baseOptions({ model: 'unknown' }))), /Selected model is unavailable/);
  await assert.rejects(collect(adapter.stream(baseOptions({ reasoningEffort: 'xhigh' }))), /Selected reasoning effort is unavailable/);

  const unauthAdapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ account: null }).client; },
  });
  await assert.rejects(collect(unauthAdapter.stream(baseOptions())), /Sign in or configure credentials/);
});

test('stream fails with AUTH when the account is not ready at turn start', async () => {
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ account: null }).client; },
  });
  await assert.rejects(collect(adapter.stream(baseOptions())), err => {
    assert.match(err.message, /Sign in or configure credentials/);
    assert.equal(err.code, 'AUTH');
    assert.equal(err.failure.code, 'AUTH');
    return true;
  });
});

test('stream rejects an invalid DSH conversation with CODEX_REQUEST_REJECTED', async () => {
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient().client; },
  });
  await assert.rejects(collect(adapter.stream(baseOptions({ messages: undefined }))), err => {
    assert.equal(err.message, 'Unsupported DSH conversation format.');
    assert.equal(err.code, 'CODEX_REQUEST_REJECTED');
    assert.equal(err.failure.code, 'CODEX_REQUEST_REJECTED');
    return true;
  });
});

test('stream serializes image attachments (readImageRequest, imageHostPath fallback, offloaded, image-only) and file markers', async () => {
  const { offloadedImageText } = await import('@deepseek-ai/dsh-llm');
  const imageRequests = [];
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'nice image' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    mapHostPath: path => (path === '/host/off.png' ? '/exec/off.png' : undefined),
    getAttachments: () => ({
      imageHostPath(ref) { return ref.attachmentId === 'off1' ? '/host/off.png' : undefined; },
      async readImageRequest(ref, target) {
        imageRequests.push({ ref, target });
        return { mediaType: 'image/png', data: new Uint8Array([99, 1, 2, 3, 88]).subarray(1, 4) };
      },
    }),
  });

  // Image-only user message plus offloaded image and unprojected file block
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'img1', name: 'chart.png' } },
          { type: 'image', offloaded: true, attachment: { attachmentId: 'off1', name: 'old.png' } },
          { type: 'image', offloaded: true, attachment: { attachmentId: 'off2', name: 'missing.png' } },
          { type: 'file', attachment: { name: 'data.csv', bytes: 512 } },
        ],
      },
    ],
  })));
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(imageRequests.length, 1);
  assert.deepEqual(imageRequests[0].target, {
    width: 2048,
    height: 2048,
    maxBytes: 2_000_000,
    maxImageBytes: 2_000_000,
    imageTargetBytes: 2_000_000,
  });
  const turnInput = mock.requests.find(r => r.method === 'turn/start').params.input;
  assert.equal(turnInput.length, 2);
  assert.equal(turnInput[0].text, [
    '[Image #1: chart.png]',
    offloadedImageText({ attachmentId: 'off1', name: 'old.png' }),
    offloadedImageText({ attachmentId: 'off2', name: 'missing.png' }),
    '[File "data.csv" (512 bytes)]',
  ].join('\n'));
  assert.equal(turnInput[0].text.includes('/host/'), false);
  assert.equal(turnInput[0].text.includes('/exec/'), false);
  assert.deepEqual(turnInput[1], {
    type: 'image',
    url: 'data:image/png;base64,AQID',
    detail: 'high',
  });

  // Fallback to localImage via imageHostPath when readImageRequest is absent, and auto imageDetail omits detail
  const localMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          localMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'local ok' } });
          localMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const localAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => localMock.client,
    mapHostPath: () => '/exec/not-for-cli',
    getAttachments: () => ({ imageHostPath: ref => `/var/att/${ref.attachmentId}.png` }),
  });
  await collect(localAdapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'img2' } }] }],
  })));
  const localInput = localMock.requests.find(r => r.method === 'turn/start').params.input;
  assert.deepEqual(localInput[1], { type: 'localImage', path: '/var/att/img2.png' });
  assert.equal(JSON.stringify(localInput).includes('/exec/'), false);
});

test('offloaded text matches the official mapped sentence', async () => {
  const { offloadedImageText, requestImageHandleText } = await import('@deepseek-ai/dsh-llm');
  const host = '/tmp/sha256:abcdef0123456789.png';
  const exec = '/exec/photo.png';
  const ref = imageRef();
  const mapped = offloadedImageText(ref, { readonlyPath: exec });
  const quiet = offloadedImageText(ref);
  const attachments = {
    imageHostPath(got) {
      if (got.attachmentId !== ref.attachmentId) throw Object.assign(new Error('missing attachment'), { code: 'ATTACHMENT_NOT_FOUND' });
      return host;
    },
  };
  const mapHostPath = path => (path === host ? exec : undefined);
  const prefs = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = prefs;
  const adapter = createAdapter(FakeLlmAdapter, { open, getAttachments: () => attachments, mapHostPath });
  const block = imageBlock(ref, { offloaded: true });
  const priced = adapter.imageRequestPricing(PROVIDER, 'gpt-5-codex').priceImages([block])[0].text;
  await collect(adapter.stream(baseOptions({ messages: [{ role: 'user', content: [block] }] })));
  const sent = mock.requests.find(r => r.method === 'turn/start').params.input[0].text;
  assert.equal(priced, mapped);
  assert.equal(sent, mapped);
  assert.equal(sent.includes(host), false);
  const bareOpen = async () => answeringMockClient().client;
  bareOpen.preferences = prefs;
  const bare = createAdapter(FakeLlmAdapter, { open: bareOpen, getAttachments: () => attachments });
  assert.equal(bare.imageRequestPricing(PROVIDER, 'gpt-5-codex').priceImages([block])[0].text, quiet);
  const bad = imageBlock(imageRef({ attachmentId: 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' }), { offloaded: true });
  const throwOpen = async () => answeringMockClient().client;
  throwOpen.preferences = prefs;
  const throwing = createAdapter(FakeLlmAdapter, { open: throwOpen, getAttachments: () => attachments, mapHostPath });
  await assert.rejects(collect(throwing.stream(baseOptions({ messages: [{ role: 'user', content: [bad] }] }))), err => err.code === 'ATTACHMENT_NOT_FOUND');
  assert.equal(throwing.imageRequestPricing(PROVIDER, 'gpt-5-codex').priceImages([bad])[0].text, offloadedImageText(bad.attachment));

  // Ordinary (non-offloaded) pricing uses the same execution-world mapping and never the host path.
  const normal = imageBlock(ref);
  const noAccess = requestImageHandleText(ref, { width: 1024, height: 1024 });
  const priceNormal = a => a.imageRequestPricing(PROVIDER, 'gpt-5-codex').priceImages([normal])[0].text;
  assert.equal(priceNormal(adapter), requestImageHandleText(ref, { width: 1024, height: 1024 }, { readonlyPath: exec }));
  assert.equal(priceNormal(bare), noAccess);
  for (const mapHostPath of [() => '  ', () => { throw new Error('mapping failed'); }]) {
    assert.equal(priceNormal(createAdapter(FakeLlmAdapter, { open: bareOpen, getAttachments: () => attachments, mapHostPath })), noAccess);
  }
});

test('readImageRequest must return Uint8Array data', async () => {
  const makeAdapter = data => createAdapter(FakeLlmAdapter, {
    open: async () => mockClient().client,
    getAttachments: () => ({ async readImageRequest() { return { mediaType: 'image/png', data }; } }),
  });
  for (const data of ['not a buffer', new DataView(new Uint8Array([1, 2, 3]).buffer)]) {
    const adapter = makeAdapter(data);
    await assert.rejects(collect(adapter.stream(baseOptions({
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'bad' } }] }],
    }))), err => {
      assert.equal(err.code, 'CODEX_REQUEST_REJECTED');
      assert.match(err.message, /Image attachment could not be loaded/);
      return true;
    });
  }
  const bufferMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          bufferMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'buffer ok' } });
          bufferMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const bufferAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => bufferMock.client,
    getAttachments: () => ({ async readImageRequest() { return { mediaType: 'image/png', data: Buffer.from([1, 2, 3]) }; } }),
  });
  await collect(bufferAdapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'buf' } }] }],
  })));
  const imageInput = bufferMock.requests.find(r => r.method === 'turn/start').params.input[1];
  assert.equal(imageInput.type, 'image');
  assert.match(imageInput.url, /^data:image\/png;base64,/);
});

test('stream rejects invalid thread/start confirmations', async () => {
  // All threads (stateless and session) must confirm ephemeral:true; a false confirmation is invalid.
  const statelessBad = { thread: { id: 'thr_1', ephemeral: false }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } };
  const sessionBad = { thread: { id: 'thr_1', ephemeral: false }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } };
  // sandbox/network/provider/approval mismatches remain invalid regardless of ephemeral.
  const otherBadThreads = [
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false } },
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: true } },
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'azure', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } },
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'on-request', sandbox: { type: 'readOnly', networkAccess: false } },
  ];

  const statelessMock = mockClient({ thread: statelessBad });
  const statelessAdapter = createAdapter(FakeLlmAdapter, { async open() { return statelessMock.client; } });
  await assert.rejects(collect(statelessAdapter.stream(baseOptions())), /isolated read-only thread/);
  assert.equal(statelessMock.closeCalls, 1);

  const sessionMock = mockClient({ thread: sessionBad });
  const sessionAdapter = createAdapter(FakeLlmAdapter, { async open() { return sessionMock.client; } });
  await assert.rejects(collect(sessionAdapter.stream(baseOptions({ sessionId: 'sess_reject' }))), /isolated read-only thread/);
  assert.equal(sessionMock.closeCalls, 1);

  for (const thread of otherBadThreads) {
    const mock = mockClient({ thread });
    const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
    await assert.rejects(collect(adapter.stream(baseOptions())), /isolated read-only thread/);
    assert.equal(mock.closeCalls, 1);
  }
});

test('stream happy path emits reasoning, deltas, block-end, disjoint usage, and finish', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      // Pre-ack frame buffered before turn/start resolves.
      mock.emit({
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg_1', delta: 'Hello ' },
      });
      queueMicrotask(() => {
        mock.emit({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg_1', delta: 'world' },
        });
        mock.emit({
          method: 'item/completed',
          params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'rs_1', type: 'reasoning', summary: ['First step', 'Second step'] } },
        });
        mock.emit({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr_1',
            turnId: 'turn_1',
            tokenUsage: {
              total: {
                inputTokens: 100,
                cachedInputTokens: 25,
                cacheWriteInputTokens: 0,
                outputTokens: 40,
                reasoningOutputTokens: 10,
                totalTokens: 140,
              },
            },
          },
        });
        mock.emit({
          method: 'turn/completed',
          params: {
            threadId: 'thr_1',
            turn: {
              id: 'turn_1',
              status: 'completed',
              items: [{ id: 'msg_1', type: 'agentMessage', text: 'Hello world', phase: 'final_answer' }],
            },
          },
        });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });

  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const chunks = await collect(adapter.stream(baseOptions({ reasoningEffort: 'high' })));
  assert.equal('serviceTier' in mock.requests.find(r => r.method === 'thread/start').params, false);
  assert.equal('dynamicTools' in mock.requests.find(r => r.method === 'thread/start').params, false);
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hello ' },
    { type: 'text-delta', index: 0, text: 'world' },
    { type: 'block-start', index: 1, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 1, text: 'First step\n\nSecond step' },
    {
      type: 'usage',
      usage: {
        inputTokens: 75,
        outputTokens: 40,
        totalTokens: 140,
        cacheReadTokens: 25,
        cacheWriteTokens: 0,
        reasoningTokens: 10,
      },
    },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello world' } },
    { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'First step\n\nSecond step' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  assert.equal(mock.closeCalls, 1);
});

test('queued adjacent deltas coalesce in bounded batches only when a backpressured consumer drains them', async () => {
  const deltas = [...Array(10).fill('x'.repeat(100)), 'x'.repeat(21), '汉', 'b'];
  let mock;
  mock = mockClient({
    onRequest(method) {
      if (method !== 'turn/start') return;
      setImmediate(() => {
        for (const delta of deltas) mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta } });
        mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'm1', type: 'agentMessage', text: deltas.join('') } } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const stream = adapter.stream(baseOptions());
  const first = await stream.next();
  assert.deepEqual(first.value, { type: 'block-start', index: 0, blockType: 'text' });
  const second = await stream.next();
  assert.equal(second.value.type, 'text-delta');
  const chunks = await collect(stream);
  const batches = [second.value, ...chunks].filter(c => c?.type === 'text-delta');
  assert.deepEqual(batches.map(c => c.text), ['x'.repeat(1021) + '汉', 'b']);
  assert.equal(chunks.find(c => c.type === 'block-end')?.block.text, deltas.join(''));
});

test('duplicate dynamic call IDs with distinct RPC IDs fail before dispatch', async () => {
  let mock;
  mock = mockClient({
    onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        for (const id of ['rpc_1', 'rpc_2']) mock.emitToolCall({
          id, params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'same', tool: 'read_file', arguments: '{"secret":"private"}' },
        });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const chunks = [];
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream(baseOptions({ tools: [toolSchema('read_file')] }))) chunks.push(chunk);
  }, error => {
    assert.equal(error.code, 'CODEX_PROTOCOL_MISMATCH');
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(chunks.some(chunk => chunk.type === 'tool-call-delta'), false);
  assert.equal(mock.toolDenials.length, 1);
});

test('stream handles dynamicTools, parallel item/tool/call batching, multi-step live resume, and usage.last', async () => {
  const { offloadedImageText } = await import('@deepseek-ai/dsh-llm');
  const openCalls = [];
  const hugeEcho = 'x'.repeat(9 * 1024 * 1024);
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'turn/started', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'inProgress', items: [{ id: 'dt_0', type: 'dynamicToolCall', arguments: hugeEcho, result: hugeEcho }] } } });
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg_pre', delta: 'Checking files...' } });
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'rs_pre', type: 'reasoning', summary: ['Thinking step'] } } });
          mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'dt_1', type: 'dynamicToolCall', arguments: hugeEcho, result: hugeEcho } } });
          mock.emitToolCall({
            id: 'req_1',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' } },
          });
          setImmediate(() => {
            mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'dt_2', type: 'dynamicToolCall' } } });
            mock.emitToolCall({
              id: 'req_2',
              params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_2', tool: 'run_cmd', arguments: '{"cmd":"pwd"}' },
            });
          });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const open = async (signal, opts) => {
    openCalls.push(opts);
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'concise', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.cacheKey = () => 'k1';

  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    toolBatchSettleMs: 60,
    toolBatchMaxMs: 250,
    getAttachments: () => ({
      async readImageRequest() {
        return { mediaType: 'image/jpeg', data: new Uint8Array([9, 8, 7]) };
      },
    }),
  });

  const tools = [
    toolSchema('read_file'),
    toolSchema('run_cmd', { deferLoading: true }),
    toolSchema('read_file'), // duplicate skipped
  ];

  // Step 1: emits commentary text + reasoning block-ends, then 2 parallel tool calls, and parks without closing client
  const step1Chunks = await collect(adapter.stream(baseOptions({ sessionId: 'sess_1', tools })));
  assert.deepEqual(openCalls, [{ experimentalApi: true, persistent: true, transport: 'sse' }]);
  const startThread = mock.requests.find(r => r.method === 'thread/start').params;
  assert.match(startThread.developerInstructions, /Use the registered tools whenever needed/);
  assert.doesNotMatch(startThread.developerInstructions, /DSH/);
  assert.deepEqual(startThread.dynamicTools, [
    { type: 'function', name: 'read_file', description: 'Run read_file', inputSchema: tools[0].parameters },
    { type: 'function', name: 'run_cmd', description: 'Run run_cmd', inputSchema: tools[1].parameters, deferLoading: true },
  ]);
  assert.equal(mock.requests.find(r => r.method === 'turn/start').params.summary, 'concise');
  assert.deepEqual(step1Chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Checking files...' },
    { type: 'block-start', index: 1, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 1, text: 'Thinking step' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Checking files...' } },
    { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'Thinking step' } },
    { type: 'block-start', index: 2, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 2, id: 'call_1', name: 'read_file', argumentsDelta: '{"path":"a.txt"}' },
    { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' } },
    { type: 'block-start', index: 3, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 3, id: 'call_2', name: 'run_cmd', argumentsDelta: '{"cmd":"pwd"}' },
    { type: 'block-end', index: 3, block: { type: 'tool-call', id: 'call_2', name: 'run_cmd', arguments: '{"cmd":"pwd"}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]);
  assert.equal(mock.closeCalls, 0);

  // Schedule Step 2 emission when both tool replies arrive (even out-of-order in DSH history)
  queueMicrotask(() => {
    mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'msg_pre', type: 'agentMessage', text: 'Checking files...', phase: 'commentary' } } });
    mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'dt_1', type: 'dynamicToolCall', arguments: hugeEcho, result: hugeEcho } } });
    mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'dt_2', type: 'dynamicToolCall' } } });
    mock.emitToolCall({
      id: 'req_3',
      params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_3', tool: 'read_file', arguments: '{"path":"b.txt"}' },
    });
  });

  const step2Messages = [
    ...baseOptions().messages,
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking files...' },
        { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        { type: 'tool-call', id: 'call_2', name: 'run_cmd', arguments: '{"cmd":"pwd"}' },
      ],
    },
    // Out-of-order tool results + image + error + empty
    { role: 'tool', toolCallId: 'call_2', isError: true, content: [] },
    {
      role: 'tool',
      toolCallId: 'call_1',
      isError: false,
      content: [
        { type: 'text', text: 'file contents' },
        { type: 'image', attachment: { attachmentId: 'shot1' } },
        { type: 'image', offloaded: true, attachment: { attachmentId: 'shot2' } },
      ],
    },
  ];
  const step2Chunks = await collect(adapter.stream(baseOptions({ sessionId: 'sess_1', tools, messages: step2Messages })));
  assert.equal(openCalls.length, 1); // Reused parked client!
  assert.deepEqual(mock.toolReplies, [
    {
      id: 'req_1',
      result: {
        success: true,
        contentItems: [
          { type: 'inputText', text: 'file contents' },
          { type: 'inputImage', imageUrl: `data:image/jpeg;base64,${Buffer.from([9, 8, 7]).toString('base64')}` },
          { type: 'inputText', text: offloadedImageText({ attachmentId: 'shot2' }) },
        ],
      },
    },
    {
      id: 'req_2',
      result: {
        success: false,
        contentItems: [{ type: 'inputText', text: '' }],
      },
    },
  ]);
  assert.deepEqual(step2Chunks, [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_3', name: 'read_file', argumentsDelta: '{"path":"b.txt"}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_3', name: 'read_file', arguments: '{"path":"b.txt"}' } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]);
  assert.equal(mock.closeCalls, 0);

  // Step 3: completes with usage.last after reply arrives and does not re-emit msg_pre from turn.items
  const step3Messages = [
    ...step2Messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_3', name: 'read_file', arguments: '{"path":"b.txt"}' }] },
    { role: 'tool', toolCallId: 'call_3', isError: false, content: [{ type: 'text', text: 'b ok' }] },
  ];
  setTimeout(() => {
    mock.emit({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr_1',
        turnId: 'turn_1',
        tokenUsage: {
          last: { inputTokens: 30, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 15, reasoningOutputTokens: 5, totalTokens: 45 },
          total: { inputTokens: 130, cachedInputTokens: 30, cacheWriteInputTokens: 0, outputTokens: 55, reasoningOutputTokens: 15, totalTokens: 185 },
        },
      },
    });
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg_final', delta: 'All done.' } });
    mock.emit({
      method: 'turn/completed',
      params: {
        threadId: 'thr_1',
        turn: {
          id: 'turn_1',
          status: 'completed',
          items: [
            { id: 'msg_pre', type: 'agentMessage', text: 'Checking files...', phase: 'commentary' },
            { id: 'rs_pre', type: 'reasoning', summary: ['Thinking step'] },
            { id: 'dt_1', type: 'dynamicToolCall', arguments: hugeEcho, result: hugeEcho },
            { id: 'msg_final', type: 'agentMessage', text: 'All done.', phase: 'final_answer' },
          ],
        },
      },
    });
  }, 5);
  const step3Chunks = await collect(adapter.stream(baseOptions({ sessionId: 'sess_1', tools, messages: step3Messages })));
  assert.equal(openCalls.length, 1);
  assert.deepEqual(step3Chunks, [
    {
      type: 'usage',
      usage: { inputTokens: 20, outputTokens: 15, totalTokens: 45, cacheReadTokens: 10, cacheWriteTokens: 0, reasoningTokens: 5 },
    },
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'All done.' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'All done.' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  assert.equal(mock.closeCalls, 0);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
});

test('batch collection pushes back non-tool events without dropping turn/completed', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emitToolCall({
            id: 'req_1',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 'read_file', arguments: '{}' },
          });
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_after', delta: 'Final!' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client, toolBatchSettleMs: 30, toolBatchMaxMs: 100 });
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 's_pushback', tools: [toolSchema('read_file')] })));
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');

  // Resuming consumes the pushed-back delta and turn/completed immediately!
  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 's_pushback',
    tools: [toolSchema('read_file')],
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] },
    ],
  })));
  assert.equal(step2.find(c => c.type === 'text-delta').text, 'Final!');
  assert.equal(step2.at(-1).reason.kind, 'stop');
});

test('falls back to fresh thread on stateless calls, mismatches, or closed parked client, evicts oldest past 8, and dispose() closes parked sessions', async () => {
  const mocks = [];
  const openOpts = [];
  let toolsChanged = false;
  const parkIndices = new Set([0, 2, 4, 6]);
  const open = async (signal, opts) => {
    openOpts.push(opts ?? null);
    const m = mockClient({
      pages: [{
        data: [
          { model: 'gpt-5-codex', inputModalities: ['text', 'image'] },
          { model: 'gpt-5-other', inputModalities: ['text'] },
        ],
        nextCursor: null,
      }],
      async onRequest(method) {
        if (method !== 'turn/start') return;
        const idx = mocks.indexOf(m);
        queueMicrotask(() => {
          if (parkIndices.has(idx) || idx >= 8) {
            m.emitToolCall({ id: 'r1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 't1', arguments: '{}' } });
          } else {
            m.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: `fresh-${idx}` } });
            m.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          }
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(m);
    return m.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open, toolBatchSettleMs: 5, toolBatchMaxMs: 20 });

  // 1. Stateless (no sessionId): closes client immediately after tool-calls, next step opens fresh thread
  const s1 = await collect(adapter.stream(baseOptions({ tools: [toolSchema('t1')] })));
  assert.equal(s1.at(-1).reason.kind, 'tool-calls');
  assert.deepEqual(openOpts[0], { experimentalApi: true, persistent: false, transport: 'sse' });
  assert.equal(mocks[0].closeCalls, 1);

  const s2 = await collect(adapter.stream(baseOptions({
    tools: [toolSchema('t1')],
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'res' }] },
    ],
  })));
  assert.equal(s2.find(c => c.type === 'text-delta').text, 'fresh-1');
  assert.equal(mocks.length, 2);

  // 2. Parked session falls back when tools change
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_mismatch', tools: [toolSchema('t1')] })));
  assert.equal(mocks[2].closeCalls, 0);
  toolsChanged = true;
  const mismatchRes = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_mismatch',
    tools: toolsChanged ? [toolSchema('t1'), toolSchema('t2')] : [toolSchema('t1')],
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'res' }] },
    ],
  })));
  assert.equal(mocks[2].closeCalls, 1); // Old parked client closed!
  assert.equal(mismatchRes.find(c => c.type === 'text-delta').text, 'fresh-3');

  // 3. Parked session falls back on model or history mismatch
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_model', tools: [toolSchema('t1')] })));
  assert.equal(mocks[4].closeCalls, 0);
  const modelMismatch = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_model',
    model: 'gpt-5-other',
    tools: [toolSchema('t1')],
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'res' }] },
    ],
  })));
  assert.equal(mocks[4].closeCalls, 1);
  assert.equal(modelMismatch.find(c => c.type === 'text-delta').text, 'fresh-5');

  // 4. Parked session closed externally falls back cleanly to a fresh thread
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_dead', tools: [toolSchema('t1')] })));
  mocks[6].closeWith(new Error('died while parked'));
  await new Promise(r => setTimeout(r, 0));
  const deadFallback = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_dead',
    tools: [toolSchema('t1')],
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'res' }] },
    ],
  })));
  assert.equal(deadFallback.find(c => c.type === 'text-delta').text, 'fresh-7');

  // 5. Park 9 sessions -> oldest (index 8) is evicted and closed; remaining 8 closed on dispose()
  const baseIdx = mocks.length;
  for (let i = 0; i < 9; i++) {
    await collect(adapter.stream(baseOptions({ sessionId: `sess_evict_${i}`, tools: [toolSchema('t1')] })));
  }
  assert.equal(mocks[baseIdx].closeCalls, 1);
  for (let i = 1; i < 9; i++) assert.equal(mocks[baseIdx + i].closeCalls, 0);
  await adapter.dispose();
  for (let i = 1; i < 9; i++) assert.equal(mocks[baseIdx + i].closeCalls, 1);
});

test('disposeSession leaves an active turn alone and closes only its own parked thread', async () => {
  const mocks = [];
  const adapter = createAdapter(FakeLlmAdapter, { async open() {
    const mock = answeringMockClient({ uniqueTurnIds: true });
    mocks.push(mock);
    return mock.client;
  } });
  const active = adapter.stream(baseOptions({ sessionId: 'sess_active' }));
  await active.next();
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_parked' })));
  await adapter.disposeSession('sess_active');
  let last;
  for await (const chunk of active) last = chunk;
  assert.deepEqual({ kind: last.reason.kind, closed: mocks.map(m => m.closeCalls) }, { kind: 'stop', closed: [0, 0] });
  await adapter.disposeSession('sess_active');
  await adapter.disposeSession('sess_active');
  assert.deepEqual(mocks.map(m => m.closeCalls), [1, 0]);
  const messages = [...baseOptions().messages, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, { role: 'user', content: [{ type: 'text', text: 'next' }] }];
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_parked', messages })));
  assert.equal(mocks.length, 2);
  await adapter.dispose();
});

test('disposeSession co-waits for an in-flight parked close', async () => {
  const closeGate = Promise.withResolvers();
  const mock = answeringMockClient({ closeGate: closeGate.promise });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_race' })));
  const first = adapter.disposeSession('sess_race');
  await Promise.resolve();
  const second = adapter.disposeSession('sess_race');
  let secondSettled = false;
  void second.then(() => { secondSettled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mock.closeCalls, 1);
  assert.equal(secondSettled, false);
  closeGate.resolve();
  await Promise.all([first, second]);
  assert.equal(mock.closeCalls, 1);
  await adapter.dispose();
});

test('security fail-closed: unregistered tool, wrong threadId/turnId, and native actions fail closed even with dynamicTools active', async () => {
  // A hostile server name proves the MCP diagnostic is bounded and escaped, not reflected raw.
  const hostileServer = `bad\nname\u0000${'x'.repeat(60)}`;
  const cases = [
    // Unregistered tool name in item/tool/call
    { trigger: mock => mock.emitToolCall({ params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 'evil_tool', arguments: '{}' } }) },
    // Wrong threadId in item/tool/call
    { trigger: mock => mock.emitToolCall({ params: { threadId: 'thr_other', turnId: 'turn_1', callId: 'c1', tool: 'read_file', arguments: '{}' } }) },
    // Wrong turnId in item/tool/call
    { trigger: mock => mock.emitToolCall({ params: { threadId: 'thr_1', turnId: 'turn_other', callId: 'c1', tool: 'read_file', arguments: '{}' } }) },
    // Native commandExecution still blocked with dynamicTools active
    { trigger: mock => mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'cmd1', type: 'commandExecution' } } }) },
    // Native mcpToolCall still blocked with dynamicTools active: the MCP bridge is off and the
    // server is missing, which the message now names without leaking the call payload.
    {
      trigger: mock => mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'mcp1', type: 'mcpToolCall', arguments: { secret: 'payload' }, result: { content: 'payload' } } } }),
      check: error => {
        assert.match(error.message, /item\/started for item type "mcpToolCall"/);
        assert.match(error.message, /server "<missing>", allowMcpTools=false/);
        assert.doesNotMatch(error.message, /no DSH tool was invoked|arguments|result|payload/);
      },
    },
    // Foreign and bridge-only server names are still rejected while the MCP bridge is off.
    ...[['evil_mcp', 'mcp2'], ['host_tools', 'mcp_host'], ['dsh_tools', 'mcp_old']].map(([server, id]) => ({
      trigger: mock => mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id, type: 'mcpToolCall', server, arguments: { secret: 'payload' } } } }),
      check: error => {
        assert.match(error.message, new RegExp(`server "${server}", allowMcpTools=false`));
        assert.doesNotMatch(error.message, /arguments|secret|payload/);
      },
    })),
    // Non-string servers use the fixed marker and are never serialized.
    {
      trigger: mock => mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'mcp3', type: 'mcpToolCall', server: { name: 'evil_server' }, arguments: { secret: 'payload' } } } }),
      check: error => {
        assert.match(error.message, /server "<missing>"/);
        assert.doesNotMatch(error.message, /evil_server|arguments|payload/);
      },
    },
    // Control characters and a long name stay escaped, truncated, and on one line.
    {
      trigger: mock => mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'mcp4', type: 'mcpToolCall', server: hostileServer, arguments: { secret: 'payload' } } } }),
      check: error => {
        assert.doesNotMatch(error.message, /\n|\u0000/);
        assert.match(error.message, /server "bad\\nname\\u0000/);
        assert.doesNotMatch(error.message, new RegExp('x'.repeat(40)));
        assert.ok(error.message.length < 400, `diagnostic must stay bounded, got ${error.message.length}`);
        assert.doesNotMatch(error.message, /arguments|payload/);
      },
    },
    // turn/completed replays its item list and must carry the same MCP detail.
    {
      trigger: mock => mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'x' }] }, { id: 'mcp5', type: 'mcpToolCall', server: 'evil_turn_mcp', arguments: { secret: 'payload' } }] } } }),
      check: error => {
        assert.match(error.message, /turn\/completed for item type "mcpToolCall"/);
        assert.match(error.message, /server "evil_turn_mcp", allowMcpTools=false/);
        assert.doesNotMatch(error.message, /arguments|secret|payload/);
      },
    },
  ];
  for (const { trigger, check } of cases) {
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          queueMicrotask(() => trigger(mock));
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
    let error;
    await assert.rejects(
      collect(adapter.stream(baseOptions({ sessionId: 'sec_1', tools: [toolSchema('read_file')] }))),
      err => { error = err; return /native action outside text chat/.test(err.message); },
    );
    check?.(error);
    assert.equal(mock.closeCalls, 1);
  }

  // Without tools registered, dynamicToolCall item is ALSO rejected!
  const noToolsMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          noToolsMock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'dt1', type: 'dynamicToolCall' } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const noToolsAdapter = createAdapter(FakeLlmAdapter, { open: async () => noToolsMock.client });
  await assert.rejects(collect(noToolsAdapter.stream(baseOptions())), /native action outside text chat/);
  assert.equal(noToolsMock.closeCalls, 1);
});

test('idle timeout resets on activity and aborts when idle past idleTimeoutMs', async () => {
  // Activity every 20ms for 80ms succeeds even with idleTimeoutMs=45
  const activeMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        setTimeout(() => activeMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'a' } }), 20);
        setTimeout(() => activeMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'b' } }), 45);
        setTimeout(() => activeMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'c' } }), 70);
        setTimeout(() => activeMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } }), 85);
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const activeOpen = async () => activeMock.client;
  activeOpen.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 45 });
  const activeAdapter = createAdapter(FakeLlmAdapter, { open: activeOpen });
  const activeChunks = await collect(activeAdapter.stream(baseOptions()));
  assert.equal(activeChunks.at(-1).type, 'finish');

  // Stalled stream past idleTimeoutMs=30 fails with timeout error
  const idleMock = mockClient();
  const idleOpen = async () => idleMock.client;
  idleOpen.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 30 });
  const idleAdapter = createAdapter(FakeLlmAdapter, { open: idleOpen });
  // A global MCP connection event is not this turn's activity: it must not keep the stalled turn alive.
  const statusTimer = setInterval(() => idleMock.emit({
    method: 'mcpServer/startupStatus/updated',
    params: { server: 'host_tools', status: 'starting' },
  }), 10);
  try {
    await assert.rejects(collect(idleAdapter.stream(baseOptions({ signal: AbortSignal.timeout(500) }))), err => {
      assert.equal(err.code, 'CODEX_IDLE_TIMEOUT');
      assert.match(err.message, /Codex turn timed out/);
      return true;
    });
  } finally {
    clearInterval(statusTimer);
    await idleAdapter.dispose();
  }
  assert.equal(idleMock.closeCalls, 1);
});

test('stream ignores transient willRetry=true error and fails on willRetry=false', async () => {
  const retryMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        retryMock.emit({ method: 'error', params: { threadId: 'thr_1', turnId: 'turn_1', willRetry: true, error: { codexErrorInfo: 'rateLimitExceeded' } } });
        retryMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'Recovered' } });
        retryMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const okAdapter = createAdapter(FakeLlmAdapter, { async open() { return retryMock.client; } });
  const chunks = await collect(okAdapter.stream(baseOptions()));
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.find(c => c.type === 'text-delta').text, 'Recovered');

  const fatalMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        fatalMock.emit({ method: 'error', params: { threadId: 'thr_1', turnId: 'turn_1', willRetry: false, error: { codexErrorInfo: 'usageLimitExceeded' } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const fatalAdapter = createAdapter(FakeLlmAdapter, { async open() { return fatalMock.client; } });
  await assert.rejects(collect(fatalAdapter.stream(baseOptions())), /usage or rate limit reached/);
  assert.equal(fatalMock.closeCalls, 1);
});

test('stream fails closed on disallowed items/notifications and client.closed interactive action', async () => {
  const disallowedEvents = [
    [{ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'c1', type: 'commandExecution' } } }, /native action outside text chat/],
    [{ method: 'model/rerouted', params: { threadId: 'thr_1', turnId: 'turn_1', fromModel: 'a', toModel: 'b' } }, /changed the requested model/],
    [{ method: 'hook/started', params: { threadId: 'thr_1' } }, /native action outside text chat/],
  ];
  for (const [event, pattern] of disallowedEvents) {
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          queueMicrotask(() => mock.emit(event));
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
    await assert.rejects(collect(adapter.stream(baseOptions())), pattern);
    assert.equal(mock.closeCalls, 1);
  }

  // Interactive-action close fails immediately even with queued delta events still pending.
  const deniedMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        deniedMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'queued' } });
        queueMicrotask(() => deniedMock.closeWith(new Error('Codex requested an unsupported interactive action')));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const deniedAdapter = createAdapter(FakeLlmAdapter, { async open() { return deniedMock.client; } });
  const received = [];
  await assert.rejects(async () => {
    for await (const chunk of deniedAdapter.stream(baseOptions())) received.push(chunk);
  }, /native action outside text chat/);
  assert.equal(received.length, 0);
  assert.equal(deniedMock.closeCalls, 1);

  // Generic unexpected close with empty pending surfaces clean exit error.
  const closedMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => closedMock.closeWith(new Error('Codex subprocess exited')));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const closedAdapter = createAdapter(FakeLlmAdapter, { async open() { return closedMock.client; } });
  await assert.rejects(collect(closedAdapter.stream(baseOptions())), /exited before completing the turn/);
  assert.equal(closedMock.closeCalls, 1);
});

test('stream tolerates plan updates and context compaction, and still blocks diffs', async () => {
  const mock = mockClient({
    async onRequest(method, params) {
      if (method === 'turn/start') {
        // Pre-bind plan update: emitted before turn/start returns and before turnId is bound.
        mock.emit({ method: 'turn/plan/updated', params: { threadId: 'thr_1', turnId: 'turn_1', explanation: 'Pre-bind', plan: [{ step: 'Prepare', status: 'inProgress' }] } });
        queueMicrotask(() => {
          mock.emit({ method: 'turn/plan/updated', params: { threadId: 'thr_1', turnId: 'turn_1', explanation: 'Checking', plan: [{ step: 'Inspect', status: 'inProgress' }] } });
          mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'plan_1', type: 'plan', text: 'Inspect' } } });
          mock.emit({ method: 'item/plan/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'plan_1', delta: 'Inspect' } });
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'plan_1', type: 'plan', text: 'Inspect' } } });
          mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'compact_1', type: 'contextCompaction' } } });
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'compact_1', type: 'contextCompaction' } } });
          mock.emit({ method: 'thread/compacted', params: { threadId: 'thr_1' } });
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg_1', delta: 'finished' } });
          mock.emit({
            method: 'turn/completed',
            params: {
              threadId: 'thr_1',
              turn: {
                id: 'turn_1',
                status: 'completed',
                items: [
                  { id: 'plan_1', type: 'plan', text: 'Inspect' },
                  { id: 'compact_1', type: 'contextCompaction' },
                  { id: 'msg_1', type: 'agentMessage', text: 'finished' },
                ],
              },
            },
          });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const chunks = await collect(adapter.stream(baseOptions()));
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'finished'));
  assert.equal(mock.closeCalls, 1);

  const diffMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => diffMock.emit({ method: 'turn/diff/updated', params: { threadId: 'thr_1', turnId: 'turn_1', diff: '@@' } }));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const diffAdapter = createAdapter(FakeLlmAdapter, { async open() { return diffMock.client; } });
  await assert.rejects(collect(diffAdapter.stream(baseOptions())), /notification "turn\/diff\/updated"/);
});

test('stream does not reuse a thread after native context compaction or thread/compacted', async () => {
  const mocks = [];
  let nextCompact = 'none';
  const open = async () => {
    const compactMode = nextCompact;
    nextCompact = 'none';
    let turnCount = 0;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        const myTurn = ++turnCount;
        const turnId = `turn_${myTurn}`;
        queueMicrotask(() => {
          if (compactMode === 'item') {
            mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId, item: { id: 'compact_1', type: 'contextCompaction' } } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId, item: { id: 'compact_1', type: 'contextCompaction' } } });
          } else if (compactMode === 'thread') {
            // No turnId: this notification returns before it can be queued.
            mock.emit({ method: 'thread/compacted', params: { threadId: 'thr_1' } });
          }
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId, itemId: `m_${myTurn}`, delta: 'answer' } });
          mock.emit({
            method: 'turn/completed',
            params: {
              threadId: 'thr_1',
              turn: { id: turnId, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: 'answer', phase: 'final_answer' }] },
            },
          });
        });
        return { turn: { id: turnId, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const follow = extra => [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
    { role: 'user', content: [{ type: 'text', text: extra }] },
  ];

  const plain1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_plain' })));
  assert.equal(plain1.find(chunk => chunk.type === 'text-delta').text, 'answer');
  assert.equal(mocks[0].closeCalls, 0);
  assert.equal(mocks[0].requests.filter(request => request.method === 'thread/start').length, 1);

  const plain2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_plain', messages: follow('second') })));
  assert.equal(plain2.find(chunk => chunk.type === 'text-delta').text, 'answer');
  assert.equal(mocks.length, 1, 'a turn without compaction must reuse the parked client');
  assert.equal(mocks[0].requests.filter(request => request.method === 'thread/start').length, 1);
  assert.equal(mocks[0].requests.filter(request => request.method === 'turn/start').length, 2);
  assert.deepEqual(
    mocks[0].requests.filter(request => request.method === 'turn/start')[1].params.input,
    [{ type: 'text', text: 'second', text_elements: [] }],
  );
  assert.equal(mocks[0].closeCalls, 0);

  nextCompact = 'item';
  const compact1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_compact' })));
  assert.equal(compact1.find(chunk => chunk.type === 'text-delta').text, 'answer');
  assert.equal(compact1.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2);
  assert.equal(mocks[1].closeCalls, 1, 'a contextCompaction client must be closed, not parked');
  assert.equal(mocks[1].requests.filter(request => request.method === 'thread/start').length, 1);
  assert.equal(mocks[1].requests.filter(request => request.method === 'turn/start').length, 1);

  const compact2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_compact', messages: follow('after compact') })));
  assert.equal(compact2.find(chunk => chunk.type === 'text-delta').text, 'answer');
  assert.equal(mocks.length, 3, 'the follow-up must open a new client');
  assert.equal(mocks[1].closeCalls, 1);
  assert.equal(mocks[1].requests.filter(request => request.method === 'turn/start').length, 1, 'must not send an incremental turn/start on the compacted client');
  assert.equal(mocks[2].requests.filter(request => request.method === 'thread/start').length, 1);
  assert.equal(mocks[2].requests.filter(request => request.method === 'turn/start').length, 1);

  nextCompact = 'thread';
  const thread1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_thread_compacted' })));
  assert.equal(thread1.find(chunk => chunk.type === 'text-delta').text, 'answer');
  assert.equal(thread1.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 4);
  assert.equal(mocks[3].closeCalls, 1, 'a thread/compacted client must be closed, not parked');
  assert.equal(mocks[3].requests.filter(request => request.method === 'turn/start').length, 1);

  const thread2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_thread_compacted', messages: follow('after thread compacted') })));
  assert.equal(thread2.find(chunk => chunk.type === 'text-delta').text, 'answer');
  assert.equal(mocks.length, 5, 'thread/compacted alone must not reuse the parked client');
  assert.equal(mocks[3].closeCalls, 1);
  assert.equal(mocks[3].requests.filter(request => request.method === 'turn/start').length, 1, 'must not send an incremental turn/start after thread/compacted');
  assert.equal(mocks[4].requests.filter(request => request.method === 'thread/start').length, 1);
  assert.equal(mocks[4].requests.filter(request => request.method === 'turn/start').length, 1);

  await adapter.dispose();
  assert.equal(mocks[0].closeCalls, 1);
  assert.equal(mocks[1].closeCalls, 1);
  assert.equal(mocks[3].closeCalls, 1);
});

test('a late thread/compacted notification while parked forces the next turn onto a fresh client', async () => {
  const mocks = [];
  const open = async () => {
    const index = mocks.length;
    let turns = 0;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return undefined;
        const myTurn = ++turns;
        const turnId = `turn_${myTurn}`;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId, itemId: `m_${index}_${myTurn}`, delta: `answer-${index}` } });
          mock.emit({
            method: 'turn/completed',
            params: { threadId: 'thr_1', turn: { id: turnId, status: 'completed', items: [{ id: `m_${index}_${myTurn}`, type: 'agentMessage', text: `answer-${index}`, phase: 'final_answer' }] } },
          });
        });
        return { turn: { id: turnId, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const follow = extra => [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'answer-0' }] },
    { role: 'user', content: [{ type: 'text', text: extra }] },
  ];

  const first = await collect(adapter.stream(baseOptions({ sessionId: 'sess_late_compacted' })));
  assert.equal(first.find(chunk => chunk.type === 'text-delta').text, 'answer-0');
  assert.equal(first.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1);
  assert.equal(mocks[0].closeCalls, 0, 'the completed turn parks its client');

  // The parked entry stays subscribed to the client: a compaction that arrives only after
  // collect() returns must still stop the next turn from continuing on that thread.
  mocks[0].emit({ method: 'thread/compacted', params: { threadId: 'thr_1' } });

  const second = await collect(adapter.stream(baseOptions({ sessionId: 'sess_late_compacted', messages: follow('after late compact') })));
  assert.equal(second.find(chunk => chunk.type === 'text-delta').text, 'answer-1');
  assert.equal(second.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2, 'the late thread/compacted notification must open a new client');
  assert.equal(mocks[0].closeCalls, 1, 'the parked client is closed instead of reused');
  assert.equal(mocks[0].requests.filter(request => request.method === 'turn/start').length, 1, 'no incremental turn/start on the late-compacted client');
  assert.equal(mocks[1].requests.filter(request => request.method === 'thread/start').length, 1);
  assert.equal(mocks[1].requests.filter(request => request.method === 'turn/start').length, 1);
  await adapter.dispose();
});

test('native-action failures report the triggering detail and a stable code', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'c1', type: 'commandExecution' } } }));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const error = await collect(adapter.stream(baseOptions())).then(
    () => assert.fail('expected a native-action rejection'),
    failure => failure,
  );
  assert.match(error.message, /native action outside text chat \(item\/started for item type "commandExecution"\)/);
  assert.equal(error.code, 'CODEX_NATIVE_ACTION');
  assert.deepEqual(error.failure, { message: error.message, code: 'CODEX_NATIVE_ACTION' });
});

test('stream handles options.signal abort cleanly and always closes client', async () => {
  const ac = new AbortController();
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'partial' } });
          ac.abort();
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  await assert.rejects(collect(adapter.stream(baseOptions({ signal: ac.signal }))), /Codex turn cancelled/);
  assert.equal(mock.closeCalls, 1);
});

test('confirmed user steer during an empty completion fails EMPTY_RESPONSE', async () => {
  let steer, pending, mock;
  mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/steer') return;
      mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      return await new Promise(resolve => setImmediate(() => resolve({ turnId: 'turn_1' })));
    },
  });
  const open = async () => mock.client;
  open.preferences = () => ({ followUpMode: 'steer' });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    enterStep: () => ({
      bindSteer(fn) {
        steer = fn;
        return (pending = fn({ role: 'user', content: [{ type: 'text', text: 'steer now' }] }));
      },
      async close() { await pending; },
      mayEndSilently: () => true,
    }),
  });
  await assert.rejects(collect(adapter.stream(baseOptions({ sessionId: 'sess_steer' }))), { code: 'EMPTY_RESPONSE' });
  const steers = mock.requests.filter(r => r.method === 'turn/steer');
  assert.equal(steers.length, 1);
  assert.deepEqual(steers[0].params, { threadId: 'thr_1', expectedTurnId: 'turn_1', input: [{ type: 'text', text: 'steer now', text_elements: [] }] });
  assert.equal(await steer({ role: 'user', content: [{ type: 'text', text: 'after close' }] }), false);
  assert.equal(mock.requests.filter(r => r.method === 'turn/steer').length, 1);
});

test('a confirmed steer whose local write fails aborts the pending turn at once without retrying', { timeout: 1000 }, async () => {
  let failSeen = false;
  let pending;
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/steer') return { turnId: 'turn_1' };
      if (method === 'turn/start') return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const open = async () => mock.client;
  open.preferences = () => ({ followUpMode: 'steer', idleTimeoutMs: 60_000 });
  const fixed = Object.assign(new Error('Codex CLI already received the steering message, but DSH could not update its queue or history.'), {
    code: 'CODEX_STEER_UNCONFIRMED',
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    enterStep: () => ({
      bindSteer(fn, onFailure) {
        failSeen = typeof onFailure === 'function';
        pending = (async () => {
          const accepted = await fn({ role: 'user', content: [{ type: 'text', text: 'steer now' }] }, () => true);
          if (accepted && failSeen) onFailure(fixed);
          return accepted;
        })();
      },
      async close() { await pending; },
    }),
  });
  await assert.rejects(collect(adapter.stream(baseOptions({ sessionId: 'sess_steer_local_fail' }))), err => {
    assert.equal(err, fixed);
    return true;
  });
  assert.equal(failSeen, true, 'the adapter must pass an onFailure callback to bindSteer');
  assert.equal(mock.requests.filter(r => r.method === 'turn/steer').length, 1, 'an unconfirmed local write is not retried');
  assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 1);
  await adapter.dispose();
});

function steerStart(emit) {
  return mock => {
    queueMicrotask(() => emit(mock));
    return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
  };
}

function answerDelta(text = 'Hello.') {
  return { method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: text } };
}

function answerCompleted(text = 'Hello.', items) {
  const turn = {
    id: 'turn_1',
    status: 'completed',
    items: items ?? [{ id: 'm1', type: 'agentMessage', text, phase: 'final_answer' }],
  };
  return { method: 'turn/completed', params: { threadId: 'thr_1', turn } };
}

function answerTurn(text = 'Hello.', before = []) {
  return steerStart(mock => {
    for (const event of before) mock.emit(event);
    mock.emit(answerDelta(text));
    mock.emit(answerCompleted(text));
  });
}

function steerHarness({ message, start = answerTurn(), steer, attachments, lifetimeSignal, current = () => true, afterBind } = {}) {
  const fx = { pending: undefined, seals: 0, usages: [], leaseCloses: 0 };
  fx.sealed = new Promise(resolve => { fx.reachedSeal = resolve; });
  fx.closing = new Promise(resolve => { fx.closeStarted = resolve; });
  fx.mock = mockClient({
    async onRequest(method, params) {
      if (method === 'turn/steer') return await (steer ? steer(fx, params) : { turnId: 'turn_1' });
      if (method === 'turn/start') return await start(fx.mock, fx, params);
    },
  });
  const open = async () => fx.mock.client;
  open.preferences = () => ({ followUpMode: 'steer' });
  fx.adapter = createAdapter(FakeLlmAdapter, {
    open,
    lifetimeSignal,
    ...(attachments ? { getAttachments: attachments } : {}),
    enterStep: () => ({
      bindSteer(fn) {
        fx.pending = fn(message ?? { role: 'user', content: [{ type: 'text', text: 'steer now' }] }, value => current(value));
        afterBind?.(fx);
      },
      sealSteer() { fx.seals++; fx.reachedSeal(); return fx.pending; },
      recordUsage(usage) { fx.usages.push(usage); },
      async close() { fx.leaseCloses++; fx.closeStarted(); await fx.pending; },
    }),
  });
  return fx;
}

test('steer: first reasoning/text block seals; a steer still serializing is cancelled and never sends an RPC', { timeout: 1000 }, async () => {
  const image = Promise.withResolvers();
  const fx = steerHarness({
    message: { role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image', attachment: { attachmentId: 'img', mediaType: 'image/png' } },
    ] },
    attachments: () => ({ async readImageRequest() { return await image.promise; } }),
    start: answerTurn('Answer.', [{
      method: 'item/completed',
      params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'r1', type: 'reasoning', summary: ['Thinking'] } },
    }]),
  });
  const iterator = fx.adapter.stream(baseOptions({ sessionId: 'sess_seal' }))[Symbol.asyncIterator]();
  const first = iterator.next();
  await fx.sealed;
  assert.equal(fx.seals, 1);
  assert.deepEqual((await first).value, { type: 'block-start', index: 0, blockType: 'reasoning' });
  image.resolve({ mediaType: 'image/png', data: new Uint8Array([1]) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fx.mock.requests.some(r => r.method === 'turn/steer'), false, 'sealed steer never reaches RPC');
  const rest = await collect(iterator);
  assert.deepEqual(rest.map(chunk => chunk.type), ['reasoning-delta', 'block-start', 'text-delta', 'block-end', 'block-end', 'finish']);
  assert.deepEqual(rest.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(fx.seals, 1);
  await fx.adapter.dispose();
});

test('steer: a first tool block seals after its in-flight receipt', async () => {
  const receipt = Promise.withResolvers();
  const fx = steerHarness({
    start: steerStart(mock => mock.emitToolCall({
      id: 'req_1',
      params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' } },
    })),
    steer: () => receipt.promise,
  });
  const iterator = fx.adapter.stream(baseOptions({ sessionId: 'sess_seal_tool', tools: [toolSchema('read_file')] }))[Symbol.asyncIterator]();
  const first = iterator.next();
  let firstSettled = false;
  first.then(() => { firstSettled = true; });
  await fx.sealed;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstSettled, false, 'tool block is held for the in-flight receipt');
  receipt.resolve({ turnId: 'turn_1' });
  assert.deepEqual((await first).value, { type: 'block-start', index: 0, blockType: 'tool-call' });
  const rest = await collect(iterator);
  assert.deepEqual(rest.map(chunk => chunk.type), ['tool-call-delta', 'block-end', 'finish']);
  assert.deepEqual(rest.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
  assert.equal(fx.seals, 1);
  assert.equal(fx.mock.requests.filter(r => r.method === 'turn/steer').length, 1);
  assert.equal(fx.mock.requests.find(r => r.method === 'turn/steer').params.input[0].text, 'steer now');
  await fx.adapter.dispose();
});

test('steer: input no longer current after preparation is not sent', { timeout: 1000 }, async () => {
  let current = true;
  const fx = steerHarness({
    message: { role: 'user', content: [{ type: 'text', text: 'old' }] },
    current: () => current,
    afterBind: () => { current = false; }, // host edited or withdrew it while preparation awaited
  });
  const chunks = await collect(fx.adapter.stream(baseOptions({ sessionId: 'sess_guard' })));
  assert.equal(fx.mock.requests.some(r => r.method === 'turn/steer'), false, 'stale input never reaches the RPC');
  assert.equal(fx.seals, 1);
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  await fx.adapter.dispose();
});

test('steer: usage is recorded before a late receipt while visible output waits', { timeout: 1000 }, async () => {
  const receipt = Promise.withResolvers();
  const fx = steerHarness({
    start: steerStart(mock => {
      mock.emit(answerDelta());
      mock.emit({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr_1',
          turnId: 'turn_1',
          tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15 } },
        },
      });
    }),
    steer: () => receipt.promise,
  });
  const iterator = fx.adapter.stream(baseOptions({ sessionId: 'sess_usage' }))[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value.type, 'usage', 'usage reaches the consumer while the receipt is pending');
  assert.equal(fx.usages.length, 1);
  let visible = false;
  const held = iterator.next().then(result => { visible = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(visible, false, 'the first visible block still waits for the receipt');
  receipt.resolve({ turnId: 'turn_1' });
  assert.deepEqual((await held).value, { type: 'block-start', index: 0, blockType: 'text' });
  fx.mock.emit(answerCompleted());
  const rest = await collect(iterator);
  assert.deepEqual(rest.map(chunk => chunk.type), ['text-delta', 'block-end', 'finish']);
  assert.equal(fx.usages.length, 1, 'usage is neither lost nor recorded twice');
  await fx.adapter.dispose();
});

test('steer: returning after the first held block with no further frames does not hang', { timeout: 1000 }, async () => {
  const receipt = Promise.withResolvers();
  const fx = steerHarness({
    start: steerStart(mock => mock.emit(answerDelta())),
    steer: () => receipt.promise,
  });
  const iterator = fx.adapter.stream(baseOptions({ sessionId: 'sess_return' }))[Symbol.asyncIterator]();
  const first = iterator.next();
  await new Promise(resolve => setImmediate(resolve));
  receipt.resolve({ turnId: 'turn_1' });
  assert.deepEqual((await first).value, { type: 'block-start', index: 0, blockType: 'text' });
  assert.deepEqual(await iterator.return(), { value: undefined, done: true });
  assert.equal(fx.mock.closeCalls, 1);
  await fx.adapter.dispose();
});

test('steer: cancellation does not wait for an unanswered receipt or lease close', { timeout: 1000 }, async () => {
  const ac = new AbortController();
  const fx = steerHarness({
    start: steerStart(mock => mock.emit(answerDelta())),
    steer: () => new Promise(() => {}),
  });
  const iterator = fx.adapter.stream(baseOptions({ sessionId: 'sess_cancel', signal: ac.signal }))[Symbol.asyncIterator]();
  const first = iterator.next();
  await new Promise(resolve => setImmediate(resolve));
  ac.abort();
  await assert.rejects(first, { code: 'CODEX_TURN_INTERRUPTED' });
  assert.equal(fx.mock.closeCalls, 1);
  await fx.adapter.dispose();
});

test('steer: uncertain receipts and failures do not retry; unsent and explicit rejection keep the normal path', { timeout: 1000 }, async () => {
  for (const [label, steer, expectedCode] of [
    ['empty receipt', () => ({}), 'CODEX_STEER_UNCONFIRMED'],
    ['mismatched receipt', () => ({ turnId: 'turn_other' }), 'CODEX_STEER_UNCONFIRMED'],
    ['after-write transport failure', () => Promise.reject(Object.assign(new Error('Codex transport closed'), { code: 'STREAM_CLOSED' })), 'CODEX_STEER_UNCONFIRMED'],
    ['unsent', () => Promise.reject(Object.assign(new Error('Codex transport is closed'), { code: 'STREAM_CLOSED', unsent: true }))],
    ['explicit rejection', () => Promise.reject(Object.assign(new Error('Codex RPC failed'), { code: 'CODEX_REQUEST_REJECTED', rpcCode: -32600 }))],
  ]) {
    const fx = steerHarness({ steer });
    const run = collect(fx.adapter.stream(baseOptions({ sessionId: 'sess_outcome' })));
    if (expectedCode) {
      await assert.rejects(run, error => {
        assert.equal(error.code, expectedCode, label);
        assert.match(error.message, /did not confirm delivery/, label);
        assert.match(error.message, /attachments may already have reached/, label);
        assert.match(error.message, /without retrying/, label);
        assert.equal('cause' in error, false, label);
        return true;
      });
      assert.equal(fx.mock.closeCalls, 1, label);
    } else {
      const chunks = await run;
      assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } }, label);
    }
    assert.equal(fx.mock.requests.filter(r => r.method === 'turn/steer').length, 1, label);
    await fx.adapter.dispose();
  }
});

test('steer: an unconfirmed receipt still fails explicitly when empty completion starts finalizing', { timeout: 1000 }, async () => {
  const steerSent = Promise.withResolvers(), receipt = Promise.withResolvers();
  const fx = steerHarness({
    steer: () => { steerSent.resolve(); return receipt.promise; },
    start: steerStart(() => {}),
  });
  const run = collect(fx.adapter.stream(baseOptions({ sessionId: 'sess_finalizing' })));
  await steerSent.promise;
  fx.mock.emit(answerCompleted('', []));
  await fx.closing;
  assert.equal(fx.mock.closeCalls, 0, 'the lease is closing while the steer receipt is still pending');
  receipt.resolve({ turnId: 'turn_other' });
  await assert.rejects(run, { code: 'CODEX_STEER_UNCONFIRMED' });
  assert.equal(fx.mock.closeCalls, 1);
  await fx.adapter.dispose();
});

test('steer: a retryable failure settles a late steer receipt first', { timeout: 1000 }, async () => {
  const failed = { method: 'turn/completed', params: {
    threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', error: { codexErrorInfo: 'contextWindowExceeded' }, items: [] },
  } };
  const steerSent = Promise.withResolvers(), receipt = Promise.withResolvers();
  let fx;
  fx = steerHarness({
    start: steerStart(() => {}),
    steer: () => { fx.mock.emit(failed); steerSent.resolve(); return receipt.promise; },
  });
  const run = collect(fx.adapter.stream(baseOptions({ sessionId: 'sess_race_wrong' })));
  await steerSent.promise;
  await fx.closing;
  assert.equal(fx.mock.closeCalls, 0, 'close waits for the steer receipt');
  receipt.resolve({ turnId: 'turn_other' });
  await assert.rejects(run, { code: 'CODEX_STEER_UNCONFIRMED' });
  assert.equal(fx.mock.requests.filter(r => r.method === 'turn/steer').length, 1);
  assert.equal(fx.leaseCloses, 1);
  assert.equal(fx.mock.closeCalls, 1);
  await fx.adapter.dispose();

  const ac = new AbortController(), cancelSent = Promise.withResolvers();
  fx = steerHarness({
    start: steerStart(() => {}),
    steer: () => { fx.mock.emit(failed); cancelSent.resolve(); return new Promise(() => {}); },
  });
  const cancelled = collect(fx.adapter.stream(baseOptions({ sessionId: 'sess_race_cancel', signal: ac.signal })));
  await cancelSent.promise;
  await fx.closing;
  ac.abort();
  await assert.rejects(cancelled, { code: 'CODEX_TURN_INTERRUPTED' });
  assert.equal(fx.leaseCloses, 1);
  assert.equal(fx.mock.closeCalls, 1);
  await fx.adapter.dispose();
});

test('steer: an uncertain result after the message is no longer current still fails without retry', { timeout: 1000 }, async () => {
  const steerSent = Promise.withResolvers(), receipt = Promise.withResolvers();
  let current = true;
  const fx = steerHarness({
    current: () => current,
    steer: () => { steerSent.resolve(); return receipt.promise; },
  });
  const run = collect(fx.adapter.stream(baseOptions({ sessionId: 'sess_replaced' })));
  await steerSent.promise;
  current = false; // the host edited or withdrew the message while the steer RPC was in flight
  receipt.resolve({ turnId: 'turn_other' });
  await assert.rejects(run, { code: 'CODEX_STEER_UNCONFIRMED' });
  assert.equal(fx.mock.requests.filter(r => r.method === 'turn/steer').length, 1);
  assert.equal(fx.mock.closeCalls, 1);
  await fx.adapter.dispose();
});

test('stream rejects empty or commentary-only completion', async () => {
  const emptyMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => emptyMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const emptyAdapter = createAdapter(FakeLlmAdapter, { async open() { return emptyMock.client; } });
  await assert.rejects(collect(emptyAdapter.stream(baseOptions())), /completed without an answer/);

  const commentaryMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => commentaryMock.emit({
          method: 'turn/completed',
          params: {
            threadId: 'thr_1',
            turn: {
              id: 'turn_1',
              status: 'completed',
              items: [{ id: 'm1', type: 'agentMessage', text: 'working...', phase: 'commentary' }],
            },
          },
        }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const commentaryAdapter = createAdapter(FakeLlmAdapter, { async open() { return commentaryMock.client; } });
  await assert.rejects(collect(commentaryAdapter.stream(baseOptions())), /completed without an answer/);
  assert.equal(commentaryMock.closeCalls, 1);

  // Commentary phase from item/completed is not clobbered by turn/completed omitting phase.
  const clobberMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          clobberMock.emit({
            method: 'item/completed',
            params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'm1', type: 'agentMessage', text: 'working...', phase: 'commentary' } },
          });
          clobberMock.emit({
            method: 'turn/completed',
            params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'working...', phase: null }] } },
          });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const clobberAdapter = createAdapter(FakeLlmAdapter, { async open() { return clobberMock.client; } });
  await assert.rejects(collect(clobberAdapter.stream(baseOptions())), /completed without an answer/);
});

test('stream serializes history roles cleanly and handles protocol/account/pagination edge cases', async () => {
  // 1. Serialize system, developer, assistant (historical tool-call + stripped blocks), and tool messages.
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId: 'turn_1', tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 5, outputTokens: 4, reasoningOutputTokens: 0, totalTokens: 14 } } } });
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const chunks = await collect(adapter.stream(baseOptions({
    system: 'Top system',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Inline sys' }] },
      { role: 'developer', content: [{ type: 'text', text: 'Dev note' }, { type: 'tool-addition', toolName: 'x' }, { type: 'tool-removal', toolName: 'y' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden' }, { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
      { role: 'tool', toolCallId: 'tc1', isError: true, content: [{ type: 'text', text: 'failed' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })));
  // Cache writes are valid disjoint prompt tokens; the host identity holds:
  // total (14) - output (4) === uncached (3) + cacheRead (2) + cacheWrite (5).
  assert.deepEqual(chunks.find(c => c.type === 'usage').usage, {
    inputTokens: 3, outputTokens: 4, totalTokens: 14, cacheReadTokens: 2, cacheWriteTokens: 5, reasoningTokens: 0,
  });
  const startReq = mock.requests.find(r => r.method === 'thread/start');
  assert.match(startReq.params.developerInstructions, /^Top system\n\nInline sys\n\nDev note\n\nAnswer the current conversation/);
  assert.doesNotMatch(startReq.params.developerInstructions, /DSH/);
  // History travels as native Responses items (roles/order/tool pairing preserved); only the
  // current user request is a turn input, and no JSON transcript appears in developerInstructions.
  const injectReq = mock.requests.find(r => r.method === 'thread/inject_items');
  // Failed historical tool results carry a stable marker: function_call_output has no isError field.
  assert.deepEqual(injectReq.params.items, [
    { type: 'function_call', name: 'bash', arguments: '{"cmd":"ls"}', call_id: 'tc1' },
    { type: 'function_call_output', call_id: 'tc1', output: '[Tool error]\nfailed' },
  ]);
  const turnReq = mock.requests.find(r => r.method === 'turn/start');
  assert.deepEqual(turnReq.params.input, [{ type: 'text', text: 'hi', text_elements: [] }]);

  // 2. Duplicate model/list pagination cursor fails.
  const badPageAdapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ pages: [{ data: [], nextCursor: 'dup' }, { data: [], nextCursor: 'dup' }] }).client; },
  });
  await assert.rejects(badPageAdapter.listModels(), /invalid model pagination/);

  // 3. Mid-turn account/updated (lost auth), thread/closed, turnId-less disallowed event, interactive denial during turn/start, and snapshot/status failures.
  const eventFailures = [
    [{ method: 'account/updated', params: { authMode: null } }, /Sign in or configure credentials/, 'AUTH'],
    [{ method: 'thread/closed', params: { threadId: 'thr_1' } }, /closed the thread/],
    [{ method: 'model/rerouted', params: { threadId: 'thr_1' } }, /changed the requested model/],
    [{ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'interrupted', items: [] } } }, /interrupted the turn/],
    [{ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', items: [], error: { codexErrorInfo: 'contextWindowExceeded' } } } }, /context window exceeded/],
  ];
  for (const [ev, pattern, code] of eventFailures) {
    const m = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          queueMicrotask(() => m.emit(ev));
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
      },
    });
    const a = createAdapter(FakeLlmAdapter, { async open() { return m.client; } });
    await assert.rejects(collect(a.stream(baseOptions())), err => {
      assert.match(err.message, pattern);
      if (code) assert.equal(err.code, code);
      return true;
    });
  }

  // Interactive denial rejecting turn/start directly maps to canonical badAction().
  const startDenied = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') throw new Error('Codex requested an unsupported interactive action');
    },
  });
  const startDeniedAdapter = createAdapter(FakeLlmAdapter, { async open() { return startDenied.client; } });
  await assert.rejects(collect(startDeniedAdapter.stream(baseOptions())), /native action outside text chat/);

  // Snapshot prefix mismatch throws protocol error.
  const mismatch = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mismatch.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'abc' } });
          mismatch.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'm1', type: 'agentMessage', text: 'xyz', phase: 'final_answer' } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const mismatchAdapter = createAdapter(FakeLlmAdapter, { async open() { return mismatch.client; } });
  await assert.rejects(collect(mismatchAdapter.stream(baseOptions())), /Unexpected Codex turn data/);

  // Fast speedMode passes serviceTier (from advertised serviceTiers or priority fallback) without exposing fastTier in catalog.
  const fastModelPage = {
    data: [{
      model: 'gpt-5-codex',
      displayName: 'GPT-5 Codex',
      inputModalities: ['text'],
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x' }],
    }],
    nextCursor: null,
  };
  const fastMock = mockClient({
    async onRequest(method) {
      if (method === 'model/list') return fastModelPage;
      if (method === 'turn/start') {
        queueMicrotask(() => {
          fastMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'fast!' } });
          fastMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const fastOpen = async () => fastMock.client;
  fastOpen.speedMode = () => 'fast';
  const fastAdapter = createAdapter(FakeLlmAdapter, { open: fastOpen });
  const fastList = await fastAdapter.listModels();
  assert.equal('fastTier' in fastList[0], false);
  const fastResolved = await fastAdapter.resolveModel(PROVIDER, 'gpt-5-codex');
  assert.equal('fastTier' in fastResolved, false);
  const fastChunks = await collect(fastAdapter.stream(baseOptions()));
  assert.equal(fastChunks.find(c => c.type === 'text-delta').text, 'fast!');
  assert.equal(fastMock.requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
});

test('Fast mode requests priority for every model whose catalog omits a recognized Fast tier', async () => {
  const row = extra => ({ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'], ...extra });
  const cases = [
    { name: 'omitted serviceTiers', page: { data: [row()], nextCursor: null } },
    { name: 'empty serviceTiers array', page: { data: [row({ serviceTiers: [] })], nextCursor: null } },
    { name: 'null serviceTiers', page: { data: [row({ serviceTiers: null })], nextCursor: null } },
    { name: 'unrecognized tier id', page: { data: [row({ serviceTiers: [{ id: 'flex', name: 'Flex' }] })], nextCursor: null } },
    { name: 'additionalSpeedTiers without fast', page: { data: [row({ additionalSpeedTiers: ['standard'] })], nextCursor: null } },
    { name: 'malformed serviceTiers shape', page: { data: [row({ serviceTiers: 'priority' })], nextCursor: null } },
    { name: 'empty catalog falls back to fallbackModel', page: { data: [], nextCursor: null } },
  ];
  for (const c of cases) {
    let mock;
    const open = async () => {
      mock = mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
        onRequest(method) {
          if (method === 'model/list') return c.page;
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'default priority' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      return mock.client;
    };
    open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'default priority', c.name);
    assert.equal(mock.requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority', c.name);
    assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 1, c.name);
    await adapter.dispose();
  }
});

test('Fast mode serves a model merged from models_cache.json without service_tiers as priority', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-fast-cache-'));
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'gpt-6-cache', display_name: 'GPT-6 Cache', input_modalities: ['text'] }],
    }));
    let mock;
    const open = async () => {
      mock = mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
        onRequest(method) {
          if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'cache fast' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      return mock.client;
    };
    open.codexHome = () => dir;
    open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const info = (await adapter.catalog()).models.get('gpt-6-cache');
    assert.equal(info.fastTier, 'priority', 'the cache row must default to the priority tier');
    const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-6-cache' })));
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'cache fast');
    assert.equal(mock.requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
    await adapter.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('degraded and provider-changing catalogs still serve Fast with priority', async () => {
  const row = extra => ({ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'], ...extra });
  const only = extra => ({ data: [row(extra)], nextCursor: null });
  const cases = [
    { name: 'tier-silent row serves priority', page: only() },
    { name: 'explicit empty serviceTiers serves priority', page: only({ serviceTiers: [] }) },
    { name: 'different effective provider serves priority', secondProvider: 'azure', page: only() },
  ];
  for (const c of cases) {
    let phase = 'first';
    const mocks = [];
    const open = async () => {
      const mock = mockClient({
        account: null,
        config: { modelProvider: phase === 'first' ? 'sub2api' : (c.secondProvider ?? 'sub2api'), model: 'gpt-5.4', modelContextWindow: 272000 },
        onRequest(method) {
          if (method === 'model/list') {
            if (phase === 'first') {
              return {
                data: [
                  row({ serviceTiers: [{ id: 'priority', name: 'Fast' }] }),
                  { model: 'gpt-6.2-sol', inputModalities: ['text'] },
                ],
                nextCursor: null,
              };
            }
            return c.page;
          }
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'confirmed fast' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      mocks.push(mock);
      return mock.client;
    };
    open.cacheKey = () => (phase === 'first' ? 'k1' : (c.secondKey ?? 'k1'));
    let speed = 'standard';
    open.preferences = () => ({ speedMode: speed, outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    await adapter.listModels();
    phase = 'second';
    adapter.invalidateCatalog();
    speed = 'fast';
    const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'confirmed fast', c.name);
    assert.equal(mocks[1].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority', c.name);
    assert.equal(mocks[1].requests.filter(r => r.method === 'turn/start').length, 1, c.name);
    await adapter.dispose();
  }
});

test('Fast stream re-reads the catalog when a cached key is reused by a different modelProvider', async () => {
  const row = (model, extra = {}) => ({ model, displayName: model, inputModalities: ['text'], ...extra });
  const priority = { serviceTiers: [{ id: 'priority', name: 'Fast' }] };
  const catalogA = { data: [row('gpt-5.4', priority), row('gpt-5.4-other')], nextCursor: null };
  const cases = [
    {
      name: 'a different provider without a recognized tier still serves Fast with priority',
      catalog: { data: [row('gpt-5.4'), row('gpt-5.4-other')], nextCursor: null },
      switchProvider: true,
    },
    {
      name: 'a different provider advertising priority starts a priority turn',
      catalog: { data: [row('gpt-5.4', priority), row('gpt-5.4-other')], nextCursor: null },
      switchProvider: true,
    },
    {
      name: 'the same provider keeps serving the cached catalog',
      switchProvider: false,
    },
  ];
  for (const c of cases) {
    let provider = 'provider-a';
    const opened = [];
    const open = async () => {
      const openedFor = provider;
      const mock = mockClient({
        account: null,
        config: { modelProvider: openedFor, model: 'gpt-5.4', modelContextWindow: 128000 },
        onRequest(method) {
          if (method === 'model/list') return openedFor === 'provider-a' ? catalogA : c.catalog;
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'tier ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      opened.push(mock);
      return mock.client;
    };
    // Same cache key across the provider switch: no invalidateCatalog/refresh happens.
    open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const first = await adapter.catalog();
    const before = structuredClone(first.models.get('gpt-5.4'));
    if (c.switchProvider) provider = 'provider-b';
    const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' }))).catch(error => error);
    const streamRequests = opened[1].requests;
    const modelListCalls = streamRequests.filter(r => r.method === 'model/list').length;
    const threadStarts = streamRequests.filter(r => r.method === 'thread/start');
    const turnStarts = streamRequests.filter(r => r.method === 'turn/start');
    assert.equal(opened.length, 2, c.name);
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, 'tier ok', c.name);
    assert.equal(modelListCalls, c.switchProvider ? 1 : 0, c.name);
    assert.equal(threadStarts[0]?.params.serviceTier, 'priority', c.name);
    assert.equal(turnStarts.length, 1, c.name);
    assert.deepEqual(first.models.get('gpt-5.4'), before, `${c.name}: the first provider's catalog entry must stay unchanged`);
    await adapter.dispose();
  }
});

test('stream preserves a refreshed catalog across the account check', async () => {
  for (const [warm, ready] of [[true, true], [true, false], [false, false]]) {
    const refreshed = mockClient({ onRequest: method => method === 'model/list'
      ? { data: [{ model: 'other' }], nextCursor: null } : undefined });
    let replacement;
    const mock = mockClient({
      account: ready ? undefined : null,
      async onRequest(method) {
        if (method === 'account/read') replacement = await adapter.refreshCatalog(refreshed.client);
        if (method === 'turn/start') queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
    if (warm) await adapter.refreshCatalog(mockClient().client);
    const result = collect(adapter.stream(baseOptions({ model: 'gpt-5-codex', reasoningEffort: 'high' })));
    if (ready) assert.equal((await result).find(chunk => chunk.type === 'text-delta')?.text, 'ok');
    else {
      await assert.rejects(result, error => error.code === 'AUTH');
      assert.equal(mock.requests.some(r => r.method === 'thread/start'), false);
      assert.equal(mock.requests.some(r => r.method === 'turn/start'), false);
    }
    assert.equal((await adapter.catalog()).models, replacement.models);
    assert.equal(mock.requests.filter(r => r.method === 'account/read').length, 1);
    assert.equal(mock.requests.filter(r => r.method === 'model/list').length, warm ? 0 : 1);
    await adapter.dispose();
  }
});

test('partial paginated rows are discarded when a later page fails, preserving the healthy fallback entry', async () => {
  let call = 0;
  let mock;
  const open = async () => {
    mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'model-probe', modelContextWindow: 128000 },
      onRequest(method) {
        if (method === 'model/list') {
          call++;
          if (call === 1) {
            return {
              data: [
                {
                  model: 'model-probe',
                  displayName: 'Healthy name',
                  inputModalities: ['text', 'image'],
                  contextWindow: 128000,
                  supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
                  defaultReasoningEffort: 'high',
                  serviceTiers: [{ id: 'priority', name: 'Fast' }],
                },
                { model: 'model-other', displayName: 'Other', inputModalities: ['text'] },
              ],
              nextCursor: null,
            };
          }
          if (call === 2) return { data: [{ model: 'model-probe', displayName: 'Partial page name', inputModalities: ['text'] }], nextCursor: 'page-2' };
          const err = new Error('page two rejected');
          err.code = 'CODEX_REQUEST_REJECTED';
          throw err;
        }
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'healthy fast' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const before = (await adapter.catalog()).models.get('model-probe');
  const beforeSnapshot = structuredClone(before);

  adapter.invalidateCatalog();
  const after = (await adapter.catalog()).models.get('model-probe');
  assert.equal(call, 3, 'the failed second page must have been requested');
  assert.equal(after.name, 'Healthy name', 'the healthy display name must survive the partial page');
  assert.deepEqual(after.inputModalities, ['text', 'image'], 'image modality must survive the partial page');
  assert.deepEqual(after.context, { contextWindow: 128000 }, 'context window must survive the partial page');
  assert.deepEqual(after.reasoning, { efforts: [{ id: 'high', name: 'high' }], defaultEffort: 'high' }, 'reasoning effort must survive so High is not misjudged unavailable');
  assert.equal(after.fastTier, 'priority', 'the healthy fast tier must survive the partial page');
  assert.deepEqual(before, beforeSnapshot, 'the last healthy catalog entry must not be mutated');

  const chunks = await collect(adapter.stream(baseOptions({ model: 'model-probe', reasoningEffort: 'high' })));
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'healthy fast');
  assert.equal(mock.requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
  await adapter.dispose();
});

test('Fast thread/start accepts priority, fast, missing, null, or default tiers, and only a conflicting tier fails before any turn', async () => {
  const OMIT = Symbol('omit');
  const tierRow = kind => ({ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'], ...kind });
  const priorityRow = tierRow({ serviceTiers: [{ id: 'priority', name: 'Fast' }] });
  const fastRow = tierRow({ serviceTiers: [{ id: 'fast', name: 'Fast' }] });
  const legacyRow = tierRow({ additionalSpeedTiers: ['fast'] });
  const threadReply = tier => ({
    thread: { id: 'thr_1', ephemeral: true },
    model: 'gpt-5.4',
    modelProvider: 'sub2api',
    approvalPolicy: 'never',
    sandbox: { type: 'readOnly', networkAccess: false },
    ...(tier === OMIT ? {} : { serviceTier: tier }),
  });
  const cases = [
    { name: 'priority tier is confirmed', row: priorityRow, reply: 'priority', expected: 'priority', ok: true },
    { name: 'fast tier id is confirmed', row: fastRow, reply: 'fast', expected: 'fast', ok: true },
    { name: 'legacy additionalSpeedTiers maps to priority', row: legacyRow, reply: 'priority', expected: 'priority', ok: true },
    { name: 'missing response tier still succeeds', row: priorityRow, reply: OMIT, expected: 'priority', ok: true },
    { name: 'null response tier still succeeds', row: priorityRow, reply: null, expected: 'priority', ok: true },
    { name: 'default response tier still succeeds', row: priorityRow, reply: 'default', expected: 'priority', ok: true },
    { name: 'other response tier fails', row: priorityRow, reply: 'flex', expected: 'priority' },
  ];
  for (const c of cases) {
    let mock;
    const open = async () => {
      mock = mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
        onRequest(method) {
          if (method === 'model/list') return { data: [c.row], nextCursor: null };
          if (method === 'thread/start') return threadReply(c.reply);
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'fast ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      return mock.client;
    };
    open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    if (c.ok) {
      const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
      assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'fast ok', c.name);
      assert.equal(mock.requests.find(r => r.method === 'thread/start').params.serviceTier, c.expected, c.name);
      assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 1, c.name);
      await adapter.dispose();
    } else {
      await assert.rejects(collect(adapter.stream(baseOptions({ model: 'gpt-5.4' }))), err => {
        assert.equal(err.code, 'CODEX_FAST_TIER_UNCONFIRMED', c.name);
        assert.match(err.message, /did not confirm the requested Fast tier/, c.name);
        assert.match(err.message, /switch Speed to Standard/, c.name);
        return true;
      });
      assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1, c.name);
      assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 0, c.name);
      assert.equal(mock.requests.some(r => r.method === 'turn/interrupt' || r.method === 'thread/delete'), false, c.name);
      assert.ok(mock.closeCalls >= 1, `${c.name}: client must be cleaned up`);
    }
  }
});

test('Fast mode serves main and child sessions with priority even when the catalog omits tiers, and reuses the main thread incrementally', async () => {
  let turnCount = 0;
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') {
          return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        }
        if (method !== 'turn/start') return;
        const myTurn = ++turnCount;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: `answer ${myTurn}` } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, { open });

  const main1 = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4', sessionId: 'sess_main' })));
  assert.equal(main1.find(chunk => chunk.type === 'text-delta').text, 'answer 1');
  assert.equal(mocks[0].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
  assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 1);

  const child = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4', sessionId: 'sess_child' })));
  assert.equal(child.find(chunk => chunk.type === 'text-delta').text, 'answer 2');
  assert.equal(mocks[1].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority', 'child sessions confirm Fast on their own thread');

  const followUpMessages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ];
  const main2 = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4', sessionId: 'sess_main', messages: followUpMessages })));
  assert.equal(main2.find(chunk => chunk.type === 'text-delta').text, 'answer 3');
  assert.equal(mocks.length, 2, 'the main follow-up must reuse its parked Fast thread');
  assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 2);
  const secondStart = mocks[0].requests.filter(r => r.method === 'turn/start')[1];
  assert.deepEqual(secondStart.params.input, [{ type: 'text', text: 'second', text_elements: [] }], 'the follow-up must send only its incremental input');
  assert.equal('serviceTier' in secondStart.params, false, 'Fast tier belongs to thread/start only, never a reused turn/start');
  await adapter.dispose();
});

test('mid-run fast preference leaves the running turn alone, then starts a priority thread and reuses it incrementally', async () => {
  // Real launch.js preferences over a volatile config getter: flipping speedMode mid-run
  // changes what the next stream() reads, not the turn already in flight.
  let speed = 'standard';
  const config = {
    speedMode: { get: () => speed },
    outputVerbosity: 'default',
    reasoningSummary: 'auto',
    imageDetail: 'auto',
    idleTimeoutSec: { get: () => 600 },
    toolUsageWaitMs: { get: () => 0 },
  };
  const settings = createOpen(null, config);
  const priorityPage = {
    data: [{
      model: 'gpt-5-codex',
      displayName: 'GPT-5 Codex',
      inputModalities: ['text'],
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x' }],
    }],
    nextCursor: null,
  };
  const mocks = [];
  let turnCount = 0;
  async function openClient() {
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'model/list') return priorityPage;
        if (method !== 'turn/start') return undefined;
        const myTurn = ++turnCount;
        // The turn is already running when the preference flips: it must not be retuned,
        // cancelled, or replayed, and the adapter must not send any extra RPC for it.
        if (myTurn === 1) speed = 'fast';
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: myTurn === 1 ? 'standard answer' : `fast answer ${myTurn}` } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: myTurn === 1 ? 'standard answer' : `fast answer ${myTurn}`, phase: 'final_answer' }] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  }
  const open = Object.assign(openClient, {
    preferences: settings.preferences,
    speedMode: settings.speedMode,
  });
  const adapter = createAdapter(FakeLlmAdapter, { open });

  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_speed_flip' })));
  assert.equal(step1.find(c => c.type === 'text-delta').text, 'standard answer');
  const firstStart = mocks[0].requests.find(r => r.method === 'thread/start');
  assert.equal('serviceTier' in firstStart.params, false, 'standard turn must not request a priority tier');
  assert.equal(mocks[0].requests.some(r => r.method === 'turn/interrupt' || r.method === 'turn/steer'), false, 'preference flip must not cancel or steer the running turn');
  assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 1);

  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'standard answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_speed_flip', messages: step2Messages })));
  assert.equal(mocks.length, 2, 'the fast preference must build a new thread, not reuse the standard thread');
  assert.equal(step2.find(c => c.type === 'text-delta').text, 'fast answer 2');
  assert.equal(mocks[1].requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mocks[1].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');

  const step3Messages = [
    ...step2Messages,
    { role: 'assistant', content: [{ type: 'text', text: 'fast answer 2' }] },
    { role: 'user', content: [{ type: 'text', text: 'third' }] },
  ];
  const step3 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_speed_flip', messages: step3Messages })));
  assert.equal(step3.find(c => c.type === 'text-delta').text, 'fast answer 3');
  assert.equal(mocks.length, 2, 'same-speed follow-up must reuse the parked fast thread');
  assert.equal(mocks[1].requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mocks[1].requests.filter(r => r.method === 'turn/start').length, 2, 'only an incremental turn/start, no replay');
  assert.equal(mocks[1].requests.some(r => r.method === 'turn/steer'), false);
  const thirdStart = mocks[1].requests.filter(r => r.method === 'turn/start')[1];
  assert.deepEqual(thirdStart.params.input, [{ type: 'text', text: 'third', text_elements: [] }], 'third call must send only its own incremental input, not the second or first turn body');

  await adapter.dispose();
});

test('priorBlocks item updated in item/completed and repeated in turn/completed.items neither crashes nor duplicates text', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg_shared', delta: 'Step 1: ' } });
          mock.emitToolCall({
            id: 'req_1',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 'read_file', arguments: '{}' },
          });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client, toolBatchSettleMs: 5, toolBatchMaxMs: 20 });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_prior', tools })));
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');

  queueMicrotask(() => {
    mock.emit({
      method: 'item/completed',
      params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'msg_shared', type: 'agentMessage', text: 'Step 1: Step 2 done.', phase: 'final_answer' } },
    });
    mock.emit({
      method: 'turn/completed',
      params: {
        threadId: 'thr_1',
        turn: {
          id: 'turn_1',
          status: 'completed',
          items: [{ id: 'msg_shared', type: 'agentMessage', text: 'Step 1: Step 2 done.', phase: 'final_answer' }],
        },
      },
    });
  });

  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_prior',
    tools,
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'text', text: 'Step 1: ' }, { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] },
    ],
  })));
  assert.deepEqual(step2.filter(c => c.type === 'text-delta').map(c => c.text), ['Step 2 done.']);
  assert.deepEqual(step2.find(c => c.type === 'block-end').block, { type: 'text', text: 'Step 2 done.' });
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mock.closeCalls, 0);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
});

test('tc.reply() throwing synchronously mid-batch fails without opening a second thread or replaying history', async () => {
  let opens = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        for (const id of ['r1', 'r2']) {
          mock.emitToolCall({ id, params: { threadId: 'thr_1', turnId: 'turn_1', callId: `c${id.slice(1)}`, tool: 'read_file', arguments: '{}' } });
        }
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
    onToolReply({ id }) {
      if (id === 'r2') throw new Error('EPIPE broken pipe');
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    toolBatchSettleMs: 60,
    toolBatchMaxMs: 250,
    async open() { opens++; return mock.client; },
  });
  const tools = [toolSchema('read_file')];
  const messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: ['c1', 'c2'].map(id => ({ type: 'tool-call', id, name: 'read_file', arguments: '{}' })) },
    ...['c1', 'c2'].map(id => ({ role: 'tool', toolCallId: id, isError: false, content: [{ type: 'text', text: 'ok' }] })),
  ];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_throw', tools })));
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');
  assert.equal(mock.closeCalls, 0);
  await assert.rejects(collect(adapter.stream(baseOptions({ sessionId: 'sess_throw', tools, messages }))), err => {
    assert.equal(err.code, 'CODEX_TOOL_REPLY_UNCONFIRMED');
    assert.deepEqual(err.failure, { message: err.message, code: err.code });
    assert.equal('cause' in err, false);
    return true;
  });
  assert.equal(opens, 1);
  assert.equal(mock.closeCalls, 1);
  assert.deepEqual(mock.requests.map(r => r.method), ['account/read', 'model/list', 'thread/start', 'turn/start']);
  await adapter.dispose();
});

test('pre-ack item/tool/call accepts matching turnId and fails closed on mismatched turnId', async () => {
  // Matching pre-ack turnId
  const okMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        okMock.emitToolCall({
          id: 'pre_1',
          params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c_pre', tool: 'read_file', arguments: '{"path":"x"}' },
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const okAdapter = createAdapter(FakeLlmAdapter, { open: async () => okMock.client, toolBatchSettleMs: 5, toolBatchMaxMs: 20 });
  const okChunks = await collect(okAdapter.stream(baseOptions({ tools: [toolSchema('read_file')] })));
  assert.equal(okChunks.at(-1).reason.kind, 'tool-calls');
  assert.equal(okChunks.find(c => c.type === 'tool-call-delta').id, 'c_pre');

  // Mismatched pre-ack turnId fails closed
  const badMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        badMock.emitToolCall({
          id: 'pre_bad',
          params: { threadId: 'thr_1', turnId: 'turn_other', callId: 'c_bad', tool: 'read_file', arguments: '{}' },
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const badAdapter = createAdapter(FakeLlmAdapter, { open: async () => badMock.client, toolBatchSettleMs: 5, toolBatchMaxMs: 20 });
  await assert.rejects(collect(badAdapter.stream(baseOptions({ tools: [toolSchema('read_file')] }))), /native action outside text chat/);
  assert.equal(badMock.closeCalls, 1);
});

test('early break (generator.return()) closes client cleanly', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'part1' } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
  const seen = [];
  for await (const chunk of adapter.stream(baseOptions())) {
    seen.push(chunk);
    if (chunk.type === 'text-delta') break;
  }
  assert.equal(seen.some(c => c.type === 'text-delta'), true);
  assert.equal(mock.closeCalls, 1);
});

test('serialize() preserves empty tool message and tool-result images on fresh-thread fallback', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'done' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    getAttachments: () => ({
      async readImageRequest() {
        return { mediaType: 'image/png', data: new Uint8Array([7, 8, 9]) };
      },
    }),
  });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run tools for DSH' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'tc_empty', name: 'noop', arguments: '{}' },
          { type: 'tool-call', id: 'tc_img', name: 'screenshot', arguments: '{}' },
        ],
      },
      { role: 'tool', toolCallId: 'tc_empty', isError: true, content: [] },
      {
        role: 'tool',
        toolCallId: 'tc_img',
        isError: false,
        content: [
          { type: 'text', text: 'captured DSH result' },
          { type: 'image', attachment: { attachmentId: 'img_t1', name: 'screen.png' } },
        ],
      },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  // The turn ends in tool results, so the whole slice is injected and the turn continues from it.
  // Current-turn tool images must stay real image parts, not be flattened to markers.
  const injectReq = mock.requests.find(r => r.method === 'thread/inject_items');
  const items = injectReq.params.items;
  assert.deepEqual(items[0], { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run tools for DSH' }] });
  assert.deepEqual(items[1], { type: 'function_call', name: 'noop', arguments: '{}', call_id: 'tc_empty' });
  assert.deepEqual(items[2], { type: 'function_call', name: 'screenshot', arguments: '{}', call_id: 'tc_img' });
  // A single assistant batch keeps its calls adjacent; each result follows the batch in arrival order.
  // The failed empty result still carries the stable tool-error marker the replay emits.
  assert.deepEqual(items[3], { type: 'function_call_output', call_id: 'tc_empty', output: '[Tool error]\n' });
  assert.deepEqual(items[4].output, [
    { type: 'input_text', text: 'captured DSH result\n[Image #1: screen.png]' },
    { type: 'input_image', image_url: `data:image/png;base64,${Buffer.from([7, 8, 9]).toString('base64')}` },
  ]);
  const turnInput = mock.requests.find(r => r.method === 'turn/start').params.input;
  assert.deepEqual(turnInput, [{ type: 'text', text: 'Continue the conversation from the replayed history above.', text_elements: [] }]);
  const replayInstructions = mock.requests.find(r => r.method === 'thread/start').params.developerInstructions;
  assert.match(replayInstructions, /Answer the current conversation as a text-and-image-only assistant\./);
  assert.doesNotMatch(replayInstructions, /DSH/);
});

test('toCodexImageInput falls back to imageHostPath on non-abort readImageRequest failure, validates block.url, and scales perImageMaxBytes', async () => {
  // 1. readImageRequest throws (non-abort) -> falls back to imageHostPath
  const fallbackMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          fallbackMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          fallbackMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const fallbackAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => fallbackMock.client,
    getAttachments: () => ({
      async readImageRequest() { throw new Error('sharp decode failed'); },
      imageHostPath: ref => `/host/fallback/${ref.attachmentId}.png`,
    }),
  });
  await collect(fallbackAdapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'f1' } }] }],
  })));
  assert.deepEqual(fallbackMock.requests.find(r => r.method === 'turn/start').params.input[1], {
    type: 'localImage',
    path: '/host/fallback/f1.png',
  });

  // 2. Abort during readImageRequest rethrows instead of falling back
  const ac = new AbortController();
  const abortAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => mockClient().client,
    getAttachments: () => ({
      async readImageRequest() { ac.abort(); throw new Error('aborted'); },
      imageHostPath: () => '/host/should-not-use.png',
    }),
  });
  await assert.rejects(collect(abortAdapter.stream(baseOptions({
    signal: ac.signal,
    messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'f2' } }] }],
  }))), /Codex turn cancelled/);

  // 3. Direct block.url rejects unsafe schemes and allows https:// + data:image/, and scales maxBytes for 100 images
  const unsafeAdapter = createAdapter(FakeLlmAdapter, { open: async () => mockClient().client });
  await assert.rejects(collect(unsafeAdapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'image', url: 'file:///etc/passwd' }] }],
  }))), /Image attachment could not be loaded/);

  const seenImageTargets = [];
  const scaleMock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          scaleMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'scaled' } });
          scaleMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const scaleAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => scaleMock.client,
    getAttachments: () => ({
      async readImageRequest(ref, target) {
        seenImageTargets.push({ maxBytes: target.maxBytes, maxImageBytes: target.maxImageBytes, imageTargetBytes: target.imageTargetBytes });
        return { mediaType: 'image/png', data: new Uint8Array([1]) };
      },
    }),
  });
  const manyImages = Array.from({ length: 100 }, (_, i) => ({ type: 'image', attachment: { attachmentId: `i${i}` } }));
  await collect(scaleAdapter.stream(baseOptions({ messages: [{ role: 'user', content: manyImages }] })));
  assert.deepEqual(seenImageTargets[0], { maxBytes: 120_000, maxImageBytes: 120_000, imageTargetBytes: 120_000 });
});

test('imageResizeNotice ignores invalid dimensions and non-differing coordinate spaces', () => {
  const ref = imageRef({ name: 'private "/host/photo.png"', coordinateSpace: { width: 1440, height: 900 } });
  for (const dimensions of [[0, 1006], [1610, 0], [1.5, 1006], [Number.MAX_SAFE_INTEGER + 1, 1006], ['1610', 1006]]) {
    assert.equal(imageResizeNotice(ref, ...dimensions), '');
  }
  assert.equal(imageResizeNotice({ ...ref, coordinateSpace: undefined }, 1610, 1006), '');
  assert.equal(imageResizeNotice({ ...ref, coordinateSpace: { width: 1610, height: 1006 } }, 1610, 1006), '');
  for (const space of [{ width: 0, height: 900 }, { width: 1440, height: -1 }, { width: 1.5, height: 900 }, { width: '1440', height: 900 }]) {
    assert.equal(imageResizeNotice({ ...ref, coordinateSpace: space }, 1610, 1006), '');
  }
});

test('inline resize notices bind per image occurrence when the active SDK emits them', async () => {
  const sharedId = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const left = imageRef({ attachmentId: sharedId, name: 'private-left.png', width: 4096, height: 3072, coordinateSpace: { width: 1440, height: 900 } });
  const middle = imageRef({ attachmentId: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', name: 'private-middle.png', width: 4096, height: 3072 });
  const right = imageRef({ attachmentId: sharedId, name: 'private-right.png', width: 4096, height: 3072, coordinateSpace: { width: 2000, height: 1200 } });
  const blocks = [left, middle, right].map(ref => imageBlock(ref));
  const preview = { width: 1610, height: 1006 };
  const notice = (space, width, height) => `<image_resize_notice>Coordinate space ${space.width}x${space.height}. Convert preview pixels once using x = imageX * ${space.width} / ${width}, y = imageY * ${space.height} / ${height}.</image_resize_notice>`;
  const { requestImageHandleText } = await import('@deepseek-ai/dsh-llm');
  const sdkNotice = typeof requestImageHandleText === 'function' ? requestImageHandleText(left, preview) : '';
  const expectsNotice = sdkNotice.includes('<image_resize_notice>');
  const leftNotice = notice(left.coordinateSpace, preview.width, preview.height);
  const rightNotice = notice(right.coordinateSpace, preview.width, preview.height);
  if (expectsNotice) assert.ok(sdkNotice.endsWith(leftNotice));
  const reads = [];
  const mock = answeringMockClient();
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    getAttachments: () => ({
      async readImageRequest(ref) {
        reads.push(ref);
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), ...preview };
      },
    }),
  });

  const pricing = adapter.imageRequestPricing(PROVIDER, 'gpt-5-codex').priceImages(blocks);
  for (const item of pricing) assert.match(item.text, /request preview 2048x1536px/);
  assert.equal(pricing[0].text.includes(notice(left.coordinateSpace, 2048, 1536)), expectsNotice);
  assert.equal(pricing[1].text.includes('image_resize_notice'), false);
  assert.equal(pricing[2].text.includes(notice(right.coordinateSpace, 2048, 1536)), expectsNotice);

  await collect(adapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'inspect' }, ...blocks] }],
  })));
  assert.equal(reads.length, 3);
  assert.deepEqual(reads.map(ref => ref.coordinateSpace), [left.coordinateSpace, undefined, right.coordinateSpace]);
  const input = mock.requests.find(r => r.method === 'turn/start').params.input;
  assert.equal(input[0].text, 'inspect\n[Image #1: private-left.png]\n[Image #2: private-middle.png]\n[Image #3: private-right.png]');
  const image = { type: 'image', url: 'data:image/png;base64,AQID' };
  assert.deepEqual(input.slice(1), expectsNotice ? [
    { type: 'text', text: leftNotice, text_elements: [] },
    image,
    image,
    { type: 'text', text: rightNotice, text_elements: [] },
    image,
  ] : [image, image, image]);
  await adapter.dispose();
});

test('canResume rejects mid-loop system, tool schema, or prefix history edits and parkSession eviction race with dispose() leaks nothing', async () => {
  // 1. Fingerprint rejects system prompt change, tool schema change (same name), and prefix history edit
  const mocks = [];
  let testPreface = null;
  const adapter = createAdapter(FakeLlmAdapter, {
    toolBatchSettleMs: 5,
    toolBatchMaxMs: 20,
    async open() {
      const idx = mocks.length;
      const m = mockClient({
        async onRequest(method) {
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            if (idx % 2 === 0) {
              if (testPreface) m.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `pre_${idx}`, delta: testPreface } });
              m.emitToolCall({ id: 'r1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 't1', arguments: '{}' } });
            } else {
              m.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: `fresh-${idx}` } });
              m.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
            }
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      mocks.push(m);
      return m.client;
    },
  });
  const resumeSuffix = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok' }] },
  ];

  // System prompt changed
  await collect(adapter.stream(baseOptions({ sessionId: 'fp_sys', system: 'sys A', tools: [toolSchema('t1')] })));
  const rSys = await collect(adapter.stream(baseOptions({
    sessionId: 'fp_sys', system: 'sys B', tools: [toolSchema('t1')], messages: [...baseOptions().messages, ...resumeSuffix],
  })));
  assert.equal(rSys.find(c => c.type === 'text-delta').text, 'fresh-1');
  assert.equal(mocks[0].closeCalls, 1);

  // Tool schema changed with same name
  await collect(adapter.stream(baseOptions({ sessionId: 'fp_schema', tools: [toolSchema('t1', { description: 'v1' })] })));
  const rSchema = await collect(adapter.stream(baseOptions({
    sessionId: 'fp_schema', tools: [toolSchema('t1', { description: 'v2' })], messages: [...baseOptions().messages, ...resumeSuffix],
  })));
  assert.equal(rSchema.find(c => c.type === 'text-delta').text, 'fresh-3');
  assert.equal(mocks[2].closeCalls, 1);

  // Prefix history edited
  await collect(adapter.stream(baseOptions({ sessionId: 'fp_hist', tools: [toolSchema('t1')] })));
  const rHist = await collect(adapter.stream(baseOptions({
    sessionId: 'fp_hist',
    tools: [toolSchema('t1')],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'edited hello' }] }, ...resumeSuffix],
  })));
  assert.equal(rHist.find(c => c.type === 'text-delta').text, 'fresh-5');
  assert.equal(mocks[4].closeCalls, 1);

  const editedCalls = [
    ['renamed', [{ type: 'tool-call', id: 'c1', name: 't2', arguments: '{}' }]],
    ['args', [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{"a":1}' }]],
    ['dup', [
      { type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' },
      { type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' },
    ]],
    ['extra', [
      { type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' },
      { type: 'tool-call', id: 'c2', name: 't1', arguments: '{}' },
    ]],
    ['visible text', [
      { type: 'text', text: 'injected' },
      { type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' },
    ]],
    ['attachment', [
      { type: 'image', url: 'data:image/png;base64,AQID' },
      { type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' },
    ]],
    ['erased preface', [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' }], 'erased preface'],
  ];
  for (const [label, calls, preface] of editedCalls) {
    testPreface = preface ?? null;
    await collect(adapter.stream(baseOptions({ sessionId: `fp_${label}`, tools: [toolSchema('t1')] })));
    const parked = mocks.at(-1);
    const resumed = await collect(adapter.stream(baseOptions({
      sessionId: `fp_${label}`,
      tools: [toolSchema('t1')],
      messages: [...baseOptions().messages, { role: 'assistant', content: calls }, resumeSuffix[1]],
    })));
    assert.equal(resumed.find(chunk => chunk.type === 'text-delta').text, `fresh-${mocks.length - 1}`, label);
    assert.equal(parked.toolReplies.length, 0, label);
    assert.equal(parked.closeCalls, 1, label);
  }

  // 2. Concurrent dispose() during parkSession eviction closes both evicted AND newly parked entries
  let releaseSlowClose;
  const raceMocks = [];
  const raceAdapter = createAdapter(FakeLlmAdapter, {
    toolBatchSettleMs: 5,
    toolBatchMaxMs: 20,
    async open() {
      const idx = raceMocks.length;
      const m = mockClient({
        async onRequest(method) {
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            m.emitToolCall({ id: 'r1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 't1', arguments: '{}' } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      if (idx === 0) {
        const origClose = m.client.close;
        m.client.close = () => new Promise(resolve => {
          releaseSlowClose = () => origClose().then(resolve);
        });
      }
      raceMocks.push(m);
      return m.client;
    },
  });
  for (let i = 0; i < 8; i++) {
    await collect(raceAdapter.stream(baseOptions({ sessionId: `race_${i}`, tools: [toolSchema('t1')] })));
  }
  const ninthParkPromise = collect(raceAdapter.stream(baseOptions({ sessionId: 'race_8', tools: [toolSchema('t1')] })));
  // Wait until raceMocks[0].close() has started (evicting oldest entry inside parkSession)
  while (!releaseSlowClose) await new Promise(r => setTimeout(r, 5));
  const disposePromise = raceAdapter.dispose();
  releaseSlowClose();
  await Promise.all([ninthParkPromise, disposePromise]);
  for (let i = 0; i < 9; i++) assert.equal(raceMocks[i].closeCalls, 1);
});

test('hidden models stay resolvable, custom provider allows unlisted models without cache poisoning, and concurrent resolveModel deduplicates safely', async () => {
  // 1. Hidden models are omitted from listModels() but still resolve and stream cleanly.
  const hiddenPage = {
    data: [
      { model: 'visible-m', inputModalities: ['text', 'image'], supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
      { model: 'legacy-hidden', hidden: true, inputModalities: ['text'], supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
    ],
    nextCursor: null,
  };
  let hiddenMock;
  const hiddenAdapter = createAdapter(FakeLlmAdapter, {
    async open() {
      hiddenMock = mockClient({
        async onRequest(method) {
          if (method === 'model/list') return hiddenPage;
          if (method === 'turn/start') {
            queueMicrotask(() => {
              hiddenMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'from hidden' } });
              hiddenMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
            });
            return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
          }
        },
      });
      return hiddenMock.client;
    },
  });
  const listed = await hiddenAdapter.listModels();
  assert.deepEqual(listed.map(m => m.id), ['visible-m']);
  const resolvedHidden = await hiddenAdapter.resolveModel(PROVIDER, 'legacy-hidden');
  assert.equal(resolvedHidden.id, 'legacy-hidden');
  assert.equal('hidden' in resolvedHidden, false);
  const hiddenChunks = await collect(hiddenAdapter.stream(baseOptions({ model: 'legacy-hidden', reasoningEffort: 'low' })));
  assert.equal(hiddenChunks.find(c => c.type === 'text-delta').text, 'from hidden');

  // 2. Custom provider (sub2api): transient model/list error preserves prior models, and unlisted gateway models resolve and stream cleanly.
  let subCalls = 0;
  let lastSubMock;
  const subAdapter = createAdapter(FakeLlmAdapter, {
    async open() {
      subCalls++;
      const callNum = subCalls;
      lastSubMock = mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
        async onRequest(method) {
          if (method === 'model/list') {
            if (callNum === 1) return { data: [{ model: 'gpt-6.2-sol', inputModalities: ['text', 'image'], supportedReasoningEfforts: [{ reasoningEffort: 'max' }] }], nextCursor: null };
            const err = new Error('transient sub2api /models error');
            err.code = 'CODEX_REQUEST_REJECTED';
            throw err;
          }
          if (method === 'turn/start') {
            queueMicrotask(() => {
              lastSubMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'sub2api ok' } });
              lastSubMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
            });
            return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
          }
        },
      });
      return lastSubMock.client;
    },
  });
  assert.deepEqual((await subAdapter.listModels()).map(m => m.id), ['gpt-6.2-sol', 'gpt-5.4']);
  // Even when model/list fails on refresh or model is unlisted, sub2api resolves and streams cleanly.
  const unlisted = await subAdapter.resolveModel(PROVIDER, 'gpt-5.3-codex');
  assert.equal(unlisted.id, 'gpt-5.3-codex');
  assert.equal('context' in unlisted, false, 'config window only applies to the configured model');
  assert.ok(unlisted.reasoning.efforts.some(e => e.id === 'max'));
  // Healthy cached list was NOT wiped by the degraded refresh.
  assert.deepEqual((await subAdapter.listModels()).map(m => m.id), ['gpt-6.2-sol', 'gpt-5.4']);
  const subChunks = await collect(subAdapter.stream(baseOptions({ model: 'gpt-5.3-codex', reasoningEffort: 'max' })));
  assert.equal(subChunks.find(c => c.type === 'text-delta').text, 'sub2api ok');

  // 3. Concurrent resolveModel(signal) calls share one discovery; aborting one caller does not cancel the other.
  let openCount = 0;
  let releaseOpen;
  const sharedAdapter = createAdapter(FakeLlmAdapter, {
    open() {
      openCount++;
      return new Promise(resolve => { releaseOpen = () => resolve(mockClient().client); });
    },
  });
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = sharedAdapter.resolveModel(PROVIDER, 'gpt-5-codex', ac1.signal);
  const p2 = sharedAdapter.resolveModel(PROVIDER, 'gpt-5-codex', ac2.signal);
  assert.equal(openCount, 1);
  ac1.abort(new Error('caller 1 cancelled'));
  await assert.rejects(p1, /caller 1 cancelled/);
  releaseOpen();
  const res2 = await p2;
  assert.equal(res2.id, 'gpt-5-codex');
  assert.equal(openCount, 1);

  // 4. Default openai refreshes stale cache once on miss before reporting exact model id.
  let openaiCalls = 0;
  const refreshAdapter = createAdapter(FakeLlmAdapter, {
    async open() {
      openaiCalls++;
      return mockClient({
        pages: [{
          data: openaiCalls === 1
            ? [{ model: 'gpt-5-codex', inputModalities: ['text'] }]
            : [{ model: 'gpt-5-codex', inputModalities: ['text'] }, { model: 'gpt-6.2-sol', inputModalities: ['text', 'image'] }],
          nextCursor: null,
        }],
      }).client;
    },
  });
  assert.deepEqual((await refreshAdapter.listModels()).map(m => m.id), ['gpt-5-codex']);
  const newlyAdvertised = await refreshAdapter.resolveModel(PROVIDER, 'gpt-6.2-sol');
  assert.equal(newlyAdvertised.id, 'gpt-6.2-sol');
  assert.equal(openaiCalls, 2);
  await assert.rejects(refreshAdapter.resolveModel(PROVIDER, 'truly-missing'), /Model not advertised by this Codex CLI \(truly-missing\)/);
});

test('tool-call steps emit per-step usage (pre-call, mid-batch, delayed post-call, omitted cacheWrite) and discard stale usage during async buildToolResponses', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          // Step 1: mid-batch usage between parallel calls with omitted cacheWriteInputTokens.
          mock.emitToolCall({
            id: 'req_u1',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_u1', tool: 'read_file', arguments: { path: 'a.txt' } },
          });
          setTimeout(() => {
            mock.emit({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr_1',
                turnId: 'turn_1',
                tokenUsage: {
                  last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 35, reasoningOutputTokens: 10, totalTokens: 155 },
                  total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 35, reasoningOutputTokens: 10, totalTokens: 155 },
                },
              },
            });
            mock.emitToolCall({
              id: 'req_u2',
              params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_u2', tool: 'read_file', arguments: { path: 'b.txt' } },
            });
          }, 15);
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
    onToolReply({ totalReplies }) {
      if (totalReplies === 2) {
        // Step 2: emits tool call first, then delayed usage arrives AFTER batchSettleMs (90ms > 60ms) within batchMaxMs (300ms).
        queueMicrotask(() => {
          mock.emitToolCall({
            id: 'req_u3',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_u3', tool: 'read_file', arguments: { path: 'c.txt' } },
          });
          setTimeout(() => {
            mock.emit({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr_1',
                turnId: 'turn_1',
                tokenUsage: {
                  last: { inputTokens: 200, cachedInputTokens: 50, cacheWriteInputTokens: 0, outputTokens: 42, reasoningOutputTokens: 12, totalTokens: 242 },
                  total: { inputTokens: 320, cachedInputTokens: 70, cacheWriteInputTokens: 0, outputTokens: 77, reasoningOutputTokens: 22, totalTokens: 397 },
                },
              },
            });
          }, 90);
        });
      } else if (totalReplies === 3) {
        // Step 3: emits usage BEFORE tool call (pre-call usage on a tool-call step).
        queueMicrotask(() => {
          mock.emit({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_1',
              turnId: 'turn_1',
              tokenUsage: {
                last: { inputTokens: 210, cachedInputTokens: 60, cacheWriteInputTokens: 0, outputTokens: 19, reasoningOutputTokens: 4, totalTokens: 229 },
                total: { inputTokens: 530, cachedInputTokens: 130, cacheWriteInputTokens: 0, outputTokens: 96, reasoningOutputTokens: 26, totalTokens: 626 },
              },
            },
          });
          mock.emitToolCall({
            id: 'req_u4',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_u4', tool: 'read_file', arguments: { path: 'd.txt' } },
          });
        });
      } else if (totalReplies === 4) {
        // Step 4: final answer with its own usage.
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_done', delta: 'All done.' } });
          mock.emit({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_1',
              turnId: 'turn_1',
              tokenUsage: {
                last: { inputTokens: 250, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 18, reasoningOutputTokens: 0, totalTokens: 268 },
                total: { inputTokens: 780, cachedInputTokens: 230, cacheWriteInputTokens: 0, outputTokens: 114, reasoningOutputTokens: 26, totalTokens: 894 },
              },
            },
          });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    toolBatchSettleMs: 60,
    toolBatchMaxMs: 300,
    getAttachments: () => ({
      async readImageRequest() {
        // Simulate a late stale usage event arriving DURING async buildToolResponses I/O before tc.reply()!
        await new Promise(r => setTimeout(r, 10));
        mock.emit({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr_1',
            turnId: 'turn_1',
            tokenUsage: {
              last: { inputTokens: 999, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 999, reasoningOutputTokens: 0, totalTokens: 1998 },
              total: { inputTokens: 999, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 999, reasoningOutputTokens: 0, totalTokens: 1998 },
            },
          },
        });
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
      },
    }),
  });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'usage_sess', tools })));
  assert.deepEqual(step1.filter(c => c.type === 'block-end').map(c => c.block.id), ['call_u1', 'call_u2']);
  assert.deepEqual(step1.filter(c => c.type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 100, outputTokens: 35, totalTokens: 155, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 10 },
  }]);
  assert.deepEqual(step1.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

  const step2Messages = [
    ...baseOptions().messages,
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'call_u1', name: 'read_file', arguments: '{"path":"a.txt"}' },
        { type: 'tool-call', id: 'call_u2', name: 'read_file', arguments: '{"path":"b.txt"}' },
      ],
    },
    { role: 'tool', toolCallId: 'call_u1', content: [{ type: 'image', attachment: { attachmentId: 'img_in_tool' } }] },
    { role: 'tool', toolCallId: 'call_u2', content: [{ type: 'text', text: 'B' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'usage_sess', tools, messages: step2Messages })));
  assert.deepEqual(step2.filter(c => c.type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 150, outputTokens: 42, totalTokens: 242, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 12 },
  }]);
  assert.deepEqual(step2.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

  const step3Messages = [
    ...step2Messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_u3', name: 'read_file', arguments: '{"path":"c.txt"}' }] },
    { role: 'tool', toolCallId: 'call_u3', content: [{ type: 'text', text: 'C' }] },
  ];
  const step3 = await collect(adapter.stream(baseOptions({ sessionId: 'usage_sess', tools, messages: step3Messages })));
  assert.deepEqual(step3.filter(c => c.type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 150, outputTokens: 19, totalTokens: 229, cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens: 4 },
  }]);
  assert.deepEqual(step3.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

  const step4Messages = [
    ...step3Messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_u4', name: 'read_file', arguments: '{"path":"d.txt"}' }] },
    { role: 'tool', toolCallId: 'call_u4', content: [{ type: 'text', text: 'D' }] },
  ];
  const step4 = await collect(adapter.stream(baseOptions({ sessionId: 'usage_sess', tools, messages: step4Messages })));
  assert.deepEqual(step4.filter(c => c.type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 150, outputTokens: 18, totalTokens: 268, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 0 },
  }]);
  assert.deepEqual(step4.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(mock.closeCalls, 0);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
});

test('oversized history (>900k chars) overflows earlier transcript into developerInstructions to avoid -32602 input_too_large, and maps input_too_large to CONTEXT_WINDOW_EXCEEDED', async () => {
  // 1. Multi-message history > 1 MiB keeps trailing messages in turn/start input <= 900k and puts earlier transcript in developerInstructions.
  const mock1 = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock1.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock1.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter1 = createAdapter(FakeLlmAdapter, { open: async () => mock1.client });
  const bigChunk = 'x'.repeat(600_000);
  const chunks1 = await collect(adapter1.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: bigChunk }] },
      { role: 'assistant', content: [{ type: 'text', text: bigChunk }] },
      { role: 'user', content: [{ type: 'text', text: 'final question' }] },
    ],
  })));
  assert.equal(chunks1.at(-1).type, 'finish');
  const thread1 = mock1.requests.find(r => r.method === 'thread/start').params;
  const turn1 = mock1.requests.find(r => r.method === 'turn/start').params;
  // The current user message is never moved, duplicated, or truncated; oversized history items are
  // rewritten as native items with an explicit elision marker instead of a developer-privileged blob.
  assert.equal(turn1.input[0].text, 'final question');
  assert.doesNotMatch(thread1.developerInstructions, /Earlier conversation transcript \(JSON\):/);
  assert.equal(thread1.developerInstructions.includes(bigChunk), false);
  const injected = mock1.requests.find(r => r.method === 'thread/inject_items').params.items;
  assert.ok(injected.length >= 1);
  for (const item of injected) {
    const text = item.content?.[0]?.text ?? item.output ?? '';
    assert.ok(String(text).length < 200_000, 'history items stay bounded');
    assert.equal(String(text).includes(bigChunk), false);
  }
  assert.ok(injected.some(item => /characters elided by the replay budget/.test(item.content?.[0]?.text ?? '')));

  // 2. Single message > 900k moves full transcript into developerInstructions with short turn/start pointer.
  const mock2 = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock2.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok2' } });
          mock2.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter2 = createAdapter(FakeLlmAdapter, { open: async () => mock2.client });
  const hugeMsg = 'y'.repeat(1_100_000);
  const chunks2 = await collect(adapter2.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'text', text: hugeMsg }] }],
  })));
  assert.equal(chunks2.at(-1).type, 'finish');
  const thread2 = mock2.requests.find(r => r.method === 'thread/start').params;
  const turn2 = mock2.requests.find(r => r.method === 'turn/start').params;
  assert.ok(turn2.input[0].text.length < 200);
  assert.match(thread2.developerInstructions, /\bConversation transcript \(JSON\):/);
  assert.ok(thread2.developerInstructions.includes(hugeMsg));

  // 3. Explicit input_too_large RPC error maps to CONTEXT_WINDOW_EXCEEDED with DSH failure snapshot.
  const mock3 = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        throw Object.assign(new Error('Codex RPC failed (-32602)'), { rpcCode: -32602, inputErrorCode: 'input_too_large' });
      }
    },
  });
  const adapter3 = createAdapter(FakeLlmAdapter, { open: async () => mock3.client });
  await assert.rejects(collect(adapter3.stream(baseOptions())), err => {
    assert.equal(err.code, 'CONTEXT_WINDOW_EXCEEDED');
    assert.deepEqual(err.failure, { message: err.message, code: 'CONTEXT_WINDOW_EXCEEDED' });
    assert.match(err.message, /CLI length limit/);
    return true;
  });
});

test('invalidateCatalog preserves lastGood models on degraded/empty custom-provider refresh, does not lock cold degraded fallback, and accepts omitted inputModalities', async () => {
  // 1. After healthy discovery, invalidateCatalog() (/codex-cli-status) + failing or empty model/list preserves prior models.
  let mode = 'healthy';
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() {
      return mockClient({
        account: { type: 'apiKey' },
        config: { modelProvider: 'OpenAI', model: 'gpt-6-astra' },
        onRequest(method) {
          if (method !== 'model/list') return;
          if (mode === 'healthy') {
            return {
              data: [
                { model: 'gpt-6.2-sol', inputModalities: ['text', 'image'] },
                { model: 'gpt-6-astra' }, // omitted inputModalities defaults to ['text', 'image']
              ],
              nextCursor: null,
            };
          }
          if (mode === 'empty') return { data: [], nextCursor: null };
          const err = new Error('transient gateway error');
          err.code = 'CODEX_REQUEST_REJECTED';
          throw err;
        },
      }).client;
    },
  });
  const initial = await adapter.listModels();
  assert.deepEqual(initial.map(m => m.id), ['gpt-6.2-sol', 'gpt-6-astra']);
  assert.deepEqual(initial[1].inputModalities, ['text', 'image']);

  // Simulate /codex-cli-status invalidating cache when model/list transiently throws: must keep gpt-6.2-sol!
  mode = 'throw';
  adapter.invalidateCatalog();
  assert.deepEqual((await adapter.listModels()).map(m => m.id), ['gpt-6.2-sol', 'gpt-6-astra']);

  // Simulate /codex-cli-status when model/list returns empty []: must still keep gpt-6.2-sol!
  mode = 'empty';
  adapter.invalidateCatalog();
  assert.deepEqual((await adapter.listModels()).map(m => m.id), ['gpt-6.2-sol', 'gpt-6-astra']);

  // 2. Cold start degraded failure is NOT cached for 60s — immediate next listModels() retries and recovers.
  let coldCall = 0;
  const coldAdapter = createAdapter(FakeLlmAdapter, {
    async open() {
      coldCall++;
      return mockClient({
        account: { type: 'apiKey' },
        config: { modelProvider: 'OpenAI', model: 'gpt-6-astra' },
        onRequest(method) {
          if (method !== 'model/list') return;
          if (coldCall === 1) {
            const err = new Error('cold transient error');
            err.code = 'CODEX_REQUEST_REJECTED';
            throw err;
          }
          return {
            data: [
              { model: 'gpt-6.2-sol', inputModalities: ['text', 'image'] },
              { model: 'gpt-6-astra', inputModalities: ['text', 'image'] },
            ],
            nextCursor: null,
          };
        },
      }).client;
    },
  });
  assert.deepEqual((await coldAdapter.listModels()).map(m => m.id), ['gpt-6-astra']);
  assert.deepEqual((await coldAdapter.listModels()).map(m => m.id), ['gpt-6.2-sol', 'gpt-6-astra']);
  assert.equal(coldCall, 2);
});

test('turn errors map server and transport failures to stable retry codes', async () => {
  const cases = [
    ['serverOverloaded', 'SERVER', /server is overloaded/],
    [{ httpConnectionFailed: { httpStatusCode: 503 } }, 'TRANSPORT', /lost its connection/],
  ];
  for (const [info, code, pattern] of cases) {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => mock.emit({
          method: 'turn/completed',
          params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', items: [], error: { codexErrorInfo: info } } },
        }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
    await assert.rejects(collect(adapter.stream(baseOptions())), err => {
      assert.equal(err.code, code);
      assert.match(err.message, pattern);
      assert.deepEqual(err.failure, { message: err.message, code });
      return true;
    });
  }
});

test('turn errors map new CodexErrorInfo variants to stable codes', async () => {
  const cases = [
    ['responseStreamConnectionFailed', 'TRANSPORT', /lost its connection/],
    ['responseTooManyFailedAttempts', 'TRANSPORT', /lost its connection/],
    ['modelNotFound', 'CODEX_MODEL_NOT_FOUND', /Selected model is unavailable/],
    ['badRequest', 'CODEX_REQUEST_REJECTED', /rejected the request/],
    ['policyCapacityUnavailable', 'CODEX_UNAVAILABLE', /unavailable/],
    ['flexUnavailable', 'CODEX_UNAVAILABLE', /unavailable/],
    ['threadRollbackFailed', 'CODEX_THREAD_ROLLBACK', /rollback failed/],
    ['inferenceHookDenied', 'CODEX_HOOK_DENIED', /inference hook denied/],
    ['apiKeySpendLimitExceeded', 'RATE_LIMIT', /usage or rate limit/],
    ['projectSpendLimitExceeded', 'RATE_LIMIT', /usage or rate limit/],
    ['organizationSpendLimitExceeded', 'RATE_LIMIT', /usage or rate limit/],
    ['cyberPolicy', 'CODEX_POLICY_VIOLATION', /policy violation/],
    ['bioPolicy', 'CODEX_POLICY_VIOLATION', /policy violation/],
    ['misalignmentPolicyViolation', 'CODEX_POLICY_VIOLATION', /policy violation/],
    [{ activeTurnNotSteerable: { turnKind: 'review' } }, 'CODEX_TURN_NOT_STEERABLE', /could not steer/],
  ];
  for (const [info, code, pattern] of cases) {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => mock.emit({
          method: 'turn/completed',
          params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', items: [], error: { codexErrorInfo: info } } },
        }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
    await assert.rejects(collect(adapter.stream(baseOptions())), err => {
      assert.equal(err.code, code);
      assert.match(err.message, pattern);
      assert.deepEqual(err.failure, { message: err.message, code });
      return true;
    });
  }
});

test('unmapped codexErrorInfo falls back to CODEX_TURN_FAILED', async () => {
  for (const transport of ['sse', 'auto', 'websocket']) {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => mock.emit({
          method: 'turn/completed',
          params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', items: [], error: { message: 'boom', codexErrorInfo: 'someBrandNewCode' } } },
        }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const open = async () => mock.client;
    open.preferences = () => ({ transport });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    await assert.rejects(collect(adapter.stream(baseOptions())), err => {
      assert.equal(err.failure.code, 'CODEX_TURN_FAILED');
      assert.equal(err.code, 'CODEX_TURN_FAILED');
      assert.match(err.message, /did not complete the turn/);
      assert.match(err.message, /boom/);
      assert.doesNotMatch(err.message, /quota|sign-in|selected model/i);
      if (transport === 'websocket') assert.match(err.message, /explicit WebSocket.*does not fall back to SSE/);
      else assert.doesNotMatch(err.message, /WebSocket|SSE/);
      return true;
    });
  }
});

test('default turnError appends sanitized CLI message and additionalDetails', async () => {
  const cases = [
    { message: '\x1B[31mError:\x1B[0m Something went wrong\twith control\n chars', additionalDetails: 'more info', expected: /Error: Something went wrong with control chars more info/ },
    { message: 'x'.repeat(300), expected: /^x{200}$/ },
    { message: `retry http://127.0.0.1:1/mcp/${'ab'.repeat(24)}`, additionalDetails: 'x-api-key: fixture-a "api_key": "fixture-b"', expected: /^retry http:\/\/127\.0\.0\.1:1\/mcp\/\[redacted\] x-api-key: \[redacted\] "api_key": "\[redacted\]"$/ },
  ];
  for (const { message, additionalDetails, expected } of cases) {
    const mock = mockClient({
      async onRequest(reqMethod) {
        if (reqMethod !== 'turn/start') return;
        queueMicrotask(() => mock.emit({
          method: 'turn/completed',
          params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', items: [], error: { message, additionalDetails, codexErrorInfo: 'someBrandNewCode' } } },
        }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
    await assert.rejects(collect(adapter.stream(baseOptions())), err => {
      assert.equal(err.code, 'CODEX_TURN_FAILED');
      assert.match(err.message, /did not complete the turn/);
      assert.equal(err.message.includes('\x1B'), false);
      assert.equal(err.message.length <= 300, true);
      assert.equal(err.failure.message, err.message);
      const detail = err.message.slice(err.message.indexOf(': ') + 2);
      assert.match(detail, expected);
      return true;
    });
  }
});

test('interrupted turn and thread/closed map to dedicated codes', async () => {
  const interruptedMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => interruptedMock.emit({
        method: 'turn/completed',
        params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'interrupted', items: [] } },
      }));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const interruptedAdapter = createAdapter(FakeLlmAdapter, { async open() { return interruptedMock.client; } });
  await assert.rejects(collect(interruptedAdapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'CODEX_TURN_INTERRUPTED');
    assert.match(err.message, /interrupted the turn/);
    assert.deepEqual(err.failure, { message: err.message, code: 'CODEX_TURN_INTERRUPTED' });
    return true;
  });

  const closedMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => closedMock.emit({ method: 'thread/closed', params: { threadId: 'thr_1' } }));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const closedAdapter = createAdapter(FakeLlmAdapter, { async open() { return closedMock.client; } });
  await assert.rejects(collect(closedAdapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'CODEX_THREAD_CLOSED');
    assert.match(err.message, /closed the thread/);
    assert.deepEqual(err.failure, { message: err.message, code: 'CODEX_THREAD_CLOSED' });
    return true;
  });
});

test('stream close and empty completion carry STREAM_CLOSED and EMPTY_RESPONSE codes', async () => {
  const closedMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => closedMock.closeWith(new Error('Codex subprocess exited')));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const closedAdapter = createAdapter(FakeLlmAdapter, { async open() { return closedMock.client; } });
  await assert.rejects(collect(closedAdapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'STREAM_CLOSED');
    assert.match(err.message, /exited before completing the turn/);
    assert.deepEqual(err.failure, { message: err.message, code: 'STREAM_CLOSED' });
    return true;
  });

  const pluginMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => pluginMock.closeWith(Object.assign(new Error('plugin interrupted'), { code: 'CODEX_PLUGIN_INTERRUPTED' })));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const pluginAdapter = createAdapter(FakeLlmAdapter, { async open() { return pluginMock.client; } });
  await assert.rejects(collect(pluginAdapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'CODEX_PLUGIN_INTERRUPTED');
    assert.deepEqual(err.failure, { message: 'plugin interrupted', code: 'CODEX_PLUGIN_INTERRUPTED' });
    assert.equal(pluginMock.requests.filter(r => r.method === 'turn/start').length, 1, 'plugin interruption must not replay turn/start');
    return true;
  });

  const tailMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => tailMock.closeWith(Object.assign(new Error('Codex subprocess exited'), { stderrTail: `error: not signed in /bili-relay/${'ab'.repeat(24)}/responses` })));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const tailAdapter = createAdapter(FakeLlmAdapter, { async open() { return tailMock.client; } });
  await assert.rejects(collect(tailAdapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'STREAM_CLOSED');
    assert.equal(err.message, 'Codex exited before completing the turn. Check your CLI sign-in and quota. (error: not signed in /bili-relay/[redacted]/responses)');
    assert.equal(err.failure.message, err.message);
    return true;
  });

  const emptyMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => emptyMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } }));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const emptyAdapter = createAdapter(FakeLlmAdapter, { async open() { return emptyMock.client; } });
  await assert.rejects(collect(emptyAdapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'EMPTY_RESPONSE');
    assert.match(err.message, /completed without an answer/);
    assert.doesNotMatch(err.message, /quota/i);
    return true;
  });
});

test('plugin lifetime interruption retries only safe fresh input', async () => {
  const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
  const systemPrompt = text => ({ role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] });
  const file = { type: 'file', attachment: { attachmentId: 'file-1', name: 'notes.txt', bytes: 4 } };
  const interruptedOpen = async () => { throw Object.assign(new Error('plugin interrupted'), { code: 'CODEX_PLUGIN_INTERRUPTED' }); };
  const reject = (adapter, options, code) => assert.rejects(collect(adapter.stream(baseOptions(options))), { code });
  const interruptedAdapter = createAdapter(FakeLlmAdapter, { open: interruptedOpen });
  for (const [sessionId, messages, code] of [
    ['fresh-real-session', [user('hello')], 'CODEX_PLUGIN_INTERRUPTED_UNSENT'],
    ['fresh-real-session-with-reminder', [
      { ...user('hello'), source: { kind: 'user' } },
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>snapshot</system-reminder>' }] },
    ], 'CODEX_PLUGIN_INTERRUPTED_UNSENT'],
    ['fresh-real-session-with-system-prompt', [systemPrompt('system'), user('hello')], 'CODEX_PLUGIN_INTERRUPTED_UNSENT'],
    ['fresh-real-session-with-system-snapshot-and-reminder', [
      systemPrompt('system'),
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'snapshot' }] },
      user('hello'),
    ], 'CODEX_PLUGIN_INTERRUPTED_UNSENT'],
    ['fresh-real-session-with-attachment', [{ ...user('hello'), content: [{ type: 'text', text: 'hello' }, file] }], 'CODEX_PLUGIN_INTERRUPTED'],
    ['fresh-real-session-with-batch', [user('first'), user('second')], 'CODEX_PLUGIN_INTERRUPTED'],
    ['fresh-real-session-crosses-developer', [systemPrompt('system'), { role: 'developer', content: [{ type: 'text', text: 'do not cross' }] }, user('hello')], 'CODEX_PLUGIN_INTERRUPTED'],
    ['fresh-real-session-after-tool', [
      user('first'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'done' }] },
      user('second'),
    ], 'CODEX_PLUGIN_INTERRUPTED'],
  ]) await reject(interruptedAdapter, { sessionId, messages }, code);

  const lifetime = new AbortController();
  const lifetimeReason = new DOMException('plugin stopped during startup', 'AbortError');
  lifetime.abort(lifetimeReason);
  const rawTextStep = () => ({ agent: { session: { deriveMessages: () => [user('hello')] } } });
  const lifetimeAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => { throw lifetime.signal.reason; }, lifetimeSignal: lifetime.signal, enterStep: rawTextStep,
  });
  await reject(lifetimeAdapter, { sessionId: 'real-lifetime-session', messages: [user('hello')] }, 'CODEX_PLUGIN_INTERRUPTED_UNSENT');

  const startupClient = mockClient();
  const startupLifetime = new AbortController();
  const startupReason = new DOMException('plugin stopped after open', 'AbortError');
  const startupAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => { startupLifetime.abort(startupReason); return startupClient.client; },
    lifetimeSignal: startupLifetime.signal,
  });
  await reject(startupAdapter, { sessionId: 'open-returned-lifetime-session', messages: [user('hello')] }, 'CODEX_PLUGIN_INTERRUPTED_UNSENT');
  assert.equal(startupClient.requests.some(request => request.method === 'account/read'), false);

  const ordinaryAbortAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => { throw new DOMException('ordinary startup abort', 'AbortError'); },
  });
  await assert.rejects(collect(ordinaryAbortAdapter.stream(baseOptions({ sessionId: 'ordinary-abort-session' }))), { name: 'AbortError' });

  const projectedFileAdapter = createAdapter(FakeLlmAdapter, {
    open: interruptedOpen,
    enterStep: () => ({ agent: { session: { deriveMessages: () => [{ role: 'user', content: [file] }] } } }),
  });
  await reject(projectedFileAdapter, {
    sessionId: 'projected-file-session', messages: [user('[File "notes.txt" (4 bytes)]')],
  }, 'CODEX_PLUGIN_INTERRUPTED');

  const projectedSystemFileAdapter = createAdapter(FakeLlmAdapter, {
    open: interruptedOpen,
    enterStep: () => ({ agent: { session: { deriveMessages: () => [{ ...systemPrompt('system'), content: [file] }, user('hello')] } } }),
  });
  await reject(projectedSystemFileAdapter, {
    sessionId: 'projected-system-file-session', messages: [systemPrompt('system'), user('hello')],
  }, 'CODEX_PLUGIN_INTERRUPTED');

  const asyncLifetime = new AbortController();
  const asyncReason = new DOMException('plugin stopped after catalog await', 'AbortError');
  let modelListCalls = 0;
  const asyncMock = mockClient({ onRequest: async method => {
    if (method === 'model/list') {
      modelListCalls++;
      await Promise.resolve();
      asyncLifetime.abort(asyncReason);
      return { data: [{ model: 'gpt-5-codex', inputModalities: ['text', 'image'] }], nextCursor: null };
    }
  } });
  const asyncAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => asyncMock.client,
    lifetimeSignal: asyncLifetime.signal,
  });
  await reject(asyncAdapter, { sessionId: 'async-lifetime-session', messages: [user('hello')] }, 'CODEX_PLUGIN_INTERRUPTED_UNSENT');
  assert.equal(modelListCalls, 1);
  assert.equal(asyncMock.requests.some(request => request.method === 'model/list'), true);
  assert.equal(asyncMock.requests.some(request => request.method === 'thread/start'), false);

  const attemptedMock = mockClient({
    async onRequest(method) {
      if (method === 'thread/start') throw Object.assign(new Error('plugin interrupted'), { code: 'CODEX_PLUGIN_INTERRUPTED' });
    },
  });
  const attemptedAdapter = createAdapter(FakeLlmAdapter, { async open() { return attemptedMock.client; } });
  await reject(attemptedAdapter, { sessionId: 'attempted-real-session', messages: [user('hello')] }, 'CODEX_PLUGIN_INTERRUPTED');
  assert.equal(attemptedMock.requests.some(request => request.method === 'thread/start'), true);

  const toolLifetime = new AbortController();
  const toolReason = new DOMException('plugin stopped with tools', 'AbortError');
  toolLifetime.abort(toolReason);
  const toolAdapter = createAdapter(FakeLlmAdapter, {
    open: async () => { throw toolReason; }, lifetimeSignal: toolLifetime.signal,
  });
  await reject(toolAdapter, { sessionId: 'tool-real-session', messages: [user('hello')], tools: [toolSchema()] }, 'CODEX_PLUGIN_INTERRUPTED');
});

test('closed error with a non-STREAM_CLOSED code keeps its code and message', async () => {
  const timeoutMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => timeoutMock.closeWith(Object.assign(new Error('Codex request timed out'), { code: 'TIMEOUT' })));
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return timeoutMock.client; } });
  await assert.rejects(collect(adapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'TIMEOUT');
    assert.match(err.message, /Codex request timed out/);
    assert.deepEqual(err.failure, { message: err.message, code: 'TIMEOUT' });
    return true;
  });
});

test('protocol failures report the triggering detail', async () => {
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mockClient({ turn: {} }).client; } });
  await assert.rejects(collect(adapter.stream(baseOptions())), err => {
    assert.equal(err.code, 'CODEX_PROTOCOL_MISMATCH');
    assert.match(err.message, /Unexpected Codex turn data \(turn\/start without a turn id\)/);
    assert.deepEqual(err.failure, { message: err.message, code: 'CODEX_PROTOCOL_MISMATCH' });
    return true;
  });
});

test('readCodexModelsCache parses the CLI catalog cache', async () => {
  const { readCodexModelsCache } = await import('../src/adapter.js');
  const dir = await mkdtemp(join(tmpdir(), 'codex-cache-'));
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2 Sol',
          description: 'Strong',
          input_modalities: ['text', 'image'],
          context_window: 400000,
          supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'high', description: 'Deep' }],
          default_reasoning_level: 'high',
          visibility: 'list',
        },
        { slug: 'gpt-6-fat', display_name: 'FAT', input_modalities: ['text'], visibility: 'hidden' },
        { slug: 'gpt-6-snake-priority', display_name: 'Snake Priority', input_modalities: ['text'], service_tiers: [{ id: 'priority', name: 'Fast' }] },
        { slug: 'gpt-6-snake-fast', display_name: 'Snake Fast', input_modalities: ['text'], service_tiers: [{ id: 'fast', name: 'Fast' }] },
        { slug: 'gpt-6-standard-only', display_name: 'Standard Only', input_modalities: ['text'], service_tiers: [{ id: 'standard', name: 'Standard' }] },
      ],
    }));
    const models = await readCodexModelsCache(dir);
    assert.equal(models.size, 5);
    assert.deepEqual(models.get('gpt-6.2-sol'), {
      provider: PROVIDER,
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2 Sol',
      description: 'Strong',
      inputModalities: ['text', 'image'],
      fastTier: 'priority',
      context: { contextWindow: 400000 },
      badge: { tone: 'neutral', text: { zh: '窗口 400k', en: 'Window 400k' } },
      reasoning: {
        efforts: [
          { id: 'low', name: 'low', description: 'Fast' },
          { id: 'high', name: 'high', description: 'Deep' },
        ],
        defaultEffort: 'high',
      },
    });
    assert.equal(models.get('gpt-6-fat').hidden, true);
    assert.equal(models.get('gpt-6-snake-priority').fastTier, 'priority');
    assert.equal(models.get('gpt-6-snake-fast').fastTier, 'fast');
    assert.equal(models.get('gpt-6-standard-only').fastTier, 'priority', 'rows without a Fast tier still request priority');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('custom provider falling back to the CLI model cache lists only visible models', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cache-'));
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', input_modalities: ['text', 'image'] },
        { slug: 'gpt-6.2-sol-cache-hide', display_name: 'GPT-6.2 Sol Cache Hide', input_modalities: ['text'], visibility: 'hide' },
      ],
    }));
    const mock = mockClient({
      config: { modelProvider: 'OpenAI', model: 'gpt-6-astra' },
      async onRequest(method) {
        if (method !== 'model/list') return;
        return { data: [{ model: 'gpt-6-astra', displayName: 'GPT-6 Astra', inputModalities: ['text'] }], nextCursor: null };
      },
    });
    const open = async () => mock.client;
    open.codexHome = () => dir;
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const ids = (await adapter.listModels()).map(m => m.id).sort();
    assert.deepEqual(ids, ['gpt-6-astra', 'gpt-6.2-sol']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('builtin provider keeps the live catalog without the CLI cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cache-'));
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', input_modalities: ['text', 'image'] }],
    }));
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'model/list') return;
        return { data: [{ model: 'gpt-5-codex', displayName: 'GPT-5 Codex', inputModalities: ['text'] }], nextCursor: null };
      },
    });
    const open = async () => mock.client;
    open.codexHome = () => dir;
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const ids = (await adapter.listModels()).map(m => m.id);
    assert.deepEqual(ids, ['gpt-5-codex']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cache badges are display-only and same-model; raw context and live/receipt values stay unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-window-'));
  try {
    const row = (slug, context_window, max_context_window, effective_context_window_percent) =>
      ({ slug, display_name: slug, input_modalities: ['text'], visibility: 'list', context_window, max_context_window, effective_context_window_percent });
    const rows = [
      ['gpt-6.3-astra', 272000, 872000, 95], ['gpt-6.2-sol', 500000, 872000, 95],
      ['clamped', 1000000, 872000, 95], ['only-max', undefined, 872000, 95],
      ['bad-ratio', 128000, 500000, 0], ['no-ratio', 256000, 500000],
      ['override-me', 272000, 872000, 95], ['live-cfg', 272000, 300000, 95], ['unknown-window'],
    ];
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({ models: rows.map(args => row(...args)) }));
    const cached = await readCodexModelsCache(dir);
    assert.deepEqual(Object.fromEntries([...cached].map(([id, m]) => [id, [m.context?.contextWindow, m.badge?.text?.zh]])), {
      'gpt-6.3-astra': [272000, '可用 258.4k'], 'gpt-6.2-sol': [500000, '可用 475k'],
      clamped: [1000000, '可用 828.4k'], 'only-max': [872000, '可用 828.4k'],
      'bad-ratio': [128000, '窗口 128k'], 'no-ratio': [256000, '窗口 256k'],
      'override-me': [272000, '可用 258.4k'], 'live-cfg': [272000, '可用 258.4k'], 'unknown-window': [undefined, undefined],
    });

    let config, catalog;
    const open = async () => mockClient({
      config,
      onRequest(method) {
        if (method !== 'model/list') return;
        if (catalog) return { data: catalog, nextCursor: null };
        throw Object.assign(new Error('rejected'), { code: 'CODEX_REQUEST_REJECTED' });
      },
    }).client;
    open.codexHome = () => dir;
    const make = () => createAdapter(FakeLlmAdapter, { open });

    // Builtin cache is trusted for display; context keeps baseline live/config/cache priority.
    config = { modelProvider: 'openai', model: 'live-cfg', modelContextWindow: 900000 };
    catalog = [
      { model: 'live-plain', inputModalities: ['text'], contextWindow: 500000, effective_context_window_percent: 50 },
      { model: 'live-cfg', displayName: 'Live Config', inputModalities: ['text'] },
      { model: 'gpt-6.3-astra', displayName: 'Astra', inputModalities: ['text'] },
      { model: 'gpt-6.2-sol', displayName: 'Sol', inputModalities: ['text'] },
      { model: 'unknown-window', displayName: 'Unknown', inputModalities: ['text'] },
    ];
    const official = make();
    const badges = async adapter => Object.fromEntries((await adapter.listModels())
      .filter(m => m.badge).map(m => [m.id, m.badge.text.zh]));
    const contextOf = async (adapter, id) => (await adapter.resolveModel(PROVIDER, id)).context?.contextWindow;
    assert.deepEqual(await badges(official), {
      'live-plain': '窗口 500k', 'live-cfg': '可用 285k', 'gpt-6.3-astra': '可用 258.4k', 'gpt-6.2-sol': '可用 475k',
    });
    assert.equal('badge' in (await official.listModels()).find(m => m.id === 'unknown-window'), false);
    assert.deepEqual(await Promise.all(['live-plain', 'live-cfg', 'gpt-6.3-astra', 'gpt-6.2-sol', 'unknown-window']
      .map(id => contextOf(official, id))), [500000, 900000, 272000, 500000, undefined]);
    assert.equal('badge' in await official.resolveModel(PROVIDER, 'gpt-6.3-astra'), false);
    await official.dispose();

    // Returning to trusted openai may use its own disk cache even when a custom provider had the same slug.
    config = { modelProvider: 'provider-x', model: 'x-model' };
    catalog = [{ model: 'gpt-6.3-astra', displayName: 'Astra', inputModalities: ['text'], contextWindow: 700000 }];
    const returned = make();
    assert.equal(await contextOf(returned, 'gpt-6.3-astra'), 700000);
    config = { modelProvider: 'openai', model: 'other-model' };
    catalog = [{ model: 'gpt-6.3-astra', displayName: 'Astra', inputModalities: ['text'] }];
    returned.invalidateCatalog();
    assert.deepEqual(await badges(returned), { 'gpt-6.3-astra': '可用 258.4k' });
    assert.equal(await contextOf(returned, 'gpt-6.3-astra'), 272000);
    await returned.dispose();

    // Cold-start custom cache cannot lend badges; only current same-model config labels itself.
    config = { modelProvider: 'sub2api', model: 'override-me', modelContextWindow: 900000 };
    catalog = null;
    const custom = make();
    assert.deepEqual(await badges(custom), { 'override-me': '窗口 900k' });
    assert.equal('badge' in (await custom.listModels()).find(m => m.id === 'gpt-6.3-astra'), false);
    assert.equal(await contextOf(custom, 'override-me'), 272000);
    config = { modelProvider: 'sub2api', model: 'live-cfg', modelContextWindow: 900000 };
    custom.invalidateCatalog();
    assert.deepEqual(await badges(custom), { 'live-cfg': '窗口 900k' });
    assert.deepEqual(await Promise.all(['override-me', 'live-cfg'].map(id => contextOf(custom, id))), [272000, 272000]);
    await custom.dispose();

    // Same-provider model change strips old context/badge but keeps Fast tier.
    config = { modelProvider: 'provider-c', model: 'c1' };
    catalog = [{ model: 'shared-fast', displayName: 'Fast', inputModalities: ['text'], contextWindow: 400000, serviceTiers: [{ id: 'fast', name: 'Fast' }] }];
    const same = make();
    await same.listModels();
    config = { modelProvider: 'provider-c', model: 'c2' };
    catalog = null;
    same.invalidateCatalog();
    await same.listModels();
    assert.equal((await same.catalog()).models.get('shared-fast').fastTier, 'fast');
    assert.equal('context' in (await same.catalog()).models.get('shared-fast'), false);
    await same.dispose();

    // Foreign provider fallback keeps no old context/badge and is not cache-backfilled.
    config = { modelProvider: 'provider-a', model: 'a-model' };
    catalog = [{ model: 'shared-model', displayName: 'Shared', inputModalities: ['text'], contextWindow: 400000 }];
    const foreign = make();
    assert.deepEqual((await foreign.resolveModel(PROVIDER, 'shared-model')).context, { contextWindow: 400000 });
    config = { modelProvider: 'provider-b', model: 'b-model', modelContextWindow: 300000 };
    catalog = null;
    foreign.invalidateCatalog();
    const foreignList = await foreign.listModels();
    assert.equal('badge' in foreignList.find(m => m.id === 'shared-model'), false);
    assert.equal(foreignList.find(m => m.id === 'b-model').badge.text.zh, '窗口 300k');
    assert.equal('context' in await foreign.resolveModel(PROVIDER, 'shared-model'), false);
    assert.deepEqual((await foreign.resolveModel(PROVIDER, 'b-model')).context, { contextWindow: 300000 });
    assert.equal('context' in await foreign.resolveModel(PROVIDER, 'private-unlisted'), false);
    config = { modelProvider: 'provider-a', model: 'a-model' };
    catalog = [{ model: 'shared-model', displayName: 'Shared', inputModalities: ['text'], contextWindow: 400000 }];
    foreign.invalidateCatalog();
    assert.deepEqual((await foreign.resolveModel(PROVIDER, 'shared-model')).context, { contextWindow: 400000 });
    assert.equal((await foreign.listModels()).find(m => m.id === 'shared-model').badge.text.zh, '窗口 400k');
    await foreign.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('native compaction during async image preparation stops parked reuse before turn/start, reply, or steer', async () => {
  const compact = ({ mock }) => mock.emit({ method: 'thread/compacted', params: { threadId: 'thr_1' } });
  const cases = [
    { kind: 'idle', trigger: compact, code: 'CODEX_THREAD_COMPACTED' },
    { kind: 'dynamic', trigger: compact, code: 'CODEX_THREAD_COMPACTED' },
    { kind: 'dynamic', trigger: ({ mock }) => mock.emit({ method: 'thread/closed', params: { threadId: 'thr_1' } }), code: 'CODEX_THREAD_CLOSED' },
    { kind: 'idle', trigger: async ({ mock }) => { mock.closeWith(Object.assign(new Error('Codex request timed out'), { code: 'TIMEOUT' })); await Promise.resolve(); }, code: 'TIMEOUT' },
    { kind: 'idle', abort: true, trigger: ({ mock, ac }) => { compact({ mock }); ac.abort(); }, code: 'CODEX_TURN_INTERRUPTED' },
  ];
  for (const { kind, trigger, code, abort } of cases) {
    const ac = new AbortController();
    let opens = 0, reads = 0;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        if (kind === 'dynamic') {
          return steerStart(m => m.emitToolCall({ id: 'req_1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 'read_file', arguments: '{"path":"a.txt"}' } }))(mock);
        }
        return answerTurn()(mock);
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, {
      async open() { opens++; return mock.client; },
      toolBatchSettleMs: 0,
      toolBatchMaxMs: 0,
      getAttachments: () => ({
        async readImageRequest() {
          reads++;
          await trigger({ mock, ac });
          return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
        },
      }),
    });
    const opts = { sessionId: 'sess_async', ...(kind === 'dynamic' ? { tools: [toolSchema('read_file')] } : {}) };
    const first = await collect(adapter.stream(baseOptions(opts)));
    if (kind === 'dynamic') assert.equal(first.at(-1).reason.kind, 'tool-calls');
    const image = imageBlock({ attachmentId: 'img', mediaType: 'image/png' });
    const messages = kind === 'idle'
      ? [...baseOptions().messages, { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] },
          { role: 'user', content: [{ type: 'text', text: 'look' }, image] }]
      : [...baseOptions().messages,
          { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
          { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: [image] },
          { role: 'user', content: [{ type: 'text', text: 'after' }] }];
    const run = collect(adapter.stream(baseOptions({ ...opts, ...(abort ? { signal: ac.signal } : {}), messages })));
    await assert.rejects(run, err => {
      assert.equal(err.code, code);
      assert.deepEqual(err.failure, { message: err.message, code });
      return true;
    });
    assert.deepEqual({
      opens, reads,
      threadStarts: mock.requests.filter(r => r.method === 'thread/start').length,
      turnStarts: mock.requests.filter(r => r.method === 'turn/start').length,
      replies: mock.toolReplies.length,
      steers: mock.requests.filter(r => r.method === 'turn/steer').length,
      closeCalls: mock.closeCalls,
    }, { opens: 1, reads: 1, threadStarts: 1, turnStarts: 1, replies: 0, steers: 0, closeCalls: 1 });
    await adapter.dispose();
    assert.equal(mock.closeCalls, 1);
  }
});

test('native compaction or lifetime stop after a tool reply stops remaining replies and steering', async () => {
  const tools = [toolSchema('read_file')];
  for (const { calls, extra, lifetime } of [{ calls: 1, extra: false }, { calls: 2, extra: true },
    { calls: 1, extra: false, lifetime: true }, { calls: 2, extra: true, lifetime: true }]) {
    const life = new AbortController();
    const mock = mockClient({
      async onRequest(method, params) {
        if (method === 'turn/start') {
          queueMicrotask(() => {
            for (let i = 1; i <= calls; i++) {
              mock.emitToolCall({ id: `req_${i}`, params: { threadId: 'thr_1', turnId: 'turn_1', callId: `c${i}`, tool: 'read_file', arguments: '{"path":"a.txt"}' } });
            }
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
        if (method === 'turn/steer') return { turnId: params.expectedTurnId };
      },
      onToolReply({ totalReplies }) {
        if (totalReplies === 1) {
          if (lifetime) life.abort();
          else mock.emit({ method: 'thread/compacted', params: { threadId: 'thr_1' } });
        }
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, {
      open: async () => mock.client,
      lifetimeSignal: life.signal,
      toolBatchSettleMs: 5,
      toolBatchMaxMs: 50,
    });
    const first = await collect(adapter.stream(baseOptions({ sessionId: 'sess_reply_compact', tools })));
    assert.equal(first.at(-1).reason.kind, 'tool-calls');
    const ids = Array.from({ length: calls }, (_, i) => `c${i + 1}`);
    const messages = [
      ...baseOptions().messages,
      { role: 'assistant', content: ids.map(id => ({ type: 'tool-call', id, name: 'read_file', arguments: '{"path":"a.txt"}' })) },
      ...ids.map(id => ({ role: 'tool', toolCallId: id, toolName: 'read_file', content: [{ type: 'text', text: 'ok' },
        { type: 'image', attachment: { attachmentId: 'img' }, url: 'data:image/png;base64,QQ==' }, { type: 'image' }] })),
      ...(extra ? [{ role: 'user', content: [{ type: 'text', text: 'after tools' }] }] : []),
    ];
    await assert.rejects(collect(adapter.stream(baseOptions({ sessionId: 'sess_reply_compact', tools, messages }))), err => {
      const code = lifetime ? 'CODEX_PLUGIN_INTERRUPTED' : 'CODEX_THREAD_COMPACTED';
      assert.equal(err.code, code);
      assert.deepEqual(err.failure, { message: err.message, code });
      return true;
    });
    assert.deepEqual({
      threadStarts: mock.requests.filter(r => r.method === 'thread/start').length,
      replyIds: mock.toolReplies.map(r => r.id),
      steers: mock.requests.filter(r => r.method === 'turn/steer').length,
      closeCalls: mock.closeCalls,
    }, { threadStarts: 1, replyIds: ['req_1'], steers: 0, closeCalls: 1 });
    assert.ok(mock.toolReplies[0].result.contentItems.some(item => item.type === 'inputImage' && item.imageUrl === 'data:image/png;base64,QQ=='));
    assert.ok(mock.toolReplies[0].result.contentItems.some(item => item.type === 'inputText' && item.text === '[image unavailable]'));
    await adapter.dispose();
    assert.equal(mock.closeCalls, 1);
  }
});

test('a steer whose attachment read observes compaction returns false and sends no RPC', { timeout: 1000 }, async () => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const fx = steerHarness({
    message: { role: 'user', content: [imageBlock({ attachmentId: 'img', mediaType: 'image/png' })] },
    start: () => ({ turn: { id: 'turn_1', status: 'inProgress', items: [] } }),
    attachments: () => ({ async readImageRequest() { reads++; return await gate.promise; } }),
    afterBind: fx => {
      fx.mock.emit({ method: 'thread/compacted', params: { threadId: 'thr_1' } });
      gate.resolve({ mediaType: 'image/png', data: new Uint8Array([1]) });
    },
  });
  const run = collect(fx.adapter.stream(baseOptions({ sessionId: 'sess_steer_compact' })));
  await gate.promise;
  assert.equal(await fx.pending, false);
  // Nothing has been emitted yet, so the steer was not sealed; only compaction can suppress it.
  fx.mock.emit(answerDelta());
  fx.mock.emit(answerCompleted());
  const chunks = await run;
  assert.equal(reads, 1);
  assert.equal(fx.mock.requests.some(r => r.method === 'turn/steer'), false);
  assert.equal(fx.mock.requests.filter(r => r.method === 'turn/start').length, 1);
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  await fx.adapter.dispose();
});

test('lifetime stops an unprepared live steer but preserves an already-sent receipt', { timeout: 1000 }, async () => {
  for (const sent of [false, true]) {
    const life = new AbortController(), receipt = Promise.withResolvers(), requested = Promise.withResolvers(), bound = Promise.withResolvers();
    const fx = steerHarness({
      lifetimeSignal: life.signal,
      afterBind() { bound.resolve(); },
      start: () => ({ turn: { id: 'turn_1', status: 'inProgress', items: [] } }),
      ...(sent ? {} : {
        message: { role: 'user', content: [imageBlock({ attachmentId: 'img', mediaType: 'image/png' })] },
        attachments: () => ({ async readImageRequest() { life.abort(); return { mediaType: 'image/png', data: new Uint8Array([1]) }; } }),
      }),
      steer() { life.abort(); requested.resolve(); return receipt.promise; },
    });
    const run = collect(fx.adapter.stream(baseOptions({ sessionId: 'life-steer' })));
    if (sent) {
      await requested.promise;
      receipt.resolve({ turnId: 'turn_1' });
    }
    // Binding follows turn/start; wait for the live callback to settle.
    await bound.promise;
    assert.equal(await fx.pending, sent);
    assert.equal(fx.mock.requests.filter(r => r.method === 'turn/steer').length, sent ? 1 : 0);
    fx.mock.emit(answerDelta());
    fx.mock.emit(answerCompleted());
    assert.equal((await run).at(-1).reason.kind, 'stop');
    await fx.adapter.dispose();
  }
});

test('session lock is taken before inspection awaits, rejects concurrent work before enterStep/open, and releases at finish before the old iterator returns', async () => {
  const gate = Promise.withResolvers(), reached = Promise.withResolvers();
  let pendingInspect = gate.promise, opens = 0;
  const enters = [];
  const open = async () => { opens++; return answeringMockClient({ uniqueTurnIds: true }).client; };
  open.inspectCodexHome = async () => {
    if (!pendingInspect) return;
    const wait = pendingInspect;
    pendingInspect = null;
    reached.resolve();
    await wait;
  };
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    enterStep: ({ sessionId }) => { enters.push(sessionId); return { async close() {} }; },
  });
  const stop = async opts => assert.equal((await collect(adapter.stream(baseOptions(opts)))).at(-1).reason.kind, 'stop');
  const first = adapter.stream(baseOptions({ sessionId: 'sess_guard' }));
  const firstNext = first.next();
  await reached.promise;
  await assert.rejects(collect(adapter.stream(baseOptions({ sessionId: 'sess_guard' }))), { code: 'CODEX_SESSION_BUSY' });
  assert.deepEqual({ opens, enters }, { opens: 0, enters: [] });
  await stop({ sessionId: 'sess_guard', purpose: 'session-title' });
  await stop({ sessionId: 'sess_other' });
  await stop({});
  assert.equal(opens, 3);
  assert.deepEqual(enters, ['sess_other'], 'auxiliary and no-session streams skip enterStep');
  gate.resolve();
  let firstFinish;
  for (let next = await firstNext; !next.done; next = await first.next()) {
    if (next.value.type === 'finish') { firstFinish = next.value; break; }
  }
  assert.equal(firstFinish.type, 'finish');
  const history = [];
  const continued = extra => {
    if (history.length) history.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
    history.push({ role: 'user', content: [{ type: 'text', text: extra }] });
    return [...baseOptions().messages, ...history];
  };
  // The second stream reuses the parked client and pauses at its first yield; the old first
  // iterator's return must not release this live stream's lock.
  const second = adapter.stream(baseOptions({ sessionId: 'sess_guard', messages: continued('second') }));
  const secondFirst = await second.next();
  assert.equal(secondFirst.done, false);
  await first.return();
  await assert.rejects(collect(adapter.stream(baseOptions({ sessionId: 'sess_guard' }))), { code: 'CODEX_SESSION_BUSY' });
  const secondChunks = [secondFirst.value];
  for (let next = await second.next(); !next.done; next = await second.next()) secondChunks.push(next.value);
  assert.equal(secondChunks.at(-1).type, 'finish');
  assert.equal(opens, 4, 'all reuse goes through the parked client');
  await stop({ sessionId: 'sess_guard', messages: continued('third') });
  await adapter.dispose();
  assert.equal(opens, 4);
});

test('session lock releases after enterStep failure, turn error, cancellation, and early consumer return', async () => {
  let failEnter = true;
  const make = onTurn => {
    let opens = 0;
    const adapter = createAdapter(FakeLlmAdapter, {
      async open() {
        opens++;
        const mock = mockClient({ async onRequest(method, params) { if (method === 'turn/start') return await onTurn(mock, params); } });
        return mock.client;
      },
      enterStep: () => { if (failEnter) { failEnter = false; throw new Error('enter-failed'); } return { async close() {} }; },
    });
    return { adapter, opens: () => opens };
  };
  const retry = async (target, sessionId) => {
    assert.equal((await collect(target.adapter.stream(baseOptions({ sessionId })))).at(-1).reason.kind, 'stop');
    await target.adapter.dispose();
  };

  const enter = make(answerTurn());
  await assert.rejects(collect(enter.adapter.stream(baseOptions({ sessionId: 'sess_enter' }))), /enter-failed/);
  assert.equal(enter.opens(), 0, 'enterStep failure happens before any client opens');
  await retry(enter, 'sess_enter');
  assert.equal(enter.opens(), 1);

  let failTurn = true;
  const errored = make(mock => {
    if (!failTurn) return answerTurn()(mock);
    failTurn = false;
    throw new Error('boom');
  });
  await assert.rejects(collect(errored.adapter.stream(baseOptions({ sessionId: 'sess_err' }))), /boom/);
  await retry(errored, 'sess_err');
  assert.equal(errored.opens(), 2);

  const ac = new AbortController();
  const started = Promise.withResolvers();
  let holdTurn = true;
  const cancelledCase = make(mock => {
    if (!holdTurn) return answerTurn()(mock);
    holdTurn = false;
    started.resolve();
    return new Promise(resolve => ac.signal.addEventListener('abort', () => resolve({ turn: { id: 'turn_1', status: 'inProgress', items: [] } }), { once: true }));
  });
  const running = collect(cancelledCase.adapter.stream(baseOptions({ sessionId: 'sess_cancel_cleanup', signal: ac.signal })));
  await started.promise;
  ac.abort();
  await assert.rejects(running, { code: 'CODEX_TURN_INTERRUPTED' });
  await retry(cancelledCase, 'sess_cancel_cleanup');
  assert.equal(cancelledCase.opens(), 2);

  let returnedOnce = true;
  const returned = make(mock => {
    if (!returnedOnce) return answerTurn()(mock);
    returnedOnce = false;
    queueMicrotask(() => mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'partial' } }));
    return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
  });
  const iterator = returned.adapter.stream(baseOptions({ sessionId: 'sess_return' }));
  assert.equal((await iterator.next()).done, false);
  await iterator.return();
  await retry(returned, 'sess_return');
  assert.equal(returned.opens(), 2);
});

test('warm text-only client reuse, abort closes warm client, and dispose drains pool', async () => {
  let openCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const open = async () => { openCount++; return mock.client; };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions()));
  assert.equal(openCount, 1);
  assert.equal(mock.closeCalls, 0);
  await collect(adapter.stream(baseOptions()));
  assert.equal(openCount, 1);
  assert.equal(mock.closeCalls, 0);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
});

test('warm client abort during turn closes client and throws CODEX_TURN_INTERRUPTED', async () => {
  const ac = new AbortController();
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'partial' } });
          ac.abort();
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const open = async () => mock.client;
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await assert.rejects(collect(adapter.stream(baseOptions({ signal: ac.signal }))), err => {
    assert.equal(err.code, 'CODEX_TURN_INTERRUPTED');
    return true;
  });
  assert.equal(mock.closeCalls, 1);
});

test('a failed or already-closed warm turn is not recycled into the pool', async () => {
  // EMPTY_RESPONSE: the turn throws before the recycle point, so nothing may be pooled.
  let emptyOpens = 0;
  const emptyOpen = async () => {
    emptyOpens++;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    return mock.client;
  };
  emptyOpen.cacheKey = () => 'k1';
  const emptyAdapter = createAdapter(FakeLlmAdapter, { open: emptyOpen });
  await assert.rejects(collect(emptyAdapter.stream(baseOptions())), { code: 'EMPTY_RESPONSE' });
  await assert.rejects(collect(emptyAdapter.stream(baseOptions())), { code: 'EMPTY_RESPONSE' });
  assert.equal(emptyOpens, 2);
  await emptyAdapter.dispose();

  // A client that closes right after the turn completed still ends in `stop`, so the
  // closed-client guard (not the throw path) has to keep it out of the pool.
  const mocks = [];
  const closedOpen = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          mock.closeWith(new Error('Codex subprocess exited'));
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  closedOpen.cacheKey = () => 'k1';
  const closedAdapter = createAdapter(FakeLlmAdapter, { open: closedOpen });
  assert.deepEqual((await collect(closedAdapter.stream(baseOptions()))).at(-1), { type: 'finish', reason: { kind: 'stop' } });
  await collect(closedAdapter.stream(baseOptions()));
  assert.equal(mocks.length, 2);
  assert.equal(mocks[0].closeCalls, 1);
  await closedAdapter.dispose();
});

test('a consumer that stops early leaves no warm client for the next turn', async () => {
  let openCount = 0;
  const open = async () => {
    openCount++;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'partial' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    return mock.client;
  };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const stream = adapter.stream(baseOptions());
  assert.equal((await stream.next()).done, false);
  await stream.return();
  assert.equal(openCount, 1);
  await collect(adapter.stream(baseOptions()));
  assert.equal(openCount, 2);
  await adapter.dispose();
});

test('inline data URL images over the 16 MB per-turn budget are rejected before opening a client', async () => {
  let openCalls = 0;
  const open = async () => {
    openCalls++;
    // Fail fast if the budget check ever stops rejecting: an empty turn ends the stream.
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    return mock.client;
  };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const url = `data:image/png;base64,${'A'.repeat(5 * 1024 * 1024)}`;
  const messagesWith = count => [{ role: 'user', content: Array.from({ length: count }, () => ({ type: 'image', url })) }];

  await assert.rejects(collect(adapter.stream(baseOptions({ messages: messagesWith(4) }))), err => {
    assert.equal(err.code, 'CODEX_REQUEST_REJECTED');
    assert.equal(err.message, 'Inline image data exceeds the 16 MB per-turn limit.');
    assert.deepEqual(err.failure, { message: err.message, code: 'CODEX_REQUEST_REJECTED' });
    return true;
  });
  assert.equal(openCalls, 0);

  // Two 5 MiB data URLs stay under the budget and reach the CLI unchanged.
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const okAdapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const chunks = await collect(okAdapter.stream(baseOptions({ messages: messagesWith(2) })));
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  const turnStart = mock.requests.find(r => r.method === 'turn/start');
  assert.equal(turnStart.params.input.filter(i => i.type === 'image').length, 2);
  assert.equal(turnStart.params.input[1].url, url);
});

test('readCodexModelsCache memoizes by mtime and size', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cache-memo-'));
  try {
    const path = join(dir, 'models_cache.json');
    await writeFile(path, JSON.stringify({ models: [{ slug: 'a', display_name: 'A', input_modalities: ['text'] }] }));
    const first = await readCodexModelsCache(dir);
    assert.equal(first.get('a').name, 'A');
    assert.equal(await readCodexModelsCache(dir), first); // unchanged file is served from the memo
    await writeFile(path, JSON.stringify({ models: [{ slug: 'b', display_name: 'B', input_modalities: ['text'] }] }));
    const now = Date.now();
    await utimes(path, now / 1000, (now + 1000) / 1000);
    const second = await readCodexModelsCache(dir);
    assert.equal(second.get('b').name, 'B');
    // Same size and restored mtime still change ctime, so a rewrite must not be served from the memo.
    const before = await stat(path);
    await writeFile(path, JSON.stringify({ models: [{ slug: 'c', display_name: 'C', input_modalities: ['text'] }] }));
    await utimes(path, before.atime, before.mtime);
    const third = await readCodexModelsCache(dir);
    assert.equal(third.get('c').name, 'C');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('refreshCatalog uses provided client without opening or closing it', async () => {
  let openCalls = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'model/list') return;
      return { data: [{ model: 'gpt-5-codex', displayName: 'GPT-5 Codex', inputModalities: ['text'] }], nextCursor: null };
    },
  });
  const open = async () => { openCalls++; return mockClient().client; };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const result = await adapter.refreshCatalog(mock.client);
  assert.equal(openCalls, 0);
  assert.equal(mock.closeCalls, 0);
  assert.equal(result.fromCache, false);
  const cached = await adapter.catalog();
  assert.equal(cached.fromCache, true);
});

test('aborting during warm client startup rejects at once, passes the turn signal, and discards the late client', async () => {
  const ac = new AbortController();
  let openSignal;
  let resolveOpen;
  const mock = mockClient();
  const open = signal => {
    openSignal = signal;
    return new Promise(resolve => { resolveOpen = () => resolve(mock.client); });
  };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const pending = collect(adapter.stream(baseOptions({ signal: ac.signal })));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(openSignal.aborted, false); // startup is bound to the turn signal before it fires
  ac.abort();
  assert.equal(openSignal.aborted, true); // abort reaches a stuck CLI startup immediately
  await assert.rejects(pending, { code: 'CODEX_TURN_INTERRUPTED' });
  resolveOpen();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(mock.closeCalls, 1); // the client that arrived after the abort is closed, not leaked
});

test('warm session fingerprints follow the configuration actually acquired', async () => {
  let inspections = 0, key = 'k1';
  const mocks = [];
  let acquiredInfo;
  const open = async (_signal, opts) => {
    acquiredInfo = { mcpServers: opts.disableMcpServers };
    const mock = answeringMockClient({ uniqueTurnIds: true });
    mocks.push(mock);
    return mock.client;
  };
  open.cacheKey = () => key;
  open.inspectCodexHome = async () => {
    key = 'k2';
    return { mcpServers: [++inspections === 1 ? 'A' : 'B'] };
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_cfg_race' })));
  assert.equal(inspections, 1);
  const follow = (messages, text) => [...messages, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text }] }];
  const messages = follow(baseOptions().messages, 'second');
  open.inspectCodexHome = async () => acquiredInfo;
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_cfg_race', messages })));
  assert.equal(mocks.length, 1, 'the acquired configuration must be the parked fingerprint');
  let checks = 0;
  open.inspectCodexHome = async () => ({ mcpServers: [++checks === 1 ? 'B' : 'C'] });
  const third = follow(messages, 'third');
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_cfg_race', messages: third })));
  assert.deepEqual(acquiredInfo.mcpServers, ['C'], 'rebuild acquires the second inspection');
  open.inspectCodexHome = async () => acquiredInfo;
  const fourth = follow(third, 'fourth');
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_cfg_race', messages: fourth })));
  assert.equal(mocks.length, 2, 'a rebuilt thread must use the acquisition signature too');
  open.inspectCodexHome = async () => { key = 'k3'; return acquiredInfo; };
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_cfg_race', messages: follow(fourth, 'fifth') })));
  assert.equal(mocks.length, 3, 'a key change during inspection must invalidate the old thread');
  await adapter.dispose();
});

test('lifetime stop interrupts inspection without a late launch', { timeout: 1000 }, async () => {
  for (const [warm, sessionId] of [[false, 'sess_life_inspect'], [true, 'sess_life_inspect'], [false, null], [true, null]]) {
    const life = new AbortController(), gate = Promise.withResolvers(), started = Promise.withResolvers();
    let opens = 0;
    const open = async () => { opens++; };
    if (warm) open.cacheKey = () => 'k1';
    open.inspectCodexHome = () => { started.resolve(); return gate.promise; };
    const adapter = createAdapter(FakeLlmAdapter, { open, lifetimeSignal: life.signal });
    const pending = collect(adapter.stream(baseOptions({ sessionId })));
    await started.promise;
    life.abort(new Error('stopped'));
    await assert.rejects(pending, { code: 'CODEX_PLUGIN_INTERRUPTED_UNSENT' });
    gate.reject(new Error('late inspection failure'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(opens, 0);
    if (sessionId) {
      await assert.rejects(collect(adapter.stream(baseOptions({ sessionId }))), { code: 'CODEX_PLUGIN_INTERRUPTED_UNSENT' });
    }
    await adapter.dispose();
  }
});

test('aborting while startup inspection hangs rejects at once and spawns no CLI', { timeout: 1000 }, async () => {
  for (const warm of [false, true]) {
    const ac = new AbortController(), gate = Promise.withResolvers(), started = Promise.withResolvers();
    let openCalls = 0;
    const open = async () => { openCalls++; };
    if (warm) open.cacheKey = () => 'k1';
    open.inspectCodexHome = () => { started.resolve(); return gate.promise; };
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const pending = collect(adapter.stream(baseOptions({ signal: ac.signal })));
    await started.promise;
    ac.abort();
    await assert.rejects(pending, { code: 'CODEX_TURN_INTERRUPTED' });
    gate.resolve({ mcpServers: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(openCalls, 0);
    await adapter.dispose();
  }
});

test('idle timeout bounds a hung parked-thread inspection and keeps the thread reusable', { timeout: 1000 }, async () => {
  const mock = answeringMockClient({ uniqueTurnIds: true });
  const gate = Promise.withResolvers();
  let opens = 0;
  const open = async () => { opens++; return mock.client; };
  open.cacheKey = () => 'k1';
  open.preferences = () => ({ idleTimeoutMs: 100 });
  open.inspectCodexHome = async () => ({ mcpServers: [] });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  try {
    await collect(adapter.stream(baseOptions({ sessionId: 'sess_inspect_idle' })));
    const before = mock.requests.length;
    const messages = [...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] }];
    open.inspectCodexHome = () => gate.promise;
    await assert.rejects(collect(adapter.stream(baseOptions({ sessionId: 'sess_inspect_idle', messages }))), { code: 'CODEX_IDLE_TIMEOUT' });
    assert.equal(opens, 1, 'a hung inspection must not open another CLI');
    assert.equal(mock.requests.length, before, 'a hung inspection must not send any RPC');
    assert.equal(mock.closeCalls, 0, 'the parked client stays available for the next turn');
    open.inspectCodexHome = async () => ({ mcpServers: [] });
    await collect(adapter.stream(baseOptions({ sessionId: 'sess_inspect_idle', messages })));
    assert.equal(opens, 1, 'the next turn must reuse the parked thread');
    assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
    assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 2);
    assert.equal(mock.requests.filter(r => r.method === 'turn/start')[1].params.input[0].text, 'second');
  } finally { await adapter.dispose(); }
  assert.equal(mock.closeCalls, 1);
});

test('a pooled client that dies while idle is evicted and closed', async () => {
  const mocks = [];
  const closedThenCalls = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    let thenCalls = 0;
    const closed = mock.client.closed;
    const then = closed.then;
    closed.then = (...args) => (++thenCalls, then.apply(closed, args));
    closedThenCalls.push(() => thenCalls);
    return mock.client;
  };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  assert.deepEqual((await collect(adapter.stream(baseOptions()))).at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.deepEqual((await collect(adapter.stream(baseOptions()))).at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(mocks.length, 1); // the live warm client is reused across turns
  assert.equal(closedThenCalls[0](), 1); // ...without accumulating one close subscription per turn
  mocks[0].closeWith(new Error('Codex app-server exited'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(mocks[0].closeCalls, 1); // eviction closes it so launch.js can remove its scratch dir
  assert.deepEqual((await collect(adapter.stream(baseOptions()))).at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(mocks.length, 2); // the dead client was never handed out again
  assert.equal(closedThenCalls[1](), 1);
});

test('https image URLs share the inline byte budget while localImage paths do not', async () => {
  let openCalls = 0;
  const rejectingOpen = async () => { openCalls++; return mockClient().client; };
  rejectingOpen.cacheKey = () => 'k1';
  const rejecting = createAdapter(FakeLlmAdapter, { open: rejectingOpen });
  const bigUrl = 'https://cdn.example.com/' + 'a'.repeat(8 * 1024 * 1024 - 24);
  assert.equal(bigUrl.length, 8 * 1024 * 1024);
  await assert.rejects(collect(rejecting.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'image', url: bigUrl }, { type: 'image', url: bigUrl }] }],
  }))), { code: 'CODEX_REQUEST_REJECTED' });
  assert.equal(openCalls, 0);

  const localPath = '/tmp/' + 'x'.repeat(2_000_000);
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() { return mock.client; },
    getAttachments: () => ({ imageHostPath: () => localPath }),
  });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [{ role: 'user', content: [
      { type: 'image', url: 'data:image/png;base64,AAAA' },
      { type: 'image', attachment: { name: 'big' } },
    ] }],
  })));
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  const turnStart = mock.requests.find(r => r.method === 'turn/start');
  assert.equal(turnStart.params.input.some(i => i.type === 'localImage' && i.path === localPath), true);
});

test('an oversized single message fails fast instead of overflowing the RPC line limit', async () => {
  let openCalls = 0;
  const open = async () => { openCalls++; return mockClient().client; };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await assert.rejects(collect(adapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(13_000_000) }] }],
  }))), { code: 'CONTEXT_WINDOW_EXCEEDED' });
  assert.equal(openCalls, 0); // rejected before spawning the CLI
});

test('usage that arrives after the tool batch window is still attributed to the step', async () => {
  // Regression: the batch window is 300 ms, so a notification at 700 ms used to be dropped
  // and the step recorded without tokens. The configured usage budget must keep waiting.
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emitToolCall({
            id: 'req_late',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_late', tool: 'read_file', arguments: { path: 'late.txt' } },
          });
          setTimeout(() => {
            mock.emit({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr_1',
                turnId: 'turn_1',
                tokenUsage: {
                  last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 35, reasoningOutputTokens: 10, totalTokens: 155 },
                  total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 35, reasoningOutputTokens: 10, totalTokens: 155 },
                },
              },
            });
          }, 700);
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
    onToolReply({ totalReplies }) {
      if (totalReplies === 1) {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_late', delta: 'Done.' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    // Production wiring: the launcher supplies the wait through open.preferences().
    open: Object.assign(async () => mock.client, { preferences: () => ({ toolUsageWaitMs: 1500 }) }),
    toolBatchSettleMs: 40,
    toolBatchMaxMs: 300,
  });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'late_usage_sess', tools })));
  assert.deepEqual(step1.filter(c => c.type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 100, outputTokens: 35, totalTokens: 155, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 10 },
  }]);
  assert.deepEqual(step1.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 'late_usage_sess',
    tools,
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_late', name: 'read_file', arguments: '{"path":"late.txt"}' }] },
      { role: 'tool', toolCallId: 'call_late', content: [{ type: 'text', text: 'late' }] },
    ],
  })));
  assert.equal(step2.some(chunk => chunk.type === 'usage'), false);
  assert.deepEqual(step2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(mock.closeCalls, 0);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
});

test('an all-zero usage notification publishes no usage instead of an empty sample', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emitToolCall({
            id: 'req_zero',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_zero', tool: 'read_file', arguments: { path: 'zero.txt' } },
          });
          setTimeout(() => {
            mock.emit({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr_1',
                turnId: 'turn_1',
                tokenUsage: {
                  last: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
                  total: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
                },
              },
            });
          }, 10);
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
    onToolReply({ totalReplies }) {
      if (totalReplies === 1) {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_zero', delta: 'Done.' } });
          mock.emit({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_1',
              turnId: 'turn_1',
              tokenUsage: {
                last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 35, reasoningOutputTokens: 10, totalTokens: 155 },
                total: { inputTokens: 130, cachedInputTokens: 20, outputTokens: 37, reasoningOutputTokens: 10, totalTokens: 167 },
              },
            },
          });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    toolBatchSettleMs: 40,
    toolBatchMaxMs: 300,
    toolUsageWaitMs: 300,
  });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'zero_usage_sess', tools })));
  assert.equal(step1.some(chunk => chunk.type === 'usage'), false);
  assert.deepEqual(step1.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

  // A settled positive snapshot buffered between steps must be published on step2, not added to its last.
  mock.emit({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: 'thr_1',
      turnId: 'turn_1',
      tokenUsage: {
        last: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 12 },
        total: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 12 },
      },
    },
  });

  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 'zero_usage_sess',
    tools,
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_zero', name: 'read_file', arguments: '{"path":"zero.txt"}' }] },
      { role: 'tool', toolCallId: 'call_zero', content: [{ type: 'text', text: 'zero' }] },
    ],
  })));
  assert.deepEqual(step2.filter(c => c.type === 'usage'), [
    {
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    },
    {
      type: 'usage',
      usage: { inputTokens: 110, outputTokens: 37, totalTokens: 167, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 10 },
    },
  ]);
  assert.deepEqual(step2.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(mock.closeCalls, 0);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
});

test('a step without a per-step breakdown falls back to the cumulative total delta', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emitToolCall({
            id: 'req_delta1',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_delta1', tool: 'read_file', arguments: { path: 'd1.txt' } },
          });
          setTimeout(() => {
            mock.emit({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr_1',
                turnId: 'turn_1',
                tokenUsage: { total: { inputTokens: 600, cachedInputTokens: 100, outputTokens: 40, reasoningOutputTokens: 0, totalTokens: 640 } },
              },
            });
          }, 10);
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
    onToolReply({ totalReplies }) {
      if (totalReplies === 1) {
        queueMicrotask(() => {
          mock.emitToolCall({
            id: 'req_delta2',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_delta2', tool: 'read_file', arguments: { path: 'd2.txt' } },
          });
          setTimeout(() => {
            mock.emit({
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'thr_1',
                turnId: 'turn_1',
                tokenUsage: { total: { inputTokens: 700, cachedInputTokens: 120, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 800 } },
              },
            });
          }, 10);
        });
      } else if (totalReplies === 2) {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_delta', delta: 'Done.' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    toolBatchSettleMs: 40,
    toolBatchMaxMs: 300,
    toolUsageWaitMs: 300,
  });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'delta_usage_sess', tools })));
  assert.deepEqual(step1.filter(c => c.type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 500, outputTokens: 40, totalTokens: 640, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 0 },
  }]);
  assert.deepEqual(step1.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 'delta_usage_sess',
    tools,
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_delta1', name: 'read_file', arguments: '{"path":"d1.txt"}' }] },
      { role: 'tool', toolCallId: 'call_delta1', content: [{ type: 'text', text: 'd1' }] },
    ],
  })));
  assert.deepEqual(step2.filter(c => c.type === 'usage'), [{
    type: 'usage',
    usage: { inputTokens: 80, outputTokens: 60, totalTokens: 160, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 0 },
  }]);
  assert.deepEqual(step2.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });

  const step3 = await collect(adapter.stream(baseOptions({
    sessionId: 'delta_usage_sess',
    tools,
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_delta1', name: 'read_file', arguments: '{"path":"d1.txt"}' }] },
      { role: 'tool', toolCallId: 'call_delta1', content: [{ type: 'text', text: 'd1' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_delta2', name: 'read_file', arguments: '{"path":"d2.txt"}' }] },
      { role: 'tool', toolCallId: 'call_delta2', content: [{ type: 'text', text: 'd2' }] },
    ],
  })));
  assert.equal(step3.some(chunk => chunk.type === 'usage'), false);
  assert.deepEqual(step3.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(mock.closeCalls, 0);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
});

test('live steer projects mixed files for wire and parked prefix, rebuilds on path change', async t => {
  const dshLlm = await import('@deepseek-ai/dsh-llm');
  if (typeof dshLlm.projectFilesToText !== 'function' || typeof dshLlm.projectImagesForTextModel !== 'function') {
    return t.skip('dsh-llm file/image projection helper unavailable');
  }
  const rawSteer = {
    id: 'steer-file', role: 'user', source: { kind: 'user', rpcId: 'rpc-steer-file' },
    content: [
      { type: 'text', text: 'before' },
      { type: 'file', attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'steer.txt', bytes: 42 } },
      { type: 'image', attachment: { attachmentId: 'img-steer', name: 'steer.png', mediaType: 'image/png', bytes: 3 } },
      { type: 'text', text: 'after' },
    ],
  };
  const hostPath = '/host/steer.txt';
  for (const [modalities, textOnly] of [[['text', 'image'], false], [['text'], true]]) {
    let turnCount = 0, steerOnce = true, pendingSteer, execPath = '/exec/steer-a.txt';
    const imageReads = [];
    const emitDone = id => {
      const delta = answerDelta('Done.'); delta.params.turnId = id; mock.emit(delta);
      const completed = answerCompleted('Done.'); completed.params.turn.id = id; mock.emit(completed);
    };
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5-codex', inputModalities: modalities }], nextCursor: null };
        if (method === 'turn/steer') { queueMicrotask(() => { mock.emit(answerDelta('Done.')); mock.emit(answerCompleted('Done.')); }); return { turnId: 'turn_1' }; }
        if (method === 'turn/start') {
          const id = `turn_${++turnCount}`;
          if (id !== 'turn_1') queueMicrotask(() => emitDone(id));
          return { turn: { id, status: 'inProgress', items: [] } };
        }
      },
    });
    const project = path => dshLlm.projectFilesToText([rawSteer], () => path)[0];
    const projectedA = textOnly ? dshLlm.projectImagesForTextModel([project('/exec/steer-a.txt')])[0] : project('/exec/steer-a.txt');
    const projectedB = textOnly ? dshLlm.projectImagesForTextModel([project('/exec/steer-b.txt')])[0] : project('/exec/steer-b.txt');
    const adapter = createAdapter(FakeLlmAdapter, {
      open: async () => mock.client,
      getAttachments: () => ({ fileHostPath: () => hostPath, async readImageRequest(ref) { imageReads.push(ref.attachmentId); return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) }; } }),
      mapHostPath: path => path === hostPath ? execPath : undefined,
      enterStep: () => ({ bindSteer(fn) { if (steerOnce) { steerOnce = false; pendingSteer = fn(rawSteer); } }, async close() { await pendingSteer; } }),
    });
    const base = baseOptions({ sessionId: `sess_live_file_projection_${modalities.join('-')}` });
    try {
      const first = await collect(adapter.stream(base));
      const steerRequest = mock.requests.find(request => request.method === 'turn/steer');
      let imageIndex = 0;
      const projectedText = projectedA.content.map(block => block.type === 'text' ? block.text : `[Image #${++imageIndex}: ${block.attachment.name}]`).join('\n');
      assert.equal(first.at(-1).reason.kind, 'stop');
      assert.equal(steerRequest.params.input[0].text, projectedText);
      assert.equal(steerRequest.params.input.filter(block => block.type === 'image').length, textOnly ? 0 : 1);
      assert.deepEqual(imageReads, textOnly ? [] : ['img-steer']);
      assert.equal(rawSteer.content[1].type, 'file');
      await collect(adapter.stream(baseOptions({ sessionId: base.sessionId, messages: [...base.messages, projectedA, { role: 'user', content: [{ type: 'text', text: 'continue' }] }] })));
      assert.equal(mock.requests.filter(request => request.method === 'thread/start').length, 1);
      execPath = '/exec/steer-b.txt';
      await collect(adapter.stream(baseOptions({ sessionId: base.sessionId, messages: [...base.messages, projectedB, { role: 'user', content: [{ type: 'text', text: 'changed path' }] }] })));
      assert.equal(mock.requests.filter(request => request.method === 'thread/start').length, 2);
    } finally { await adapter.dispose(); }
  }
});

test('cross-turn idle reuse: parks session thread and resumes with incremental turn/start', async () => {
  let turnCount = 0;
  let pending;
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/steer') return await new Promise(resolve => setImmediate(() => resolve({ turnId: 'turn_1' })));
      if (method === 'turn/start') {
        const myTurn = ++turnCount;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: 'Done.' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: 'Done.', phase: 'final_answer' }] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    enterStep: () => ({
      bindSteer(fn) {
        if (!pending) return (pending = fn({ role: 'user', content: [{ type: 'text', text: 'steer now' }] }));
      },
      async close() { await pending; },
    }),
  });
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_reuse' })));
  assert.equal(step1.at(-1).reason.kind, 'stop');
  const threadStart = mock.requests.find(r => r.method === 'thread/start');
  assert.equal(threadStart.params.ephemeral, true);
  assert.equal(threadStart.params.model, 'gpt-5-codex');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mock.requests.filter(r => r.method === 'turn/steer').length, 1);
  assert.equal(mock.closeCalls, 0);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);

  // The confirmed steer is replayed before the previous answer, then only the new input is sent.
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'user', content: [{ type: 'text', text: 'steer now' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_reuse', messages: step2Messages })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 2);
  const turnStart = mock.requests.filter(r => r.method === 'turn/start')[1];
  assert.equal(turnStart.params.threadId, 'thr_1');
  assert.equal(turnStart.params.input.length, 1);
  assert.equal(turnStart.params.input[0].text, 'continue');
  assert.equal(mock.closeCalls, 0);

  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
});

test('cross-turn idle reuse works even when host does not backfill assistant answer', async () => {
  let turnCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        const myTurn = ++turnCount;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: 'Hi.' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: 'Hi.', phase: 'final_answer' }] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_nofill' })));
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_nofill', messages: step2Messages })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 2);
  const turnStart = mock.requests.filter(r => r.method === 'turn/start')[1];
  assert.equal(turnStart.params.input[0].text, 'continue');
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
});

test('cancelling a reused parked turn while turn/start is unanswered interrupts promptly and closes once', { timeout: 1000 }, async () => {
  const ac = new AbortController();
  let turnCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return undefined;
      if (++turnCount === 2) {
        queueMicrotask(() => ac.abort());
        return await new Promise(() => {});
      }
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_1', delta: 'Ready.' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm_1', type: 'agentMessage', text: 'Ready.', phase: 'final_answer' }] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client, toolBatchSettleMs: 0, toolBatchMaxMs: 0 });
  const first = await collect(adapter.stream(baseOptions({ sessionId: 'sess_cancel_parked' })));
  assert.equal(first.at(-1).reason.kind, 'stop');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mock.closeCalls, 0);

  const messages = [...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] }];
  await assert.rejects(
    collect(adapter.stream(baseOptions({ sessionId: 'sess_cancel_parked', messages, signal: ac.signal }))),
    error => error.code === 'CODEX_TURN_INTERRUPTED',
  );
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1, 'no fresh thread may be opened on cancel');
  assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 2, 'reused turn/start must not be replayed or duplicated');
  assert.equal(mock.requests.some(r => r.method === 'thread/delete'), false);
  assert.equal(mock.closeCalls, 1, 'the parked client must be closed exactly once');
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
});

test('fingerprint change falls back to a fresh ephemeral thread and closes the old one', async () => {
  let turnCount = 0;
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          const myTurn = ++turnCount;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: 'ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
          });
          return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
        }
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_fp', system: 'sys A', tools: [toolSchema('t1')] })));
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_fp', system: 'sys B', tools: [toolSchema('t1')], messages: step2Messages })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2);
  assert.equal(mocks[0].closeCalls, 1);
  assert.equal(mocks[0].requests.some(r => r.method === 'thread/delete'), false);
  const newThreadStart = mocks[1].requests.find(r => r.method === 'thread/start');
  assert.equal(newThreadStart.params.ephemeral, true);
  assert.equal(mocks[1].closeCalls, 0);
  await adapter.dispose();
  assert.equal(mocks[1].closeCalls, 1);
});

test('prefix digest change falls back to a fresh persistent thread', async () => {
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_prefix', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })));
  const step2Messages = [
    { role: 'user', content: [{ type: 'text', text: 'changed' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_prefix', messages: step2Messages })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2);
  assert.equal(mocks[0].closeCalls, 1);
  await adapter.dispose();
});

test('parked prefixes reuse rebuilt tool history but reject in-place result or error changes', async () => {
  const mocks = [];
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() {
      const mock = answeringMockClient({ uniqueTurnIds: true });
      mocks.push(mock);
      return mock.client;
    },
  });
  try {
    for (const [variant, expected] of [['equal rebuilt', null], ['result', 'corrected'], ['error flag', '[Tool error]\noriginal']]) {
      const sessionId = `sess_tool_prefix_${variant}`;
      const tool = { role: 'tool', toolCallId: 'tc1', isError: false, content: [{ type: 'text', text: 'original' }] };
      const messages = [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'lookup', arguments: '{}' }] },
        tool,
        { role: 'user', content: [{ type: 'text', text: 'first' }] },
      ];
      const run = async history => {
        const chunks = await collect(adapter.stream(baseOptions({ sessionId, messages: history })));
        assert.equal(chunks.at(-1).reason.kind, 'stop', variant);
      };
      await run(messages);
      const parked = mocks.at(-1);
      const openCount = mocks.length;
      if (variant === 'result') tool.content[0].text = 'corrected';
      if (variant === 'error flag') tool.isError = true;
      const prefix = variant === 'equal rebuilt' ? structuredClone(messages) : messages;
      await run([...prefix, { role: 'user', content: [{ type: 'text', text: 'next' }] }]);
      assert.equal(mocks.length, openCount + (expected === null ? 0 : 1), variant);
      assert.equal(parked.closeCalls, expected === null ? 0 : 1, variant);
      const current = mocks.at(-1);
      const starts = current.requests.filter(r => r.method === 'turn/start');
      assert.equal(starts.length, expected === null ? 2 : 1, variant);
      assert.deepEqual(starts.at(-1).params.input, [{ type: 'text', text: 'next', text_elements: [] }], variant);
      if (expected !== null) {
        const replay = current.requests.find(r => r.method === 'thread/inject_items');
        assert.deepEqual(replay?.params.items.find(item => item.type === 'function_call_output'), {
          type: 'function_call_output', call_id: 'tc1', output: expected,
        }, variant);
      }
    }
  } finally {
    await adapter.dispose();
  }
});

test('stateless calls stay ephemeral and warm', async () => {
  let openCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const open = async () => { openCount++; return mock.client; };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions()));
  assert.equal(openCount, 1);
  const threadStarts = mock.requests.filter(r => r.method === 'thread/start');
  assert.equal(threadStarts.every(r => r.params.ephemeral === true), true);
  assert.equal(mock.closeCalls, 0);
  await collect(adapter.stream(baseOptions()));
  assert.equal(openCount, 1); // warm client reused
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 2); // each stateless turn starts a new ephemeral thread
  assert.equal(mock.closeCalls, 0);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
});

test('idle reuse falls back gracefully when turn/start fails', async () => {
  let turnCount = 0;
  let turnStartCount = 0;
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          turnStartCount += 1;
          if (turnStartCount === 2) {
            // Only an explicit pre-send rejection may fall back to a fresh thread.
            throw Object.assign(new Error('turn/start failed'), { code: 'TRANSPORT', unsent: true });
          }
          const myTurn = ++turnCount;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: 'ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
          });
          return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
        }
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_fail' })));
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_fail', messages: step2Messages })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2);
  assert.equal(mocks[0].closeCalls, 1);
  assert.equal(mocks[0].requests.some(r => r.method === 'thread/delete'), false);
  const newThreadStart = mocks[1].requests.find(r => r.method === 'thread/start');
  assert.equal(newThreadStart.params.ephemeral, true);
  await adapter.dispose();
  assert.equal(mocks[1].closeCalls, 1);
});

test('park session eviction and dispose close ephemeral threads without thread/delete', async () => {
  const mocks = [];
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() {
      const mock = mockClient({
        async onRequest(method) {
          if (method === 'turn/start') {
            queueMicrotask(() => {
              mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
              mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
            });
            return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
          }
        },
      });
      mocks.push(mock);
      return mock.client;
    },
  });
  for (let i = 0; i < 9; i++) {
    await collect(adapter.stream(baseOptions({ sessionId: `evict_${i}` })));
  }
  assert.equal(mocks[0].closeCalls, 1);
  assert.equal(mocks[0].requests.some(r => r.method === 'thread/delete'), false);
  for (let i = 1; i < 9; i++) {
    assert.equal(mocks[i].closeCalls, 0);
  }
  await adapter.dispose();
  for (let i = 1; i < 9; i++) {
    assert.equal(mocks[i].closeCalls, 1);
    assert.equal(mocks[i].requests.some(r => r.method === 'thread/delete'), false);
  }
});

test('parking under pressure keeps pending tool threads and their full replies', async () => {
  const mocks = [];
  let resolved = false;
  const open = Object.assign(async () => {
    const index = mocks.length;
    const mock = index === 0 || index >= 9 ? answeringMockClient({ uniqueTurnIds: true }) : mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => mock.emitToolCall({ id: 'req_1', isResolved: () => index === 7 && resolved,
          params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' } } }));
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
      onToolReply() {
        queueMicrotask(() => {
          mock.emit(answerDelta('ok'));
          mock.emit(answerCompleted('ok'));
        });
      },
    });
    mocks.push(mock);
    return mock.client;
  }, { preferences: () => ({ toolUsageWaitMs: 0 }) });
  const adapter = createAdapter(FakeLlmAdapter, { open, toolBatchSettleMs: 0, toolBatchMaxMs: 0 });
  const tools = [toolSchema('read_file')];
  await collect(adapter.stream(baseOptions({ sessionId: 'pressure_idle' })));
  for (let i = 0; i < 8; i++) {
    const chunks = await collect(adapter.stream(baseOptions({ sessionId: `pressure_${i}`, tools })));
    assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
  }
  assert.equal(mocks[0].closeCalls, 1, 'idle is evicted before pending tools');
  await collect(adapter.stream(baseOptions({ sessionId: 'pressure_extra' })));
  assert.equal(mocks[9].closeCalls, 1, 'new idle is released when all eight tools are pending');
  mocks[8].emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'compact', type: 'contextCompaction' } } });
  await collect(adapter.stream(baseOptions({ sessionId: 'pressure_after_compaction' })));
  assert.equal(mocks[8].closeCalls, 1, 'late compaction is evicted before valid tool threads');
  resolved = true;
  await collect(adapter.stream(baseOptions({ sessionId: 'pressure_after_resolution' })));
  assert.equal(mocks[7].closeCalls, 1, 'resolved tool is evicted before healthy idle');
  assert.equal(mocks[10].closeCalls, 0);
  await collect(adapter.stream(baseOptions({ sessionId: 'pressure_after_compaction', messages: [
    ...baseOptions().messages, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  ] })));
  assert.equal(mocks[10].requests.filter(r => r.method === 'turn/start').length, 2);
  assert.equal(mocks[10].requests.some(r => r.method === 'thread/inject_items'), false);
  const body = 'full tool result '.repeat(2000);
  const continuation = sessionId => baseOptions({ sessionId, tools, messages: [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: body }] },
  ] });
  await assert.rejects(collect(adapter.stream(continuation('pressure_6'))), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
  assert.equal(mocks[7].toolReplies.length, 0);
  const result = await collect(adapter.stream(continuation('pressure_0')));
  assert.equal(result.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 12, 'no new client or history replay');
  assert.equal(mocks[1].requests.filter(r => r.method === 'thread/start').length, 1);
  assert.ok(JSON.stringify(mocks[1].toolReplies).includes(body));
  await adapter.dispose();
  assert.ok(mocks.every(mock => mock.closeCalls === 1));
});

test('non-parkable tool requests inspect only for startup, not a parking fingerprint', async () => {
  let inspections = 0;
  const open = Object.assign(async () => answeringMockClient().client,
    { inspectCodexHome: async () => { inspections++; return { mcpServers: [] }; } });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const tools = [toolSchema('read_file')];
  for (const options of [{ tools }, { tools, sessionId: 'aux_inspect', purpose: 'session-title' }]) {
    const before = inspections;
    const result = await collect(adapter.stream(baseOptions(options)));
    assert.equal(result.at(-1).reason.kind, 'stop');
    assert.equal(inspections - before, 1);
  }
  await adapter.dispose();
});

test('usage is reported per turn when reusing idle thread', async () => {
  let turnCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        const myTurn = ++turnCount;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: 'ok' } });
          mock.emit({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_1',
              turnId: `turn_${myTurn}`,
              tokenUsage: {
                last: { inputTokens: 10 * myTurn, cachedInputTokens: 0, outputTokens: 5 * myTurn, reasoningOutputTokens: 0, totalTokens: 15 * myTurn },
                total: { inputTokens: 10 * myTurn, cachedInputTokens: 0, outputTokens: 5 * myTurn, reasoningOutputTokens: 0, totalTokens: 15 * myTurn },
              },
            },
          });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_usage' })));
  const usage1 = step1.find(c => c.type === 'usage');
  assert.deepEqual(usage1.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });

  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_usage', messages: step2Messages })));
  const usage2 = step2.find(c => c.type === 'usage');
  assert.deepEqual(usage2.usage, { inputTokens: 20, outputTokens: 10, totalTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
  await adapter.dispose();
});

test('MCP bridge mode keeps thread alive across tool-set changes, allows host_tools mcpToolCall, and blocks foreign MCP servers', async () => {
  const boundCalls = [];
  const deletedTokens = [];
  const fakeBridge = {
    hasTools: () => true,
    resolveBiliOrigin: () => 'http://127.0.0.1:18787',
    async createRoute() {
      return { token: 'rt_1', mcpUrl: 'http://127.0.0.1:50000/mcp/rt_1', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/rt_1' };
    },
    bindRoute(token, patch) { boundCalls.push({ token, patch }); },
    unbindStep() {},
    deleteRoute(token) { deletedTokens.push(token); },
  };

  let turnCount = 0;
  let foreignMcpServer;
  const openOptsSeen = [];
  const mocks = [];
  const open = async (_signal, opts) => {
    openOptsSeen.push(opts);
    const mock = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          const myTurn = ++turnCount;
          queueMicrotask(() => {
            mock.emit({ method: 'item/mcpToolCall/progress', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: 'mc1', message: 'running' } });
            mock.emit({
              method: 'item/started',
              params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, item: { id: 'mc1', type: 'mcpToolCall', server: foreignMcpServer ?? 'host_tools', tool: 'bash', status: 'inProgress', arguments: {} } },
            });
            if (!foreignMcpServer) {
              mock.emit({
                method: 'item/completed',
                params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, item: { id: 'mc1', type: 'mcpToolCall', server: 'host_tools', tool: 'bash', status: 'completed', arguments: {} } },
              });
              mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: `done_${myTurn}` } });
              mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: `done_${myTurn}`, phase: 'final_answer' }] } } });
            }
          });
          return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
        }
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.bridgePreferences = () => ({ mcpBridge: true, billionContext: true, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'low', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'OpenAI', baseUrl: 'https://team.params.tech/v1' },
    mcpServers: ['bili'],
  });

  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });
  const toolsA = [{ name: 'ops_glob', description: 'glob', parameters: { type: 'object', properties: {} } }];
  const toolsB = [...toolsA, { name: 'bash', description: 'shell', parameters: { type: 'object', properties: {} } }];

  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_mcp', tools: toolsA })));
  assert.equal(step1.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1);
  assert.equal(openOptsSeen[0].mcpBridgeUrl, 'http://127.0.0.1:50000/mcp/rt_1');
  assert.equal(openOptsSeen[0].biliRelayUrl, 'http://127.0.0.1:50000/bili-relay/rt_1');
  const threadStart = mocks[0].requests.find(r => r.method === 'thread/start');
  assert.equal(threadStart.params.dynamicTools, undefined, 'MCP mode should not send duplicate dynamicTools');
  assert.match(threadStart.params.developerInstructions, /registered tools provided by the host_tools MCP server/);
  assert.doesNotMatch(threadStart.params.developerInstructions, /DSH/);
  const firstTurnStart = mocks[0].requests.find(r => r.method === 'turn/start');
  assert.equal(firstTurnStart.params.input[0].text, 'hello', 'plain single-user turn avoids JSON wrapper bloat');

  // Turn 2 adds a new tool (simulating dsh-ops ops_discover_tools): MUST reuse same thread!
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'done_1' }] },
    { role: 'user', content: [{ type: 'text', text: 'next step' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_mcp', tools: toolsB, messages: step2Messages })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1, 'tool-set change in MCP mode must NOT destroy or recreate thread');
  assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 2);
  assert.equal(boundCalls.at(-1).patch.schemas.length, 2);
  assert.equal(boundCalls.at(-1).patch.imageDetail, 'low');
  assert.equal(boundCalls.at(-1).patch.serviceTier, null, 'Standard mode clears the service tier for the bridge');

  // With the bridge enabled only the exact host_tools server is accepted; foreign and old names fail closed.
  let foreignMessages = step2Messages;
  for (const [server, marker] of [['evil_mcp', 'done_2'], ['dsh_tools', 'done_3']]) {
    foreignMcpServer = server;
    foreignMessages = [
      ...foreignMessages,
      { role: 'assistant', content: [{ type: 'text', text: marker }] },
      { role: 'user', content: [{ type: 'text', text: 'bad mcp' }] },
    ];
    let foreignError;
    await assert.rejects(
      collect(adapter.stream(baseOptions({ sessionId: 'sess_mcp', tools: toolsB, messages: foreignMessages }))),
      err => { foreignError = err; return err.code === 'CODEX_NATIVE_ACTION'; },
    );
    // Name the server and the mode, never the call payload.
    assert.match(foreignError.message, /item\/started for item type "mcpToolCall"/);
    assert.match(foreignError.message, new RegExp(`server "${server}", allowMcpTools=true`));
    assert.doesNotMatch(foreignError.message, /no host tool was invoked|arguments|result|inProgress/);
  }
  await adapter.dispose();
  assert.deepEqual(deletedTokens, ['rt_1', 'rt_1']);
});

test('Fast mode relays a custom-provider upstream through the bridge with priority even when the bili relay is off', async () => {
  const createRouteCalls = [];
  const boundCalls = [];
  const openOptsSeen = [];
  let bridgeTools = false;
  let bridgeOrigin;
  const fakeBridge = {
    hasTools: () => bridgeTools,
    resolveBiliOrigin: () => bridgeOrigin,
    async createRoute(opts) {
      createRouteCalls.push(opts);
      return { token: 'rt_fast', mcpUrl: 'http://127.0.0.1:50000/mcp/rt_fast', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/rt_fast' };
    },
    bindRoute(token, patch) { boundCalls.push({ token, patch }); },
    unbindStep() {},
    deleteRoute() {},
  };
  let speed = 'fast';
  const mocks = [];
  const open = async (_signal, opts) => {
    openOptsSeen.push(opts ?? {});
    const mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'relayed fast' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: speed, outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });

  const fastChunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(fastChunks.find(chunk => chunk.type === 'text-delta').text, 'relayed fast');
  assert.equal(createRouteCalls.length, 1, 'Fast on a custom provider must create a bridge route');
  assert.equal(createRouteCalls[0].useBili, false, 'the bili relay itself stays off');
  assert.equal(createRouteCalls[0].upstreamBaseUrl, 'https://up.example/v1');
  assert.equal(openOptsSeen[0].biliRelayUrl, 'http://127.0.0.1:50000/bili-relay/rt_fast');
  assert.deepEqual(openOptsSeen[0].upstream, { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' });
  assert.equal(mocks[0].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
  assert.equal(boundCalls[0].patch.serviceTier, 'priority', 'bridge.js must enforce priority on /responses');

  // Standard mode must neither force a relay nor create a bridge route.
  speed = 'standard';
  adapter.invalidateCatalog();
  const boundBeforeStandard = boundCalls.length;
  assert.ok(boundBeforeStandard >= 1, 'the Fast client must be bound with its priority patch');
  const standardChunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(standardChunks.find(chunk => chunk.type === 'text-delta').text, 'relayed fast');
  assert.equal(createRouteCalls.length, 1, 'Standard mode without MCP or bili relay must not create a route');
  assert.equal(openOptsSeen[1].biliRelayUrl, undefined);
  assert.equal('serviceTier' in mocks[1].requests.find(r => r.method === 'thread/start').params, false, 'Standard mode must not request priority');
  assert.equal(boundCalls.length, boundBeforeStandard, 'a plain client has no route to bind');
  assert.equal(boundCalls[0].patch.serviceTier, 'priority');

  // Explicit WebSocket keeps MCP and native priority but bypasses both relay lanes.
  bridgeTools = true;
  bridgeOrigin = 'http://127.0.0.1:18787';
  open.bridgePreferences = () => ({ mcpBridge: true, billionContext: true, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: 'fast', transport: 'websocket', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const wsChunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4', tools: [{ name: 'ops_glob', description: 'glob', parameters: { type: 'object', properties: {} } }] })));
  assert.equal(wsChunks.at(-1).reason.kind, 'stop');
  assert.equal(openOptsSeen[2].transport, 'websocket');
  assert.equal(openOptsSeen[2].biliRelayUrl, undefined, 'explicit WebSocket must not be rewritten through the Bili relay');
  assert.equal(openOptsSeen[2].mcpBridgeUrl, 'http://127.0.0.1:50000/mcp/rt_fast');
  assert.equal(createRouteCalls[1].useBili, false);
  assert.equal(mocks[2].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
  assert.equal(boundCalls.at(-1).patch.serviceTier, 'priority');
  await adapter.dispose();
});

test('warm pool keys keep relayed Fast clients separate from non-relay clients', async () => {
  const createRouteCalls = [];
  const openOptsSeen = [];
  const fakeBridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => undefined,
    async createRoute(opts) {
      createRouteCalls.push(opts);
      return { token: 'rt_warm', mcpUrl: 'http://127.0.0.1:50000/mcp/rt_warm', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/rt_warm' };
    },
    bindRoute() {},
    unbindStep() {},
    deleteRoute() {},
  };
  let speed = 'fast';
  let provider = 'sub2api';
  let turnCount = 0;
  const mocks = [];
  const open = async (_signal, opts) => {
    openOptsSeen.push(opts ?? {});
    const mock = mockClient({
      account: null,
      config: { modelProvider: provider, model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method !== 'turn/start') return;
        const myTurn = ++turnCount;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: `warm answer ${myTurn}` } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  let transport = 'sse';
  open.cacheKey = () => 'k1';
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: speed, transport, outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider, baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });

  const fast1 = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(fast1.find(chunk => chunk.type === 'text-delta').text, 'warm answer 1');
  assert.equal(openOptsSeen[0].transport, 'sse');
  assert.equal(createRouteCalls.length, 1);
  assert.equal(openOptsSeen[0].biliRelayUrl, 'http://127.0.0.1:50000/bili-relay/rt_warm');

  speed = 'standard';
  const standard = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(standard.find(chunk => chunk.type === 'text-delta').text, 'warm answer 2');
  assert.equal(mocks.length, 2, 'a Standard turn must not reuse the relayed Fast warm client');
  assert.equal(createRouteCalls.length, 1, 'Standard mode without relay must not create a route');
  assert.equal(openOptsSeen[1].biliRelayUrl, undefined);

  speed = 'fast';
  const fast2 = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(fast2.find(chunk => chunk.type === 'text-delta').text, 'warm answer 3');
  assert.equal(mocks.length, 2, 'the relayed Fast warm client must still be reused');
  assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 2);
  assert.equal(createRouteCalls.length, 1);

  // Switching transport must never reuse a warm CLI spawned for the other protocol.
  transport = 'websocket';
  const ws = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(ws.find(chunk => chunk.type === 'text-delta').text, 'warm answer 4');
  assert.equal(mocks.length, 3, 'WebSocket must not reuse the SSE warm client');
  assert.equal(openOptsSeen[2].transport, 'websocket');
  assert.equal(openOptsSeen[2].biliRelayUrl, undefined, 'WebSocket must bypass the Fast HTTP relay');
  assert.equal(createRouteCalls.length, 1, 'WebSocket must not create a relay route');
  assert.equal(mocks[2].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
  transport = 'sse';
  const fast3 = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(fast3.find(chunk => chunk.type === 'text-delta').text, 'warm answer 5');
  assert.equal(mocks.length, 3, 'the SSE warm client must be reused after switching back');
  provider = 'provider-b';
  const switched = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(switched.find(chunk => chunk.type === 'text-delta').text, 'warm answer 6');
  assert.equal(mocks.length, 4, 'the same address and mode with a new provider must open a new client');
  await adapter.dispose();
});

test('parked canContinue and canResume re-bind Fast priority after unbindStep', async () => {
  const events = [];
  let routeSeq = 0;
  const fakeBridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => undefined,
    async createRoute() {
      return { token: `rt_parked_${++routeSeq}`, mcpUrl: 'http://127.0.0.1:50000/mcp/x', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/x' };
    },
    bindRoute(_token, patch) { events.push(`bind:${patch.serviceTier}`); },
    unbindStep() { events.push('unbind'); },
    deleteRoute() {},
  };
  const mocks = [];
  const open = async () => {
    const index = mocks.length;
    let turns = 0;
    const mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method !== 'turn/start') return;
        turns++;
        events.push('turn/start');
        queueMicrotask(() => {
          if (index === 1) {
            mock.emitToolCall({ id: 'req_1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' } } });
          } else {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `m_${turns}`, delta: `answer ${turns}` } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          }
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
      onToolReply() {
        events.push('tool-reply');
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_resumed', delta: 'resumed answer' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });
  const tools = [toolSchema('read_file')];
  const unbinds = () => events.filter(event => event === 'unbind').length;
  // for-await would return() the iterator and hide a late unbind. Stop on `type`, or drain to done when omitted.
  const pullUntil = async (iterator, type) => {
    const chunks = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        assert.equal(type, undefined);
        return chunks;
      }
      chunks.push(next.value);
      if (next.value?.type === type) return chunks;
    }
  };

  const firstIt = adapter.stream(baseOptions({ sessionId: 'sess_continue' }));
  const first = await pullUntil(firstIt, 'finish');
  assert.equal(first.at(-1).reason.kind, 'stop');
  assert.equal(unbinds(), 1, 'idle finish must already have released the step');
  const resumeIt = adapter.stream(baseOptions({ sessionId: 'sess_resume', tools }));
  const firstResume = await pullUntil(resumeIt, 'finish');
  assert.equal(firstResume.at(-1).reason.kind, 'tool-calls');
  assert.equal(unbinds(), 2, 'tool-calls finish must already have released the step');
  assert.equal(mocks.length, 2);

  const continueMark = events.length;
  const continuedIt = adapter.stream(baseOptions({
    sessionId: 'sess_continue',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ],
  }));
  await pullUntil(continuedIt, 'text-delta');
  const unbindsAtContinue = unbinds();
  assert.equal((await firstIt.return()).done, true);
  assert.equal(unbinds(), unbindsAtContinue, 'returning the idle stream must not drop the reused step');
  const continued = await pullUntil(continuedIt);
  assert.equal(continued.at(-1).reason.kind, 'stop');
  assert.deepEqual(events.slice(continueMark), ['bind:priority', 'turn/start', 'unbind']);

  const resumeMark = events.length;
  const toolMessages = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'call_1', isError: false, content: [{ type: 'text', text: 'ok' }] },
  ];
  const resumedIt = adapter.stream(baseOptions({ sessionId: 'sess_resume', tools, messages: toolMessages }));
  await pullUntil(resumedIt, 'text-delta');
  const unbindsAtResume = unbinds();
  assert.equal((await resumeIt.return()).done, true);
  assert.equal(unbinds(), unbindsAtResume, 'returning the tool-calls stream must not drop the reused step');
  const resumed = await pullUntil(resumedIt);
  assert.equal(resumed.at(-1).reason.kind, 'stop');
  assert.deepEqual(events.slice(resumeMark), ['bind:priority', 'tool-reply', 'unbind']);
  assert.equal(mocks.length, 2, 'both parked threads must be reused');
  assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mocks[1].requests.filter(r => r.method === 'thread/start').length, 1);
  await adapter.dispose();
});

test('parked idle deltas keep normal long tool text and only trim after a real overflow', async () => {
  const mock = mockClient({
    onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const first = await collect(adapter.stream(baseOptions({ sessionId: 'sess_delta' })));
  assert.equal(first.at(-1).reason.kind, 'stop');

  // A 30k tool result is normal traffic. On a direct (non-relay) parked thread it must survive
  // untouched: the old pre-emptive 20k cap only belongs behind an actual per-turn overflow.
  const normal = 'n'.repeat(30_000);
  await collect(adapter.stream(baseOptions({
    sessionId: 'sess_delta',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'tool', toolCallId: 'call_normal', content: [{ type: 'text', text: normal }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ],
  })));
  const secondInput = mock.requests.filter(r => r.method === 'turn/start')[1].params.input[0].text;
  assert.ok(secondInput.includes(normal));
  assert.doesNotMatch(secondInput, /characters elided/);

  // Only a delta that really exceeds the 900k per-turn character limit falls back to the marked
  // trim, and the turn still terminates instead of failing or dropping the text silently.
  const huge = 'h'.repeat(1_200_000);
  const third = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_delta',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'tool', toolCallId: 'call_normal', content: [{ type: 'text', text: normal }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
      { role: 'tool', toolCallId: 'call_huge', content: [{ type: 'text', text: huge }] },
      { role: 'user', content: [{ type: 'text', text: 'finish' }] },
    ],
  })));
  assert.equal(third.at(-1).reason.kind, 'stop');
  const thirdInput = mock.requests.filter(r => r.method === 'turn/start')[2].params.input[0].text;
  assert.match(thirdInput, /characters elided/);
  assert.equal(thirdInput.includes(huge), false);
});

test('bili-relay warm client is reused Fast-Speed-Fast while bindRoute flips serviceTier', async () => {
  const events = [];
  const createRouteCalls = [];
  const patches = [];
  const fakeBridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:9',
    async createRoute(opts) {
      createRouteCalls.push(opts);
      return { token: 'rt_warm_tier', mcpUrl: 'http://127.0.0.1:50000/mcp/w', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/w' };
    },
    bindRoute(_token, patch) { events.push(`bind:${patch.serviceTier}`); patches.push(patch); },
    unbindStep() { events.push('unbind'); },
    deleteRoute() {},
  };
  let speed = 'fast';
  let turns = 0;
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method, params) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method === 'thread/start') {
          events.push(`thread/start:${params?.serviceTier ?? 'none'}`);
          return undefined;
        }
        if (method !== 'turn/start') return;
        const myTurn = ++turns;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: `warm answer ${myTurn}` } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.cacheKey = () => 'k1';
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: speed, outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });

  for (const [index, mode] of ['fast', 'standard', 'fast'].entries()) {
    speed = mode;
    const chunks = await collect(adapter.stream(baseOptions({
      model: 'gpt-5.4',
      ...(index === 0 ? { purpose: 'session-title', sessionId: 'sess_warm_tier', maxTokens: 111 } : {}),
      ...(index === 1 ? { maxTokens: 222 } : {}),
    })));
    assert.equal(chunks.at(-1).reason.kind, 'stop');
  }
  // The following normal turn must restore conversation and clear the previous output budget.
  assert.deepEqual(
    patches.filter(patch => patch.step !== undefined).map(patch => [patch.sessionId, patch.purpose, patch.maxOutputTokens]),
    [[null, 'session-title', 111], [null, 'conversation', 222], [null, 'conversation', null]],
  );
  assert.equal(mocks.length, 1, 'Fast → Standard → Fast must reuse the same warm client');
  assert.equal(createRouteCalls.length, 1, 'the relayed warm route must be created once');
  assert.equal(events.filter(e => e === 'unbind').length, 3);
  const threads = [];
  events.forEach((event, index) => { if (event.startsWith('thread/start:')) threads.push({ index, event }); });
  assert.deepEqual(threads.map(t => t.event), ['thread/start:priority', 'thread/start:none', 'thread/start:priority']);
  const lastBindBefore = index => events.slice(0, index).filter(e => e.startsWith('bind:')).at(-1);
  assert.deepEqual(threads.map(t => lastBindBefore(t.index)), ['bind:priority', 'bind:null', 'bind:priority']);
  await adapter.dispose();
});

test('bili-relay turns hide billion-context ACP marker items but keep the real answer text', async () => {
  const answer = 'ACK';
  const marker = '\n📦 [ACP] Compressed m00001–m00067 → 1 block(s), ~103418 tokens saved.\n';
  const answerItem = { id: 'msg-proxy-2-3d8755eca6fa4cce', type: 'agentMessage', text: answer, phase: 'final_answer' };
  // acp_status receipts are the only multi-line marker (a [acp-status] report body).
  const statusItem = { id: 'msg-proxy-1796783343367-1', type: 'agentMessage', text: '\n📊 [ACP] acp_status result:\n[acp-status]\nACTIVE SURFACE: x\n[/acp-status]\n' };
  // Ordinary prose that quotes a receipt, under a receipt-shaped id, stays visible; a
  // marker-shaped line is only hidden when its body starts with a confirmed op word.
  const quoteItem = { id: 'msg-proxy-1796783343367-3', type: 'agentMessage', text: 'Note that 📦 [ACP] Compressed receipts are hidden.\n' };
  const unconfirmedItem = { id: 'msg-proxy-1796783343367-4', type: 'agentMessage', text: '\n📦 [ACP] Folded m00001–m00002\n' };
  // Other Bili 0.1.219 receipts confirmed from source: acp_cache has no icon of its own (📦
  // fallback) and search_context zero-result toolOk bodies use the 🔍 icon.
  const cacheReportItem = { id: 'msg-proxy-1796783343367-5', type: 'agentMessage', text: '\n📦 [ACP] ACP CACHE REPORT (3 block(s)) — ~3000 tokens, 40 item(s)\n' };
  const noBlocksItem = { id: 'msg-proxy-1796783343367-6', type: 'agentMessage', text: '\n🔍 [ACP] No compressed blocks exist yet — nothing to search.\n' };
  const noMatchItem = { id: 'msg-proxy-1796783343367-7', type: 'agentMessage', text: '\n🔍 [ACP] No blocks matched "zeta" among 12 block(s).\n' };
  // Compression gate results from newer proxy builds can be bare [ACP] lines without an icon.
  const refusedItem = { id: 'msg-proxy-1796783343367-8', type: 'agentMessage', text: '\n[ACP] Compression refused: no net shrink.\n' };
  const noopItem = { id: 'msg-proxy-1796783343367-9', type: 'agentMessage', text: '\n[ACP] Compression no-op: nothing was folded.\n' };
  const fakeBridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:9',
    async createRoute() { return { token: 'rt_marker', mcpUrl: 'http://127.0.0.1:50000/mcp/m', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/m' }; },
    bindRoute() {}, unbindStep() {}, deleteRoute() {},
  };
  const withMarkerTurn = completedFragment => {
    let mock;
    const open = async () => {
      const markerItem = { id: 'msg-proxy-1796783343367-0', type: 'agentMessage', text: marker };
      const markerCompleted = { ...markerItem, text: completedFragment ? '\n' : marker };
      const proseItem = { id: 'msg_m3', type: 'agentMessage', text: marker };
      mock = mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
        onRequest(method) {
          if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
          if (method === 'thread/start') return undefined;
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            // billion-context emits its receipt as one complete delta under a synthetic item id.
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: markerItem.id, delta: marker } });
            // The CLI may repeat the degraded completion (item/completed then turn.items); the
            // fragment must stay hidden both times and never become a stray block.
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: markerCompleted } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: markerCompleted } });
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: statusItem.id, delta: statusItem.text } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: statusItem } });
            // A synthetic-prefixed id is not enough: text that is not a standalone receipt stays.
            const plainItem = { id: 'msg-proxy-1796783343367-2', type: 'agentMessage', text: 'plain prose under a synthetic id' };
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: plainItem.id, delta: plainItem.text } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: plainItem } });
            // The same text under a normal model item id is ordinary output and stays visible.
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: proseItem.id, delta: marker } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: proseItem } });
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: quoteItem.id, delta: quoteItem.text } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: quoteItem } });
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: unconfirmedItem.id, delta: unconfirmedItem.text } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: unconfirmedItem } });
            for (const receipt of [cacheReportItem, noBlocksItem, noMatchItem, refusedItem, noopItem]) {
              mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: receipt.id, delta: receipt.text } });
              mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: receipt } });
            }
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: answerItem.id, delta: answer } });
            mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: answerItem } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [answerItem, markerCompleted, statusItem] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      return mock.client;
    };
    open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
    open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    open.inspectCodexHome = async () => ({ upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' }, mcpServers: [] });
    return open;
  };

  const relayAdapter = createAdapter(FakeLlmAdapter, { open: withMarkerTurn(true), bridge: fakeBridge });
  const relayed = await collect(relayAdapter.stream(baseOptions({ model: 'gpt-5.4' })));
  const relayedText = relayed.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(relayedText, 'plain prose under a synthetic id' + marker + quoteItem.text + unconfirmedItem.text + answer, 'a standalone ACP receipt must not reach the answer transcript');
  assert.deepEqual(relayed.filter(c => c.type === 'block-start').map(c => c.index), [0, 1, 2, 3, 4], 'hidden items must not desynchronise block indices');
  assert.equal(relayed.filter(c => c.type === 'block-end' && c.block.type === 'text').length, 5);
  assert.equal(relayed.at(-1).reason.kind, 'stop');
  await relayAdapter.dispose();

  // A direct CLI turn never sees a billion-context receipt on the wire; the same id/text shape is
  // ordinary model output there and must stay visible with its completed snapshot intact.
  const directAdapter = createAdapter(FakeLlmAdapter, { open: withMarkerTurn(false) });
  const direct = await collect(directAdapter.stream(baseOptions({ model: 'gpt-5.4' })));
  const directText = direct.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(directText, marker + statusItem.text + 'plain prose under a synthetic id' + marker + quoteItem.text + unconfirmedItem.text + cacheReportItem.text + noBlocksItem.text + noMatchItem.text + refusedItem.text + noopItem.text + answer);
  await directAdapter.dispose();
});

test('bili-relay hidden receipts count toward the text and item limits', async () => {
  const bridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:9',
    async createRoute() { return { token: 'rt_limit', mcpUrl: 'http://127.0.0.1:9/mcp', relayBaseUrl: 'http://127.0.0.1:9/bili-relay' }; },
    bindRoute() {}, unbindStep() {}, deleteRoute() {},
  };
  const makeOpen = emit => {
    let mock;
    const open = async () => {
      mock = mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
        onRequest(method) {
          if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
          if (method === 'thread/start') return undefined;
          if (method !== 'turn/start') return;
          queueMicrotask(() => emit(mock));
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      return mock.client;
    };
    open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
    open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    open.inspectCodexHome = async () => ({ upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' }, mcpServers: [] });
    return open;
  };

  // One jumbo receipt (> 8 MiB) must fail like any oversized text response.
  const hugeAdapter = createAdapter(FakeLlmAdapter, { open: makeOpen(mock => {
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg-proxy-1796783343367-0', delta: '\n📦 [ACP] Compressed ' + 'x'.repeat(8 * 1024 * 1024 + 1) + '\n' } });
  }), bridge });
  await assert.rejects(collect(hugeAdapter.stream(baseOptions({ model: 'gpt-5.4' })), err => err?.code === 'CODEX_STREAM_LIMIT'));
  await hugeAdapter.dispose();

  // A receipt flood must fail once the combined visible + hidden item count reaches the limit.
  const floodAdapter = createAdapter(FakeLlmAdapter, { open: makeOpen(async mock => {
    for (let i = 0; i < 2049; i++) {
      mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `msg-proxy-1796783343367-${i}`, delta: '\n📦 [ACP] Compressed folded\n' } });
      await new Promise(resolve => setImmediate(resolve));
    }
  }), bridge });
  await assert.rejects(collect(floodAdapter.stream(baseOptions({ model: 'gpt-5.4' })), err => err?.code === 'CODEX_STREAM_LIMIT'));
  await floodAdapter.dispose();
});

const markerRelayHarness = emit => {
  let mock;
  const bridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:9',
    async createRoute() { return { token: 'rt_dedupe', mcpUrl: 'http://127.0.0.1:9/mcp', relayBaseUrl: 'http://127.0.0.1:9/bili-relay' }; },
    bindRoute() {}, unbindStep() {}, deleteRoute() {},
  };
  const open = async () => {
    mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method === 'thread/start') return undefined;
        if (method !== 'turn/start') return;
        queueMicrotask(() => { Promise.resolve(emit(mock)).catch(() => {}); });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    return mock.client;
  };
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({ upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' }, mcpServers: [] });
  return { open, bridge };
};

test('bili-relay deduplicates repeated receipt completion snapshots without recharging the budget', async () => {
  // A single 5 MiB receipt plus two identical item/completed replays would exceed 8 MiB if each
  // snapshot were charged again; completion replays of an already hidden id must be free.
  const receipt = '\n📦 [ACP] Compressed ' + 'x'.repeat(5 * 1024 * 1024) + '\n';
  const receiptId = 'msg-proxy-1796783343367-0';
  const answerItem = { id: 'msg-proxy-2-3d8755eca6fa4cce', type: 'agentMessage', text: 'ACK', phase: 'final_answer' };
  const { open, bridge } = markerRelayHarness(mock => {
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: receiptId, delta: receipt } });
    for (let i = 0; i < 2; i++) {
      mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: receiptId, type: 'agentMessage', text: receipt } } });
    }
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: answerItem.id, delta: answerItem.text } });
    mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: answerItem } });
    mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [answerItem] } } });
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(text, 'ACK', 'a receipt completion replay must not be charged or exposed');
  assert.deepEqual(chunks.filter(c => c.type === 'block-start').map(c => c.index), [0]);
  await adapter.dispose();
});

test('bili-relay counts a hidden receipt toward the 2048-item budget', async () => {
  const { open, bridge } = markerRelayHarness(async mock => {
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'msg-proxy-1796783343367-0', delta: '\n📦 [ACP] Compressed one\n' } });
    for (let i = 0; i < 2048; i++) {
      mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `m_${i}`, delta: `line ${i}\n` } });
      await new Promise(resolve => setImmediate(resolve));
    }
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  await assert.rejects(collect(adapter.stream(baseOptions({ model: 'gpt-5.4' }))), err => err?.code === 'CODEX_STREAM_LIMIT' && err.message.includes('response exceeded its text limit'), 'the 2049th new item must be rejected even though the receipt is hidden');
  await adapter.dispose();
});

test('bili-relay deduplicates a receipt completion replay when the item budget is already full', async () => {
  const answerItem = { id: 'msg-proxy-2-3d8755eca6fa4cce', type: 'agentMessage', text: 'ACK', phase: 'final_answer' };
  const receipt = '\n📦 [ACP] Compressed one\n';
  const receiptId = 'msg-proxy-1796783343367-1';
  // 1 visible answer + 2047 hidden receipts fill the 2048-item budget; replaying one receipt's
  // item/completed at that point must be treated as a completion, not as item number 2049.
  const { open, bridge } = markerRelayHarness(async mock => {
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: answerItem.id, delta: answerItem.text } });
    mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: answerItem } });
    for (let i = 0; i < 2047; i++) {
      mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `msg-proxy-1796783343367-${i + 1}`, delta: receipt } });
      await new Promise(resolve => setImmediate(resolve));
    }
    mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: receiptId, type: 'agentMessage', text: receipt } } });
    mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [answerItem] } } });
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(text, 'ACK');
  assert.deepEqual(chunks.filter(c => c.type === 'block-start').map(c => c.index), [0]);
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  await adapter.dispose();
});

test('bili-relay reuses the hidden item slot when a real extension appears at a full budget', async () => {
  const receiptId = 'msg-proxy-1796783343367-0';
  const answerItem = { id: 'msg-proxy-2-3d8755eca6fa4cce', type: 'agentMessage', text: 'ACK', phase: 'final_answer' };
  const { open, bridge } = markerRelayHarness(async mock => {
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: answerItem.id, delta: answerItem.text } });
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: receiptId, delta: '\n📦 [ACP] Compressed one\n' } });
    for (let i = 0; i < 2046; i++) {
      mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `m_${i}`, delta: `line ${i}\n` } });
      await new Promise(resolve => setImmediate(resolve));
    }
    mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: receiptId, delta: ' extended\n' } });
    mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [answerItem] } } });
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(text, 'ACK' + Array.from({ length: 2046 }, (_, i) => `line ${i}\n`).join('') + ' extended\n');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  await adapter.dispose();
});

test('bili-relay receipt-only turn still fails EMPTY_RESPONSE instead of stopping with no answer', async () => {
  const marker = '\n📦 [ACP] Compressed m00001–m00067 → 1 block(s), ~103418 tokens saved.\n';
  const markerCompleted = { id: 'msg-proxy-1796783343367-0', type: 'agentMessage', text: '\n' };
  let mock;
  const bridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:9',
    async createRoute() { return { token: 'rt_empty', mcpUrl: 'http://127.0.0.1:9/mcp', relayBaseUrl: 'http://127.0.0.1:9/bili-relay' }; },
    bindRoute() {}, unbindStep() {}, deleteRoute() {},
  };
  const open = async () => {
    mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method === 'thread/start') return undefined;
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: markerCompleted.id, delta: marker } });
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: markerCompleted } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [markerCompleted] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    return mock.client;
  };
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({ upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' }, mcpServers: [] });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  await assert.rejects(collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })), err => err?.code === 'EMPTY_RESPONSE'));
  await adapter.dispose();
});

test('bili-relay keeps a hidden receipt across a dynamic tool step in the same turn', async () => {
  const marker = '\n📦 [ACP] Compressed m00001–m00067 → 1 block(s), ~103418 tokens saved.\n';
  const answer = 'ACK';
  const markerItem = { id: 'msg-proxy-1796783343367-0', type: 'agentMessage', text: marker };
  const markerCompleted = { ...markerItem, text: '\n' };
  const answerItem = { id: 'msg-proxy-2-1', type: 'agentMessage', text: answer, phase: 'final_answer' };
  let mock;
  const bridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:9',
    async createRoute() { return { token: 'rt_step', mcpUrl: 'http://127.0.0.1:9/mcp', relayBaseUrl: 'http://127.0.0.1:9/bili-relay' }; },
    bindRoute() {}, unbindStep() {}, deleteRoute() {},
  };
  let turnStarts = 0;
  const open = async () => {
    mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method === 'thread/start') return undefined;
        if (method !== 'turn/start') return;
        turnStarts += 1;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: markerItem.id, delta: marker } });
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: markerCompleted } });
          mock.emitToolCall({ params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_marker_step', tool: 'read_file', arguments: '{"path":"a.txt"}' } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
      onToolReply({ totalReplies }) {
        if (totalReplies !== 1) return;
        queueMicrotask(() => {
          // Replayed snapshot of the receipt after output() was rebuilt for this step.
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: markerCompleted } });
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: answerItem.id, delta: answer } });
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: answerItem } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [markerCompleted, answerItem] } } });
        });
      },
    });
    return mock.client;
  };
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({ upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' }, mcpServers: [] });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const tools = [toolSchema('read_file')];
  const sessionId = 'marker_cross_step';
  const step1 = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4', sessionId, tools })));
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');
  assert.equal(step1.filter(c => c.type === 'block-end').some(c => c.block.type === 'tool-call'), true, 'tool calls stay on the normal path');
  assert.equal(step1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '');
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_marker_step', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'call_marker_step', content: [{ type: 'text', text: 'A' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4', sessionId, tools, messages: step2Messages })));
  const text = step2.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(text, answer, 'a replayed blank receipt snapshot must not open a new block');
  assert.deepEqual(step2.filter(c => c.type === 'block-start').map(c => c.index), [0]);
  assert.equal(turnStarts, 1, 'the same active turn is steered, not restarted');
  await adapter.dispose();
});

test('Fast mode leaves OpenAI, ChatGPT, and OpenAI-provider upstreams unrelayed', async () => {
  const upstreams = [
    { kind: 'openai', baseUrl: 'https://api.openai.com/v1' },
    { kind: 'chatgpt', baseUrl: 'https://chatgpt.com/backend-api/codex' },
    { kind: 'provider', provider: 'openai', baseUrl: 'https://api.openai.com/v1' },
  ];
  for (const upstream of upstreams) {
    const createRouteCalls = [];
    const openOptsSeen = [];
    let mock;
    const fakeBridge = {
      hasTools: () => false,
      resolveBiliOrigin: () => undefined,
      async createRoute(opts) {
        createRouteCalls.push(opts);
        return { token: 'rt_unrelayed', mcpUrl: 'http://127.0.0.1:50000/mcp/x', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/x' };
      },
      bindRoute() { throw new Error('an unrelayed client must not own a bridge route'); },
      unbindStep() {},
      deleteRoute() {},
    };
    const open = async (_signal, opts) => {
      openOptsSeen.push(opts ?? {});
      mock = mockClient({
        account: null,
        config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
        onRequest(method) {
          if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
          if (method !== 'turn/start') return;
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: `${upstream.kind} fast` } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        },
      });
      return mock.client;
    };
    open.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
    open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    open.inspectCodexHome = async () => ({ upstream, mcpServers: [] });
    const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });
    const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
    assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, `${upstream.kind} fast`);
    assert.equal(createRouteCalls.length, 0, `${upstream.kind} upstream must not create a bridge route`);
    assert.equal(openOptsSeen[0].biliRelayUrl, undefined, `${upstream.kind} upstream must not pass biliRelayUrl`);
    assert.equal(mock.requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
    await adapter.dispose();
  }
});

test('catalogFallbackForProvider strips a prior provider Fast tier so Fast falls back to priority', async () => {
  const row = (model, extra = {}) => ({ model, displayName: model, inputModalities: ['text'], ...extra });
  let provider = 'provider-a';
  const opened = [];
  const open = async () => {
    const openedFor = provider;
    const mock = mockClient({
      account: null,
      config: { modelProvider: openedFor, model: 'gpt-5.4', modelContextWindow: 128000 },
      onRequest(method) {
        if (method === 'model/list') {
          return openedFor === 'provider-a'
            ? {
                data: [row('gpt-5.4', { serviceTiers: [{ id: 'fast', name: 'Fast' }] }), row('gpt-6-sol')],
                nextCursor: null,
              }
            : { data: [row('gpt-5.4')], nextCursor: null };
        }
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'fallback priority' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    opened.push(mock);
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'fast', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, { open });

  assert.equal((await adapter.catalog()).models.get('gpt-5.4').fastTier, 'fast');
  provider = 'provider-b';
  adapter.invalidateCatalog();
  const chunks = await collect(adapter.stream(baseOptions({ model: 'gpt-6-sol' })));
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'fallback priority');
  assert.equal(opened[1].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');
  assert.equal((await adapter.catalog()).models.get('gpt-6-sol').fastTier, undefined, 'a foreign provider Fast tier must be stripped');
  await adapter.dispose();
});

test('parked duplicate dynamic calls cannot replay after disconnect', async () => {
  const tools = [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } }];
  for (const waitForClose of [false, true]) {
    const mocks = [];
    const params = { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: {} };
    const open = async () => {
      const mock = mockClient({ async onRequest(method) {
        if (method === 'turn/start') {
          queueMicrotask(() => mock.emitToolCall({ id: 'original', params }));
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
      } });
      mocks.push(mock);
      return mock.client;
    };
    const adapter = createAdapter(FakeLlmAdapter, { open, toolBatchSettleMs: 10, toolBatchMaxMs: 30 });
    try {
      const initial = baseOptions({ sessionId: `duplicate_parked_${waitForClose}`, tools });
      assert.equal((await collect(adapter.stream(initial))).at(-1).reason.kind, 'tool-calls');
      mocks[0].emitToolCall({ id: 'duplicate', params });
      if (waitForClose) await new Promise(resolve => setImmediate(resolve));
      const messages = [...initial.messages,
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'ok' }] },
      ];
      for (let i = 0; i < 2; i++) {
        await assert.rejects(collect(adapter.stream({ ...initial, messages })), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
      }
      assert.equal(mocks.length, 1);
      assert.equal(mocks[0].toolReplies.length, 0);
      assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 1);
      assert.equal(mocks[0].toolDenials[0].error.code, 'CODEX_PROTOCOL_MISMATCH');
    } finally { await adapter.dispose(); }
  }
});

test('resolved dynamic calls reject the whole batch without replay or steering', async () => {
  const tools = [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } }];
  for (const mode of ['before-output', 'during-output', 'last-block', 'parked', 'changed-prefix', 'during-responses', 'active', 'resolved-disconnect', 'ordinary-disconnect']) {
    let resolved = false, checks = 0, armed = false;
    const mocks = [];
    const open = async () => {
      const mock = mockClient({ async onRequest(method) {
        if (method === 'turn/start') {
          queueMicrotask(() => {
            for (const n of [1, 2]) mock.emitToolCall({ id: `req_${n}`,
              params: { threadId: 'thr_1', turnId: 'turn_1', callId: `call_${n}`, tool: 'read_file', arguments: {} },
              isResolved: n === 2 ? () => {
                if (armed && mode === 'during-responses' && ++checks === 1) queueMicrotask(() => { resolved = true; });
                if (mode === 'during-output' && ++checks === 1) queueMicrotask(() => { resolved = true; });
                return resolved;
              } : undefined,
            });
            if (mode === 'before-output') resolved = true;
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
        if (method === 'turn/steer') {
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'answer', delta: 'ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turnId: 'turn_1' };
        }
      } });
      mocks.push(mock);
      return mock.client;
    };
    const adapter = createAdapter(FakeLlmAdapter, { open, toolBatchSettleMs: 10, toolBatchMaxMs: 30 });
    try {
      const initial = baseOptions({ sessionId: `resolved_${mode}`, tools });
      if (mode === 'last-block') {
        const stream = adapter.stream(initial)[Symbol.asyncIterator]();
        for (;;) {
          const next = await stream.next();
          assert.equal(next.done, false);
          assert.notEqual(next.value.type, 'finish');
          if (next.value.type === 'block-end' && next.value.block?.type === 'tool-call' && next.value.block.id === 'call_2') break;
        }
        resolved = true;
        await assert.rejects(async () => { while (!(await stream.next()).done) {} }, { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
        assert.equal(mocks[0].closeCalls, 1);
      } else if (mode === 'before-output' || mode === 'during-output') {
        await assert.rejects(collect(adapter.stream(initial)), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
      } else {
        const first = await collect(adapter.stream(initial));
        assert.equal(first.at(-1).reason.kind, 'tool-calls');
        armed = true;
        if (mode === 'parked' || mode === 'changed-prefix' || mode === 'resolved-disconnect') resolved = true;
        if (mode.endsWith('-disconnect')) {
          mocks[0].closeWith(new Error('disconnected while parked'));
          await new Promise(resolve => setImmediate(resolve));
        }
        const messages = [
          ...(mode === 'changed-prefix' ? baseOptions().messages.map(m => ({ ...m, content: [{ type: 'text', text: 'changed' }] })) : initial.messages),
          { role: 'assistant', content: [1, 2].map(n => ({ type: 'tool-call', id: `call_${n}`, name: 'read_file', arguments: '{}' })) },
          ...[1, 2].map(n => ({ role: 'tool', toolCallId: `call_${n}`, content: [{ type: 'text', text: 'ok' }] })),
          { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
        ];
        const next = mode === 'resolved-disconnect' ? undefined : collect(adapter.stream({ ...initial, messages }));
        if (mode === 'ordinary-disconnect') {
          assert.equal((await next).at(-1).reason.kind, 'tool-calls');
          assert.equal(mocks.length, 2);
        } else if (mode === 'active') assert.equal((await next).at(-1).reason.kind, 'stop');
        else if (next) await assert.rejects(next, { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
        if (mode === 'parked' || mode === 'during-responses') {
          await assert.rejects(collect(adapter.stream({ ...initial, messages: structuredClone(messages) })), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
          const marker = { role: 'developer', source: { kind: 'tool-registry' }, content: [{ type: 'tool-addition', toolName: 'other' }] };
          await assert.rejects(collect(adapter.stream({ ...initial, messages: [...messages, marker] })), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
          assert.equal(mocks.length, 1);
          resolved = false;
          armed = false;
          const changed = [...messages, { role: 'user', content: [{ type: 'text', text: 'new request' }] }];
          assert.equal((await collect(adapter.stream({ ...initial, messages: changed }))).at(-1).reason.kind, 'tool-calls');
        }
        if (mode === 'resolved-disconnect') {
          assert.equal(mocks.length, 1);
          resolved = false;
          for (let i = 0; i < 8; i++) {
            await collect(adapter.stream({ ...initial, sessionId: `late_${i}` }));
            resolved = true;
            mocks.at(-1).closeWith(new Error('disconnected while parked'));
            await new Promise(resolve => setImmediate(resolve));
            resolved = false;
          }
          const count = mocks.length;
          await collect(adapter.stream({ ...initial, purpose: 'session-title' }));
          await assert.rejects(collect(adapter.stream({ ...initial, messages })), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
          await assert.rejects(collect(adapter.stream({ ...initial, messages: structuredClone(messages) })), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
          await assert.rejects(collect(adapter.stream({ ...initial, messages: [...messages,
            { role: 'user', content: [{ type: 'text', text: '<system-reminder>host notice</system-reminder>' }] },
          ] })), { code: 'CODEX_TOOL_REPLY_UNCONFIRMED' });
          assert.equal(mocks.length, count + 1, 'only auxiliary work may open a client');
          assert.ok(mocks.every(mock => mock.toolReplies.length === 0));
          assert.equal((await collect(adapter.stream(initial))).at(-1).reason.kind, 'tool-calls');
        }
      }
      assert.equal(mocks.length, mode === 'resolved-disconnect' ? 11 : ['parked', 'during-responses'].includes(mode) || mode.endsWith('-disconnect') ? 2 : 1);
      assert.equal(mocks[0].toolReplies.length, mode === 'active' ? 2 : 0);
      assert.equal(mocks[0].requests.filter(r => r.method === 'turn/steer').length, mode === 'active' ? 1 : 0);
      assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 1);
    } finally { await adapter.dispose(); }
  }
});

test('canResume turn/steer resumes trailing user text and rejects a lost receipt without replay', async () => {
  // A lost or mismatched steer receipt cannot prove non-delivery; never replay the turn.
  const steerCases = [
    { sessionId: 'sess_steer', result: { turnId: 'turn_1' } },
    { sessionId: 'sess_steer_empty', result: {}, code: 'CODEX_STEER_UNCONFIRMED' },
    { sessionId: 'sess_steer_bad', result: { turnId: 'turn_other' }, code: 'CODEX_STEER_UNCONFIRMED' },
    { sessionId: 'sess_steer_throw', result: Object.assign(new Error('Codex transport write failed'), { code: 'TRANSPORT' }), code: 'CODEX_STEER_UNCONFIRMED' },
    { sessionId: 'sess_steer_closed', result: Object.assign(new Error('Codex transport closed'), { code: 'STREAM_CLOSED' }), code: 'CODEX_STEER_UNCONFIRMED' },
    { sessionId: 'sess_steer_timeout', result: Object.assign(new Error('Codex request timed out'), { code: 'TIMEOUT' }), code: 'CODEX_STEER_UNCONFIRMED' },
    { sessionId: 'sess_steer_protocol', result: Object.assign(new Error('Invalid Codex protocol'), { code: 'CODEX_PROTOCOL_MISMATCH' }), code: 'CODEX_STEER_UNCONFIRMED' },
    { sessionId: 'sess_steer_plugin', result: Object.assign(new Error('plugin interrupted'), { code: 'CODEX_PLUGIN_INTERRUPTED' }), code: 'CODEX_STEER_UNCONFIRMED' },
    { sessionId: 'sess_steer_unsent', result: Object.assign(new Error('Codex transport is closed'), { code: 'STREAM_CLOSED', unsent: true }), code: 'STREAM_CLOSED' },
    { sessionId: 'sess_steer_rejected', result: Object.assign(new Error('Codex RPC failed'), { code: 'CODEX_REQUEST_REJECTED', rpcCode: -32600 }), code: 'CODEX_REQUEST_REJECTED' },
    { sessionId: 'sess_steer_auth', result: Object.assign(new Error('Codex login required'), { code: 'AUTH' }), code: 'AUTH' },
    { sessionId: 'sess_steer_native', result: Object.assign(new Error('Codex native action denied'), { code: 'CODEX_NATIVE_ACTION' }), code: 'CODEX_NATIVE_ACTION' },
    { sessionId: 'sess_steer_unknown', result: Object.assign(new Error('unexpected failure marker'), { code: 'CODEX_TURN_FAILED' }), code: 'CODEX_TURN_FAILED' },
  ];
  const tools = [{ name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } }];
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'call_1', toolName: 'read_file', content: [{ type: 'text', text: 'file body' }] },
    { role: 'user', content: [{ type: 'text', text: '[host notice: subagent finished]' }] },
    { role: 'user', content: [{ type: 'text', text: 'const s = "中文\\nquote";\nconsole.log(s);' }] },
  ];
  for (const item of steerCases) {
    const steers = [];
    const mocks = [];
    const open = async () => {
      const mock = mockClient({
        async onRequest(method, params) {
          if (method === 'turn/start') {
            queueMicrotask(() => {
              mock.emitToolCall({
                id: 'req_1',
                params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' } },
              });
            });
            return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
          }
          if (method === 'turn/steer') {
            steers.push(params);
            if (item.result instanceof Error) throw item.result;
            if (!item.code) {
              queueMicrotask(() => {
                mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_done', delta: 'steered ok' } });
                mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm_done', type: 'agentMessage', text: 'steered ok', phase: 'final_answer' }] } } });
              });
            }
            return item.result;
          }
        },
      });
      mocks.push(mock);
      return mock.client;
    };
    const adapter = createAdapter(FakeLlmAdapter, { open, toolBatchSettleMs: 0, toolBatchMaxMs: 0 });
    const step1 = await collect(adapter.stream(baseOptions({ sessionId: item.sessionId, tools })));
    assert.equal(step1.at(-1).reason.kind, 'tool-calls');
    assert.equal(mocks.length, 1);
    const step2 = collect(adapter.stream(baseOptions({ sessionId: item.sessionId, tools, messages: step2Messages })));
    if (!item.code) {
      const chunks = await step2;
      assert.equal(chunks.at(-1).reason.kind, 'stop');
      assert.equal(mocks.length, 1, 'trailing host-injected user message must resume same thread via turn/steer');
      assert.equal(mocks[0].toolReplies.length, 1);
      assert.equal(steers.length, 1);
      assert.equal(steers[0].expectedTurnId, 'turn_1');
      assert.equal(steers[0].input[0].text, '[host notice: subagent finished]\n\nconst s = "中文\\nquote";\nconsole.log(s);');
    } else {
      await assert.rejects(step2, error => {
        assert.equal(error.code, item.code);
        if (item.code === 'CODEX_STEER_UNCONFIRMED') {
          assert.match(error.message, /One or more tool replies may already have reached Codex/);
          assert.match(error.message, /additional input may have reached/);
          assert.match(error.message, /without retrying/);
          assert.equal('cause' in error, false);
          if (item.result instanceof Error) {
            assert.equal(error.message.includes(item.result.message), false, 'raw upstream detail must not leak');
          }
        }
        return true;
      });
      assert.equal(mocks.length, 1);
      assert.equal(steers.length, 1, 'uncertain or rejected turn/steer is not retried');
      assert.equal(mocks[0].toolReplies.length, 1, 'tool replies are not replayed');
      assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 1);
      assert.equal(mocks[0].closeCalls, 1);
    }
    await adapter.dispose();
  }
});

test('registry markers and explicit text users steer narrowly; complex tails remain conservative', async () => {
  const marker = { role: 'developer', source: { kind: 'tool-registry' }, content: [
    { type: 'tool-addition', toolName: 'read_file' }, { type: 'tool-removal', toolName: 'old' },
  ] };
  const notice = { role: 'user', source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'sub' },
    content: [{ type: 'text', text: 'subagent done' }] };
  const user = { role: 'user', content: [{ type: 'text', text: 'follow up' },
    { type: 'image', url: 'data:image/png;base64,AQID' }, { type: 'file', attachment: { name: 'notes.txt' } }] };
  const plainUser = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'follow up' }] };
  const cases = [
    { tail: [marker], steer: false },
    { tail: [marker, plainUser], steer: true, plain: true },
    { tail: [plainUser, marker], steer: true, plain: true },
    { tail: [marker, { ...plainUser, content: user.content }], rebuild: true },
    { tail: [marker, { ...plainUser, source: { kind: 'other' } }], rebuild: true },
    { tail: [{ ...marker, content: [{ type: 'tool-addition' }] }, plainUser], rebuild: true },
    { tail: [marker, plainUser], rebuild: true, toolBlock: user.content[2] },
    { tail: [marker], reject: true, toolBlock: { type: 'unknown-block' } },
    { tail: [marker], rebuild: true, toolBlock: user.content[1] },
    { tail: [marker, notice, marker, user, marker], rebuild: true },
    { tail: [user], steer: true },
    { tail: [{ ...marker, content: [...marker.content, { type: 'text', text: 'instruction' }] }], rebuild: true },
    { tail: [{ ...marker, content: [...marker.content, { type: 'file', attachment: { name: 'extra' } }] }], reject: true },
    { tail: [{ ...marker, source: { kind: 'other' } }], rebuild: true },
  ];
  for (const { tail, steer, rebuild, reject, toolBlock, plain } of cases) {
    const mocks = [];
    const finish = () => queueMicrotask(() => {
      mocks[0].emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'done', delta: 'ok' } });
      mocks[0].emit({ method: 'turn/completed',
        params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
    });
    const open = async () => {
      if (mocks.length) {
        const fresh = answeringMockClient();
        mocks.push(fresh);
        return fresh.client;
      }
      const mock = mockClient({
        onToolReply() { if (!steer) finish(); },
        onRequest(method) {
          if (method === 'turn/start') {
            queueMicrotask(() => mock.emitToolCall({ id: 'req', params: {
              threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' },
            } }));
          }
          if (method === 'turn/steer') { finish(); return { turnId: 'turn_1' }; }
        },
      });
      mocks.push(mock);
      return mock.client;
    };
    open.preferences = () => ({ imageDetail: 'high' });
    const adapter = createAdapter(FakeLlmAdapter, { open, toolBatchSettleMs: 0, toolBatchMaxMs: 0 });
    const opts = { sessionId: 'registry-tail', tools: [toolSchema()] };
    try {
      const first = await collect(adapter.stream(baseOptions(opts)));
      assert.equal(first.at(-1).reason.kind, 'tool-calls');
      const messages = [...baseOptions().messages,
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
        { role: 'tool', toolCallId: 'call_1', toolName: 'read_file', content: [{ type: 'text', text: 'file body' }, ...(toolBlock ? [toolBlock] : [])] }, ...tail];
      const original = structuredClone(messages);
      if (reject) {
        await assert.rejects(collect(adapter.stream(baseOptions({ ...opts, messages }))), err => err.code === 'CODEX_REQUEST_REJECTED');
        assert.deepEqual(messages, original);
        assert.equal(mocks[0].toolReplies.length, 0);
        assert.equal(mocks[0].requests.some(r => r.method === 'turn/steer'), false);
        continue;
      }
      const second = await collect(adapter.stream(baseOptions({ ...opts, messages })));
      assert.equal(second.at(-1).reason.kind, 'stop');
      assert.deepEqual(messages, original);
      assert.equal(mocks.length, rebuild ? 2 : 1);
      assert.equal(mocks[0].toolReplies.length, rebuild ? 0 : 1);
      const steers = mocks[0].requests.filter(r => r.method === 'turn/steer');
      assert.equal(steers.length, steer ? 1 : 0);
      if (toolBlock?.type === 'image') {
        const output = mocks[1].requests.filter(r => r.method === 'thread/inject_items').flatMap(r => r.params.items)
          .find(item => item.type === 'function_call_output')?.output;
        const image = output?.find(item => item.type === 'input_image');
        assert.equal(image?.detail, 'high');
        assert.equal(image?.image_url, toolBlock.url);
        assert.equal(mocks[0].toolReplies.length, 0);
      }
      if (rebuild && tail.includes(notice) && tail.includes(user)) {
        const input = JSON.stringify(mocks[1].requests);
        assert.ok(input.indexOf('subagent done') >= 0 && input.indexOf('follow up') > input.indexOf('subagent done'));
        assert.ok(input.includes('AQID') && input.includes('notes.txt'));
      }
      if (steer) {
        assert.equal(steers[0].params.expectedTurnId, 'turn_1');
        const input = JSON.stringify(steers[0].params.input);
        const userIndex = input.indexOf('follow up');
        assert.ok(userIndex >= 0);
        if (plain) {
          assert.deepEqual(steers[0].params.input, [{ type: 'text', text: 'follow up', text_elements: [] }]);
          assert.equal(mocks[0].requests.some(r => r.method === 'thread/inject_items'), false);
        }
        else assert.ok(input.includes('AQID') && input.includes('notes.txt'));
        assert.ok(!input.includes('tool-addition'));
      }
      if (!rebuild) assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
    } finally { await adapter.dispose(); }
  }
});

test('new bridge route is deleted once on bind, option assembly, or creation-time cancellation', async () => {
  for (const failure of ['bind', 'options', 'abort']) {
    const abort = new AbortController();
    const started = Promise.withResolvers(), gate = Promise.withResolvers(), deleted = Promise.withResolvers();
    const deletes = [];
    let creates = 0, binds = 0, opens = 0;
    const open = Object.assign(async () => { opens++; throw new Error('unexpected open'); }, {
      bridgePreferences: () => ({ mcpBridge: true, billionContext: false, billionContextOrigin: '' }),
    });
    const bridge = {
      hasTools: () => true, resolveBiliOrigin: () => undefined,
      async createRoute() {
        creates++;
        started.resolve();
        if (failure === 'abort') await gate.promise;
        return { token: 'own-route', get mcpUrl() {
          if (failure === 'options') throw new Error('options failed');
          return 'http://127.0.0.1:9/mcp';
        } };
      },
      bindRoute() { binds++; if (failure === 'bind') throw new Error('bind failed'); },
      deleteRoute(token) { deletes.push(token); deleted.resolve(); },
      unbindStep() {},
    };
    const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
    try {
      const pending = collect(adapter.stream(baseOptions({ signal: abort.signal, tools: [toolSchema()] })));
      const rejected = assert.rejects(pending);
      await started.promise;
      if (failure === 'abort') { abort.abort(); gate.resolve(); }
      await rejected;
      await deleted.promise;
      assert.deepEqual(deletes, ['own-route']);
      assert.equal(creates, 1);
      assert.equal(binds, failure === 'abort' ? 0 : 1);
      assert.equal(opens, 0);
    } finally { gate.resolve(); await adapter.dispose(); }
  }
});

test('parked idle reuse fails explicitly when the turn input overflows instead of dropping the body', async () => {
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return undefined;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_idle_overflow' })));
  assert.equal(step1.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1);

  const huge = 'z'.repeat(1_100_000);
  await assert.rejects(
    collect(adapter.stream(baseOptions({
      sessionId: 'sess_idle_overflow',
      messages: [
        ...baseOptions().messages,
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'text', text: huge }] },
      ],
    }))),
    err => {
      assert.equal(err.code, 'CONTEXT_WINDOW_EXCEEDED');
      assert.deepEqual(err.failure, { message: err.message, code: 'CONTEXT_WINDOW_EXCEEDED' });
      return true;
    },
  );
  assert.equal(mocks.length, 1, 'overflow must not fall back to a fresh thread');
  assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 1, 'no turn/start may drop the overflowed body');
  assert.equal(mocks[0].requests.some(r => r.method === 'turn/steer'), false);
  assert.equal(mocks[0].closeCalls, 1, 'parked client must be closed exactly once');
  await adapter.dispose();
});

test('dynamic resume fails before sending pending replies or steering when extra messages overflow', async () => {
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return undefined;
        queueMicrotask(() => {
          mock.emitToolCall({
            id: 'req_big',
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_big', tool: 'read_file', arguments: { path: 'big.txt' } },
          });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const tools = [toolSchema('read_file')];
  const adapter = createAdapter(FakeLlmAdapter, { open, toolBatchSettleMs: 0, toolBatchMaxMs: 0 });
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_resume_overflow', tools })));
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');
  assert.equal(mocks.length, 1);

  const huge = 'q'.repeat(1_100_000);
  const step2Messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_big', name: 'read_file', arguments: '{"path":"big.txt"}' }] },
    { role: 'tool', toolCallId: 'call_big', toolName: 'read_file', content: [{ type: 'text', text: 'file body' }] },
    { role: 'user', content: [{ type: 'text', text: huge }] },
  ];
  await assert.rejects(
    collect(adapter.stream(baseOptions({ sessionId: 'sess_resume_overflow', tools, messages: step2Messages }))),
    err => {
      assert.equal(err.code, 'CONTEXT_WINDOW_EXCEEDED');
      assert.deepEqual(err.failure, { message: err.message, code: 'CONTEXT_WINDOW_EXCEEDED' });
      return true;
    },
  );
  assert.equal(mocks[0].toolReplies.length, 0, 'pending tool replies must not be sent for a turn that will lose its body');
  assert.equal(mocks[0].requests.some(r => r.method === 'turn/steer'), false);
  assert.equal(mocks[0].closeCalls, 1, 'parked client must be closed exactly once');
  assert.equal(mocks.length, 1);
  await adapter.dispose();
});

test('idle reuse fails the turn instead of replaying history after a non-recoverable turn/start outcome', async () => {
  const makeAdapter = secondStart => {
    const mocks = [];
    let turnCount = 0;
    const open = async () => {
      const mock = mockClient({
        async onRequest(method) {
          if (method !== 'turn/start') return undefined;
          const myTurn = ++turnCount;
          if (myTurn === 2) return secondStart();
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: 'ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [{ id: `m_${myTurn}`, type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
          });
          return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
        },
      });
      mocks.push(mock);
      return mock.client;
    };
    return { adapter: createAdapter(FakeLlmAdapter, { open }), mocks };
  };
  const nextMessages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  ];

  // Shared stop errors (including a plugin interruption) without an explicit pre-send
  // mark may already have been written. Fail the turn; do not open a fresh thread or replay history.
  for (const code of ['STREAM_CLOSED', 'TRANSPORT', 'CODEX_PLUGIN_INTERRUPTED']) {
    const uncertain = makeAdapter(() => { throw Object.assign(new Error(`Codex transport ${code}`), { code }); });
    const sessionId = `sess_uncertain_${code}`;
    await collect(uncertain.adapter.stream(baseOptions({ sessionId })));
    await assert.rejects(
      collect(uncertain.adapter.stream(baseOptions({ sessionId, messages: nextMessages }))),
      err => err.code === code && err.unsent !== true,
    );
    assert.equal(uncertain.mocks.length, 1, code);
    assert.equal(uncertain.mocks[0].requests.filter(r => r.method === 'thread/start').length, 1, code);
    assert.equal(uncertain.mocks[0].requests.filter(r => r.method === 'turn/start').length, 2, code);
    assert.equal(uncertain.mocks[0].closeCalls, 1, code);
  }

  // A timeout may already have been accepted server-side: fail, never resend the history.
  const timeoutCase = makeAdapter(() => { throw Object.assign(new Error('Codex request timed out'), { code: 'TIMEOUT' }); });
  await collect(timeoutCase.adapter.stream(baseOptions({ sessionId: 'sess_timeout' })));
  await assert.rejects(
    collect(timeoutCase.adapter.stream(baseOptions({ sessionId: 'sess_timeout', messages: nextMessages }))),
    err => err.code === 'TIMEOUT',
  );
  assert.equal(timeoutCase.mocks.length, 1);
  assert.equal(timeoutCase.mocks[0].requests.filter(r => r.method === 'turn/start').length, 2);
  assert.equal(timeoutCase.mocks[0].closeCalls, 1);

  // An empty turn/start reply is a protocol failure, not a hint to start over.
  const emptyCase = makeAdapter(() => ({ turn: undefined }));
  await collect(emptyCase.adapter.stream(baseOptions({ sessionId: 'sess_empty' })));
  await assert.rejects(
    collect(emptyCase.adapter.stream(baseOptions({ sessionId: 'sess_empty', messages: nextMessages }))),
    err => err.code === 'CODEX_PROTOCOL_MISMATCH',
  );
  assert.equal(emptyCase.mocks.length, 1);

  // A serialize failure must close the parked thread instead of falling back to a fresh one.
  const serializeCase = makeAdapter(() => ({ turn: { id: 'turn_2', status: 'inProgress', items: [] } }));
  await collect(serializeCase.adapter.stream(baseOptions({ sessionId: 'sess_serialize' })));
  await assert.rejects(
    collect(serializeCase.adapter.stream(baseOptions({
      sessionId: 'sess_serialize',
      messages: [
        ...baseOptions().messages,
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'unsupported-block' }] },
      ],
    }))),
    err => err.code === 'CODEX_REQUEST_REJECTED',
  );
  assert.equal(serializeCase.mocks.length, 1);
  assert.equal(serializeCase.mocks[0].requests.filter(r => r.method === 'turn/start').length, 1);

  // Real RPC rejections (-32602 invalid params and plain -32000) must preserve the original error:
  // the thread may already have processed the turn, so never replay the history or start over.
  for (const rpcCode of [-32602, -32000]) {
    const rpcCase = makeAdapter(() => {
      throw Object.assign(new Error(`Codex RPC failed (${rpcCode})`), { code: 'CODEX_REQUEST_REJECTED', rpcCode });
    });
    await collect(rpcCase.adapter.stream(baseOptions({ sessionId: `sess_rpc_${rpcCode}` })));
    await assert.rejects(
      collect(rpcCase.adapter.stream(baseOptions({ sessionId: `sess_rpc_${rpcCode}`, messages: nextMessages }))),
      err => {
        assert.equal(err.code, 'CODEX_REQUEST_REJECTED');
        assert.equal(err.rpcCode, rpcCode);
        return true;
      },
    );
    assert.equal(rpcCase.mocks.length, 1, 'RPC rejection must not open a fresh thread');
    assert.equal(rpcCase.mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
    assert.equal(rpcCase.mocks[0].requests.filter(r => r.method === 'turn/start').length, 2, 'no replay');
    assert.equal(rpcCase.mocks[0].closeCalls, 1);
  }
});

test('repeated cumulative usage snapshots are not billed as a new step', async () => {
  let turnCount = 0;
  const usage = {
    last: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 35, reasoningOutputTokens: 10, totalTokens: 155 },
    total: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 35, reasoningOutputTokens: 10, totalTokens: 155 },
  };
  const emitUsage = turnId => mock.emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId, tokenUsage: usage } });
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return undefined;
      const myTurn = ++turnCount;
      queueMicrotask(() => {
        mock.emitToolCall({ id: `req_${myTurn}`, params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, callId: `call_${myTurn}`, tool: 'read_file', arguments: { path: `${myTurn}.txt` } } });
        setTimeout(() => emitUsage(`turn_${myTurn}`), 5);
      });
      return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
    },
    onToolReply({ totalReplies }) {
      if (totalReplies === 1) {
        setTimeout(() => {
          emitUsage('turn_1');
          mock.emitToolCall({ id: 'req_2', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_2', tool: 'read_file', arguments: { path: 'b.txt' } } });
        }, 5);
      } else if (totalReplies === 2) {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_done', delta: 'done' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }
    },
  });
  const open = Object.assign(async () => mock.client, { preferences: () => ({ toolUsageWaitMs: 0 }) });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_dup_usage', tools })));
  assert.equal(step1.filter(c => c.type === 'usage').length, 1);

  const resumedMessages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"1.txt"}' }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'body' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_dup_usage', tools, messages: resumedMessages })));
  assert.equal(step2.filter(c => c.type === 'usage').length, 0);
  assert.equal(step2.at(-1).reason.kind, 'tool-calls');

  const finalMessages = [
    ...resumedMessages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_2', name: 'read_file', arguments: '{"path":"b.txt"}' }] },
    { role: 'tool', toolCallId: 'call_2', content: [{ type: 'text', text: 'body' }] },
  ];
  const step3 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_dup_usage', tools, messages: finalMessages })));
  assert.equal(step3.at(-1).reason.kind, 'stop');
  assert.equal(step3.filter(c => c.type === 'usage').length, 0);
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  await adapter.dispose();
});

test('idle parking clears prior item ids so a reused id is not silently truncated', async () => {
  let turnCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return undefined;
      const myTurn = ++turnCount;
      queueMicrotask(() => {
        if (myTurn === 1) {
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'm_final', type: 'agentMessage', text: 'First answer.', phase: 'final_answer' } } });
          mock.emitToolCall({ id: 'req_1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' } } });
          setTimeout(() => {
            mock.emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId: 'turn_1', tokenUsage: { last: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15 }, total: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15 } } } });
          }, 5);
        } else {
          mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_2', item: { id: 'm_final', type: 'agentMessage', text: 'Second.', phase: 'final_answer' } } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_2', status: 'completed', items: [] } } });
        }
      });
      return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
    },
    onToolReply({ totalReplies }) {
      if (totalReplies === 1) {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_park', delta: 'parked answer' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }
    },
  });
  const open = Object.assign(async () => mock.client, { preferences: () => ({ toolUsageWaitMs: 0 }) });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_items', tools })));
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');

  const toolMessages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'First answer.' }, { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'body' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_items', tools, messages: toolMessages })));
  assert.equal(step2.at(-1).reason.kind, 'stop');

  const step3 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_items',
    tools,
    messages: [
      ...toolMessages,
      { role: 'assistant', content: [{ type: 'text', text: 'parked answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ],
  })));
  assert.equal(step3.at(-1).reason.kind, 'stop');
  const deltas = step3.filter(c => c.type === 'text-delta');
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].text, 'Second.');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 2);
  await adapter.dispose();
});

test('canContinue accepts developer-role deltas so idle threads survive injected context', async () => {
  let turnCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return undefined;
      const myTurn = ++turnCount;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: myTurn === 1 ? 'ok' : 'done' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [] } } });
      });
      return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    getAttachments: () => ({
      async readImageRequest(att) { return { mediaType: 'image/png', data: new Uint8Array(att.attachmentId === 'a1' ? [1, 2] : [3, 4]) }; },
    }),
  });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_developer' })));
  const step2Msgs = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'developer', content: [{ type: 'text', text: 'dev note' }] },
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_developer', messages: step2Msgs })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 2);
  assert.deepEqual(JSON.parse(mock.requests.filter(r => r.method === 'turn/start')[1].params.input[0].text), [
    { role: 'developer', content: ['dev note'] },
    { role: 'user', content: ['go'] },
  ]);

  // Multi-user delta with images/newlines uses raw text; all-blank falls back to JSON.
  const step3Msgs = [
    ...step2Msgs,
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    { role: 'user', content: [{ type: 'text', text: 'snap "v1"' }, { type: 'image', attachment: { attachmentId: 'a1', name: 'snap.png' } }] },
    { role: 'user', content: [{ type: 'text', text: 'line1\n"line2"' }, { type: 'text', text: 'tail' }, { type: 'image', attachment: { attachmentId: 'a2' } }] },
  ];
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_developer', messages: step3Msgs })));
  const deltaInput = mock.requests.filter(r => r.method === 'turn/start')[2].params.input;
  assert.equal(deltaInput[0].text, 'snap "v1"\n[Image #1: snap.png]\n\nline1\n"line2"\ntail\n[Image #2]');
  assert.equal(deltaInput.length, 3);
  assert.equal(deltaInput[1].url, `data:image/png;base64,${Buffer.from([1, 2]).toString('base64')}`);
  assert.equal(deltaInput[2].url, `data:image/png;base64,${Buffer.from([3, 4]).toString('base64')}`);

  const blankMsgs = [
    ...step3Msgs,
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    { role: 'user', content: [{ type: 'text', text: '' }] },
    { role: 'user', content: [{ type: 'text', text: '   ' }] },
  ];
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_developer', messages: blankMsgs })));
  const starts = mock.requests.filter(r => r.method === 'turn/start');
  assert.equal(starts.length, 4);
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.deepEqual(JSON.parse(starts[3].params.input[0].text), [
    { role: 'user', content: [''] },
    { role: 'user', content: ['   '] },
  ]);
  await adapter.dispose();
});

test('prefix digests ignore reasoning and tool-list blocks that the CLI replay already discards', async () => {
  let turnCount = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return undefined;
      const myTurn = ++turnCount;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [] } } });
      });
      return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
    },
  });
  const prefix = (thought, toolName) => [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: thought }, { type: 'text', text: 'hi' }] },
    { role: 'developer', content: [{ type: 'tool-addition', toolName }] },
  ];
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_prefix', messages: prefix('thought A', 'alpha') })));
  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_prefix',
    messages: [
      ...prefix('thought B', 'beta'),
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ],
  })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mock.requests.filter(r => r.method === 'turn/start').length, 2);
  await adapter.dispose();
});

test('MCP mode sends a single user message with images as plain text instead of JSON', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return undefined;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const open = Object.assign(async () => mock.client, {
    inspectCodexHome: async () => ({ upstream: { baseUrl: 'https://up.example/v1' }, mcpServers: [] }),
  });
  const bridge = {
    hasTools: () => true,
    resolveBiliOrigin: () => undefined,
    async createRoute() {
      return { token: 'rt_img', mcpUrl: 'http://127.0.0.1:50000/mcp/rt_img', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/rt_img' };
    },
    bindRoute() {},
    unbindStep() {},
    deleteRoute() {},
  };
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    bridge,
    getAttachments: () => ({
      async readImageRequest() { return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) }; },
    }),
  });
  const chunks = await collect(adapter.stream(baseOptions({
    tools: [toolSchema('read_file')],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: { attachmentId: 'a1', name: 'pic.png' } }] }],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  const input = mock.requests.find(r => r.method === 'turn/start').params.input;
  assert.equal(input[0].text, 'look\n[Image #1: pic.png]');
  assert.deepEqual(input[1], {
    type: 'image',
    url: `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`,
  });
  await adapter.dispose();
});

test('emits cumulative per-step usage immediately on each valid update without repeating it at turn/completed', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr_1',
            turnId: 'turn_1',
            tokenUsage: {
              last: { inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 110 },
              total: { inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 110 },
            },
          },
        });
        mock.emit({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr_1',
            turnId: 'turn_1',
            tokenUsage: {
              last: { inputTokens: 120, cachedInputTokens: 30, cacheWriteInputTokens: 0, outputTokens: 15, reasoningOutputTokens: 3, totalTokens: 135 },
              total: { inputTokens: 220, cachedInputTokens: 50, cacheWriteInputTokens: 0, outputTokens: 25, reasoningOutputTokens: 5, totalTokens: 245 },
            },
          },
        });
        mock.emit({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr_1',
            turnId: 'turn_1',
            tokenUsage: {
              last: { inputTokens: 140, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 160 },
              total: { inputTokens: 360, cachedInputTokens: 90, cacheWriteInputTokens: 0, outputTokens: 45, reasoningOutputTokens: 10, totalTokens: 405 },
            },
          },
        });
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'done' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
  const chunks = await collect(adapter.stream(baseOptions()));
  const usageChunks = chunks.filter(c => c.type === 'usage');
  assert.deepEqual(usageChunks.map(c => c.usage), [
    { inputTokens: 80, outputTokens: 10, totalTokens: 110, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 2 },
    { inputTokens: 170, outputTokens: 25, totalTokens: 245, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 5 },
    { inputTokens: 270, outputTokens: 45, totalTokens: 405, cacheReadTokens: 90, cacheWriteTokens: 0, reasoningTokens: 10 },
  ]);
});

test('emits accumulated usage before throwing on error, interrupted, empty-response, or closed turn', async () => {
  const cases = [
    { method: 'error', params: { threadId: 'thr_1', turnId: 'turn_1', willRetry: false, error: { codexErrorInfo: 'serverOverloaded' } }, code: 'SERVER' },
    { method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'interrupted', items: [] } }, code: 'CODEX_TURN_INTERRUPTED' },
    { method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } }, code: 'EMPTY_RESPONSE' },
    { code: 'STREAM_CLOSED' },
  ];
  for (const tc of cases) {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_1',
              turnId: 'turn_1',
              tokenUsage: {
                last: { inputTokens: 50, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 8, reasoningOutputTokens: 1, totalTokens: 58 },
                total: { inputTokens: 50, cachedInputTokens: 10, cacheWriteInputTokens: 0, outputTokens: 8, reasoningOutputTokens: 1, totalTokens: 58 },
              },
            },
          });
          if (tc.method) mock.emit({ method: tc.method, params: tc.params });
          else mock.closeWith(new Error('Codex subprocess exited'));
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
    const seen = [];
    let caught;
    try {
      for await (const chunk of adapter.stream(baseOptions())) seen.push(chunk);
    } catch (err) {
      caught = err;
    }
    assert.equal(caught?.code, tc.code);
    assert.deepEqual(seen.filter(c => c.type === 'usage').map(c => c.usage), [
      { inputTokens: 40, outputTokens: 8, totalTokens: 58, cacheReadTokens: 10, cacheWriteTokens: 0, reasoningTokens: 1 },
    ]);
  }
});

test('item/completed before delayed usage in dynamicTools batch does not skip usageWaitMs', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emitToolCall({
          id: 'req_1',
          params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 'read_file', arguments: '{}' },
        });
        mock.emit({
          method: 'item/completed',
          params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'rs_1', type: 'reasoning', summary: ['thinking'] } },
        });
        setTimeout(() => {
          mock.emit({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'thr_1',
              turnId: 'turn_1',
              tokenUsage: {
                last: { inputTokens: 80, cachedInputTokens: 10, outputTokens: 12, reasoningOutputTokens: 4, totalTokens: 92 },
                total: { inputTokens: 80, cachedInputTokens: 10, outputTokens: 12, reasoningOutputTokens: 4, totalTokens: 92 },
              },
            },
          });
        }, 30);
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
    onToolReply({ totalReplies }) {
      if (totalReplies === 1) {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_done', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    toolBatchSettleMs: 10,
    toolBatchMaxMs: 20,
    toolUsageWaitMs: 200,
  });
  const tools = [toolSchema('read_file')];
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_wait_usage', tools })));
  assert.equal(step1.at(-1).reason.kind, 'tool-calls');
  assert.deepEqual(step1.find(c => c.type === 'usage')?.usage, {
    inputTokens: 70,
    outputTokens: 12,
    totalTokens: 92,
    cacheReadTokens: 10,
    cacheWriteTokens: 0,
    reasoningTokens: 4,
  });

  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_wait_usage',
    tools,
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    ],
  })));
  assert.equal(step2.find(c => c.type === 'reasoning-delta')?.text, 'thinking');
  assert.equal(step2.at(-1).reason.kind, 'stop');
  await adapter.dispose();
});

test('sends baseInstructions, ephemeral:true, clears fast serviceTier in standard mode, and passes disableMcpServers', async () => {
  const openOpts = [];
  const mock = mockClient({
    config: { modelProvider: 'openai', model: null, serviceTier: 'fast' },
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const open = Object.assign(async (_signal, opts) => {
    openOpts.push(opts);
    return mock.client;
  }, {
    inspectCodexHome: async () => ({ mcpServers: ['user_mcp'] }),
  });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_cfg' })));
  const threadParams = mock.requests.find(r => r.method === 'thread/start').params;
  assert.equal(threadParams.baseInstructions, 'Follow the developer instructions.');
  assert.equal(threadParams.ephemeral, true);
  assert.equal(threadParams.serviceTier, null);
  assert.equal('serviceTier' in mock.requests.find(r => r.method === 'turn/start').params, false, 'Standard turn/start must inherit the cleared thread tier, not re-request one');
  assert.deepEqual(openOpts[0].disableMcpServers, ['user_mcp']);
  await adapter.dispose();
});

test('tool continuation guards effort and fingerprints simple array items', async () => {
  const schema = (required, extra = {}) => ({ type: 'object', properties: {
    rows: { type: 'array', items: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required, ...extra } },
  } });
  const cases = [
    ['same', 'high', 'high', schema(['a', 'b']), schema(['a', 'b']), true],
    ['unset', undefined, undefined, schema(['a', 'b']), schema(['a', 'b']), true],
    ['order', 'high', 'high', schema(['a', 'b']), schema(['b', 'a']), true],
    ['open_to_default', 'high', 'high', schema(['a', 'b'], { additionalProperties: true }), schema(['a', 'b']), true],
    ['default_to_open', 'high', 'high', schema(['a', 'b']), schema(['a', 'b'], { additionalProperties: true }), true],
    ['open_to_closed', 'high', 'high', schema(['a', 'b'], { additionalProperties: true }), schema(['a', 'b'], { additionalProperties: false }), false],
    ['nested_open', 'high', 'high', schema(['a'], { properties: { a: { type: 'object', additionalProperties: true } } }),
      schema(['a'], { properties: { a: { type: 'object' } } }), true],
    ['nested_required_order', 'high', 'high', schema(['a'], { properties: { a: { type: 'object', properties: { x: { type: 'string' }, y: { type: 'string' } }, required: ['x', 'y'] } } }),
      schema(['a'], { properties: { a: { type: 'object', properties: { x: { type: 'string' }, y: { type: 'string' } }, required: ['y', 'x'] } } }), true],
    ['nested_open_to_closed', 'high', 'high', schema(['a'], { properties: { a: { type: 'object', additionalProperties: false } } }),
      schema(['a'], { properties: { a: { type: 'object' } } }), false],
    ['nested_composition', 'high', 'high', schema(['a'], { properties: { a: { type: 'object', anyOf: [{ type: 'object' }] } } }),
      schema(['a'], { properties: { a: { type: 'object', anyOf: [{ type: 'object', required: ['x'] }] } } }), false],
    ['nested_ref', 'high', 'high', schema(['a'], { properties: { a: { type: 'object', properties: { x: { $ref: '#/x' } }, required: ['x', 'y'] } } }),
      schema(['a'], { properties: { a: { type: 'object', properties: { x: { $ref: '#/x' } }, required: ['y', 'x'] } } }), false],
    ['effort', 'high', 'low', schema(['a', 'b']), schema(['a', 'b']), false],
    ['explicit_after_unset', undefined, 'high', schema(['a', 'b']), schema(['a', 'b']), true],
    ['unset_after_explicit', 'high', undefined, schema(['a', 'b']), schema(['a', 'b']), true],
    ['default_changed', undefined, 'low', schema(['a', 'b']), schema(['a', 'b']), false],
    ['required', 'high', 'high', schema(['a', 'b']), schema(['a']), false],
    ['composition', 'high', 'high', schema(['a', 'b'], { anyOf: [{ type: 'object' }] }), schema(['b', 'a'], { anyOf: [{ type: 'object' }] }), false],
    ...['$ref', '$dynamicRef', '$recursiveRef'].map(key => [key, 'high', 'high',
      schema(['a', 'b'], { [key]: '#/x' }), schema(['b', 'a'], { [key]: '#/x' }), false]),
    ...['$ref', '$dynamicRef', '$recursiveRef', 'anyOf', 'default', 'examples', 'enum', 'additionalProperties'].map(key => {
      const value = key.includes('Ref') || key === '$ref' ? '#/x' : key === 'anyOf' ? [{ type: 'string' }] : key === 'additionalProperties' ? true : [{ required: ['a', 'b'] }];
      const changed = key === 'additionalProperties' ? false : Array.isArray(value) ? [...value, 'changed'] : '#/changed';
      return [key, 'high', 'high', schema(['a', 'b'], { [key]: value }), schema(['b', 'a'], { [key]: changed }), false];
    }),
  ];
  for (const [label, firstEffort, nextEffort, first, second, reuse] of cases) {
    const mocks = [];
    let catalog = ['explicit_after_unset', 'unset_after_explicit', 'default_changed'].includes(label);
    const adapter = createAdapter(FakeLlmAdapter, { toolBatchSettleMs: 0, toolBatchMaxMs: 0, async open() {
      if (catalog) return mockClient().client;
      const idx = mocks.length;
      const m = mockClient({ onToolReply() {
        queueMicrotask(() => {
          m.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          m.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
      }, async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          if (!idx) m.emitToolCall({ id: 'r1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 't1', arguments: '{}' } });
          else {
            m.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
            m.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          }
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      } });
      mocks.push(m);
      return m.client;
    } });
    if (catalog) { await adapter.listModels(); catalog = false; }
    const tool = parameters => ({ ...toolSchema('t1'), parameters });
    const messages = [...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 't1', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'tool result' }] }];
    await collect(adapter.stream(baseOptions({ sessionId: label, reasoningEffort: firstEffort, tools: [tool(first)] })));
    await collect(adapter.stream(baseOptions({ sessionId: label, reasoningEffort: nextEffort, tools: [tool(second)], messages })));
    assert.equal(mocks.length, reuse ? 1 : 2, label);
    assert.equal(mocks[0].toolReplies.length, reuse ? 1 : 0, label);
    if (!reuse) assert.match(JSON.stringify(mocks[1].requests.find(r => r.method === 'thread/inject_items')?.params.items), /tool result/, label);
    assert.deepEqual(mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema, first);
    await adapter.dispose();
  }
});

test('dynamic tool schemas omit only explicit zero lower bounds and keep equivalent threads parked', async () => {
  const negatives = {
    wrongType: { type: 'array', minLength: 0, items: { type: 'string' } },
    noType: { minLength: 0 },
    nonZero: { type: 'string', minLength: 1 },
    minimumZero: { type: 'number', minimum: 0 },
    maxZero: { type: 'string', maxLength: 0 },
    minContainsZero: { type: 'array', minContains: 0, items: { type: 'string' } },
    uniqueItemsFalse: { type: 'array', uniqueItems: false, items: { type: 'string' } },
    literal: { type: 'string', enum: [0], const: 0, default: { type: 'string', minLength: 0 }, examples: [0] },
  };
  const shape = bounds => ({
    ...toolSchema('shape'),
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', ...(bounds.text ?? {}) },
        list: { type: 'array', items: { type: 'string' }, ...(bounds.list ?? {}) },
        map: { type: 'object', ...(bounds.map ?? {}) },
        ...negatives,
        minLength: { type: 'string' },
        minItems: { type: 'string' },
        minProperties: { type: 'string' },
      },
    },
  });
  const mocks = [];
  const open = async () => {
    const mock = answeringMockClient({ uniqueTurnIds: true });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const sessionId = 'sess_zero_bounds';
  const assistantOk = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] };
  const next = text => ({ role: 'user', content: [{ type: 'text', text }] });
  const expected = structuredClone(shape({}).parameters.properties);
  try {
    const first = await collect(adapter.stream(baseOptions({
      sessionId,
      tools: [shape({ text: { minLength: 0 }, list: { minItems: 0 }, map: { minProperties: 0 } })],
    })));
    assert.equal(first.at(-1).reason.kind, 'stop');
    const firstSchema = mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema;
    assert.deepEqual(firstSchema.properties, expected);
    const second = await collect(adapter.stream(baseOptions({
      sessionId,
      tools: [shape({})],
      messages: [...baseOptions().messages, assistantOk, next('next')],
    })));
    assert.equal(second.at(-1).reason.kind, 'stop');
    assert.equal(mocks.length, 1, 'zero-bound-only schema change must reuse the parked thread');
    assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
    assert.equal(mocks[0].requests.some(r => r.method === 'thread/inject_items'), false);
    assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 2);
    const third = await collect(adapter.stream(baseOptions({
      sessionId,
      tools: [shape({ text: { minLength: 1 } })],
      messages: [...baseOptions().messages, assistantOk, next('next'), assistantOk, next('again')],
    })));
    assert.equal(third.at(-1).reason.kind, 'stop');
    assert.equal(mocks.length, 2, 'a real constraint change must rebuild the parked thread');
    assert.equal(mocks[1].requests.filter(r => r.method === 'thread/start').length, 1);
    assert.equal(mocks[1].requests.filter(r => r.method === 'turn/start').length, 1);
    assert.ok(mocks[1].requests.some(r => r.method === 'thread/inject_items'));
    const nextSchema = mocks[1].requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema;
    const changed = structuredClone(expected);
    changed.text = { type: 'string', minLength: 1 };
    assert.deepEqual(nextSchema.properties, changed);
  } finally {
    await adapter.dispose();
  }
});

test('changing reasoningEffort mid-session reuses parked thread without calling thread/start again', async () => {
  let summary = 'auto';
  const mock = answeringMockClient({ uniqueTurnIds: true });
  const open = async () => mock.client;
  open.preferences = () => ({ reasoningSummary: summary });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const next = (messages, text) => [...messages,
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'text', text }] },
  ];
  let history = next(baseOptions().messages, 'go low');
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_effort', reasoningEffort: 'high' })));
  await collect(adapter.stream(baseOptions({
    sessionId: 'sess_effort',
    reasoningEffort: 'low',
    messages: history,
  })));
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  let turns = mock.requests.filter(r => r.method === 'turn/start');
  assert.deepEqual(turns.map(t => t.params.effort), ['high', 'low']);

  summary = 'concise';
  history = next(history, 'go concise');
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_effort', messages: history })));
  turns = mock.requests.filter(r => r.method === 'turn/start');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(turns[2].params.summary, 'concise');
  assert.deepEqual(turns[2].params.input, [{ type: 'text', text: 'go concise', text_elements: [] }]);
  assert.equal(mock.requests.some(r => r.method === 'thread/inject_items'), false);

  summary = 'auto';
  history = next(history, 'back to auto');
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_effort', messages: history })));
  turns = mock.requests.filter(r => r.method === 'turn/start');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 2);
  assert.equal(turns.length, 4);
  assert.equal('summary' in turns[3].params, false);
  assert.equal(mock.requests.some(r => r.method === 'thread/inject_items'), true);
  await adapter.dispose();
});

test('dynamicTools sanitizes long/dotted tool names, normalizes schemas, and maps tool calls back to original name', async () => {
  const longName = `plugin.ns.${'x'.repeat(70)}`;
  const dottedName = 'mcp.server.read';
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emitToolCall({
          id: 'req_dotted',
          params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c_dot', tool: 'mcp_server_read', arguments: { arr: ['a'] } },
        });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client, toolBatchSettleMs: 5, toolBatchMaxMs: 20 });
  const srcParams = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'urn:tool:read',
    $comment: 'drop',
    title: 'RootTitle',
    description: 'Read',
    type: 'object',
    required: [],
    examples: [{ arr: ['x'] }],
    additionalProperties: false,
    properties: {
      title: { type: 'string', title: 'PropTitle', description: 'Read' },
      arr: { type: 'array', title: 'ArrTitle', description: '', required: [] },
      $comment: { type: 'string', enum: ['', 'ok'], default: '', const: '' },
      description: { type: 'string', default: { $comment: 'keep', description: '', required: [] } },
      required: { type: 'string', description: 'Read ' },
    },
  };
  const tools = [
    { name: dottedName, description: 'Read', parameters: srcParams },
    { name: longName, description: 'Long', parameters: { description: 'Long ', oneOf: [{ type: 'string' }, { type: 'number' }] } },
  ];
  const chunks = await collect(adapter.stream(baseOptions({ tools })));
  const dt = mock.requests.find(r => r.method === 'thread/start').params.dynamicTools;
  assert.equal(dt[0].name, 'mcp_server_read');
  assert.deepEqual(dt[0].inputSchema, {
    $id: 'urn:tool:read',
    type: 'object',
    examples: [{ arr: ['x'] }],
    additionalProperties: false,
    properties: {
      title: { type: 'string', description: 'Read' },
      arr: { type: 'array', items: {} },
      $comment: { type: 'string', enum: ['', 'ok'], default: '', const: '' },
      description: { type: 'string', default: { $comment: 'keep', description: '', required: [] } },
      required: { type: 'string', description: 'Read ' },
    },
  });
  assert.deepEqual([srcParams.$comment, srcParams.description, srcParams.required], ['drop', 'Read', []]);
  assert.ok(/^[a-zA-Z0-9_-]{1,64}$/.test(dt[1].name));
  assert.equal(dt[1].name.length, 64);
  assert.equal(dt[1].inputSchema.description, 'Long ');
  assert.equal('type' in dt[1].inputSchema, false);
  const tcDelta = chunks.find(c => c.type === 'tool-call-delta');
  assert.equal(tcDelta.name, dottedName);
  assert.equal(chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block.name, dottedName);
});

test('dynamicTools keeps every same-named root union property alternative and the common required intersection', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return undefined;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_u', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
  const anyOf = (...types) => ({ anyOf: types.map(type => ({ type })) });
  const branch = (properties, required) => ({ type: 'object', properties, required });
  const tools = [{
    name: 'union_tool',
    description: 'Union',
    parameters: {
      oneOf: [
        branch({ target: { type: 'string' }, a: { type: 'number' }, mode: anyOf('string', 'number'), shape: anyOf('string', 'number') }, ['target', 'a']),
        branch({ target: { type: 'number' }, b: { type: 'boolean' }, mode: anyOf('string', 'number'), shape: anyOf('string', 'boolean') }, ['target']),
        branch({ target: { type: 'number' }, c: { type: 'string' }, mode: { type: 'boolean' } }, ['target']),
        branch({ target: { type: 'number' }, d: { type: 'number' }, mode: anyOf('string', 'number') }, ['target']),
      ],
    },
  }];
  const chunks = await collect(adapter.stream(baseOptions({ tools })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  const dt = mock.requests.find(r => r.method === 'thread/start').params.dynamicTools;
  assert.deepEqual(dt[0].inputSchema, {
    type: 'object',
    properties: {
      target: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      mode: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
      shape: { anyOf: [{ type: 'string' }, { type: 'number' }, { anyOf: [{ type: 'string' }, { type: 'boolean' }] }] },
      a: { type: 'number' },
      b: { type: 'boolean' },
      c: { type: 'string' },
      d: { type: 'number' },
    },
    required: ['target'],
  });
});

test('active MCP tool call pauses idleTimer via onToolStart/onToolEnd', async () => {
  let capturedStep;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      await new Promise(r => setTimeout(r, 15));
      capturedStep.onToolStart();
      await new Promise(r => setTimeout(r, 80));
      capturedStep.onToolEnd();
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const open = Object.assign(async () => mock.client, {
    preferences: () => ({ idleTimeoutMs: 45 }),
    inspectCodexHome: async () => ({ upstream: { baseUrl: 'https://up.example/v1' }, mcpServers: [] }),
  });
  const bridge = {
    hasTools: () => true,
    resolveBiliOrigin: () => undefined,
    async createRoute() { return { token: 'rt_idle', mcpUrl: 'http://127.0.0.1:50000/mcp/rt_idle' }; },
    bindRoute(_token, patch) { if (patch.step) capturedStep = patch.step; },
    unbindStep() {},
    deleteRoute() {},
  };
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const chunks = await collect(adapter.stream(baseOptions({ tools: [toolSchema('bash')] })));
  assert.equal(chunks.find(c => c.type === 'text-delta')?.text, 'ok');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('prefix digests ignore host metadata that serialize never sends', async () => {
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'one' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'one', phase: 'final_answer' }] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const first = baseOptions().messages;
  const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_meta', messages: first })));
  assert.equal(step1.at(-1).reason.kind, 'stop');

  // The host adds source/timestamp/meta that serialize() never consumes; the prefix
  // digest must stay identical so the parked thread is reused instead of replayed.
  const second = [
    { ...first[0], source: 'dsh', timestamp: 123, meta: { host: true } },
    { role: 'assistant', content: [{ type: 'text', text: 'one' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ];
  const step2 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_meta', messages: second })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1, 'metadata-only prefix change must reuse the parked thread');
  assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
  await adapter.dispose();
});

test('dynamicTools publishes the PTC model face verbatim so run_code reaches Codex without the MCP bridge', async () => {
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  // A PTC turn hands DSH exactly one directly callable tool; the non-MCP path must forward that
  // face unchanged, otherwise Codex sees no run_code and every call fails inside the host executor.
  const runCode = {
    name: 'run_code',
    description: 'Execute a program that calls DSH tools',
    parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  };
  const chunks = await collect(adapter.stream(baseOptions({ sessionId: 'sess_ptc_dynamic', tools: [runCode] })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  const dt = mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools;
  assert.equal(dt.length, 1, 'only the PTC transport is exposed');
  assert.equal(dt[0].name, 'run_code');
  assert.deepEqual(dt[0].inputSchema.properties.code, { type: 'string' });
});

test('dynamicTools dedupe and sort by name regardless of input order', async () => {
  const mocks = [];
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const assistantOk = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] };
  const next = text => ({ role: 'user', content: [{ type: 'text', text }] });
  const readFile = (required, additionalProperties, nestedAdditionalProperties = additionalProperties, nestedRequired = ['b', 'a']) => ({ ...toolSchema('read_file'), parameters: {
    type: 'object', properties: {
      path: { type: 'string' }, mode: { type: 'string' },
      nested: {
        type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: nestedRequired,
        ...(nestedAdditionalProperties === undefined ? {} : { additionalProperties: nestedAdditionalProperties }),
      },
    }, required,
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
  } });
  const step1 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_sort',
    tools: [toolSchema('run_cmd', { deferLoading: true }), readFile(['path', 'mode'], true), toolSchema('run_cmd')],
  })));
  assert.equal(step1.at(-1).reason.kind, 'stop');
  assert.deepEqual(
    mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools.map(t => t.name),
    ['read_file', 'run_cmd'],
  );
  assert.deepEqual(mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema.required, ['path', 'mode']);
  assert.equal(mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema.additionalProperties, true);
  assert.equal(mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema.properties.nested.additionalProperties, true);
  assert.deepEqual(mocks[0].requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema.properties.nested.required, ['b', 'a']);

  // Reordered tools/required entries and the omitted open default keep the same toolsDigest.
  const step2 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_sort',
    tools: [readFile(['mode', 'path'], undefined, undefined, ['a', 'b']), toolSchema('run_cmd', { deferLoading: true })],
    messages: [...baseOptions().messages, assistantOk, next('next')],
  })));
  assert.equal(step2.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1, 'reordered tool set must reuse the parked thread');
  assert.deepEqual(mocks[0].requests.filter(r => r.method === 'turn/start').at(-1).params.input, [{ type: 'text', text: 'next', text_elements: [] }]);
  const step3 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_sort',
    tools: [readFile(['path']), toolSchema('run_cmd', { deferLoading: true })],
    messages: [...baseOptions().messages, assistantOk, next('next'), assistantOk, next('again')],
  })));
  assert.equal(step3.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2, 'changed required set must rebuild the parked thread');
  const step4 = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_sort',
    tools: [readFile(['path']), toolSchema('run_cmd', { deferLoading: true })],
    messages: [...baseOptions().messages, assistantOk, next('next'), assistantOk, next('again'),
      { role: 'assistant', content: [{ type: 'text', text: 'EDITED' }] }, next('edited next')],
  })));
  assert.equal(step4.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 3, 'edited backfilled answer must rebuild the parked thread');
  assert.match(JSON.stringify(mocks[2].requests.find(r => r.method === 'thread/inject_items')?.params.items), /EDITED/);
  // An independent session proves a nested closed object still differs from an omitted default.
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_nested_class', tools: [readFile(['path', 'mode'], undefined, false)] })));
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_nested_class', tools: [readFile(['path', 'mode'])],
    messages: [...baseOptions().messages, assistantOk, next('next')] })));
  assert.equal(mocks.length, 5, 'nested:false versus omitted must rebuild the parked thread');
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_nested_required', tools: [readFile(['path', 'mode'])] })));
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_nested_required', tools: [readFile(['path', 'mode'], undefined, undefined, ['a'])],
    messages: [...baseOptions().messages, assistantOk, next('next')] })));
  assert.equal(mocks.length, 7, 'changed nested required set must rebuild the parked thread');
  // Any reference keyword anywhere in the wire schema keeps the original fingerprint.
  for (const ref of ['$ref', '$dynamicRef', '$recursiveRef']) {
    const refTool = additional => ({ ...toolSchema('read_file'), parameters: {
      type: 'object', required: ['a', 'b'],
      properties: {
        a: { type: 'object', properties: {}, ...(additional ? { additionalProperties: true } : {}) },
        b: { type: 'array', items: { anyOf: [{ [ref]: '#/properties/a' }], unevaluatedProperties: false } },
      },
    } });
    const before = mocks.length, sessionId = `sess_ref_${ref}`;
    await collect(adapter.stream(baseOptions({ sessionId, tools: [refTool(true)] })));
    await collect(adapter.stream(baseOptions({ sessionId, tools: [refTool(false)], messages: [...baseOptions().messages, assistantOk, next('next')] })));
    assert.equal(mocks.length - before, 2, `${ref} must keep the original fingerprint`);
  }
  await adapter.dispose();
});

test('bare object and empty properties reuse only equivalent dynamic tool declarations', async () => {
  const bare = { type: 'object' };
  const empty = { ...bare, properties: {} };
  const open = { ...empty, additionalProperties: true };
  const nested = x => ({ ...bare, properties: { x }, $ref: '#/x' });
  const cases = [
    [bare, empty, true], [empty, bare, true], [open, empty, true], [open, bare, true],
    [bare, JSON.parse('{"__proto__":{"type":"object"},"properties":{}}'), false],
    [empty, { ...bare, properties: [] }, false], [empty, { ...bare, properties: false }, false],
    [nested(open), nested(bare), false],
    [{ ...bare, properties: { x: empty } }, { ...bare, properties: { x: bare } }, false],
    ...[{ properties: { path: { type: 'string' } } }, { ...empty, additionalProperties: false },
      { ...empty, default: {} }, { ...empty, examples: [{}] }, { ...empty, $ref: '#/x' },
      { ...empty, required: ['x'] }, { ...empty, anyOf: [false] }].map(schema => [bare, { ...bare, ...schema }, false]),
  ];
  for (const [first, second, reuse] of cases) {
    const mocks = [];
    const open = async () => {
      const mock = answeringMockClient({ uniqueTurnIds: true });
      mocks.push(mock);
      return mock.client;
    };
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const tool = parameters => ({ ...toolSchema('noop'), parameters });
    await collect(adapter.stream(baseOptions({ sessionId: 'empty', tools: [tool(first)] })));
    await collect(adapter.stream(baseOptions({ sessionId: 'empty', tools: [tool(second)], messages: [
      ...baseOptions().messages, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ] })));
    const requests = mocks.flatMap(mock => mock.requests);
    assert.equal(mocks.length, reuse ? 1 : 2, JSON.stringify(second));
    assert.equal(requests.filter(r => r.method === 'thread/inject_items').length, reuse ? 0 : 1);
    if (reuse) assert.deepEqual(requests.filter(r => r.method === 'turn/start').at(-1).params.input,
      [{ type: 'text', text: 'next', text_elements: [] }]);
    assert.deepEqual(requests.find(r => r.method === 'thread/start').params.dynamicTools[0].inputSchema, first);
    await adapter.dispose();
  }
});

test('dynamic tool mapping changes rebuild colliding wire descriptors before dispatch', async () => {
  const shared = name => ({ ...toolSchema('shared'), name });
  const mocks = [];
  let turn = 0;
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        if (turn++ === 0) return answerTurn()(mock);
        return steerStart(m => m.emitToolCall({ id: 'req_2', params: {
          threadId: 'thr_1', turnId: 'turn_1', callId: 'c2', tool: 'a_b__2', arguments: '{}',
        } }))(mock);
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await collect(adapter.stream(baseOptions({ sessionId: 'sess_tool_collision', tools: [shared('a.b'), shared('a_b')] })));
  const second = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_tool_collision',
    tools: [shared('a_b'), shared('a`b')],
    messages: [...baseOptions().messages, { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] }],
  })));
  assert.equal(second.at(-1).reason.kind, 'tool-calls');
  assert.deepEqual(second.filter(c => c.type === 'tool-call-delta').map(c => c.name), ['a`b']);
  assert.equal(mocks.length, 2, 'changed original names must rebuild despite identical wire descriptors');
  await adapter.dispose();
});

test('MCP tool-call payloads are dropped before they can exceed the 16 MB stream buffer', async () => {
  const huge = 'x'.repeat(9 * 1024 * 1024);
  const bigReasoning = { id: 'rs_1', type: 'reasoning', summary: ['step 1', 'step 2'], content: [huge], encrypted_content: huge };
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      mock.emit({
        method: 'turn/started',
        params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'inProgress', items: [
          { id: 'u0', type: 'userMessage', content: [{ type: 'text', text: huge }] },
          { id: 'mc0', type: 'mcpToolCall', server: 'host_tools', status: 'inProgress', arguments: huge, result: huge },
          bigReasoning,
        ] } },
      });
      mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: huge }] } } });
      mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: huge }] } } });
      mock.emit({ method: 'item/started', params: { threadId: 'thr_1', turnId: 'turn_1', item: bigReasoning } });
      mock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: bigReasoning } });
      // Pre-ack: turnId is not bound yet; host_tools items are safe to drop, and
      // turn/completed keeps the MCP entry only as a small routing record.
      mock.emit({
        method: 'item/completed',
        params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: 'mc1', type: 'mcpToolCall', server: 'host_tools', tool: 'bash', status: 'completed', result: huge } },
      });
      mock.emit({
        method: 'turn/completed',
        params: {
          threadId: 'thr_1',
          turn: {
            id: 'turn_1',
            status: 'completed',
            items: [
              { id: 'u2', type: 'userMessage', content: [{ type: 'text', text: huge }] },
              bigReasoning,
              { id: 'mc1', type: 'mcpToolCall', server: 'host_tools', status: 'completed', result: huge, arguments: { cmd: 'x' } },
              { id: 'm1', type: 'agentMessage', text: 'done', phase: 'final_answer' },
            ],
          },
        },
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const open = Object.assign(async () => mock.client, {
    bridgePreferences: () => ({ mcpBridge: true, billionContext: true, billionContextOrigin: '' }),
    inspectCodexHome: async () => ({ upstream: { baseUrl: 'https://up.example/v1' }, mcpServers: [] }),
  });
  const bridge = {
    hasTools: () => true,
    resolveBiliOrigin: () => undefined,
    async createRoute() { return { token: 'rt_big', mcpUrl: 'http://127.0.0.1:50000/mcp/rt_big' }; },
    bindRoute() {},
    unbindStep() {},
    deleteRoute() {},
  };
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const chunks = await collect(adapter.stream(baseOptions({ tools: [toolSchema('bash')] })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(chunks.find(c => c.type === 'reasoning-delta')?.text, 'step 1\n\nstep 2');
  assert.equal(chunks.find(c => c.type === 'text-delta')?.text, 'done');
  await adapter.dispose();

  // Pre-ack turn/started foreign MCP server is still rejected fail-closed.
  const badMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      badMock.emit({ method: 'turn/started', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'inProgress', items: [{ id: 'mc2', type: 'mcpToolCall', server: 'evil_start_mcp', status: 'inProgress', arguments: { secret: huge } }] } } });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const badAdapter = createAdapter(FakeLlmAdapter, { open: Object.assign(async () => badMock.client, open), bridge });
  await assert.rejects(
    collect(badAdapter.stream(baseOptions({ tools: [toolSchema('bash')] }))),
    err => {
      assert.match(err.message, /turn\/started for item type "mcpToolCall"/);
      assert.match(err.message, /server "evil_start_mcp", allowMcpTools=true/);
      assert.doesNotMatch(err.message, /arguments|secret/);
      return true;
    },
  ).finally(() => badAdapter.dispose());

  // Slimmed userMessage items still count toward the 2048-event limit (emit turn/completed to fail fast).
  const limitMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      for (let i = 0; i <= 2048; i++) limitMock.emit({ method: 'item/completed', params: { threadId: 'thr_1', turnId: 'turn_1', item: { id: `u_${i}`, type: 'userMessage', content: [{ type: 'text', text: 'x' }] } } });
      limitMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const limitAdapter = createAdapter(FakeLlmAdapter, { open: async () => limitMock.client });
  await assert.rejects(collect(limitAdapter.stream(baseOptions())), err => err.code === 'CODEX_STREAM_LIMIT').finally(() => limitAdapter.dispose());
});

test('official provider treats a non-empty unrecognized model list as protocol drift and keeps lastGood', async () => {
  let mode = 'healthy';
  let calls = 0;
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() {
      return mockClient({
        account: { type: 'apiKey' },
        config: { modelProvider: 'openai', model: 'gpt-6-astra' },
        onRequest(method) {
          if (method !== 'model/list') return;
          calls++;
          if (mode === 'healthy') return { data: [{ model: 'gpt-6.2-sol', inputModalities: ['text', 'image'] }], nextCursor: null };
          return { data: [{ inputModalities: ['text'] }], nextCursor: null };
        },
      }).client;
    },
  });
  const initial = await adapter.listModels();
  assert.deepEqual(initial.map(m => m.id), ['gpt-6.2-sol', 'gpt-6-astra']);

  mode = 'bad';
  await assert.rejects(
    adapter.catalog(undefined, { force: true }),
    err => err.code === 'CODEX_PROTOCOL_MISMATCH',
  );
  assert.deepEqual((await adapter.listModels()).map(m => m.id), ['gpt-6.2-sol', 'gpt-6-astra']);
  assert.equal(calls, 2);
});

test('MCP bridge mode skips buildDynamicTools normalization and the healthy catalog cache outlives 60s', async t => {
  // (a) MCP bridge mode forwards raw schemas over the bridge, so buildDynamicTools must not
  // walk (and normalize) hostile/cyclic schemas that are never sent to Codex.
  let schemaReads = 0;
  const cyclic = { type: 'object' };
  Object.defineProperty(cyclic, 'properties', {
    enumerable: true,
    get() {
      schemaReads++;
      return { self: cyclic };
    },
  });
  const tools = [
    { name: 'bridge_tool', description: 'forwarded over mcp', parameters: cyclic },
    toolSchema('read_file'),
  ];
  let turnStarts = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      turnStarts++;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [{ id: 'm1', type: 'agentMessage', text: 'ok', phase: 'final_answer' }] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  const boundPatches = [];
  const open = Object.assign(async () => mock.client, {
    bridgePreferences: () => ({ mcpBridge: true, billionContext: false, billionContextOrigin: '' }),
  });
  const bridge = {
    hasTools: () => true,
    resolveBiliOrigin: () => undefined,
    async createRoute() { return { token: 'rt_norm', mcpUrl: 'http://127.0.0.1:50000/mcp/rt_norm' }; },
    bindRoute(_token, patch) { boundPatches.push(patch); },
    unbindStep() {},
    deleteRoute() {},
  };
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const chunks = await collect(adapter.stream(baseOptions({ tools })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(turnStarts, 1);
  assert.equal(schemaReads, 0, 'MCP bridge mode must not normalize dynamic tool schemas');
  const bridged = boundPatches.find(p => p.schemas);
  assert.equal(bridged.schemas, tools, 'bridge receives the original schema array, not normalized copies');
  assert.equal(bridged.schemas[0].parameters, cyclic);
  assert.equal(mock.requests.find(r => r.method === 'thread/start').params.dynamicTools, undefined);
  await adapter.dispose();

  // (b) The healthy catalog cache is reused past 60s and refetched only after the 300s TTL.
  t.mock.timers.enable({ apis: ['Date'] });
  let openCalls = 0;
  let modelListCalls = 0;
  const cacheAdapter = createAdapter(FakeLlmAdapter, {
    async open() {
      openCalls++;
      return mockClient({
        onRequest(method) {
          if (method === 'model/list') modelListCalls++;
        },
      }).client;
    },
  });
  const listed = await cacheAdapter.listModels();
  assert.equal(openCalls, 1);
  assert.equal(modelListCalls, 1);
  t.mock.timers.tick(61_000);
  assert.deepEqual(await cacheAdapter.listModels(), listed, 'catalog is still cached 61s later');
  await cacheAdapter.resolveModel(PROVIDER, 'gpt-5-codex');
  assert.equal(openCalls, 1, 'listModels/resolveModel reuse the healthy cache past 60s');
  assert.equal(modelListCalls, 1);
  t.mock.timers.tick(240_000); // 61s + 240s = 301s > 300s TTL
  await cacheAdapter.listModels();
  assert.equal(openCalls, 2, 'catalog is refetched once the 300s healthy TTL expires');
  assert.equal(modelListCalls, 2);
  await cacheAdapter.dispose();
});

test('cache-write usage normalizes last/total snapshots, rejects overflow, and ignores duplicate or rewound totals', async () => {
  const breakdown = (input, cached, write, output, reasoning = 1) => ({
    inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: write,
    outputTokens: output, reasoningOutputTokens: reasoning, totalTokens: input + output,
  });
  const run = async emissions => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          for (const tokenUsage of emissions) mock.emit({
            method: 'thread/tokenUsage/updated',
            params: { threadId: 'thr_1', turnId: 'turn_1', tokenUsage },
          });
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
    const chunks = await collect(adapter.stream(baseOptions()));
    await adapter.dispose();
    return chunks.filter(c => c.type === 'usage').map(c => c.usage);
  };
  const expected = { inputTokens: 3, outputTokens: 4, totalTokens: 14, cacheReadTokens: 2, cacheWriteTokens: 5, reasoningTokens: 1 };

  assert.deepEqual(await run([{ last: breakdown(10, 2, 5, 4) }]), [expected]);
  assert.deepEqual(await run([{ total: breakdown(10, 2, 5, 4) }]), [expected], 'cumulative fallback keeps the same three buckets');
  assert.deepEqual(await run([
    { total: breakdown(10, 2, 5, 4) },
    { total: breakdown(20, 4, 8, 8, 2) },
  ]), [
    expected,
    { inputTokens: 8, outputTokens: 8, totalTokens: 28, cacheReadTokens: 4, cacheWriteTokens: 8, reasoningTokens: 2 },
  ], 'a larger cumulative snapshot without last publishes the step delta, then the cumulative step usage');
  assert.deepEqual(await run([
    { total: breakdown(10, 2, 5, 4) },
    { total: breakdown(20, 9, 12, 8) },
  ]), [expected], 'cached + write that exceeds raw input in a later cumulative snapshot is still rejected');
  assert.deepEqual(await run([{ last: breakdown(10, 6, 5, 4) }]), [], 'cached + write exceeding raw input is discarded');
  assert.deepEqual(await run([{ last: breakdown(10, 2, 5, 4), total: breakdown(10, 2, 5, 4) }]), [expected]);
  assert.deepEqual(await run([
    { last: breakdown(10, 2, 5, 4), total: breakdown(10, 2, 5, 4) },
    { last: breakdown(10, 2, 5, 4), total: breakdown(10, 2, 5, 4) },
  ]), [expected], 'a duplicate snapshot publishes no second usage');
  assert.deepEqual(await run([
    { last: breakdown(10, 2, 5, 4), total: breakdown(10, 2, 5, 4) },
    { last: breakdown(8, 3, 1, 3), total: breakdown(8, 3, 1, 3) },
  ]), [expected], 'a rewound cumulative total is ignored instead of going negative');
});

test('a pooled warm client keeps the turn signal for startup only and survives a later abort', async () => {
  const ac = new AbortController();
  const seenSignals = [];
  let opens = 0;
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
  });
  let resolveOpen;
  const open = signal => {
    opens++;
    seenSignals.push(signal);
    if (opens === 1) return new Promise(resolve => { resolveOpen = () => resolve(mock.client); });
    return mock.client;
  };
  open.cacheKey = () => 'k1';
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const first = collect(adapter.stream(baseOptions({ signal: ac.signal })));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(seenSignals[0].aborted, false); // startup is bound to the turn signal before it fires
  resolveOpen();
  assert.deepEqual((await first).at(-1), { type: 'finish', reason: { kind: 'stop' } });
  ac.abort();
  assert.equal(seenSignals[0].aborted, true); // the turn can terminate a stuck CLI startup immediately
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(mock.closeCalls, 0); // the warm pool owns the client after startup; the turn's abort must not kill it
  assert.deepEqual((await collect(adapter.stream(baseOptions()))).at(-1), { type: 'finish', reason: { kind: 'stop' } });
  assert.equal(opens, 1);
  await adapter.dispose();
  assert.equal(mock.closeCalls, 1);
});

test('thread/inject_items unsupported falls back to legacy replay on one fresh thread and drops the abandoned one', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'thread/inject_items') {
        throw Object.assign(new Error('Codex RPC failed (-32601)'), { rpcCode: -32601 });
      }
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'older question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'older answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'now' }] },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  const starts = mock.requests.filter(r => r.method === 'thread/start');
  assert.equal(starts.length, 2);
  // The first ephemeral thread is deleted, never left dangling as a paid-for empty thread.
  const deletes = mock.requests.filter(r => r.method === 'thread/delete');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].params.threadId, 'thr_1');
  // Legacy fallback keeps the old JSON-transcript turn shape (documented compatibility path)
  // instead of the structured items, and never leaves developer-use transcript injection behind.
  assert.doesNotMatch(starts[1].params.developerInstructions, /Earlier conversation transcript \(JSON\):/);
  const turn = mock.requests.find(r => r.method === 'turn/start').params;
  const transcript = JSON.parse(turn.input[0].text);
  assert.equal(transcript.length, 3);
  assert.equal(transcript[2].content[0], 'now');
});

test('unsupported injection sends only original user-only history as plain text', async () => {
  const mock = answeringMockClient({ unsupportedInject: true });
  const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
  const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
  const run = async messages => {
    await collect(adapter.stream(baseOptions({ messages })));
    return mock.requests.filter(r => r.method === 'turn/start').at(-1).params.input[0].text;
  };
  assert.equal(await run([user('first'), user('second')]), 'first\n\nsecond');
  assert.equal(mock.requests.filter(r => r.method === 'thread/inject_items').length, 1);
  assert.equal(await run([user('third'), user('fourth')]), 'third\n\nfourth');
  assert.equal(mock.requests.filter(r => r.method === 'thread/inject_items').length, 1);
  const mixed = await run([user('first'), { role: 'developer', content: [] }, user('second')]);
  assert.deepEqual(JSON.parse(mixed).map(item => item.role), ['user', 'user']);
  const image = { role: 'user', content: [{ type: 'image', url: 'https://example.invalid/image.png' }] };
  assert.deepEqual(JSON.parse(await run([user('[Image #1]'), image])).map(item => item.content),
    [['[Image #1]'], [{ imageIndex: 1 }]]);
  assert.equal(await run([user('look'), image]), 'look\n\n[Image #1]');
  await adapter.dispose();
});

test('the billion-context relay path replays full history instead of lossy local truncation', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method === 'turn/start') {
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      }
    },
  });
  const big = 'z'.repeat(600_000);
  const routes = [];
  const binds = [];
  const bridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:8787',
    createRoute: async opts => {
      const route = { token: `route_${routes.length + 1}`, mcpUrl: `http://127.0.0.1:9/mcp/${routes.length + 1}`, relayBaseUrl: `http://127.0.0.1:9/bili-relay/${routes.length + 1}`, ...opts };
      routes.push(route);
      return route;
    },
    bindRoute(_token, patch) { binds.push(patch); },
    unbindStep: () => {},
    deleteRoute: () => {},
  };
  const open = async () => mock.client;
  open.cacheKey = () => 'k-relay';
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  open.inspectCodexHome = async () => ({ upstream: { baseUrl: 'https://upstream.example/v1' }, mcpServers: [] });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: `first ${big}` }] },
      { role: 'assistant', content: [{ type: 'text', text: `second ${big}` }] },
      { role: 'user', content: [{ type: 'text', text: 'current request' }] },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(routes.length, 1);
  assert.equal(routes[0].useBili, true, 'a healthy Bili relay keeps the relay lane on');
  assert.equal(binds.find(bind => Object.hasOwn(bind, 'useBili')).useBili, true);
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  // No local elision: the relay (billion-context) folds on the wire and keeps originals recoverable.
  assert.equal(injected[0].content[0].text, `first ${big}`);
  assert.equal(injected[1].content[0].text, `second ${big}`);
  const turn = mock.requests.find(r => r.method === 'turn/start').params;
  assert.equal(turn.input[0].text, 'current request');
});


function imageRef(overrides = {}) {
  return {
    attachmentId: 'sha256:abcdef0123456789',
    name: 'photo.png',
    mediaType: 'image/png',
    width: 1024,
    height: 1024,
    bytes: 1000,
    ...overrides,
  };
}

function imageBlock(ref, extra = {}) {
  return { type: 'image', attachment: ref, ...extra };
}

function answeringMockClient({ uniqueTurnIds = false, unsupportedInject = false, closeGate } = {}) {
  let turns = 0;
  const mock = mockClient({
    closeGate,
    async onRequest(method) {
      if (unsupportedInject && method === 'thread/inject_items') throw Object.assign(new Error('unsupported'), { rpcCode: -32601 });
      if (method === 'turn/start') {
        const n = uniqueTurnIds ? ++turns : 1;
        const id = `turn_${n}`;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: id, itemId: `m${n}`, delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id, status: 'completed', items: [] } } });
        });
        return { turn: { id, status: 'inProgress', items: [] } };
      }
    },
  });
  return mock;
}

async function runReminderCase(messages) {
  const reads = [];
  const mock = answeringMockClient();
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => mock.client,
    getAttachments: () => ({
      async readImageRequest(ref) {
        reads.push(ref.attachmentId);
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
      },
    }),
  });
  await collect(adapter.stream(baseOptions({ messages })));
  return {
    reads,
    input: mock.requests.find(r => r.method === 'turn/start').params.input,
    injected: mock.requests.filter(r => r.method === 'thread/inject_items').flatMap(r => r.params.items),
  };
}

test('a long current user turn tightens the fresh replay history budget without truncating the turn', async t => {
  const previous = process.env.DSH_CODEX_REPLAY_TOKENS;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_CODEX_REPLAY_TOKENS;
    else process.env.DSH_CODEX_REPLAY_TOKENS = previous;
  });
  delete process.env.DSH_CODEX_REPLAY_TOKENS;
  const history = Array.from({ length: 30 }, (_, i) => ({
    role: 'assistant',
    content: [{ type: 'text', text: `history ${i} ${'中'.repeat(3000)}` }],
  }));
  const run = async currentText => {
    const mock = answeringMockClient();
    const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client });
    try {
      const chunks = await collect(adapter.stream(baseOptions({
        messages: [...history, { role: 'user', content: [{ type: 'text', text: currentText }] }],
      })));
      assert.equal(chunks.at(-1).reason.kind, 'stop');
      return {
        injected: mock.requests.filter(r => r.method === 'thread/inject_items').flatMap(r => r.params.items),
        input: mock.requests.find(r => r.method === 'turn/start').params.input,
      };
    } finally {
      await adapter.dispose();
    }
  };
  const shortText = '请用一句话回答。';
  const longText = '中'.repeat(100_000);
  const short = await run(shortText);
  const long = await run(longText);
  assert.equal(short.injected.length, 30, 'short input keeps the existing full history replay');
  assert.ok(long.injected.length < short.injected.length, 'long input leaves less room for history');
  assert.equal(short.input[0].text, shortText);
  assert.equal(long.input[0].text, longText, 'the current user text is never truncated');
});

test('fresh replay keeps an image with trailing standalone system reminders', async () => {
  const reminders = ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context']
    .map(name => ({ role: 'user', source: { kind: name }, content: [{ type: 'text', text: `<system-reminder>${name}</system-reminder>` }] }));
  const { reads, input, injected } = await runReminderCase([
    { role: 'system', content: [{ type: 'text', text: 'system preamble' }] },
    { role: 'user', source: { kind: 'user' }, content: [
      { type: 'text', text: 'Please read the screenshot' },
      { type: 'image', attachment: { attachmentId: 'current', name: 'image.png' } },
    ] },
    ...reminders,
  ]);
  assert.deepEqual(reads, ['current']);
  assert.equal(input.length, 2);
  assert.equal(input[1].type, 'image');
  assert.equal(input[0].text, [
    'Please read the screenshot\n[Image #1: image.png]',
    ...reminders.map(message => message.content[0].text),
  ].join('\n\n'));
  assert.deepEqual(injected, []);
});

test('source-less SDK reminder wrapper retains the current image', async () => {
  const { reads, input, injected } = await runReminderCase([
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'current', name: 'image.png' } }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }] },
  ]);
  assert.deepEqual(reads, ['current']);
  assert.equal(input.length, 2);
  assert.equal(input[1].type, 'image');
  assert.deepEqual(injected, []);
});

test('standalone reminders do not revive an older image across a normal user boundary', async () => {
  const { reads, input, injected } = await runReminderCase([
    { role: 'user', content: [{ type: 'text', text: 'old request' }, { type: 'image', attachment: { attachmentId: 'old', name: 'old.png' } }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new request' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>current</system-reminder>' }] },
  ]);
  assert.deepEqual(reads, []);
  assert.equal(input.length, 1);
  assert.equal(input[0].text, 'new request\n\n<system-reminder>current</system-reminder>');
  assert.equal(injected.length, 1);
  assert.equal(injected[0].content[0].text, 'old request\n[Image #1: old.png]');
});

test('a replied-to image remains historical before a later reminder', async () => {
  const { reads, input, injected } = await runReminderCase([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'old', name: 'old.png' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answered' }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }] },
  ]);
  assert.deepEqual(reads, []);
  assert.equal(input.length, 1);
  assert.equal(injected[0].content[0].text, '[Image #1: old.png]');
});

test('text-only and offloaded current requests stay with their reminders in turn/start', async () => {
  for (const [content, expected] of [
    [[{ type: 'text', text: 'plain request' }], 'plain request\n\n<system-reminder>context</system-reminder>'],
    [[{ type: 'image', offloaded: true, attachment: { attachmentId: 'old', name: 'old.png' } }], null],
  ]) {
    const { reads, input, injected } = await runReminderCase([
      { role: 'user', source: { kind: 'user' }, content },
      { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }] },
    ]);
    assert.deepEqual(reads, []);
    assert.equal(input.length, 1);
    assert.equal(input[0].type, 'text');
    if (expected) {
      assert.equal(input[0].text, expected);
    } else {
      assert.ok(input[0].text.endsWith('<system-reminder>context</system-reminder>'));
      assert.ok(input[0].text.length > '<system-reminder>context</system-reminder>'.length, 'the offloaded request text is retained');
    }
    assert.deepEqual(injected, []);
  }
});

test('a user-written reminder wrapper does not revive an earlier image', async () => {
  const { reads, input } = await runReminderCase([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'old', name: 'old.png' } }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<system-reminder>user text</system-reminder>' }] },
  ]);
  assert.deepEqual(reads, []);
  assert.equal(input[0].text, '<system-reminder>user text</system-reminder>');
});

test('a tool continuation keeps the preceding screenshot with standalone reminders', async () => {
  const { reads, input, injected } = await runReminderCase([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'current screenshot' }, { type: 'image', attachment: { attachmentId: 'current', name: 'image.png' } }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>current</system-reminder>' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }] },
  ]);
  assert.deepEqual(reads, ['current']);
  const user = injected.find(item => item.type === 'message' && item.role === 'user' && item.content[0].text.startsWith('current screenshot'));
  assert.equal(user.content[1].type, 'input_image');
  assert.equal(injected.filter(item => item.type === 'message' && item.role === 'user' && item.content[0].text.includes('<system-reminder>')).length, 1);
  assert.equal(input.length, 1);
});

test('trailing reminders keep unfinished tool rounds and never revive an answered user or image', async () => {
  const body = '请仔细查看这张图。' + '中'.repeat(100_000);
  const note = (kind, text = kind) => ({ role: 'user', source: { kind }, content: [{ type: 'text', text: `<system-reminder>${text}</system-reminder>` }] });
  const { reads, input, injected } = await runReminderCase([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: body }, { type: 'image', attachment: { attachmentId: 'current', name: 'current.png' } }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'captured' }, { type: 'image', attachment: { attachmentId: 'toolimg', name: 'tool.png' } }] },
    note('runtime-context'), note('time-context'),
  ]);
  assert.deepEqual([reads, injected.map(item => item.type)], [['current', 'toolimg'], ['message', 'function_call', 'function_call_output', 'message', 'message']]);
  const [current, call, output, runtime, time] = injected;
  assert.deepEqual([current.content[0].text, current.content[1].type, call.call_id, output.call_id, output.output[0].text, output.output[1].type, runtime.content[0].text, time.content[0].text], [
    `${body}\n[Image #1: current.png]`, 'input_image', 'c1', 'c1', 'captured\n[Image #1: tool.png]', 'input_image',
    '<system-reminder>runtime-context</system-reminder>', '<system-reminder>time-context</system-reminder>',
  ]);
  assert.equal(injected.filter(item => JSON.stringify(item).includes('<system-reminder>')).length, 2, 'reminders appear once each, in order');
  assert.deepEqual(input, [{ type: 'text', text: 'Continue the conversation from the replayed history above.', text_elements: [] }]);

  const answered = await runReminderCase([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'old request' }, { type: 'image', attachment: { attachmentId: 'old', name: 'old.png' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'answered' }] },
    note('runtime-context', 'mid'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }] },
    note('runtime-context', 'tail'),
  ]);
  assert.deepEqual([answered.reads, answered.input[0].text], [[], '<system-reminder>tail</system-reminder>']);
  const serialized = JSON.stringify(answered.injected);
  assert.ok(answered.injected.some(item => item.type === 'function_call_output') && !serialized.includes('input_image') && serialized.includes('old request\\n[Image #1: old.png]'));
});

test('a small model window still delivers fitting current requests and tool rounds intact', async () => {
  const reminder = '<system-reminder>context</system-reminder>';
  const user = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const context = text => ({ role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text }] });
  const run = async messages => {
    const mock = mockClient({
      pages: [{ data: [{ model: 'gpt-5-codex', inputModalities: ['text', 'image'], contextWindow: 8000, supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }], defaultReasoningEffort: 'high' }], nextCursor: null }],
      onRequest: method => { if (method === 'turn/start') queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      }); },
    });
    const adapter = createAdapter(FakeLlmAdapter, { open: Object.assign(async () => mock.client, { preferences: () => ({ idleTimeoutMs: 60_000 }) }) });
    try {
      const chunks = await collect(adapter.stream(baseOptions({ messages })));
      return { chunks, turn: mock.requests.find(r => r.method === 'turn/start').params, injected: mock.requests.filter(r => r.method === 'thread/inject_items').flatMap(r => r.params.items) };
    } finally { await adapter.dispose(); }
  };
  const history = [{ role: 'user', content: [{ type: 'text', text: 'short history' }] }, { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] }];
  const normal = await run([...history, user('short current'), context(reminder)]);
  assert.deepEqual([normal.chunks.at(-1).reason.kind, normal.turn.input[0].text, normal.injected.some(item => item.role === 'assistant' && item.content?.[0].text === 'old answer')], ['stop', `short current\n\n${reminder}`, true]);
  const tool = await run([
    ...history, user('short tool request'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'short tool result' }] }, context(reminder),
  ]);
  const injected = tool.injected, serialized = JSON.stringify(injected);
  assert.deepEqual([tool.chunks.at(-1).reason.kind, tool.turn.input[0].text], ['stop', 'Continue the conversation from the replayed history above.']);
  assert.ok(injected.some(item => item.role === 'assistant' && item.content?.[0].text === 'old answer')
    && injected.some(item => item.type === 'message' && item.role === 'user' && item.content[0].text === 'short tool request')
    && injected.some(item => item.type === 'function_call_output' && item.output === 'short tool result'));
  assert.ok(injected.filter(item => JSON.stringify(item).includes('system-reminder')).length === 1 && !serialized.includes('characters elided'));
});

test('fresh replay validates only the current tail and never reads historical images', async () => {
  const reads = [];
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    getAttachments: () => ({
      async readImageRequest() {
        reads.push(1);
        throw new Error('archived attachment is gone');
      },
    }),
  });
  const old = 'h'.repeat(1_000_000);
  await collect(adapter.stream(baseOptions({
    tools: [toolSchema('read_file')],
    messages: [
      { role: 'user', content: [{ type: 'text', text: `old ${old}` }, { type: 'image', attachment: { attachmentId: 'gone', name: 'old.png' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'fine' }] },
      { role: 'user', content: [{ type: 'text', text: 'current request' }] },
    ],
  })));
  // The unreadable historical image is replayed as a placeholder, so it is never opened and cannot
  // reject the turn the way a full-history serialize() would.
  assert.equal(reads.length, 0);
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const joined = JSON.stringify(injected);
  // Direct CLI (no relay): the 1M-char historical turn must be elided by the replay budget, and the
  // unreadable image must degrade to its placeholder instead of ever being opened.
  assert.ok(joined.includes('characters elided by the replay budget'));
  assert.ok(joined.includes('[Image #1: old.png]'));
  assert.equal(mock.requests.find(r => r.method === 'turn/start').params.input[0].text, 'current request');
  const { developerInstructions } = mock.requests.find(r => r.method === 'thread/start').params;
  assert.match(developerInstructions, /Answer the current conversation\. Use the registered tools whenever needed \(they run on the host/);
  assert.match(developerInstructions, /Earlier turns arrive as native Responses items/);
  assert.doesNotMatch(developerInstructions, /DSH/);
});

test('thread/inject_items splits by escaped wire bytes and a failed batch never starts the turn', async () => {
  process.env.DSH_CODEX_INJECT_BATCH_BYTES = '70000';
  try {
    const lines = [];
    const mock = mockClient({
      async onRequest(method, params) {
        if (method === 'thread/inject_items') {
          lines.push(Buffer.byteLength(JSON.stringify({ method, params }).replace(/^/, '').replace(/$/, '\n')));
          return {};
        }
        if (method === 'turn/start') {
          queueMicrotask(() => {
            mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
            mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
          });
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
      },
    });
    const open = async () => mock.client;
    open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'start' }] }];
    for (let i = 0; i < 6; i++) messages.push({ role: 'assistant', content: [{ type: 'text', text: '中'.repeat(8000) }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: 'current' }] });
    await collect(adapter.stream(baseOptions({ messages })));
    assert.ok(mock.requests.filter(r => r.method === 'thread/inject_items').length > 1);
    for (const bytes of lines) assert.ok(bytes <= 24 * 1024 * 1024);
  } finally {
    delete process.env.DSH_CODEX_INJECT_BATCH_BYTES;
  }

  // A non-"unsupported method" batch failure must drop the thread, not send the turn, and surface.
  process.env.DSH_CODEX_INJECT_BATCH_BYTES = '70000';
  try {
    let createCalls = 0;
    const failing = mockClient({
      async onRequest(method) {
        if (method === 'thread/inject_items') {
          createCalls += 1;
          if (createCalls >= 2) throw Object.assign(new Error('Codex RPC failed (-32603): internal error'), { rpcCode: -32603 });
          return {};
        }
      },
    });
    const open = async () => failing.client;
    open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'start' }] }];
    for (let i = 0; i < 6; i++) messages.push({ role: 'assistant', content: [{ type: 'text', text: '中'.repeat(8000) }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: 'current' }] });
    await assert.rejects(collect(adapter.stream(baseOptions({ messages }))), err => /RPC failed/.test(err.message));
    assert.ok(failing.requests.some(r => r.method === 'thread/delete'));
    assert.equal(failing.requests.some(r => r.method === 'turn/start'), false);
  } finally {
    delete process.env.DSH_CODEX_INJECT_BATCH_BYTES;
  }
});

test('bili preference without an actual relay route still bounds the replay', async () => {
  const mock = answeringMockClient();
  const big = 'z'.repeat(600_000);
  const bridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:8787',
    createRoute: async () => ({ token: 'route_1', mcpUrl: 'http://127.0.0.1:9/mcp/1', relayBaseUrl: 'http://127.0.0.1:9/bili-relay/1' }),
    bindRoute: () => {},
    unbindStep: () => {},
    deleteRoute: () => {},
  };
  const open = async () => mock.client;
  open.cacheKey = () => 'k-no-relay';
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  // No upstream base_url: relayUpstream is false, so the CLI talks to the origin directly.
  open.inspectCodexHome = async () => ({ upstream: {}, mcpServers: [] });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: `first ${big}` }] },
      { role: 'assistant', content: [{ type: 'text', text: `second ${big}` }] },
      { role: 'user', content: [{ type: 'text', text: 'current request' }] },
    ],
  })));
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const joined = JSON.stringify(injected);
  assert.equal(joined.includes(`first ${big}`), false);
  assert.ok(joined.includes('characters elided by the replay budget') || joined.includes('Earlier conversation history was condensed locally'));
});

test('an MCP-only bridge with a bili preference but no upstream keeps host tools and bounded replay', async () => {
  const mock = answeringMockClient();
  const big = 'z'.repeat(600_000);
  const routeOpts = [];
  const binds = [];
  const bridge = {
    hasTools: () => true,
    resolveBiliOrigin: () => 'http://127.0.0.1:8787',
    async createRoute(opts) {
      routeOpts.push(opts);
      return { token: 'route_mcp', mcpUrl: 'http://127.0.0.1:9/mcp/mcp', relayBaseUrl: 'http://127.0.0.1:9/bili-relay/mcp' };
    },
    bindRoute(_token, patch) { binds.push(patch); },
    unbindStep: () => {},
    deleteRoute: () => {},
  };
  const open = async () => mock.client;
  open.cacheKey = () => 'k-mcp-only';
  open.bridgePreferences = () => ({ mcpBridge: true, billionContext: true, billionContextOrigin: '' });
  // A bridge opened for MCP tools only: there is no upstream base_url to relay, so the Bili lane
  // is not physically there even though the preference is on.
  open.inspectCodexHome = async () => ({ upstream: {}, mcpServers: [] });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge });
  await collect(adapter.stream(baseOptions({
    tools: [toolSchema()],
    messages: [
      { role: 'user', content: [{ type: 'text', text: `first ${big}` }] },
      { role: 'assistant', content: [{ type: 'text', text: `second ${big}` }] },
      { role: 'user', content: [{ type: 'text', text: 'current request' }] },
    ],
  })));
  assert.equal(routeOpts.length, 1, 'the MCP bridge still needs a route for host tools');
  assert.equal(routeOpts[0].useBili, false, 'a preference without a relay must not claim the Bili lane');
  assert.equal(binds.find(bind => Object.hasOwn(bind, 'useBili')).useBili, false, 'the route must not filter host tools behind the Bili proxy');
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const joined = JSON.stringify(injected);
  assert.equal(joined.includes(`first ${big}`), false, 'without a physical relay the local bound stays in force');
  assert.ok(joined.includes('characters elided by the replay budget') || joined.includes('Earlier conversation history was condensed locally'));
  const { developerInstructions } = mock.requests.find(r => r.method === 'thread/start').params;
  assert.match(developerInstructions, /registered tools provided by the host_tools MCP server/);
  assert.doesNotMatch(developerInstructions, /DSH/);
});

test('trailing tool-result images bind to their own source message and keep localImage placeholders', async () => {
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const call = (id) => ({ role: 'assistant', content: [{ type: 'tool-call', id, name: 'bash', arguments: '{"cmd":"ls"}' }] });
  const live = { attachmentId: 'live', name: 'live.png', coordinateSpace: { width: 100, height: 100 } };
  let liveReads = 0;
  const fresh = { role: 'tool', toolCallId: 'dup', content: [{ type: 'text', text: 'fresh output' },
    { type: 'image', attachment: { attachmentId: 'local', name: 'pic.png' } },
    { type: 'image', attachment: live }] };
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    getAttachments: () => ({
      imageHostPath: ref => `/var/att/${ref.attachmentId}.png`,
      async readImageRequest(ref) {
        if (ref.attachmentId === 'local' || ++liveReads > 1) throw new Error('local fallback');
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), width: 200, height: 200 };
      },
    }),
  });
  await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      call('dup'),
      { role: 'tool', toolCallId: 'dup', content: [{ type: 'text', text: 'old output' }] },
      call('dup'),
      fresh, fresh,
    ],
  })));
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const outputs = injected.filter(item => item.type === 'function_call_output');
  // The repeated call id was degraded, so no second native output exists; the older output for the
  // first call must keep its original string and never receive the current turn's image.
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].output, 'old output');
  const context = injected.filter(item => item.type === 'message').map(item => item.content[0].text).join('\n');
  assert.ok(context.includes('[Image #1: pic.png]'));
  assert.ok(context.includes('fresh output'));
  const results = injected.filter(item => item.type === 'message' && item.content[0].text.startsWith('[Historical tool result'));
  const current = results[0];
  const images = injected.flatMap(item => item.type === 'message' ? item.content : Array.isArray(item.output) ? item.output : []).filter(part => part?.type === 'input_image');
  assert.ok(current.content[0].text.includes('[Image #2: live.png]'));
  assert.equal(images.length, 1);
  assert.ok(current.content.includes(images[0]));
  assert.ok(results.length === 2 && results[1].content.length === 1 && results[1].content[0].text.includes('[Image #2: live.png]'));
  assert.equal(liveReads, 2);
  if (imageResizeNotice(live, 200, 200)) assert.equal(current.content[1].text, imageResizeNotice(live, 200, 200));
});

test('current-tail images are read once and bound to the emitted output item', async () => {
  const freeze = value => {
    if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);
    return Object.freeze(value);
  };
  const base = freeze(imageRef({
    attachmentId: 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    name: 'shot.png', coordinateSpace: { width: 1024, height: 1024 },
  }));
  const copy = freeze({ ...base, coordinateSpace: { ...base.coordinateSpace } });
  let reads = 0;
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    getAttachments: () => ({
      async readImageRequest() {
        reads += 1;
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
      },
    }),
  });
  await collect(adapter.stream(baseOptions({
    messages: freeze([
      { role: 'user', content: [{ type: 'text', text: 'go' }, imageBlock(base)] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'captured' }, imageBlock(copy)] },
    ]),
  })));
  assert.equal(reads, 1);
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const user = injected.find(item => item.type === 'message' && item.role === 'user');
  const output = injected.find(item => item.type === 'function_call_output');
  // The retained replay text keeps the historical image marker as the order/source hint; the real
  // image travels next to it, so the current image stays visible without a second placeholder.
  assert.deepEqual(output.output[0], { type: 'input_text', text: 'captured\n[Image #1: shot.png]' });
  assert.equal(output.output[1].type, 'input_image');
  assert.match(output.output[1].image_url, /^data:image\/png;base64,/);
  const userImages = user.content.filter(part => part?.type === 'input_image');
  assert.equal(userImages.length, 1);
  assert.equal(output.output.filter(part => part?.type === 'input_image').length, 1);
  assert.equal(userImages[0].image_url, output.output[1].image_url);
});

test('invalid blocks and an empty replayed history are rejected before any CLI starts', async () => {
  let opens = 0;
  const mock = answeringMockClient();
  const open = async () => {
    opens += 1;
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  await assert.rejects(collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'a' }] },
      { role: 'assistant', content: [{ type: 'audio' }] },
      { role: 'user', content: [{ type: 'text', text: 'b' }] },
    ],
  }))), err => err.code === 'CODEX_REQUEST_REJECTED');
  await assert.rejects(collect(adapter.stream(baseOptions({
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'instructions' }] },
      { role: 'assistant', content: [{ type: 'reasoning' }] },
      { role: 'user', content: [{ type: 'text', text: '   ' }] },
    ],
  }))), err => err.code === 'CODEX_REQUEST_REJECTED' && /Add a message before sending to Codex/.test(err.message));
  assert.equal(opens, 0);
});

test('a leading system preamble does not shift current-turn tool-result image bindings', async () => {
  const reads = [];
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    getAttachments: () => ({
      async readImageRequest(ref) {
        reads.push(ref.attachmentId);
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
      },
    }),
  });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'global preamble' }] },
      { role: 'user', content: [{ type: 'text', text: 'run the tool' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'screenshot', arguments: '{"path":"a.png"}' }] },
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'captured' }, { type: 'image', attachment: { attachmentId: 'shot1', name: 'shot.png' } }] },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  // Prepared once from the full message array, then bound by round-relative index inside the
  // replayed `rest` slice whose indexes were shifted by the leading system preamble.
  assert.deepEqual(reads, ['shot1']);
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const output = injected.find(item => item.type === 'function_call_output');
  assert.ok(output, 'the tool result must stay a native function_call_output');
  assert.equal(output.call_id, 'call_1');
  assert.ok(Array.isArray(output.output));
  assert.equal(output.output[0].text, 'captured\n[Image #1: shot.png]');
  assert.match(output.output[1].image_url, /^data:image\/png;base64,/);
  const start = mock.requests.find(r => r.method === 'thread/start').params;
  assert.match(start.developerInstructions, /global preamble/);
  const turn = mock.requests.find(r => r.method === 'turn/start').params;
  assert.equal(turn.input[0].type, 'text');
});

test('a continuing tool round keeps the last user image readable and older images archival', async () => {
  const reads = [];
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    getAttachments: () => ({
      async readImageRequest(ref) {
        reads.push(ref.attachmentId);
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
      },
    }),
  });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'older' }, { type: 'image', attachment: { attachmentId: 'old', name: 'old.png' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'prior answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'current tool request' }, { type: 'image', attachment: { attachmentId: 'current', name: 'current.png' } }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'captured' }, { type: 'image', attachment: { attachmentId: 'toolimg', name: 'tool.png' } }] },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  // The last user message belongs to the tool round still in flight, so it shares the current-turn
  // image quota; the user turn before it is finished history and must never be opened again.
  assert.deepEqual(reads, ['current', 'toolimg']);
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const userItems = injected.filter(item => item.type === 'message' && item.role === 'user');
  const current = userItems.find(item => item.content[0].text.startsWith('current tool request'));
  assert.equal(current.content.length, 2);
  assert.equal(current.content[1].type, 'input_image');
  assert.match(current.content[1].image_url, /^data:image\/png;base64,/);
  const older = userItems.find(item => item.content[0].text.startsWith('older'));
  assert.equal(older.content.length, 1);
  assert.ok(older.content[0].text.includes('[Image #1: old.png]'), 'archived history keeps its placeholder only');
  const output = injected.find(item => item.type === 'function_call_output');
  assert.equal(output.output[0].text, 'captured\n[Image #1: tool.png]');
  assert.equal(output.output[1].type, 'input_image');
  // The shared user message travels bound to the continuity tail, not duplicated onto turn/start.
  assert.equal(mock.requests.find(r => r.method === 'turn/start').params.input.length, 1);
});

test('archived history image markers gain the mapped read-only path without reading the old image', async () => {
  const reads = [];
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const host = '/host/att/old.png';
  const exec = '/exec/att/old.png';
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    mapHostPath: path => (path === host ? exec : undefined),
    getAttachments: () => ({
      imageHostPath: ref => `/host/att/${ref.attachmentId}.png`,
      async readImageRequest(ref) {
        reads.push(ref.attachmentId);
        return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
      },
    }),
  });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'older' }, { type: 'image', attachment: { attachmentId: 'old', name: 'old.png' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'prior answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'current tool request' }, { type: 'image', attachment: { attachmentId: 'current', name: 'current.png' } }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'captured' }, { type: 'image', attachment: { attachmentId: 'toolimg', name: 'tool.png' } }] },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.deepEqual(reads, ['current', 'toolimg']);
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const older = injected.find(item => item.type === 'message' && item.role === 'user'
    && item.content[0].text.startsWith('older'));
  assert.equal(older.content.length, 1);
  assert.notEqual(older.content[0].type, 'input_image');
  assert.ok(older.content[0].text.includes(`[Image #1: old.png]; read-only at ${JSON.stringify(exec)}`));
  assert.equal(older.content[0].text.includes(host), false);
});

test('non-MCP tool file and image results keep mapped read-only paths and degrade safely', async () => {
  const host = '/host/data.csv';
  const exec = '/exec/data.csv';
  const run = async (attachments, mapHostPath, blocks = [{ type: 'file', attachment: { name: 'data.csv', bytes: 512 } }], signal) => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return undefined;
        queueMicrotask(() => {
          mock.emitToolCall({ id: 'req_1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'c1', tool: 'read_file', arguments: '{}' } });
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_file', delta: 'file handled' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, {
      open: async () => mock.client,
      toolBatchSettleMs: 10,
      toolBatchMaxMs: 50,
      ...(attachments ? { getAttachments: () => attachments } : {}),
      ...(mapHostPath ? { mapHostPath } : {}),
    });
    const tools = [toolSchema('read_file')];
    try {
      const step1 = await collect(adapter.stream(baseOptions({ sessionId: 'sess_file_ro', tools })));
      assert.equal(step1.at(-1).reason.kind, 'tool-calls');
      const step2 = await collect(adapter.stream(baseOptions({
        sessionId: 'sess_file_ro',
        tools,
        ...(signal ? { signal } : {}),
        messages: [
          ...baseOptions().messages,
          { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }] },
          { role: 'tool', toolCallId: 'c1', isError: false, content: blocks },
        ],
      })));
      assert.equal(step2.at(-1).reason.kind, 'stop');
      assert.equal(mock.toolReplies.length, 1);
      return mock.toolReplies[0].result.contentItems;
    } finally {
      await adapter.dispose();
    }
  };
  const mapped = [{ type: 'inputText', text: `[File "data.csv" (512 bytes)]; read-only at ${JSON.stringify(exec)}` }];
  const plain = [{ type: 'inputText', text: '[File "data.csv" (512 bytes)]' }];
  assert.deepEqual(await run({ fileHostPath: () => host }, path => (path === host ? exec : undefined)), mapped);
  assert.deepEqual(await run({}, path => (path === host ? exec : undefined)), plain);
  assert.deepEqual(await run({ fileHostPath: () => host }, undefined), plain);
  assert.deepEqual(await run({ fileHostPath: () => { throw new Error('gone'); } }, path => path), plain);
  assert.deepEqual(await run({ fileHostPath: () => '   ' }, path => path), plain);
  const failure = `read failed at ${host}`, lookups = [], big = new Uint8Array(6_100_000);
  const imageAttachments = {
    imageHostPath(ref) { lookups.push(ref?.attachmentId); if (ref?.attachmentId === 'throw') throw new Error(failure);
      return ref?.attachmentId === 'nomap' ? undefined : host; },
    async readImageRequest(ref) { const id = ref?.attachmentId; if (['fail', 'nomap', 'throw'].includes(id)) throw new Error(failure);
      return { mediaType: 'image/png', data: id === 'empty' ? new Uint8Array(0) : id === 'fill' || id === 'budget' ? big : new Uint8Array([1, 2, 3]) };
    },
  };
  const content = await run(imageAttachments, path => path === host ? exec : undefined,
    ['ok', 'fail', 'empty', 'nomap', 'throw', 'fill', 'budget'].map(id => imageBlock({ attachmentId: id, name: `${id}.png` })));
  const ref = name => `[Image ${JSON.stringify(name)}; read-only at ${JSON.stringify(exec)}]`;
  assert.deepEqual([content[0], ...content.slice(1, 5).map(part => part.text)], [{ type: 'inputImage', imageUrl: 'data:image/png;base64,AQID' },
    ref('fail.png'), ref('empty.png'), '[image unavailable]', '[image unavailable]']);
  assert.deepEqual([content[5].type, content[5].imageUrl.startsWith('data:image/png;base64,'), content[6]], ['inputImage', true, { type: 'inputText', text: ref('budget.png') }]);
  assert.deepEqual(lookups, ['fail', 'empty', 'nomap', 'throw', 'budget']);
  assert.ok(![host, 'read failed', 'base64'].some(value => JSON.stringify([...content.slice(1, 5), content[6]]).includes(value)));

  const ac = new AbortController(), abortLookups = [];
  await assert.rejects(run({ imageHostPath() { abortLookups.push('abort'); return host; },
    async readImageRequest() { ac.abort(); return { mediaType: 'image/png', data: new Uint8Array([1]) }; },
  }, path => path === host ? exec : undefined, [imageBlock({ attachmentId: 'abort', name: 'abort.png' })], ac.signal), { code: 'CODEX_TURN_INTERRUPTED' });
  assert.equal(abortLookups.includes('abort'), false);
});

test('fresh attachment preparation keeps private-field fileHostPath and imageHostPath bound to the service', async () => {
  const [hostFile, execFile, hostImage, execImage] = ['/host/private/data.csv', '/exec/private/data.csv', '/host/private/old.png', '/exec/private/old.png'];
  const fileRef = { attachmentId: 'file-1', name: 'data.csv', bytes: 512 }, imageAttachment = imageRef({ attachmentId: 'img-1', name: 'old.png' });
  let imageReads = 0;
  class PrivateAttachments {
    #paths = new Map([['file-1', hostFile], ['img-1', hostImage]]);
    #lookup(ref) { return this.#paths.get(ref?.attachmentId); }
    get fileHostPath() { return this.#lookup; }
    get imageHostPath() { return this.#lookup; }
    async readImageRequest() { imageReads++; throw new Error('unexpected image read'); }
  }
  const service = Object.freeze(new PrivateAttachments());
  const mock = answeringMockClient();
  const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client,
    mapHostPath: path => ({ [hostFile]: execFile, [hostImage]: execImage })[path], getAttachments: () => service });
  try {
    await collect(adapter.stream(baseOptions({ messages: [{ role: 'user', content: [
      { type: 'file', attachment: fileRef }, { type: 'image', offloaded: true, attachment: imageAttachment },
    ] }] })));
    const text = mock.requests.find(r => r.method === 'turn/start').params.input[0].text, lines = text.split('\n');
    assert.deepEqual([lines.length, lines[0].includes(JSON.stringify(execFile)), lines[1].includes(JSON.stringify(execImage))], [2, true, true]);
    assert.ok(!text.includes('/host/') && !Object.hasOwn(service, 'fileHostPath') && !Object.hasOwn(service, 'imageHostPath'));
    assert.equal(imageReads, 0);
  } finally { await adapter.dispose(); }
});

test('an unreadable image in the continuing round keeps its placeholder and never fails the resume', async () => {
  const mock = answeringMockClient();
  const open = async () => mock.client;
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    getAttachments: () => ({
      async readImageRequest() {
        throw new Error('archived attachment is gone');
      },
    }),
  });
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'older' }, { type: 'image', attachment: { attachmentId: 'old', name: 'old.png' } }] },
      { role: 'user', content: [{ type: 'text', text: 'current tool request' }, { type: 'image', attachment: { attachmentId: 'lost', name: 'current.png' } }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'captured' }, { type: 'image', attachment: { attachmentId: 'lost-tool', name: 'tool.png' } }] },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const current = injected.find(item => item.type === 'message' && item.content[0].text.startsWith('current tool request'));
  // No real image could be read, so the historical placeholder stays the only visible trace.
  assert.equal(current.content.length, 1);
  assert.ok(current.content[0].text.includes('[Image #1: current.png]'));
});

test('long tool text in an unfinished tool round stays intact beside its image', async () => {
  const huge = 'h'.repeat(1_000_000);
  const { reads, injected } = await runReminderCase([
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: `huge ${huge}` }, { type: 'image', attachment: { attachmentId: 'img', name: 'shot.png' } }] },
  ]);
  assert.deepEqual(reads, ['img']);
  const output = injected.find(item => item.type === 'function_call_output');
  assert.equal(Array.isArray(output.output), true);
  assert.ok(output.output[0].text.startsWith(`huge ${huge}`));
  assert.ok(output.output[0].text.endsWith('\n[Image #1: shot.png]'));
  assert.equal(output.output[0].text.includes('characters elided by the replay budget'), false);
  assert.equal(output.output[1].type, 'input_image');
});

test('a preserved relay turn over the 30 MiB body wall degrades to the bounded replay', async () => {
  const mock = answeringMockClient();
  const big = '中'.repeat(8_000_000);
  const routes = [];
  const bridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:8787',
    createRoute: async opts => {
      const route = { token: `route_${routes.length + 1}`, mcpUrl: `http://127.0.0.1:9/mcp/${routes.length + 1}`, relayBaseUrl: `http://127.0.0.1:9/bili-relay/${routes.length + 1}`, ...opts };
      routes.push(route);
      return route;
    },
    bindRoute: () => {},
    unbindStep: () => {},
    deleteRoute: () => {},
  };
  const open = async () => mock.client;
  open.cacheKey = () => 'k-relay-wall';
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  open.inspectCodexHome = async () => ({ upstream: { baseUrl: 'https://upstream.example/v1' }, mcpServers: [] });
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'high', idleTimeoutMs: 60000 });
  const reads = [];
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    bridge,
    getAttachments: () => ({
      async readImageRequest(ref) {
        reads.push(ref.attachmentId);
        // The largest payload the per-turn budget allows (2 MB per image with five images).
        return { mediaType: 'image/png', data: new Uint8Array(2_000_000) };
      },
    }),
  });
  const images = [1, 2, 3, 4, 5].map(n => ({ type: 'image', attachment: { attachmentId: `img${n}`, name: `img${n}.png` } }));
  const chunks = await collect(adapter.stream(baseOptions({
    messages: [
      { role: 'user', content: [{ type: 'text', text: big }] },
      { role: 'user', content: [{ type: 'text', text: 'latest request' }, ...images] },
    ],
  })));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(routes.length, 1, 'the physical relay lane is active, so the first plan preserved everything');
  assert.deepEqual(reads, ['img1', 'img2', 'img3', 'img4', 'img5']);
  const injected = mock.requests.find(r => r.method === 'thread/inject_items').params.items;
  const joined = JSON.stringify(injected);
  // The preserved history (~24 MB of CJK wire text) plus the latest turn's images (~14 MB of base64)
  // would exceed the 30 MiB relay body wall, so the whole plan must fall back to the bounded replay
  // instead of sending a body the relay will refuse.
  assert.ok(joined.includes('characters elided by the replay budget'));
  assert.ok(joined.length < 200_000, 'history must be locally bounded rather than preserved in full');
  assert.equal(joined.includes(big), false);
  const turn = mock.requests.find(r => r.method === 'turn/start').params;
  // turn/start speaks the app-server RPC input shape ({ type: 'image', url }); the Responses
  // replay item shape ({ type: 'input_image', image_url }) only appears in injected history.
  const turnImages = turn.input.filter(part => part.type === 'image');
  assert.equal(turnImages.length, 5, 'the degraded plan still sends all five current-turn images');
  assert.ok(turnImages.every(part => /^data:image\/png;base64,/.test(part.url)));
  assert.ok(turn.input[0].text.startsWith('latest request'));
  assert.ok(turn.input[0].text.includes('[Image #5: img5.png]'));
});

test('prepareCall pins preferences before model resolution while direct stream reads current preferences', async () => {
  const mocks = [];
  const prefs = {
    speedMode: 'standard',
    outputVerbosity: 'default',
    reasoningSummary: 'concise',
    imageDetail: 'auto',
    idleTimeoutMs: 60000,
  };
  const open = async () => {
    const index = mocks.length + 1;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return undefined;
        queueMicrotask(() => {
          mock.emit({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `m_${index}`, delta: `answer-${index}` },
          });
          mock.emit({
            method: 'turn/completed',
            params: {
              threadId: 'thr_1',
              turn: {
                id: 'turn_1',
                status: 'completed',
                items: [{ id: `m_${index}`, type: 'agentMessage', text: `answer-${index}`, phase: 'final_answer' }],
              },
            },
          });
        });
        return undefined;
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.preferences = () => prefs;

  const adapter = createAdapter(FakeLlmAdapter, { open });
  const prepared = await adapter.prepareCall(PROVIDER, 'gpt-5-codex');
  assert.equal(prepared.model.id, 'gpt-5-codex');
  assert.equal(prepared.model.inputModalities.includes('image'), true);

  // Every dynamic preference changes after preparation: the prepared dispatch must still use
  // the generation captured before model resolution, while a direct stream uses the new one.
  prefs.reasoningSummary = 'none';
  prefs.speedMode = 'fast';
  prefs.outputVerbosity = 'high';
  prefs.imageDetail = 'high';

  const preparedChunks = await collect(prepared.stream(baseOptions()));
  assert.equal(preparedChunks.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2, 'prepareCall resolves metadata before the pinned dispatch opens');
  const pinnedThread = mocks[1].requests.find(r => r.method === 'thread/start').params;
  const pinnedTurn = mocks[1].requests.find(r => r.method === 'turn/start').params;
  assert.equal(pinnedThread.serviceTier, undefined, 'pinned Standard must not become Fast');
  assert.equal(pinnedTurn.summary, 'concise', 'pinned reasoning summary must not be replaced');

  const freshChunks = await collect(adapter.stream(baseOptions()));
  assert.equal(freshChunks.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 3);
  const freshThread = mocks[2].requests.find(r => r.method === 'thread/start').params;
  const freshTurn = mocks[2].requests.find(r => r.method === 'turn/start').params;
  assert.equal(freshThread.serviceTier, 'priority', 'direct stream must observe the new Fast setting');
  assert.equal(freshTurn.summary, 'none', 'direct stream must observe the new reasoning summary');
  await adapter.dispose();
});

test('prepareCall honors an already-aborted signal before resolving the model', async () => {
  let openCalls = 0;
  const open = async () => {
    openCalls++;
    return mockClient().client;
  };
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const controller = new AbortController();
  controller.abort(new Error('cancelled before resolution'));
  await assert.rejects(
    adapter.prepareCall(PROVIDER, 'gpt-5-codex', controller.signal),
    err => err?.message === 'cancelled before resolution',
  );
  assert.equal(openCalls, 0, 'an aborted preparation must not start CLI I/O');
  await adapter.dispose();
});

test('prepareCall reuses unlisted custom-provider models but refreshes on provider switch or invalidateCatalog', async () => {
  let openCalls = 0;
  let modelProvider = 'sub2api';
  const open = async () => {
    openCalls++;
    return mockClient({
      account: null,
      requiresOpenaiAuth: false,
      config: { modelProvider, model: 'default' },
      onRequest(method) {
        if (method !== 'model/list') return;
        const data = [{ model: 'listed' }];
        if (openCalls > 1) data.push({ model: 'unlisted', inputModalities: ['text'] });
        return { data, nextCursor: null };
      },
    }).client;
  };
  open.inspectCodexHome = async () => ({ modelProvider });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  for (let i = 0; i < 5; i++) assert.equal((await adapter.prepareCall(PROVIDER, 'unlisted')).model.id, 'unlisted');
  assert.equal(openCalls, 1);
  assert.deepEqual((await adapter.listModels()).map(m => m.id), ['listed', 'default']);
  modelProvider = 'other-custom';
  assert.deepEqual((await adapter.prepareCall(PROVIDER, 'unlisted')).model.inputModalities, ['text']);
  assert.equal(openCalls, 2);
  adapter.invalidateCatalog();
  assert.ok((await adapter.listModels()).some(m => m.id === 'unlisted'));
  assert.equal(openCalls, 3);
  await adapter.dispose();
});

test('idle deadline, cancel, and unload bound a hung unlisted-model inspection without refresh', { timeout: 2000 }, async () => {
  let openCalls = 0, inspect = async () => ({ modelProvider: 'sub2api' });
  const open = async () => {
    openCalls++;
    return mockClient({ config: { modelProvider: 'sub2api', model: 'default' } }).client;
  };
  open.inspectCodexHome = () => inspect();
  open.preferences = () => ({ idleTimeoutMs: 100 });
  const life = new AbortController();
  const adapter = createAdapter(FakeLlmAdapter, { open, lifetimeSignal: life.signal });
  try {
    await adapter.prepareCall(PROVIDER, 'unlisted');
    const gate = Promise.withResolvers();
    inspect = () => gate.promise;
    await assert.rejects(adapter.prepareCall(PROVIDER, 'unlisted'), { code: 'CODEX_IDLE_TIMEOUT' });
    gate.resolve({ modelProvider: 'sub2api' });
    inspect = async () => ({ modelProvider: 'sub2api' });
    assert.equal((await adapter.prepareCall(PROVIDER, 'unlisted')).model.id, 'unlisted');
    const started = Promise.withResolvers(), cancelGate = Promise.withResolvers();
    inspect = () => { started.resolve(); return cancelGate.promise; };
    const ac = new AbortController(), cancelled = new Error('caller cancelled');
    const pending = adapter.prepareCall(PROVIDER, 'unlisted', ac.signal);
    await started.promise;
    ac.abort(cancelled);
    await assert.rejects(pending, err => err === cancelled);
    cancelGate.reject(new Error('late inspect failure'));
    const unloadStarted = Promise.withResolvers(), unloadGate = Promise.withResolvers();
    inspect = () => { unloadStarted.resolve(); return unloadGate.promise; };
    const stopped = new Error('plugin stopped');
    const unloading = adapter.prepareCall(PROVIDER, 'unlisted');
    await unloadStarted.promise;
    life.abort(stopped);
    await assert.rejects(unloading, err => err === stopped);
    unloadGate.resolve({ modelProvider: 'sub2api' });
    let lateInspects = 0;
    inspect = () => { lateInspects++; return Promise.resolve({ modelProvider: 'sub2api' }); };
    await assert.rejects(adapter.prepareCall(PROVIDER, 'unlisted'), err => err === stopped);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([openCalls, lateInspects], [1, 0], 'timeout, recovery, cancel, and unload must not refresh or start a scheduled inspection');
  } finally { await adapter.dispose(); }
});

test('imageRequestPricing prices cached Codex models synchronously without starting the CLI', async () => {
  const models = [
    { model: 'vision-model', inputModalities: ['text', 'image'] },
    { model: 'text-model', inputModalities: ['text'] },
  ];
  let openCalls = 0;
  const open = async () => {
    openCalls++;
    return mockClient({ pages: [{ data: models, nextCursor: null }] }).client;
  };
  let prefs = {
    speedMode: 'standard',
    outputVerbosity: 'default',
    reasoningSummary: 'auto',
    imageDetail: 'low',
    idleTimeoutMs: 60000,
  };
  open.preferences = () => prefs;
  open.cacheKey = () => 'pricing-key';
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    getAttachments: () => ({ imageHostPath: ref => `/tmp/${ref.attachmentId}.png` }),
  });

  await adapter.listModels();
  assert.equal(openCalls, 1);
  openCalls = 0;


  assert.equal(adapter.imageRequestPricing('other-provider', 'vision-model'), undefined);
  assert.equal(adapter.imageRequestPricing(PROVIDER, ''), undefined);

  const textOnly = adapter.imageRequestPricing(PROVIDER, 'text-model');
  const [textOnlyPrice] = textOnly.priceImages([imageBlock(imageRef())]);
  assert.equal(textOnlyPrice.visualTokens, 0);
  assert.match(textOnlyPrice.text, /accepts text only/);

  const low = adapter.imageRequestPricing(PROVIDER, 'vision-model');
  const [lowPrice] = low.priceImages([imageBlock(imageRef())]);
  assert.equal(lowPrice.visualTokens, 85, 'low detail uses the fixed 85-token charge');
  assert.match(lowPrice.text, /request preview 1024x1024px/);

  prefs = { ...prefs, imageDetail: 'high' };
  const high = adapter.imageRequestPricing(PROVIDER, 'vision-model');
  assert.equal(high.priceImages([imageBlock(imageRef())])[0].visualTokens, 765, '1024x1024 becomes 768x768 = 4 tiles');
  assert.equal(high.priceImages([imageBlock(imageRef({ width: 512, height: 512 }))])[0].visualTokens, 255, '512x512 is one tile');
  assert.equal(high.priceImages([imageBlock(imageRef({ width: 2048, height: 1024 }))])[0].visualTokens, 1105, 'wide images scale the short side to 768 and keep 6 tiles');
  assert.equal(high.priceImages([imageBlock(imageRef({ width: undefined, height: 0 }))])[0].visualTokens, 255, 'invalid dimensions fall back to 512x512');
  assert.equal(high.priceImages([]).length, 0);

  const [offloadedPrice] = high.priceImages([imageBlock(imageRef(), { offloaded: true })]);
  assert.equal(offloadedPrice.visualTokens, 0);
  assert.match(offloadedPrice.text, /No local normalized image path is available/);
  assert.equal(offloadedPrice.text.includes('/tmp/'), false, 'pricing without a mapper must not keep the host path');

  // A different CLI/home key, an unreadable key, and a stale lastGood must not reuse text-only metadata.
  const price = model => adapter.imageRequestPricing(PROVIDER, model).priceImages([imageBlock(imageRef())])[0];
  open.cacheKey = () => 'other-key';
  assert.ok(price('text-model').visualTokens > 0);
  open.cacheKey = () => { throw new Error('key read failed'); };
  assert.ok(price('text-model').visualTokens > 0);
  adapter.invalidateCatalog();
  open.cacheKey = () => 'pricing-key';
  assert.equal(price('text-model').visualTokens, 0);
  open.cacheKey = () => 'other-key';
  assert.ok(price('text-model').visualTokens > 0);

  // Pricing was resolved after the catalog read and never called open() again.
  assert.equal(openCalls, 0);
  await adapter.dispose();
});

test('auxiliary purpose calls skip the parked main thread and do not bind its Bili conversation', async () => {
  const mocks = [];
  const routes = [];
  const bound = [];
  const fakeBridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => 'http://127.0.0.1:18787',
    async createRoute(opts) {
      const token = `rt_aux_${routes.length + 1}`;
      routes.push({ token, opts });
      return {
        token,
        mcpUrl: `http://127.0.0.1:50000/mcp/${token}`,
        relayBaseUrl: `http://127.0.0.1:50000/bili-relay/${token}`,
      };
    },
    bindRoute(token, patch) { bound.push({ token, patch }); },
    unbindStep() {},
    deleteRoute() {},
  };
  const open = async () => {
    const index = mocks.length + 1;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return undefined;
        queueMicrotask(() => {
          mock.emit({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thr_1', turnId: 'turn_1', itemId: `m_${index}`, delta: `answer-${index}` },
          });
          mock.emit({
            method: 'turn/completed',
            params: {
              threadId: 'thr_1',
              turn: {
                id: 'turn_1',
                status: 'completed',
                items: [{ id: `m_${index}`, type: 'agentMessage', text: `answer-${index}`, phase: 'final_answer' }],
              },
            },
          });
        });
        return undefined;
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: true, billionContextOrigin: '' });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'openai', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });

  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });

  const first = await collect(adapter.stream(baseOptions({ sessionId: 'sess_aux' })));
  assert.equal(first.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1);
  assert.equal(mocks[0].closeCalls, 0, 'main turn parks its thread');
  const mainToken = routes[0].token;
  assert.ok(bound.some(entry => entry.token === mainToken && entry.patch.sessionId === 'sess_aux'));

  // Same session id but an auxiliary purpose: it must not take, close, or replace the parked
  // main thread, and its bridge route must not carry the main conversation id.
  const auxiliary = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_aux',
    purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'title this conversation' }] }],
  })));
  assert.equal(auxiliary.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2, 'auxiliary call opens its own ephemeral client');
  assert.equal(mocks[0].closeCalls, 0, 'parked main client must stay open');
  assert.equal(mocks[1].closeCalls, 1, 'auxiliary client is closed, never parked');
  const auxToken = routes[1].token;
  assert.ok(bound.some(entry => entry.token === auxToken && entry.patch.sessionId === null));
  assert.ok(!bound.some(entry => entry.token === auxToken && entry.patch.sessionId === 'sess_aux'));

  // The next main turn still reuses the original parked thread without opening a new CLI.
  const messages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'answer-1' }] },
    { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
  ];
  const third = await collect(adapter.stream(baseOptions({ sessionId: 'sess_aux', messages })));
  assert.equal(third.find(chunk => chunk.type === 'text-delta').text, 'answer-1');
  assert.equal(mocks.length, 2, 'main turn must not open another client');
  assert.equal(mocks[0].requests.filter(r => r.method === 'thread/start').length, 1);
  assert.equal(mocks[0].requests.filter(r => r.method === 'turn/start').length, 2);
  assert.equal(mocks[0].closeCalls, 0);

  await adapter.dispose();
  assert.equal(mocks[0].closeCalls, 1);
});

test('auto transport keeps a custom provider with native priority on its own transport in Fast mode', async () => {
  const createRouteCalls = [];
  const openOptsSeen = [];
  const mocks = [];
  const fakeBridge = {
    hasTools: () => false,
    resolveBiliOrigin: () => undefined,
    async createRoute(opts) {
      createRouteCalls.push(opts);
      return { token: `rt_${createRouteCalls.length}`, mcpUrl: 'http://127.0.0.1:50000/mcp/rt', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/rt' };
    },
    bindRoute() {},
    unbindStep() {},
    deleteRoute() {},
  };
  let serviceTier = 'priority';
  let transport = 'auto';
  const open = async (_signal, opts) => {
    openOptsSeen.push(opts ?? {});
    const mock = mockClient({
      account: null,
      config: { modelProvider: 'sub2api', model: 'gpt-5.4', modelContextWindow: 272000 },
      onRequest(method) {
        if (method === 'model/list') return { data: [{ model: 'gpt-5.4', displayName: 'GPT-5.4', inputModalities: ['text'] }], nextCursor: null };
        if (method !== 'turn/start') return undefined;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'native transport' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
  open.preferences = () => ({ speedMode: 'fast', transport, outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
    ...(serviceTier ? { serviceTier } : {}),
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });

  const autoPriority = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(autoPriority.find(chunk => chunk.type === 'text-delta').text, 'native transport');
  assert.equal(createRouteCalls.length, 0, 'auto transport with native priority must not create a relay route');
  assert.equal(openOptsSeen[0].transport, 'auto');
  assert.equal(openOptsSeen[0].biliRelayUrl, undefined);
  assert.equal(openOptsSeen[0].upstream, undefined);
  assert.equal(mocks[0].requests.find(r => r.method === 'thread/start').params.serviceTier, 'priority');

  // Explicit SSE and an auto provider without a native tier keep the existing relay behavior.
  transport = 'sse';
  const ssePriority = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(ssePriority.at(-1).reason.kind, 'stop');
  assert.equal(createRouteCalls.length, 1);
  assert.equal(typeof openOptsSeen[1].biliRelayUrl, 'string');

  transport = 'auto';
  serviceTier = '';
  adapter.invalidateCatalog();
  const autoUnconfigured = await collect(adapter.stream(baseOptions({ model: 'gpt-5.4' })));
  assert.equal(autoUnconfigured.at(-1).reason.kind, 'stop');
  assert.equal(createRouteCalls.length, 2);
  assert.equal(typeof openOptsSeen[2].biliRelayUrl, 'string');
  await adapter.dispose();
});

test('stream starts account and model catalog probes concurrently and keeps AUTH authoritative', async () => {
  const started = [];
  let releaseAccount, releaseModels;
  const accountGate = new Promise(resolve => { releaseAccount = resolve; });
  const modelGate = new Promise(resolve => { releaseModels = resolve; });
  const open = async () => mockClient({
    account: null,
    requiresOpenaiAuth: true,
    onRequest(method) {
      if (method === 'account/read') {
        started.push('account');
        return accountGate.then(() => ({ account: null, requiresOpenaiAuth: true }));
      }
      if (method === 'model/list') {
        started.push('models');
        return modelGate.then(() => { throw new Error('catalog probe failed'); });
      }
      return undefined;
    },
  }).client;
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const pending = collect(adapter.stream(baseOptions()));
  pending.catch(() => {});
  try {
    for (let i = 0; i < 100 && started.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...started].sort(), ['account', 'models'], 'both RPCs start before either settles');
    releaseModels();
    await new Promise(resolve => setImmediate(resolve));
    releaseAccount();
    await assert.rejects(pending, err => err?.code === 'AUTH');
  } finally {
    releaseAccount?.();
    releaseModels?.();
    await adapter.dispose();
  }
});

test('a failed parallel prepareFreshTail closes an already-started or late warm client', async () => {
  const failingMessages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { role: 'user', content: [{ type: 'image', attachment: { name: 'gone.png', bytes: 12 } }] },
  ];
  const makeBridge = (token, deleted) => ({
    hasTools: () => false,
    resolveBiliOrigin: () => undefined,
    async createRoute() {
      return { token, mcpUrl: 'http://127.0.0.1:50000/mcp/rt', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/rt' };
    },
    bindRoute() {},
    unbindStep() {},
    deleteRoute(t) { deleted.push(t); },
  });
  const preferences = () => ({ speedMode: 'fast', transport: 'sse', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  const inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });

  // Case 1: the client resolves after prepareFreshTail has already failed.
  let rejectImage1;
  const imageGate1 = new Promise((_, reject) => { rejectImage1 = () => reject(new Error('missing attachment')); });
  let resolveOpen;
  const openGate = new Promise(resolve => { resolveOpen = resolve; });
  let openCalledResolve;
  const openCalled = new Promise(resolve => { openCalledResolve = resolve; });
  const mocks1 = [];
  const deleted1 = [];
  const open1 = async () => {
    openCalledResolve();
    await openGate;
    const mock = mockClient({ account: null, config: { modelProvider: 'sub2api', model: 'gpt-5.4' } });
    mocks1.push(mock);
    return mock.client;
  };
  open1.cacheKey = () => 'k1';
  open1.preferences = preferences;
  open1.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
  open1.inspectCodexHome = inspectCodexHome;
  const adapter1 = createAdapter(FakeLlmAdapter, {
    open: open1,
    bridge: makeBridge('rt_late', deleted1),
    getAttachments: () => ({ readImageRequest: () => imageGate1 }),
  });
  try {
    const pending1 = collect(adapter1.stream(baseOptions({ model: 'gpt-5.4', messages: failingMessages })));
    pending1.catch(() => {});
    await openCalled;
    rejectImage1();
    await assert.rejects(pending1, err => err?.code === 'CODEX_REQUEST_REJECTED');
    resolveOpen();
    for (let i = 0; i < 100 && !(mocks1[0]?.closeCalls === 1 && deleted1.length === 1); i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(mocks1.length, 1);
    assert.equal(mocks1[0].closeCalls, 1, 'a late client must be closed');
    assert.deepEqual(deleted1, ['rt_late'], 'its bridge route must be removed');
  } finally {
    rejectImage1();
    resolveOpen();
    await adapter1.dispose();
  }

  // Case 2: the client is already open when prepareFreshTail fails.
  let rejectImage;
  const imageGate = new Promise((_, reject) => { rejectImage = () => reject(new Error('missing attachment')); });
  const mocks2 = [];
  const deleted2 = [];
  const open2 = async () => {
    const mock = mockClient({ account: null, config: { modelProvider: 'sub2api', model: 'gpt-5.4' } });
    mocks2.push(mock);
    return mock.client;
  };
  open2.cacheKey = () => 'k1';
  open2.preferences = preferences;
  open2.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
  open2.inspectCodexHome = inspectCodexHome;
  const adapter2 = createAdapter(FakeLlmAdapter, {
    open: open2,
    bridge: makeBridge('rt_open', deleted2),
    getAttachments: () => ({ readImageRequest: () => imageGate }),
  });
  try {
    const pending2 = collect(adapter2.stream(baseOptions({ model: 'gpt-5.4', messages: failingMessages })));
    pending2.catch(() => {});
    for (let i = 0; i < 100 && mocks2.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(mocks2.length, 1, 'the CLI opens while the tail is still being prepared');
    assert.equal(mocks2[0].closeCalls, 0);
    rejectImage();
    await assert.rejects(pending2, err => err?.code === 'CODEX_REQUEST_REJECTED');
    assert.equal(mocks2[0].closeCalls, 1, 'the already-open client must be closed');
    assert.deepEqual(deleted2, ['rt_open'], 'its bridge route must be removed');
  } finally {
    rejectImage();
    await adapter2.dispose();
  }
});

test('a failed parallel prepare aborts the in-flight client open signal', async () => {
  const failingMessages = [
    ...baseOptions().messages,
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { role: 'user', content: [{ type: 'image', attachment: { name: 'gone.png', bytes: 12 } }] },
  ];
  let rejectImage;
  const imageGate = new Promise((_, reject) => { rejectImage = () => reject(new Error('missing attachment')); });
  let openSignal;
  let openCalledResolve;
  const openCalled = new Promise(resolve => { openCalledResolve = resolve; });
  const open = signal => {
    openSignal = signal;
    openCalledResolve();
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  open.cacheKey = () => 'k1';
  open.preferences = () => ({ speedMode: 'fast', transport: 'sse', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.bridgePreferences = () => ({ mcpBridge: false, billionContext: false, billionContextOrigin: '' });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, {
    open,
    bridge: {
      hasTools: () => false,
      resolveBiliOrigin: () => undefined,
      async createRoute() { return { token: 'rt_abort', mcpUrl: 'http://127.0.0.1:50000/mcp/rt', relayBaseUrl: 'http://127.0.0.1:50000/bili-relay/rt' }; },
      bindRoute() {},
      unbindStep() {},
      deleteRoute() {},
    },
    getAttachments: () => ({ readImageRequest: () => imageGate }),
  });
  try {
    const pending = collect(adapter.stream(baseOptions({ model: 'gpt-5.4', messages: failingMessages })));
    pending.catch(() => {});
    await openCalled;
    assert.equal(openSignal.aborted, false);
    rejectImage();
    await assert.rejects(pending, err => err?.code === 'CODEX_REQUEST_REJECTED');
    assert.equal(openSignal.aborted, true, 'the in-flight open must be aborted once parallel preparation fails');
  } finally {
    rejectImage();
    await adapter.dispose();
  }
});

test('parked frozen shells recheck mutable attachments and tool arguments', async () => {
  const mocks = [];
  const adapter = createAdapter(FakeLlmAdapter, { async open() {
    const mock = answeringMockClient({ uniqueTurnIds: true });
    mocks.push(mock);
    return mock.client;
  } });
  const frozen = (role, block, extra) => Object.freeze({ role, ...extra,
    content: Object.freeze([Object.freeze(block)]) });
  const user = text => frozen('user', { type: 'text', text });
  const attachment = { attachmentId: 'id-1', name: 'before.txt', bytes: 10 };
  const args = { path: 'old.json' };
  const call = frozen('assistant', { type: 'tool-call', id: 'tc1', name: 'lookup',
    get arguments() { return JSON.stringify(args); } });
  const result = frozen('tool', { type: 'text', text: 'found' }, { toolCallId: 'tc1', isError: false });
  try {
    for (const [sessionId, prefix, change, expected] of [
      ['static', [user('unchanged')], () => {}, null],
      ['attachment id', [frozen('user', { type: 'file', attachment })], () => { attachment.attachmentId = 'id-2'; }, 'before.txt'],
      ['attachment name', [frozen('user', { type: 'file', attachment })], () => { attachment.name = 'after.txt'; }, 'after.txt'],
      ['arguments', [call, result], () => { args.path = 'updated.json'; }, 'updated.json'],
    ]) {
      const run = async messages => {
        const chunks = await collect(adapter.stream(baseOptions({ sessionId, messages })));
        assert.equal(chunks.at(-1).reason.kind, 'stop', sessionId);
      };
      const first = [...prefix, user('first')];
      await run(first);
      const parked = mocks.at(-1), before = mocks.length;
      change();
      await run([...first, user('next')]);
      assert.equal(mocks.length - before, expected === null ? 0 : 1, sessionId);
      assert.equal(parked.closeCalls, expected === null ? 0 : 1, sessionId);
      if (expected !== null) {
        const replay = mocks.at(-1).requests.find(r => r.method === 'thread/inject_items');
        assert.ok(JSON.stringify(replay?.params ?? {}).includes(expected), sessionId);
      }
    }
  } finally { await adapter.dispose(); }
});

test('parking does not cache a value read before its getter freezes the block', async () => {
  const mocks = [];
  let armed = false, changed = 0;
  const block = { type: 'text', get text() {
    if (armed) {
      changed++;
      Object.defineProperty(this, 'text', { value: 'corrected', enumerable: true, configurable: true });
      Object.freeze(this);
    }
    return 'original';
  } };
  const historical = Object.freeze({ role: 'user', content: Object.freeze([block]) });
  const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
  const adapter = createAdapter(FakeLlmAdapter, { async open() {
    const mock = answeringMockClient({ uniqueTurnIds: true });
    const request = mock.client.request.bind(mock.client);
    mock.client.request = (method, ...args) => {
      if (mocks.length === 1 && method === 'turn/start') armed = true;
      return request(method, ...args);
    };
    mocks.push(mock);
    return mock.client;
  } });
  const messages = [historical, user('first')];
  const run = async messages => assert.equal((await collect(adapter.stream(baseOptions({ sessionId: 'freeze_during_digest', messages })))).at(-1).reason.kind, 'stop');
  try {
    await run(messages);
    assert.equal(changed, 1);
    assert.equal(block.text, 'corrected');
    assert.ok(JSON.stringify(mocks[0].requests.find(r => r.method === 'thread/inject_items')?.params ?? {}).includes('original'));
    await run([...messages, user('next')]);
    assert.equal(mocks.length, 2);
    assert.equal(mocks[0].closeCalls, 1);
    assert.ok(JSON.stringify(mocks[1].requests.find(r => r.method === 'thread/inject_items')?.params ?? {}).includes('corrected'));
  } finally { await adapter.dispose(); }
});

const historyTurn = (oldText, now) => [
  { role: 'user', content: [{ type: 'text', text: oldText }] },
  { role: 'assistant', content: [{ type: 'text', text: 'ack' }] },
  { role: 'user', content: [{ type: 'text', text: now }] },
];
const lastTurnText = mock => mock.requests.filter(request => request.method === 'turn/start').at(-1).params.input[0].text;

test('inject latch follows the prepared snapshot, catalog epoch, and one cache key', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), mocks = [];
  const open = async () => {
    const mock = answeringMockClient({ unsupportedInject: true });
    mocks.push(mock);
    if (mocks.length === 1) { entered.resolve(); await release.promise; }
    return mock.client;
  };
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const blocked = collect(adapter.stream(baseOptions({ system: 'SYS_B', messages: historyTurn('USER_B_OLD', 'USER_B_NOW') })));
  await entered.promise;
  const sibling = await collect(adapter.stream(baseOptions({ system: 'SYS_A', messages: historyTurn('USER_A_OLD', 'USER_A_NOW') })));
  release.resolve();
  assert.equal((await blocked).at(-1).reason.kind, 'stop');
  assert.equal(sibling.at(-1).reason.kind, 'stop');
  const [waiting, other] = mocks;
  assert.equal(waiting.requests.filter(request => request.method === 'turn/start').length, 1);
  assert.match(lastTurnText(waiting), /USER_B_OLD[\s\S]*USER_B_NOW/);
  assert.match(waiting.requests.filter(request => request.method === 'thread/start').at(-1).params.developerInstructions, /SYS_B/);
  assert.match(lastTurnText(other), /USER_A_OLD[\s\S]*USER_A_NOW/);
  assert.match(other.requests.filter(request => request.method === 'thread/start').at(-1).params.developerInstructions, /SYS_A/);
  await adapter.dispose();

  const seen = Promise.withResolvers(), held = Promise.withResolvers();
  let injects = 0;
  const resetMocks = [];
  const openReset = async () => {
    const mock = answeringMockClient();
    const request = mock.client.request.bind(mock.client);
    mock.client.request = async (method, params) => {
      if (method === 'thread/inject_items' && ++injects === 1) {
        seen.resolve();
        await held.promise;
        throw Object.assign(new Error('unsupported'), { rpcCode: -32601 });
      }
      return request(method, params);
    };
    resetMocks.push(mock);
    return mock.client;
  };
  const resetAdapter = createAdapter(FakeLlmAdapter, { open: openReset });
  const first = collect(resetAdapter.stream(baseOptions({ messages: historyTurn('HIST_OLD', 'NOW_OLD') })));
  await seen.promise;
  resetAdapter.invalidateCatalog();
  held.resolve();
  assert.equal((await first).at(-1).reason.kind, 'stop');
  assert.equal((await collect(resetAdapter.stream(baseOptions({ messages: historyTurn('HIST_NEW', 'NOW_NEW') })))).at(-1).reason.kind, 'stop');
  const again = resetMocks.at(-1);
  assert.match(JSON.stringify(again.requests.find(request => request.method === 'thread/inject_items').params), /HIST_NEW/);
  assert.equal(lastTurnText(again), 'NOW_NEW');
  await resetAdapter.dispose();

  let key = 'exe-a';
  const keyed = answeringMockClient();
  const request = keyed.client.request.bind(keyed.client);
  keyed.client.request = async (method, params) => {
    const result = await request(method, params);
    if (method === 'thread/inject_items' && (key === 'exe-a' || key === '')) throw Object.assign(new Error('unsupported'), { rpcCode: -32601 });
    return result;
  };
  const openKey = async () => keyed.client;
  openKey.cacheKey = () => key;
  const keyedAdapter = createAdapter(FakeLlmAdapter, { open: openKey });
  const run = (oldText, now) => collect(keyedAdapter.stream(baseOptions({ messages: historyTurn(oldText, now) })));
  const injectCount = () => keyed.requests.filter(request => request.method === 'thread/inject_items').length;
  await run('OLD_A', 'NOW_A');
  await run('OLD_A2', 'NOW_A2');
  assert.equal(injectCount(), 1);
  assert.match(lastTurnText(keyed), /OLD_A2[\s\S]*NOW_A2/);
  key = 'exe-b';
  await run('OLD_B', 'NOW_B');
  assert.equal(injectCount(), 2);
  assert.equal(lastTurnText(keyed), 'NOW_B');
  key = 'exe-a';
  await run('OLD_A3', 'NOW_A3');
  assert.equal(injectCount(), 2);
  key = '';
  await run('OLD_EMPTY', 'NOW_EMPTY');
  await run('OLD_EMPTY2', 'NOW_EMPTY2');
  assert.equal(injectCount(), 3);
  assert.match(lastTurnText(keyed), /NOW_EMPTY2/);
  await keyedAdapter.dispose();
});

test('method-level inject errors alone latch the same cache key', async () => {
  const cases = [
    { message: 'Codex RPC failed (-32602): image encoding method is not supported', rpcCode: -32602, fallback: false },
    { message: 'Codex RPC failed (-32602): unsupported method', rpcCode: -32602, fallback: false },
    { message: 'image decoding method is not supported', fallback: false },
    { message: 'unsupported method of image encoding', fallback: false },
    { message: 'Invalid request: unknown variant `other`, expected one thread/inject_items', rpcCode: -32600, fallback: false },
    { message: "method 'thread/inject_items' is not supported", fallback: true },
    { message: '\"thread/inject_items\" not supported', fallback: true },
    { message: '`thread/inject_items` unsupported', fallback: true },
    { message: 'unknown method: thread/inject_items', fallback: true },
    { message: 'method not found: thread/inject_items', fallback: true },
    { message: 'unsupported method', fallback: true },
    { message: 'invalid method', fallback: true },
    {
      message: 'Invalid request: unknown variant `thread/inject_items`, expected one ...',
      rpcCode: -32600, unsupportedInjectItems: true, fallback: true,
    },
  ];
  for (const [index, { message, rpcCode, unsupportedInjectItems, fallback }] of cases.entries()) {
    const mock = answeringMockClient();
    let injects = 0;
    const request = mock.client.request.bind(mock.client);
    mock.client.request = async (method, params) => {
      const result = await request(method, params);
      if (method === 'thread/inject_items' && ++injects === 1) {
        const error = new Error(message);
        if (rpcCode !== undefined) error.rpcCode = rpcCode;
        if (unsupportedInjectItems) error.unsupportedInjectItems = true;
        throw error;
      }
      return result;
    };
    const open = async () => mock.client;
    open.cacheKey = () => `method-error-${index}`;
    const adapter = createAdapter(FakeLlmAdapter, { open });
    const history = historyTurn(`OLD_${index}`, `NOW_${index}`);
    if (fallback) {
      await collect(adapter.stream(baseOptions({ messages: history })));
    } else {
      await assert.rejects(collect(adapter.stream(baseOptions({ messages: history }))), err => err?.message === message);
    }
    await collect(adapter.stream(baseOptions({ messages: historyTurn(`OLD_${index}_2`, `NOW_${index}_2`) })));
    assert.equal(injects, fallback ? 1 : 2, message);
    assert.equal(mock.requests.filter(request => request.method === 'thread/start').length, fallback ? 3 : 2, message);
    assert.equal(mock.requests.filter(request => request.method === 'turn/start').length, fallback ? 2 : 1, message);
    await adapter.dispose();
  }
});

test('compaction purpose drops host tools from the MCP bridge and thread start', async () => {
  const mocks = [];
  const routes = [];
  const bound = [];
  const openOpts = [];
  const fakeBridge = {
    hasTools: () => true,
    resolveBiliOrigin: () => 'http://127.0.0.1:18787',
    async createRoute(opts) {
      const token = `rt_compact_${routes.length + 1}`;
      routes.push({ token, opts });
      return {
        token,
        mcpUrl: `http://127.0.0.1:50000/mcp/${token}`,
        relayBaseUrl: `http://127.0.0.1:50000/bili-relay/${token}`,
      };
    },
    bindRoute(token, patch) { bound.push({ token, patch }); },
    unbindStep() {},
    deleteRoute() {},
  };
  const open = async (_signal, opts) => {
    openOpts.push(opts);
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'compacted' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.bridgePreferences = () => ({ mcpBridge: true, billionContext: true, billionContextOrigin: '' });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'openai', baseUrl: 'https://up.example/v1' },
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, { open, bridge: fakeBridge });
  const chunks = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_compaction',
    purpose: 'compaction',
    reasoningEffort: 'low',
    tools: [toolSchema('read_file')],
  })));
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'compacted');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(openOpts.length, 1);
  assert.equal(openOpts[0].mcpBridgeUrl, undefined, 'compaction must not attach an MCP tool bridge');
  assert.ok(openOpts[0].biliRelayUrl, 'billion-context relay remains enabled');
  assert.equal(routes.length, 1, 'only the billion-context relay route is created');
  assert.ok(bound.length > 0);
  assert.ok(bound.every(entry => entry.patch.schemas === undefined), 'the relay route must not bind host tool schemas');
  assert.ok(bound.every(entry => entry.patch.purpose === 'compaction'), 'every bindRoute patch must carry the compaction purpose');
  const threadStart = mocks[0].requests.find(request => request.method === 'thread/start');
  assert.equal(threadStart.params.dynamicTools, undefined);
  assert.equal(mocks[0].requests.find(request => request.method === 'turn/start').params.effort, 'low');
  assert.equal(mocks[0].closeCalls, 1, 'auxiliary compaction client is closed, never parked');
  await adapter.dispose();
});

test('compaction purpose keeps early history that the local budget trims on a normal turn', async () => {
  const earlyText = `EARLY-COMPACTION-START ${'历史内容'.repeat(600)} EARLY-COMPACTION-END`;
  const pages = () => [{
    data: [{
      model: 'gpt-5-codex',
      displayName: 'GPT-5 Codex',
      inputModalities: ['text'],
      contextWindow: 20000,
      supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }],
      defaultReasoningEffort: 'high',
    }],
    nextCursor: null,
  }];
  const injectedFor = async purpose => {
    const mock = mockClient({
      pages: pages(),
      onRequest(method) {
        if (method !== 'turn/start') return undefined;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
    });
    const open = async () => mock.client;
    open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
    const adapter = createAdapter(FakeLlmAdapter, { open });
    try {
      const chunks = await collect(adapter.stream(baseOptions({
        sessionId: `sess_budget_${purpose ?? 'normal'}`,
        ...(purpose ? { purpose } : {}),
        messages: [
          { role: 'user', content: [{ type: 'text', text: earlyText }] },
          { role: 'assistant', content: [{ type: 'text', text: 'noted' }] },
          { role: 'user', content: [{ type: 'text', text: 'recent question' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'recent answer' }] },
          { role: 'user', content: [{ type: 'text', text: 'current request' }] },
        ],
      })));
      assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'ok');
      const items = mock.requests.filter(request => request.method === 'thread/inject_items').flatMap(request => request.params.items);
      return items.map(item => (item.content ?? []).map(part => part.text ?? '').join('')).join('\n');
    } finally {
      await adapter.dispose();
    }
  };

  const compacted = await injectedFor('compaction');
  assert.ok(compacted.includes(earlyText), 'compaction must inject the full early history');
  assert.equal(compacted.includes('[Replay digest]'), false, 'compaction must not locally condense history');

  const normal = await injectedFor(undefined);
  assert.equal(normal.includes(earlyText), false, 'a normal turn must trim or elide the early history locally');
});

test('parked thread reuse rejects a changed inspected upstream config', async () => {
  const mocks = [];
  let baseUrl = 'https://up-a.example/v1';
  let turnSeq = 0;
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        const myTurn = ++turnSeq;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: `answer ${myTurn}` } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl },
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, { open });

  const first = await collect(adapter.stream(baseOptions({ sessionId: 'sess_config' })));
  assert.equal(first.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1);
  assert.equal(mocks[0].closeCalls, 0, 'the first turn parks its client');

  baseUrl = 'https://up-b.example/v1';
  const second = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_config',
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ],
  })));
  assert.equal(second.find(chunk => chunk.type === 'text-delta').text, 'answer 2');
  assert.equal(second.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2, 'a changed upstream config opens a new client');
  assert.equal(mocks[0].closeCalls, 1, 'the parked client from the old config must be closed');
  await adapter.dispose();
});

test('parked thread reuse rejects a changed inspected upstream config service_tier', async () => {
  const mocks = [];
  let serviceTier = '';
  let turnSeq = 0;
  const open = async () => {
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        const myTurn = ++turnSeq;
        queueMicrotask(() => {
          mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: `turn_${myTurn}`, itemId: `m_${myTurn}`, delta: `answer ${myTurn}` } });
          mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: `turn_${myTurn}`, status: 'completed', items: [] } } });
        });
        return { turn: { id: `turn_${myTurn}`, status: 'inProgress', items: [] } };
      },
    });
    mocks.push(mock);
    return mock.client;
  };
  open.preferences = () => ({ speedMode: 'standard', outputVerbosity: 'default', reasoningSummary: 'auto', imageDetail: 'auto', idleTimeoutMs: 60000 });
  open.inspectCodexHome = async () => ({
    upstream: { kind: 'provider', provider: 'sub2api', baseUrl: 'https://up-a.example/v1' },
    serviceTier,
    mcpServers: [],
  });
  const adapter = createAdapter(FakeLlmAdapter, { open });

  const first = await collect(adapter.stream(baseOptions({ sessionId: 'sess_config_tier' })));
  assert.equal(first.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 1);
  assert.equal(mocks[0].closeCalls, 0, 'the first turn parks its client');

  serviceTier = 'priority';
  const second = await collect(adapter.stream(baseOptions({
    sessionId: 'sess_config_tier',
    messages: [
      ...baseOptions().messages,
      { role: 'assistant', content: [{ type: 'text', text: 'answer 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ],
  })));
  assert.equal(second.find(chunk => chunk.type === 'text-delta').text, 'answer 2');
  assert.equal(second.at(-1).reason.kind, 'stop');
  assert.equal(mocks.length, 2, 'a changed service_tier config opens a new client');
  assert.equal(mocks[0].closeCalls, 1, 'the parked client from the old config must be closed');
  await adapter.dispose();
});

const usageTotal = total => ({ inputTokens: total, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: total });
const emitTerminalUsage = (mock, turnId, last, total) => mock.emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId, tokenUsage: { ...(last !== undefined ? { last: usageTotal(last) } : {}), ...(total !== undefined ? { total: usageTotal(total) } : {}) } } });

test('settles queued same-turn usage behind terminal/error once, in order, without waiting', async () => {
  const ending = status => ({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status, items: [] } } });
  const error = { method: 'error', params: { threadId: 'thr_1', turnId: 'turn_1', willRetry: false, error: { codexErrorInfo: 'serverOverloaded' } } };
  const cases = [
    { name: 'non-retry error', terminal: error, code: 'SERVER' },
    { name: 'interrupted', terminal: ending('interrupted'), code: 'CODEX_TURN_INTERRUPTED' },
    { name: 'failed', terminal: ending('failed'), code: 'CODEX_TURN_FAILED' },
    { name: 'completed', terminal: ending('completed') },
    { name: 'empty completed', terminal: ending('completed'), empty: true, code: 'EMPTY_RESPONSE' },
    { name: 'last100-only then terminal mirrored total100 coalesce', before: [[100]], terminal: ending('interrupted'), tail: [[100, 100]], expected: [100], code: 'CODEX_TURN_INTERRUPTED' },
    { name: 'settled 100 then last100-only then terminal growth 180 counts the growth', before: [[100, 100], [100]], terminal: ending('interrupted'), tail: [[80, 180]], expected: [100, 180], code: 'CODEX_TURN_INTERRUPTED' },
    { name: 'last40-only after total100 then terminal 40/140 then growing 20/160', before: [[100, 100], [40]], terminal: ending('interrupted'), tail: [[40, 140], [20, 160]], expected: [100, 140, 160], code: 'CODEX_TURN_INTERRUPTED' },
    { name: 'last40 then cumulative200 then terminal 50/250 counts new cumulative and growth', before: [[100, 100], [40], [undefined, 200]], terminal: ending('interrupted'), tail: [[50, 250]], expected: [100, 140, 200, 250], code: 'CODEX_TURN_INTERRUPTED' },
    { name: 'mirror before terminal', before: [[100], [100, 100]], terminal: ending('completed'), tail: [], expected: [100] },
    { name: 'settled 100 then last 100 with terminal total 160 only counts the confirmable 60 growth', before: [[100, 100]], terminal: ending('completed'), tail: [[100, 160]], expected: [100, 160] },
  ];
  const queued = [[undefined, 0], [110, 210], [110, 210], [undefined, 900, 'turn_other'], [150, 150], [77]];
  for (const tc of cases) {
    const mock = mockClient({ async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        if (!tc.empty) mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        for (const [last, total] of tc.before ?? [[100, 100]]) emitTerminalUsage(mock, 'turn_1', last, total);
        mock.emit(tc.terminal);
        for (const [last, total, turnId = 'turn_1'] of tc.tail ?? queued) emitTerminalUsage(mock, turnId, last, total);
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    } });
    const adapter = createAdapter(FakeLlmAdapter, { async open() { return mock.client; } });
    const seen = []; let caught;
    try { for await (const chunk of adapter.stream(baseOptions())) seen.push(chunk); } catch (err) { caught = err; }
    if (tc.code) assert.equal(caught?.code, tc.code, tc.name);
    else assert.equal(caught, undefined, `${tc.name} must not throw`);
    assert.deepEqual(seen.filter(c => c.type === 'usage').map(c => c.usage.totalTokens), tc.expected ?? [100, 210], tc.name);
    await adapter.dispose();
  }
});

test('last-only usage anchor carries across a parked tool step without counting the mirror twice', async () => {
  const mock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        emitTerminalUsage(mock, 'turn_1', 100);
        mock.emitToolCall({ id: 'req_1', params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_1', tool: 'read_file', arguments: { path: 'a.txt' } } });
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
    },
    onToolReply({ totalReplies }) {
      if (totalReplies !== 1) return;
      queueMicrotask(() => {
        emitTerminalUsage(mock, 'turn_1', 100, 100);
        emitTerminalUsage(mock, 'turn_1', 80, 180);
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm_done', delta: 'done' } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
    },
  });
  const open = Object.assign(async () => mock.client, { preferences: () => ({ toolUsageWaitMs: 0 }) });
  const adapter = createAdapter(FakeLlmAdapter, { open });
  const base = baseOptions({ sessionId: 'sess_last_anchor', tools: [toolSchema('read_file')] });
  const totals = chunks => chunks.filter(c => c.type === 'usage').map(c => c.usage.totalTokens);
  const first = await collect(adapter.stream(base));
  assert.equal(first.at(-1).reason.kind, 'tool-calls');
  assert.deepEqual(totals(first), [100], 'a last-only snapshot is published without inventing a total');
  const next = await collect(adapter.stream({ ...base, messages: [...base.messages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'body' }] }] }));
  assert.equal(next.at(-1).reason.kind, 'stop');
  assert.deepEqual(totals(next), [80], 'next step reports the true 80-token growth, not the duplicate 100');
  assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1);
  await adapter.dispose();
});

test('usage.modelContextWindow only fills missing live capacity for the same provider', async () => {
  const row = extra => ({ model: 'gpt-5-codex', displayName: 'GPT-5 Codex', inputModalities: ['text'], ...extra });
  let rows = [row()], window = 272000, config, codexHome = '';
  const open = async () => {
    const mock = mockClient({ config, async onRequest(method) {
      if (method === 'model/list') return { data: rows.map(r => ({ ...r })), nextCursor: null };
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'ok' } });
        mock.emit({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr_1', turnId: 'turn_1', tokenUsage: { last: usageTotal(15), total: usageTotal(15), modelContextWindow: window } } });
        mock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      });
    } });
    return mock.client;
  };
  open.codexHome = () => codexHome;
  const modelsUpdated = [];
  const adapter = createAdapter(FakeLlmAdapter, { open, onModelsUpdated: () => modelsUpdated.push('updated') });
  const run = async (overrides = {}) => {
    const chunks = await collect(adapter.stream(baseOptions(overrides)));
    assert.equal(chunks.find(c => c.type === 'usage')?.usage.contextWindow, undefined, 'usage gains no extra field');
    return (await adapter.prepareCall(PROVIDER, 'gpt-5-codex')).model.context?.contextWindow;
  };
  const original = (await adapter.catalog()).models;
  assert.equal((await adapter.resolveModel(PROVIDER, 'gpt-5-codex')).context, undefined);
  assert.equal(await run(), 272000);
  assert.equal((await adapter.listModels()).find(m => m.id === 'gpt-5-codex').badge.text.zh, '窗口 272k');
  assert.deepEqual(modelsUpdated, ['updated'], 'a new badge notifies host catalog consumers once');
  assert.equal((await adapter.resolveModel(PROVIDER, 'gpt-5-codex')).context?.contextWindow, 272000);
  assert.equal(original.get('gpt-5-codex').context, undefined, 'learning must not mutate the lastGood map');
  assert.notEqual((await adapter.catalog()).models, original, 'cache.models is a private copy after learning');
  window = 999999; assert.equal(await run(), 272000, 'reported capacity is not overwritten');
  window = 0; adapter.invalidateCatalog(); assert.equal(await run(), undefined, 'invalid capacity is ignored');
  rows = [row({ contextWindow: 500000 })]; window = 333333; adapter.invalidateCatalog();
  assert.equal(await run(), 500000, 'live catalog capacity wins');
  assert.equal(modelsUpdated.length, 1, 'known, invalid or already advertised badges never notify again');
  await adapter.dispose();
  rows = [row()]; window = 400000;
  const auxUpdated = [];
  const aux = createAdapter(FakeLlmAdapter, { open, onModelsUpdated: () => auxUpdated.push('updated') });
  await collect(aux.stream(baseOptions({ purpose: 'title' })));
  assert.equal((await aux.resolveModel(PROVIDER, 'gpt-5-codex')).context, undefined, 'auxiliary streams cannot teach');
  assert.deepEqual(auxUpdated, [], 'auxiliary streams never notify');
  assert.deepEqual([...(await aux.catalog()).models.keys()], ['gpt-5-codex']);
  await assert.rejects(aux.resolveModel(PROVIDER, 'absent-model'), err => err.code === 'CODEX_MODEL_NOT_FOUND');
  await aux.dispose();

  // Cached raw context keeps legacy budget compatibility; a real receipt fills only its missing badge.
  const dir = await mkdtemp(join(tmpdir(), 'codex-receipt-cache-'));
  try {
    await writeFile(join(dir, 'models_cache.json'), JSON.stringify({ models: [
      { slug: 'gpt-6.3-astra', display_name: 'Astra', input_modalities: ['text'], context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 },
    ] }));
    codexHome = dir;
    config = { modelProvider: 'sub2api', model: 'other' };
    rows = [{ model: 'gpt-6.3-astra', displayName: 'Astra', inputModalities: ['text'] }];
    window = 400000;
    const cachedUpdated = [];
    const cached = createAdapter(FakeLlmAdapter, { open, onModelsUpdated: () => cachedUpdated.push('updated') });
    await collect(cached.stream(baseOptions({ model: 'gpt-6.3-astra' })));
    assert.equal((await cached.listModels()).find(m => m.id === 'gpt-6.3-astra').badge.text.zh, '窗口 400k');
    assert.deepEqual(cachedUpdated, ['updated'], 'a cached entry missing its badge notifies once');
    assert.deepEqual((await cached.resolveModel(PROVIDER, 'gpt-6.3-astra')).context, { contextWindow: 272000 });
    await cached.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('serialize reuses equal frozen user image refs within one call only', async () => {
  const id = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
  const freeze = value => {
    if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child);
    return Object.freeze(value);
  };
  const base = freeze(imageRef({ attachmentId: id, name: 'dup.png', coordinateSpace: { width: 1440, height: 900 } }));
  const copy = freeze({ ...base, coordinateSpace: { ...base.coordinateSpace } });
  let reads = 0;
  const mocks = [];
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => { const mock = answeringMockClient(); mocks.push(mock); return mock.client; },
    getAttachments: () => ({ async readImageRequest() {
      reads++;
      return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]), width: 1610, height: 1006 };
    } }),
  });
  const input = () => mocks.flatMap(mock => mock.requests).filter(request => request.method === 'turn/start').at(-1).params.input;
  const messages = freeze([{ role: 'user', content: [imageBlock(base), imageBlock(copy)] }]);
  await collect(adapter.stream(baseOptions({ messages })));
  assert.equal(reads, 1);
  assert.equal(input()[0].text, '[Image #1: dup.png]\n[Image #2: dup.png]');
  assert.equal(input().filter(part => part.type === 'image').length, 2);
  await collect(adapter.stream(baseOptions({ messages })));
  assert.equal(reads, 2, 'a new serialize call starts with an empty cache');
  const moved = freeze({ ...base, coordinateSpace: { width: 2000, height: 1200 } });
  await collect(adapter.stream(baseOptions({ messages: freeze([{ role: 'user', content: [imageBlock(base), imageBlock(moved)] }]) })));
  assert.equal(reads, 4, 'a different coordinate space is not reused');
  await adapter.dispose();
});

test('split tool tail shares only equal frozen image conversions within one preparation', async () => {
  const ref = Object.freeze(imageRef({ attachmentId: `sha256:${'e'.repeat(64)}`, name: 'split.png' }));
  const copy = Object.freeze({ ...ref });
  let reads = 0;
  const mocks = [];
  const adapter = createAdapter(FakeLlmAdapter, {
    open: async () => { const mock = answeringMockClient(); mocks.push(mock); return mock.client; },
    enterStep: () => ({ admittedUserIds: ['first', 'last'] }),
    getAttachments: () => ({ async readImageRequest(attachment) {
      reads++;
      return { attachment, mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
    } }),
  });
  const messages = last => [
    { id: 'first', role: 'user', source: { kind: 'user' }, content: [Object.freeze(imageBlock(ref))] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'result' }] },
    { id: 'last', role: 'user', source: { kind: 'ptc-mode' }, content: [Object.freeze(imageBlock(last))] },
  ];
  try {
    await collect(adapter.stream(baseOptions({ sessionId: 'split-images', tools: [toolSchema('read_file')], messages: messages(copy) })));
    assert.equal(reads, 1);
    const requests = mocks.flatMap(mock => mock.requests);
    const injected = requests.filter(r => r.method === 'thread/inject_items').flatMap(r => r.params.items);
    const input = requests.find(r => r.method === 'turn/start').params.input;
    assert.ok(injected.some(item => item.type === 'function_call' && item.call_id === 'c1'));
    assert.ok(injected.some(item => item.type === 'function_call_output' && item.call_id === 'c1'));
    const historyImages = injected.filter(item => item.type === 'message' && item.role === 'user')
      .flatMap(item => item.content).filter(part => part.type === 'input_image');
    assert.equal(historyImages.length, 1);
    assert.deepEqual(input.filter(part => part.type === 'image').map(part => part.url), ['data:image/png;base64,AQID']);
    assert.equal(historyImages[0].image_url, 'data:image/png;base64,AQID');
    await collect(adapter.stream(baseOptions({ sessionId: 'split-images-2', tools: [toolSchema('read_file')], messages: messages(Object.freeze({ ...ref, name: 'changed.png' })) })));
    assert.equal(reads, 3);
  } finally { await adapter.dispose(); }
});

test('user image receipt is checked against the reference at read time', async () => {
  for (const mode of ['original', 'replacement', 'mutated', 'legacy-mutated', 'mismatch']) {
    const ref = imageRef({ attachmentId: 'A', name: 'a.png' });
    const block = imageBlock(ref);
    const mock = answeringMockClient();
    const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client,
      getAttachments: () => ({ async readImageRequest(attachment) {
        assert.equal(attachment, ref);
        if (mode === 'mutated' || mode === 'legacy-mutated') ref.attachmentId = 'B';
        else if (mode !== 'mismatch') block.attachment = imageRef({ attachmentId: 'B', name: 'b.png' });
        if (mode === 'legacy-mutated') return { mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
        return { attachment: { attachmentId: mode === 'original' ? 'A' : 'B' },
          mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) };
      } }),
    });
    try {
      const run = collect(adapter.stream(baseOptions({ messages: [
        { role: 'user', source: { kind: 'user' }, content: [block] },
      ] })));
      if (mode === 'original') await run;
      else await assert.rejects(run, err => err.code === 'CODEX_REQUEST_REJECTED');
      assert.equal(JSON.stringify(mock.requests).includes('AQID'), mode === 'original', mode);
      if (mode === 'original') {
        const sent = JSON.stringify(mock.requests);
        assert.ok(sent.includes('a.png'));
        assert.ok(!sent.includes('b.png'));
      }
    } finally { await adapter.dispose(); }
  }
});

test('replaced image blocks cannot contaminate replay or a parked fingerprint', async () => {
  for (const mode of ['session-block', 'session-slot', 'session-message', 'replay-block', 'replay-slot', 'replay-message', 'replay-failed', 'stable']) {
    const replay = mode.startsWith('replay');
    const A = { attachmentId: 'A', name: 'A.png' }, B = { attachmentId: 'B', name: 'B.png' };
    const block = { type: 'image', attachment: A }, mocks = [];
    if (mode.endsWith('slot')) Object.freeze(block);
    const adapter = createAdapter(FakeLlmAdapter, { async open() {
      const mock = answeringMockClient({ uniqueTurnIds: true }); mocks.push(mock); return mock.client;
    }, mapHostPath: p => p, getAttachments: () => ({ imageHostPath: ref => `/host/${ref.attachmentId}.png`,
      async readImageRequest(ref) {
        if (ref === A && mode !== 'stable') {
          if (mode.endsWith('message')) messages[messages.length - 1] = { ...messages.at(-1), content: [messages.at(-1).content[0], { type: 'image', attachment: B }] };
          else if (mode.endsWith('slot')) messages.at(-1).content[1] = { type: 'image', attachment: B };
          else block.attachment = B;
        }
        return { attachment: mode === 'replay-failed' ? B : ref, mediaType: 'image/png', data: Buffer.from(ref.attachmentId) };
      },
    }) });
    const messages = replay ? [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'screenshot', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'captured' }, block] },
    ] : [{ role: 'user', content: [{ type: 'text', text: 'go' }, block] }];
    try {
      const run = collect(adapter.stream(baseOptions({ sessionId: 'image-replacement', messages })));
      if (replay) {
        await assert.rejects(run, { code: 'CODEX_REQUEST_REJECTED' });
        assert.equal(mocks[0].requests.some(r => ['thread/start', 'thread/inject_items', 'turn/start'].includes(r.method)), false);
      } else {
        await run;
        const input = JSON.stringify(mocks[0].requests.find(r => r.method === 'turn/start').params.input);
        assert.match(input, /QQ==/); // A's bytes, not B's.
        assert.doesNotMatch(input, /B\.png|Qg==/);
        await collect(adapter.stream(baseOptions({ sessionId: 'image-replacement', messages: [...messages,
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, { role: 'user', content: [{ type: 'text', text: 'next' }] }] })));
        assert.equal(mocks.length, mode === 'stable' ? 1 : 2, 'only stable image history may reuse A thread');
        if (mode === 'stable') assert.equal(mocks[0].requests.some(r => r.method === 'thread/inject_items'), false);
      }
    } finally { await adapter.dispose(); }
  }
});

test('pending user image read cancels promptly and consumes a late rejection', { timeout: 2000 }, async () => {
  for (const mode of ['user', 'lifetime', 'both']) {
    const ac = new AbortController(), life = new AbortController(), read = Promise.withResolvers(), started = Promise.withResolvers();
    let opened = false;
    const mock = answeringMockClient();
    const adapter = createAdapter(FakeLlmAdapter, {
      open: async () => { opened = true; return mock.client; },
      lifetimeSignal: life.signal,
      getAttachments: () => ({
        readImageRequest() { started.resolve(); return read.promise; },
      }),
    });
    try {
      const run = collect(adapter.stream(baseOptions({
        signal: ac.signal,
        messages: [{ role: 'user', content: [imageBlock(imageRef({ attachmentId: 'pending', name: 'pending.png' }))] }],
      })));
      await started.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(opened, true);
      if (mode !== 'user') life.abort();
      if (mode !== 'lifetime') ac.abort();
      await assert.rejects(run, { code: mode === 'lifetime' ? 'CODEX_PLUGIN_INTERRUPTED' : 'CODEX_TURN_INTERRUPTED' });
      assert.equal(mock.requests.some(request => request.method === 'turn/start'), false);
      read.reject(new Error('late read failure'));
      await new Promise(resolve => setImmediate(resolve));
    } finally { await adapter.dispose(); }
  }
});

test('cancellation stops new writes after thread start or injection, but allows cleanup', async () => {
  const previous = process.env.DSH_CODEX_INJECT_BATCH_BYTES;
  process.env.DSH_CODEX_INJECT_BATCH_BYTES = '70000';
  try {
    for (const mode of ['start', 'inject', 'unsupported', 'batch', 'batch-user']) {
      const life = new AbortController(), user = new AbortController();
      const mock = mockClient({ onRequest(method) {
        if (mode === 'start' && method === 'thread/start') life.abort();
        if (method === 'thread/inject_items') {
          life.abort();
          if (mode === 'batch-user') user.abort();
          if (mode === 'unsupported') throw Object.assign(new Error('unsupported'), { rpcCode: -32601 });
        }
      } });
      const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client, lifetimeSignal: life.signal });
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'start' }] }];
      for (let i = 0; i < (mode.startsWith('batch') ? 6 : 1); i++) {
        messages.push({ role: 'assistant', content: [{ type: 'text', text: '中'.repeat(8000) }] });
      }
      messages.push({ role: 'user', content: [{ type: 'text', text: 'current' }] });
      try {
        await assert.rejects(collect(adapter.stream(baseOptions({ messages, signal: user.signal }))), {
          code: mode === 'batch-user' ? 'CODEX_TURN_INTERRUPTED' : 'CODEX_PLUGIN_INTERRUPTED',
        });
        assert.equal(mock.requests.filter(r => r.method === 'thread/start').length, 1, mode);
        assert.equal(mock.requests.filter(r => r.method === 'thread/inject_items').length, mode === 'start' ? 0 : 1, mode);
        assert.equal(mock.requests.filter(r => r.method === 'thread/delete').length, mode === 'inject' ? 0 : 1, mode);
        assert.equal(mock.requests.some(r => r.method === 'turn/start'), false, mode);
      } finally { await adapter.dispose(); }
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_CODEX_INJECT_BATCH_BYTES;
    else process.env.DSH_CODEX_INJECT_BATCH_BYTES = previous;
  }
});

test('mutated direct image URL cannot park under its replacement', async () => {
  for (const mode of ['mutated', 'stable']) {
    const direct = { type: 'image', url: 'data:image/png;base64,QQ==' };
    const attached = imageBlock(imageRef({ attachmentId: 'B', name: 'b.png' }));
    const mocks = [];
    const adapter = createAdapter(FakeLlmAdapter, { async open() {
      const mock = answeringMockClient(); mocks.push(mock); return mock.client;
    }, getAttachments: () => ({ async readImageRequest(attachment) {
      if (mode === 'mutated') direct.url = 'data:image/png;base64,Qg==';
      return { attachment, mediaType: 'image/png', data: new Uint8Array([3]) };
    } }) });
    const messages = [{ role: 'user', content: [direct, attached] }];
    try {
      await collect(adapter.stream(baseOptions({ sessionId: 'direct-url-change', messages })));
      assert.match(JSON.stringify(mocks[0].requests.find(r => r.method === 'turn/start').params.input), /QQ==/);
      await collect(adapter.stream(baseOptions({ sessionId: 'direct-url-change', messages: [...messages,
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
      ] })));
      assert.equal(mocks.length, mode === 'stable' ? 1 : 2, mode);
    } finally { await adapter.dispose(); }
  }
});

test('resumed image history must still match when parking the next turn', async () => {
  for (const mutate of [false, true]) {
    const direct = { type: 'image', url: 'data:image/png;base64,QQ==' };
    const mocks = [];
    const adapter = createAdapter(FakeLlmAdapter, { async open() {
      const mock = answeringMockClient(); mocks.push(mock); return mock.client;
    }, getAttachments: () => ({ async readImageRequest(attachment) {
      if (mutate) direct.url = 'data:image/png;base64,Qg==';
      return { attachment, mediaType: 'image/png', data: new Uint8Array([3]) };
    } }) });
    const first = { role: 'user', content: [direct] };
    const assistant = () => ({ role: 'assistant', content: [{ type: 'text', text: 'ok' }] });
    const user = () => ({ role: 'user', content: [{ type: 'text', text: 'next' }] });
    const second = [first, assistant(), { role: 'user', content: [imageBlock(imageRef({ attachmentId: 'B' }))] }];
    try {
      for (const messages of [[first], second, [...second, assistant(), user()]]) {
        await collect(adapter.stream(baseOptions({ sessionId: 'cross-round-image', messages })));
      }
      assert.equal(mocks.length, mutate ? 2 : 1);
    } finally { await adapter.dispose(); }
  }
});

test('dynamic tool replies reuse only equal frozen image references in the batch', async () => {
  for (const mode of ['equal', 'renamed', 'metadata', 'mutable-ref', 'mutable-block', 'mutable-nested', 'failed', 'mismatch', 'replacement', 'mutated', 'budget']) {
    const ref = imageRef({ attachmentId: `sha256:${'f'.repeat(64)}`, name: 'dup.png',
      coordinateSpace: Object.freeze({ width: 2048, height: 2048 }) });
    if (mode !== 'mutated') Object.freeze(ref);
    const firstBlock = imageBlock(ref);
    if (mode !== 'replacement') Object.freeze(firstBlock);
    const copy = { ...ref, coordinateSpace: Object.freeze({ ...ref.coordinateSpace }) };
    if (mode === 'renamed') copy.name = 'other.png';
    if (mode === 'metadata') copy.bytes++;
    if (mode === 'mutable-nested') copy.coordinateSpace = { ...ref.coordinateSpace };
    if (mode !== 'mutable-ref') Object.freeze(copy);
    const data = mode === 'budget' ? new Uint8Array(6_100_000) : new Uint8Array([1, 2, 3]);
    let reads = 0;
    const mock = mockClient({
      async onRequest(method) {
        if (method !== 'turn/start') return;
        queueMicrotask(() => {
          for (const n of [1, 2]) mock.emitToolCall({ id: `req_${n}`,
            params: { threadId: 'thr_1', turnId: 'turn_1', callId: `c${n}`, tool: 'read_file', arguments: '{}' } });
        });
        return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      },
      onToolReply({ totalReplies }) {
        if (totalReplies === 2) queueMicrotask(() => { mock.emit(answerDelta('ok')); mock.emit(answerCompleted('ok')); });
      },
    });
    const adapter = createAdapter(FakeLlmAdapter, { open: async () => mock.client,
      toolBatchSettleMs: 10, toolBatchMaxMs: 30,
      getAttachments: () => ({ async readImageRequest(attachment) {
        reads++;
        if (mode === 'failed' && reads === 1) throw new Error('read failed');
        if (mode === 'mismatch' && reads === 1) return { attachment: { attachmentId: 'wrong' }, mediaType: 'image/png', data };
        if (['replacement', 'mutated'].includes(mode) && reads === 1) {
          if (mode === 'replacement') firstBlock.attachment = imageRef({ attachmentId: 'B' });
          else attachment.attachmentId = 'B';
          return { attachment: { attachmentId: 'B' }, mediaType: 'image/png', data };
        }
        return { attachment, mediaType: 'image/png', data, width: 512, height: 512 };
      } }),
    });
    const initial = baseOptions({ sessionId: 'dynamic-image-dedup', tools: [toolSchema('read_file')] });
    try {
      await collect(adapter.stream(initial));
      await collect(adapter.stream({ ...initial, messages: [ ...initial.messages,
        { role: 'assistant', content: [1, 2].map(n => ({ type: 'tool-call', id: `c${n}`, name: 'read_file', arguments: '{}' })) },
        ...[ref, copy].map((attachment, i) => ({ role: 'tool', toolCallId: `c${i + 1}`,
          content: [{ type: 'text', text: `result ${i + 1}` },
            i === 0 ? firstBlock : mode === 'mutable-block' ? imageBlock(attachment) : Object.freeze(imageBlock(attachment))] })),
      ] }));
      assert.equal(reads, mode === 'equal' ? 1 : 2, mode);
      const imageUrl = `data:image/png;base64,${Buffer.from(data).toString('base64')}`;
      assert.deepEqual(mock.toolReplies, [1, 2].map(n => {
        const unavailable = (['failed', 'mismatch', 'replacement', 'mutated'].includes(mode) && n === 1) || (mode === 'budget' && n === 2);
        const notice = imageResizeNotice(n === 1 ? ref : copy, 512, 512);
        return { id: `req_${n}`, result: { success: true, contentItems: [
          { type: 'inputText', text: `result ${n}` },
          ...(unavailable ? [{ type: 'inputText', text: '[image unavailable]' }] : [
            ...(notice ? [{ type: 'inputText', text: notice }] : []), { type: 'inputImage', imageUrl },
          ]),
        ] } };
      }), mode);
    } finally { await adapter.dispose(); }
  }
});
