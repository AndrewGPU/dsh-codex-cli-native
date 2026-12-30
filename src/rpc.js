// Minimal JSONL transport for the stable Codex app-server protocol.
import { createStderrTail, redactDiagnostic } from './diagnostics.js';

// Present as the Codex Desktop client; the version is read dynamically from the selected CLI's `--version`.
export const CODEX_CLIENT_NAME = 'Codex Desktop';

const MAX_LINE = 24 * 1024 * 1024;
const MAX_PENDING = 256;
const MAX_QUEUED_NOTIFICATIONS = 1024;
const DEFAULT_TIMEOUT = 30000;
const STDERR_TAIL_CHARS = 200;
const PLUGIN_INTERRUPTED_MESSAGE = '插件停止或重载，连接中断，请核对已执行操作再继续';
const UNKNOWN_INJECT_ITEMS_PREFIX = 'Invalid request: unknown variant `thread/inject_items`, expected one ';

// Stable failure shape the DSH host keeps instead of collapsing to UNKNOWN.
export function codedError(message, code) {
  return Object.assign(new Error(message), { code, failure: Object.freeze({ message, code }) });
}

// Explicit pre-send rejection only. Never set this on stop()'s shared error: every
// in-flight request and client.closed observe that same object, and stderr is attached later.
function markUnsent(error) {
  error.unsent = true;
  return error;
}

// Module-level on purpose: it must not retain a transport or session. stop()
// leaves it on stdin so a backlog write's asynchronous EPIPE is not uncaught.
function ignoreLateStdinError() {}

// Diagnostics only: bounded, control-stripped stderr tail stashed on the error.
function sanitizeStderr(text) {
  const cleaned = String(text ?? '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, ' ')
    .replace(/\u001b[PX^_][^\u001b]*(?:\u001b\\)?/g, ' ')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return redactDiagnostic(cleaned).slice(-STDERR_TAIL_CHARS);
}

export async function connectCodex({ subprocess, argv, cwd, env, codexVersion, signal, lifetimeSignal = null, callerSignal = null, capabilities = null, onToolCall = null }) {
  signal?.throwIfAborted();
  if (typeof codexVersion !== 'string' || !codexVersion.trim()) throw new TypeError('Codex CLI version is required');
  let child;
  try {
    child = subprocess.spawn({ argv, cwd, env, signal, graceMs: 500,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' } });
  } catch {
    signal?.throwIfAborted();
    throw codedError('Codex subprocess failed to start', 'TRANSPORT');
  }

  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const pending = new Map();
  // Server-originated tool requests awaiting a local reply write. While an id is open, no
  // server request of any method may reuse it; released by a written reply, matching
  // resolved notification, or stop().
  const pendingServerRequestIds = new Map();
  const listeners = new Set();
  const queued = [];
  let nextId = 1;
  let stopped = false;
  let closePromise;
  let buffer = '';
  let bufferBytes = 0;
  let draining = false;
  let toolCallHandler = typeof onToolCall === 'function' ? onToolCall : null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stderrDecoder = new TextDecoder('utf-8', { fatal: false });
  const stderrTail = createStderrTail(STDERR_TAIL_CHARS);
  let closedError;

  function refreshStderrTail() {
    if (!stopped || !closedError) return;
    const detail = stderrTail.read();
    if (detail) closedError.stderrTail = detail;
  }

  function stop(message, code, { includeStderr = true } = {}) {
    if (stopped) return;
    stopped = true;
    toolCallHandler = null;
    buffer = '';
    bufferBytes = 0;
    const error = codedError(message, code ?? 'TRANSPORT');
    if (includeStderr) {
      closedError = error;
      refreshStderrTail();
    }
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    pendingServerRequestIds.clear();
    queued.length = 0;
    listeners.clear();
    signal?.removeEventListener('abort', onAbort);
    try { child.stdin?.end(); } catch { /* already closed */ }
    try { child.terminate(); } catch { /* provider already stopped */ }
    // Detach only the handlers this transport registered: the streams belong to the
    // provider, and stderr listeners must survive so late output still refreshes the
    // closed error when stderr diagnostics are attached. A backlog write can emit
    // EPIPE after end()/terminate(); install a non-capturing sink first, then drop
    // this connection's listener. stop() runs once, so the sink is not stacked, and
    // a host listener on the same pipe is left in place.
    child.stdin?.on('error', ignoreLateStdinError);
    child.stdout?.removeListener('error', onStdoutError);
    child.stdout?.removeListener('data', onData);
    child.stdout?.removeListener('end', onStdoutEnd);
    child.stdin?.removeListener('error', onStdinError);
    child.stderr?.removeListener('error', onStderrError);
    resolveClosed(error);
  }
  function onAbort() {
    if (lifetimeSignal?.aborted === true && callerSignal?.aborted !== true) {
      stop(PLUGIN_INTERRUPTED_MESSAGE, 'CODEX_PLUGIN_INTERRUPTED', { includeStderr: false });
      return;
    }
    stop('Codex transport cancelled', 'TRANSPORT', { includeStderr: false });
  }
  function write(message) {
    if (stopped) throw markUnsent(codedError('Codex transport is closed', 'STREAM_CLOSED'));
    let data;
    try { data = JSON.stringify(message) + '\n'; } catch { throw codedError('Invalid Codex request', 'CODEX_REQUEST_REJECTED'); }
    const size = Buffer.byteLength(data);
    if (size > MAX_LINE || (child.stdin.writableLength || 0) + size > MAX_LINE) {
      stop('Codex transport write limit exceeded', 'TRANSPORT');
      throw codedError('Codex transport write limit exceeded', 'TRANSPORT');
    }
    try { child.stdin.write(data); } catch {
      stop('Codex transport write failed', 'TRANSPORT');
      throw codedError('Codex transport write failed', 'TRANSPORT');
    }
  }
  function request(method, params = {}, optionalTimeoutMs = DEFAULT_TIMEOUT) {
    if (stopped) return Promise.reject(markUnsent(codedError('Codex transport is closed', 'STREAM_CLOSED')));
    if (typeof method !== 'string' || !method || !Number.isFinite(optionalTimeoutMs) || optionalTimeoutMs <= 0)
      return Promise.reject(codedError('Invalid Codex request', 'CODEX_REQUEST_REJECTED'));
    if (pending.size >= MAX_PENDING) return Promise.reject(markUnsent(codedError('Codex request limit exceeded', 'TRANSPORT')));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => stop('Codex request timed out', 'TIMEOUT'), optionalTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try { write({ method, id, params }); } catch (error) {
        const entry = pending.get(id);
        if (entry) { clearTimeout(entry.timer); pending.delete(id); reject(error); }
      }
    });
  }
  function processLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { stop('Invalid Codex protocol', 'CODEX_PROTOCOL_MISMATCH'); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { stop('Invalid Codex protocol', 'CODEX_PROTOCOL_MISMATCH'); return; }
    if (typeof msg.method === 'string') {
      if (Object.hasOwn(msg, 'id')) {
        if (typeof msg.id !== 'string' && typeof msg.id !== 'number') { stop('Invalid Codex protocol', 'CODEX_PROTOCOL_MISMATCH'); return; }
        if (pendingServerRequestIds.has(msg.id)) {
          stop('Duplicate unanswered Codex request id', 'CODEX_PROTOCOL_MISMATCH');
          return;
        }
        if (msg.method === 'item/tool/call' && toolCallHandler) {
          const entry = { threadId: msg.params?.threadId, resolved: false };
          pendingServerRequestIds.set(msg.id, entry);
          let replied = false;
          const reply = result => {
            if (entry.resolved) throw codedError('Codex request was resolved before reply', 'CODEX_REQUEST_RESOLVED');
            if (replied || stopped) return false;
            if (result === undefined) {
              stop('Invalid Codex request', 'CODEX_REQUEST_REJECTED');
              throw codedError('Invalid Codex request', 'CODEX_REQUEST_REJECTED');
            }
            try {
              write({ id: msg.id, result });
            } catch (error) {
              if (!stopped) stop(error?.message || 'Codex transport write failed', 'TRANSPORT');
              throw error;
            }
            replied = true;
            if (pendingServerRequestIds.get(msg.id) === entry) pendingServerRequestIds.delete(msg.id);
            return true;
          };
          try {
            toolCallHandler({ id: msg.id, params: msg.params, reply, isResolved: () => entry.resolved });
            return;
          } catch {
            if (replied) return;
            if (!stopped) {
              try { write({ id: msg.id, error: { code: -32601, message: 'Request denied' } }); } catch { /* already closed */ }
            }
            stop('Codex requested an unsupported interactive action', 'CODEX_NATIVE_ACTION');
            return;
          }
        }
        try { write({ id: msg.id, error: { code: -32601, message: 'Request denied' } }); } catch { /* already closed */ }
        stop('Codex requested an unsupported interactive action', 'CODEX_NATIVE_ACTION');
        return;
      }
      if (msg.method === 'serverRequest/resolved') {
        const { requestId, threadId } = msg.params ?? {};
        const entry = pendingServerRequestIds.get(requestId);
        if (entry && typeof threadId === 'string' && threadId.length > 0 && entry.threadId === threadId) {
          entry.resolved = true;
          pendingServerRequestIds.delete(requestId);
        }
      }
      const notification = { method: msg.method, params: msg.params };
      if (queued.length >= MAX_QUEUED_NOTIFICATIONS) { stop('Codex notification limit exceeded', 'TRANSPORT'); return; }
      queued.push(notification);
      drainNotifications();
      return;
    }
    if (!Object.hasOwn(msg, 'id') || (!Object.hasOwn(msg, 'result') && msg.error == null)) {
      stop('Invalid Codex protocol', 'CODEX_PROTOCOL_MISMATCH'); return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error != null) {
      const code = Number.isSafeInteger(msg.error?.code) ? ` (${msg.error.code})` : '';
      const rawDetail = typeof msg.error?.message === 'string' ? msg.error.message : '';
      const detail = rawDetail ? sanitizeStderr(rawDetail) : '';
      const err = codedError(`Codex RPC failed${code}${detail ? `: ${detail}` : ''}`, 'CODEX_REQUEST_REJECTED');
      if (Number.isSafeInteger(msg.error?.code)) err.rpcCode = msg.error.code;
      if (msg.error?.data?.input_error_code === 'input_too_large') err.inputErrorCode = 'input_too_large';
      if (msg.error?.code === -32600 && rawDetail.startsWith(UNKNOWN_INJECT_ITEMS_PREFIX)) err.unsupportedInjectItems = true;
      entry.reject(err);
    } else entry.resolve(msg.result);
  }
  function onData(chunk) {
    if (stopped) return;
    try {
      const decoded = decoder.decode(chunk, { stream: true });
      const firstNewline = decoded.indexOf('\n');
      if (firstNewline === -1) {
        buffer += decoded;
        bufferBytes += Buffer.byteLength(decoded);
        if (bufferBytes > MAX_LINE) stop('Codex protocol line limit exceeded', 'CODEX_PROTOCOL_MISMATCH');
        return;
      }
      const prevLength = buffer.length;
      buffer += decoded;
      let start = 0;
      let end = prevLength + firstNewline;
      do {
        const line = buffer.slice(start, end);
        start = end + 1;
        if (line.length * 3 > MAX_LINE && Buffer.byteLength(line) > MAX_LINE) {
          stop('Codex protocol line limit exceeded', 'CODEX_PROTOCOL_MISMATCH');
          return;
        }
        processLine(line);
      } while (!stopped && (end = buffer.indexOf('\n', start)) !== -1);
      if (stopped) return;
      buffer = buffer.slice(start);
      bufferBytes = buffer.length ? Buffer.byteLength(buffer) : 0;
      if (bufferBytes > MAX_LINE) stop('Codex protocol line limit exceeded', 'CODEX_PROTOCOL_MISMATCH');
    } catch { stop('Invalid Codex protocol encoding', 'CODEX_PROTOCOL_MISMATCH'); }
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
      stop('Codex transport closed', 'STREAM_CLOSED');
      let timer;
      closePromise = Promise.race([
        Promise.resolve(child?.done).catch(() => {}),
        new Promise(resolve => { timer = setTimeout(resolve, 2000); timer.unref?.(); }),
      ]).then(() => {}).finally(() => { clearTimeout(timer); });
    }
    return closePromise;
  }

  if (child?.done) Promise.resolve(child.done).then(() => stop('Codex subprocess exited', 'STREAM_CLOSED'), () => stop('Codex subprocess failed', 'STREAM_CLOSED'));
  if (!child?.stdin || !child?.stdout || !child?.stderr || !child?.done) {
    await close();
    throw codedError('Codex subprocess streams unavailable', 'TRANSPORT');
  }
  function onStdinError() { stop('Codex transport write failed', 'TRANSPORT'); }
  function onStdoutError() { stop('Codex transport read failed', 'TRANSPORT'); }
  function onStderrError() { stop('Codex transport read failed', 'TRANSPORT'); }
  function onStdoutEnd() {
    if (stopped) return;
    try {
      buffer += decoder.decode();
      if (buffer.length) { stop('Invalid Codex protocol', 'CODEX_PROTOCOL_MISMATCH'); return; }
    } catch { stop('Invalid Codex protocol encoding', 'CODEX_PROTOCOL_MISMATCH'); return; }
    stop('Codex transport ended', 'STREAM_CLOSED');
  }
  child.stdin.on('error', onStdinError);
  child.stdout.on('error', onStdoutError);
  child.stderr.on('error', onStderrError);
  child.stderr.on('data', chunk => {
    for (let start = 0; start < chunk.length; start += 16384) {
      stderrTail.push(stderrDecoder.decode(chunk.subarray(start, start + 16384), { stream: true }));
    }
    refreshStderrTail();
  });
  child.stderr.on('end', () => {
    stderrTail.push(stderrDecoder.decode());
    refreshStderrTail();
  });
  child.stdout.on('data', onData);
  child.stdout.on('end', onStdoutEnd);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    await request('initialize', { clientInfo: { name: CODEX_CLIENT_NAME, title: CODEX_CLIENT_NAME, version: codexVersion }, capabilities });
    write({ method: 'initialized' });
  } catch (error) {
    await close();
    signal?.throwIfAborted();
    throw error?.code ? error : codedError('Codex initialization failed', 'CODEX_PROTOCOL_MISMATCH');
  }
  return { request, subscribe, setToolCallHandler, closed, close };
}
