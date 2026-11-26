import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdapter, PROVIDER, readAccount } from '../src/adapter.js';

class FakeLlmAdapter {}

function mockClient({ account = { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth = true, config = { modelProvider: 'openai', model: null }, pages, thread, turn, onRequest } = {}) {
  const listeners = new Set();
  const requests = [];
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  let isClosed = false;
  let closeCalls = 0;

  return {
    requests,
    get closeCalls() { return closeCalls; },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
    closeWith(error) {
      if (isClosed) return;
      isClosed = true;
      resolveClosed(error);
    },
    client: {
      config,
      closed,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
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
              inputModalities: ['text'],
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
            thread: { id: 'thr_1', ephemeral: true },
            model: params.model,
            modelProvider: config?.modelProvider ?? 'openai',
            approvalPolicy: 'never',
            sandbox: { type: 'readOnly', networkAccess: false },
          };
        }
        if (method === 'turn/start') {
          return turn ?? { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
        throw new Error(`Unexpected method: ${method}`);
      },
      async close() {
        closeCalls++;
        if (!isClosed) {
          isClosed = true;
          resolveClosed(new Error('Codex transport closed'));
        }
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

test('listModels paginates, filters hidden/non-text, supports apiKey and custom providers, caches and dedups', async () => {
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
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
          defaultReasoningEffort: 'medium',
        },
      ],
      nextCursor: 'page-2',
    },
    {
      data: [
        { model: 'gpt-5-mini', inputModalities: ['text'] },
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
  assert.equal(adapter.providerRetryPolicy().maxRetries, 0);

  const [a, b] = await Promise.all([adapter.listModels(), adapter.listModels()]);
  assert.equal(openCalls, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a, [
    { provider: PROVIDER, id: 'gpt-5-codex', name: 'GPT-5 Codex', inputModalities: ['text'] },
    { provider: PROVIDER, id: 'gpt-5-mini', name: 'gpt-5-mini', inputModalities: ['text'] },
  ]);
  assert.equal('reasoning' in a[0], false);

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
        config: { modelProvider: 'sub2api', model: 'gpt-5.4-custom' },
        onRequest(method) { if (method === 'model/list') throw new Error('unsupported'); },
      }).client;
    },
  });
  assert.deepEqual(await sub2apiAdapter.listModels(), [
    { provider: PROVIDER, id: 'gpt-5.4-custom', name: 'gpt-5.4-custom', inputModalities: ['text'] },
  ]);
});

test('resolveModel returns reasoning metadata and rejects unconfigured default openai or unlisted models', async () => {
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient().client; },
  });
  const model = await adapter.resolveModel(PROVIDER, 'gpt-5-codex');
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

test('stream rejects unsupported options, accounts, models, efforts, and attachments', async () => {
  const adapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient().client; },
  });

  await assert.rejects(collect(adapter.stream(baseOptions({ provider: 'other' }))), /Select an exact Codex CLI Native model/);
  await assert.rejects(collect(adapter.stream(baseOptions({ maxTokens: 100 }))), /output token limit/);
  await assert.rejects(collect(adapter.stream(baseOptions({ temperature: 0.2 }))), /output token limit/);
  await assert.rejects(collect(adapter.stream(baseOptions({ stop: ['END'] }))), /output token limit/);
  await assert.rejects(collect(adapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'image', url: 'data:image/png;base64,AA==' }] }],
  }))), /accepts text only/);
  await assert.rejects(collect(adapter.stream(baseOptions({
    messages: [{ role: 'user', content: [{ type: 'file', fileId: 'f1' }] }],
  }))), /accepts text only/);

  const projectedTexts = [
    '[image omitted because this model accepts text only; user sent 1 image]',
    '[image omitted to fit request image limits; detail dropped]',
    '[File "notes.txt" (42 bytes, sha256:01234567): verbatim read-only copy saved at /tmp/notes.txt]',
    '[File "notes.txt" (42 bytes, sha256:01234567) was uploaded, but this model cannot read it]',
  ];
  for (const text of projectedTexts) {
    await assert.rejects(collect(adapter.stream(baseOptions({
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    }))), /accepts text only/);
  }

  await assert.rejects(collect(adapter.stream(baseOptions({ model: 'unknown' }))), /Selected model is unavailable/);
  await assert.rejects(collect(adapter.stream(baseOptions({ reasoningEffort: 'xhigh' }))), /Selected reasoning effort is unavailable/);

  const unauthAdapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ account: null }).client; },
  });
  await assert.rejects(collect(unauthAdapter.stream(baseOptions())), /Sign in or configure credentials/);
});

test('stream rejects invalid thread/start confirmations', async () => {
  const badThreads = [
    { thread: { id: 'thr_1', ephemeral: false }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } },
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'workspaceWrite', networkAccess: false } },
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: true } },
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'azure', approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } },
    { thread: { id: 'thr_1', ephemeral: true }, model: 'gpt-5-codex', modelProvider: 'openai', approvalPolicy: 'on-request', sandbox: { type: 'readOnly', networkAccess: false } },
  ];
  for (const thread of badThreads) {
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
  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hello ' },
    { type: 'text-delta', index: 0, text: 'world' },
    { type: 'block-start', index: 1, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 1, text: 'First step\n\nSecond step' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello world' } },
    { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'First step\n\nSecond step' } },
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
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  assert.equal(mock.closeCalls, 1);
});

test('stream ignores transient willRetry=true error and fails on willRetry=false', async () => {
  const retryMock = mockClient({
    async onRequest(method) {
      if (method !== 'turn/start') return;
      queueMicrotask(() => {
        mockemit();
      });
      return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
      function mockemit() {
        retryMock.emit({ method: 'error', params: { threadId: 'thr_1', turnId: 'turn_1', willRetry: true, error: { codexErrorInfo: 'rateLimitExceeded' } } });
        retryMock.emit({ method: 'item/agentMessage/delta', params: { threadId: 'thr_1', turnId: 'turn_1', itemId: 'm1', delta: 'Recovered' } });
        retryMock.emit({ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed', items: [] } } });
      }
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
  assert.equal(chunks.some(c => c.type === 'usage'), false); // non-zero cacheWriteInputTokens dropped
  const startReq = mock.requests.find(r => r.method === 'thread/start');
  assert.match(startReq.params.developerInstructions, /^Top system\n\nInline sys\n\nAnswer the current DSH conversation/);
  const turnReq = mock.requests.find(r => r.method === 'turn/start');
  const transcript = JSON.parse(turnReq.params.input[0].text);
  assert.deepEqual(transcript, [
    { role: 'developer', content: ['Dev note'] },
    { role: 'assistant', content: [{ historicalToolCall: 'bash', id: 'tc1', arguments: '{"cmd":"ls"}' }] },
    { role: 'tool', content: ['failed'], toolCallId: 'tc1', isError: true },
    { role: 'user', content: ['hi'] },
  ]);

  // 2. Duplicate model/list pagination cursor fails.
  const badPageAdapter = createAdapter(FakeLlmAdapter, {
    async open() { return mockClient({ pages: [{ data: [], nextCursor: 'dup' }, { data: [], nextCursor: 'dup' }] }).client; },
  });
  await assert.rejects(badPageAdapter.listModels(), /invalid model pagination/);

  // 3. Mid-turn account/updated (lost auth), thread/closed, turnId-less disallowed event, interactive denial during turn/start, and snapshot/status failures.
  const eventFailures = [
    [{ method: 'account/updated', params: { authMode: null } }, /Sign in or configure credentials/],
    [{ method: 'thread/closed', params: { threadId: 'thr_1' } }, /closed the thread/],
    [{ method: 'model/rerouted', params: { threadId: 'thr_1' } }, /changed the requested model/],
    [{ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'interrupted', items: [] } } }, /interrupted the turn/],
    [{ method: 'turn/completed', params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'failed', items: [], error: { codexErrorInfo: 'contextWindowExceeded' } } } }, /context window exceeded/],
  ];
  for (const [ev, pattern] of eventFailures) {
    const m = mockClient({
      async onRequest(method) {
        if (method === 'turn/start') {
          queueMicrotask(() => m.emit(ev));
          return { turn: { id: 'turn_1', status: 'inProgress', items: [] } };
        }
      },
    });
    const a = createAdapter(FakeLlmAdapter, { async open() { return m.client; } });
    await assert.rejects(collect(a.stream(baseOptions())), pattern);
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
});
