// Minimal JSONL transport for the stable Codex app-server protocol.
const MAX_LINE = 24 * 1024 * 1024;
const MAX_PENDING = 256;
const MAX_QUEUED_NOTIFICATIONS = 1024;
const DEFAULT_TIMEOUT = 30000;

export async function connectCodex({ subprocess, argv, cwd, env, signal, capabilities = null, onToolCall = null }) {
  signal?.throwIfAborted();
  let child;
  try {
    child = subprocess.spawn({ argv, cwd, env, signal, graceMs: 500,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } });
  } catch {
    signal?.throwIfAborted();
    throw new Error('Codex subprocess failed to start');
  }

  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const pending = new Map();
  const listeners = new Set();
  const queued = [];
  let nextId = 1;
  let stopped = false;
  let closePromise;
  let buffer = '';
  let draining = false;
  let toolCallHandler = typeof onToolCall === 'function' ? onToolCall : null;
  const decoder = new TextDecoder('utf-8', { fatal: true });

  function stop(message) {
    if (stopped) return;
    stopped = true;
    toolCallHandler = null;
    buffer = '';
    const error = new Error(message);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    queued.length = 0;
    listeners.clear();
    signal?.removeEventListener('abort', onAbort);
    try { child.stdin?.end(); } catch { /* already closed */ }
    try { child.terminate(); } catch { /* provider already stopped */ }
    resolveClosed(error);
  }
  function onAbort() { stop('Codex transport cancelled'); }
  function write(message) {
    if (stopped) throw new Error('Codex transport is closed');
    let data;
    try { data = JSON.stringify(message) + '\n'; } catch { throw new Error('Invalid Codex request'); }
    if (Buffer.byteLength(data) > MAX_LINE || (child.stdin.writableLength || 0) + Buffer.byteLength(data) > MAX_LINE) {
      stop('Codex transport write limit exceeded');
      throw new Error('Codex transport write limit exceeded');
    }
    try { child.stdin.write(data); } catch {
      stop('Codex transport write failed');
      throw new Error('Codex transport write failed');
    }
  }
  function request(method, params = {}, optionalTimeoutMs = DEFAULT_TIMEOUT) {
    if (stopped) return Promise.reject(new Error('Codex transport is closed'));
    if (typeof method !== 'string' || !method || !Number.isFinite(optionalTimeoutMs) || optionalTimeoutMs <= 0)
      return Promise.reject(new Error('Invalid Codex request'));
    if (pending.size >= MAX_PENDING) return Promise.reject(new Error('Codex request limit exceeded'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop('Codex request timed out'), optionalTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { write({ method, id, params }); } catch (error) {
        const entry = pending.get(id);
        if (entry) { clearTimeout(entry.timer); pending.delete(id); reject(error); }
      }
    });
  }
  function processLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { stop('Invalid Codex protocol'); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { stop('Invalid Codex protocol'); return; }
    if (typeof msg.method === 'string') {
      if (Object.hasOwn(msg, 'id')) {
        if (typeof msg.id !== 'string' && typeof msg.id !== 'number') { stop('Invalid Codex protocol'); return; }
        if (msg.method === 'item/tool/call' && toolCallHandler) {
          let replied = false;
          const reply = result => {
            if (replied || stopped) return false;
            if (result === undefined) {
              stop('Invalid Codex request');
              throw new Error('Invalid Codex request');
            }
            try {
              write({ id: msg.id, result });
            } catch (error) {
              if (!stopped) stop(error?.message || 'Codex transport write failed');
              throw error;
            }
            replied = true;
            return true;
          };
          try {
            toolCallHandler({ id: msg.id, params: msg.params, reply });
            return;
          } catch {
            if (!replied && !stopped) {
              try { write({ id: msg.id, error: { code: -32601, message: 'Request denied' } }); } catch { /* already closed */ }
            }
            stop('Codex requested an unsupported interactive action');
            return;
          }
        }
        try { write({ id: msg.id, error: { code: -32601, message: 'Request denied' } }); } catch { /* already closed */ }
        stop('Codex requested an unsupported interactive action');
        return;
      }
      const notification = { method: msg.method, params: msg.params };
      if (queued.length >= MAX_QUEUED_NOTIFICATIONS) { stop('Codex notification limit exceeded'); return; }
      queued.push(notification);
      drainNotifications();
      return;
    }
    if (!Object.hasOwn(msg, 'id') || (!Object.hasOwn(msg, 'result') && msg.error == null)) {
      stop('Invalid Codex protocol'); return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error != null) {
      const code = Number.isSafeInteger(msg.error?.code) ? ` (${msg.error.code})` : '';
      const err = new Error(`Codex RPC failed${code}`);
      if (Number.isSafeInteger(msg.error?.code)) err.rpcCode = msg.error.code;
      if (msg.error?.data?.input_error_code === 'input_too_large') err.inputErrorCode = 'input_too_large';
      entry.reject(err);
    } else entry.resolve(msg.result);
  }
  function onData(chunk) {
    if (stopped) return;
    try {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while (!stopped && (end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (Buffer.byteLength(line) > MAX_LINE) { stop('Codex protocol line limit exceeded'); return; }
        processLine(line);
      }
      if (Buffer.byteLength(buffer) > MAX_LINE) stop('Codex protocol line limit exceeded');
    } catch { stop('Invalid Codex protocol encoding'); }
  }
  function drainNotifications() {
    if (draining) return;
    draining = true;
    try {
      while (queued.length && !stopped && listeners.size) {
        const notification = queued.shift();
        for (const listener of [...listeners]) {
          if (stopped) break;
          try { listener(notification); } catch { /* subscriber isolation */ }
        }
      }
    } finally { draining = false; }
  }
  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('Notification listener must be a function');
    if (stopped) return () => {};
    listeners.add(listener);
    drainNotifications();
    return () => { listeners.delete(listener); };
  }
  function setToolCallHandler(fn) {
    if (fn != null && typeof fn !== 'function') throw new TypeError('Tool call handler must be a function');
    toolCallHandler = stopped || fn == null ? null : fn;
  }
  function close() {
    if (!closePromise) {
      stop('Codex transport closed');
      closePromise = Promise.race([
        Promise.resolve(child?.done).catch(() => {}),
        new Promise(resolve => { const timer = setTimeout(resolve, 2000); timer.unref?.(); }),
      ]).then(() => {});
    }
    return closePromise;
  }

  if (child?.done) Promise.resolve(child.done).then(() => stop('Codex subprocess exited'), () => stop('Codex subprocess failed'));
  if (!child?.stdin || !child?.stdout || !child?.stderr || !child?.done) {
    await close();
    throw new Error('Codex subprocess streams unavailable');
  }
  child.stdin.on('error', () => stop('Codex transport write failed'));
  child.stdout.on('error', () => stop('Codex transport read failed'));
  child.stderr.on('error', () => stop('Codex transport read failed'));
  child.stderr.resume(); // Drain without retaining or exposing external text.
  child.stdout.on('data', onData);
  child.stdout.on('end', () => {
    if (stopped) return;
    try {
      buffer += decoder.decode();
      if (buffer.length) { stop('Invalid Codex protocol'); return; }
    } catch { stop('Invalid Codex protocol encoding'); return; }
    stop('Codex transport ended');
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    await request('initialize', { clientInfo: { name: 'dsh_codex_cli_native', title: 'DSH Codex CLI Native', version: '0.1.0' }, capabilities });
    write({ method: 'initialized' });
  } catch {
    await close();
    signal?.throwIfAborted();
    throw new Error('Codex initialization failed');
  }
  return { request, subscribe, setToolCallHandler, closed, close };
}
