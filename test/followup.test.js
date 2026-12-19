import test from 'node:test';
import assert from 'node:assert/strict';
import { watchFollowUps } from '../src/followup.js';

const msg = (id, text = id, kind = 'user') => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind } });
const flush = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

// Minimal host: two queues with inserted notifications, plus a Session recorder.
function host(initial = {}) {
  const q = { 'next-turn': [...(initial.nextTurn ?? [])], 'next-step': [...(initial.nextStep ?? [])] };
  const listeners = new Map(), logs = [];
  let fail;
  const fire = (name, ...args) => { for (const listener of [...(listeners.get(name) ?? [])]) listener(...args); };
  const emit = (message, owner = agent) => fire('agent/inbox/inserted', { agent: owner, message });
  const locate = id => ['next-turn', 'next-step'].map(target => ({ target, index: q[target].findIndex(m => m.id === id) })).find(x => x.index >= 0);
  const agent = {
    session: { append: (type, message, opts) => logs.push({ type, message, opts }) },
    inbox: {
      get nextTurn() { return q['next-turn']; }, get nextStep() { return q['next-step']; },
      append(target, message) { if (fail === target) throw new Error('append failed'); q[target].push(message); emit(message); },
      remove(id) { const at = locate(id); if (!at) return false; q[at.target].splice(at.index, 1); return true; },
      splice(target, start, count, inserted) { q[target].splice(start, count, ...inserted); inserted.forEach(m => emit(m)); },
      replace(id, message) { const at = locate(id); if (!at) return false; q[at.target].splice(at.index, 1, message); emit(message); return true; },
      failNextAppend() { fail = 'next-turn'; },
    },
  };
  const ctx = { logger: { warn() {} }, on(name, listener) { (listeners.get(name) ?? listeners.set(name, new Set()).get(name)).add(listener); return () => listeners.get(name).delete(listener); } };
  return { agent, ctx, q, logs, emit, fire, listeners, insert: (target, message) => agent.inbox.append(target, message) };
}

test('queue: routes new user input, restores a failed move, and releases on close', async () => {
  const oldStep = msg('old-step'), oldTurn = msg('old-turn'), model = msg('model', 'context', 'model');
  const h = host({ nextStep: [oldStep], nextTurn: [oldTurn] });
  const w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'queue' });
  h.insert('next-step', msg('a')); h.emit(msg('alien'), {}); h.insert('next-step', model); h.insert('next-step', msg('b'));
  assert.deepEqual(h.q['next-step'], [oldStep, model]);
  assert.deepEqual(h.q['next-turn'], [oldTurn, msg('a'), msg('b')]);
  h.agent.inbox.failNextAppend();
  const stuck = msg('stuck');
  h.insert('next-step', stuck);
  assert.deepEqual(h.q['next-step'], [oldStep, model, stuck], 'failed move restored in place');
  assert.deepEqual(h.q['next-turn'], [oldTurn, msg('a'), msg('b')]);
  await w.close(); await w.close();
  assert.equal(h.listeners.get('agent/inbox/inserted').size, 0, 'close is idempotent');
  h.insert('next-step', msg('late'));
  assert.deepEqual(h.q['next-step'].at(-1), msg('late')); assert.deepEqual(h.logs, []);
});

test('steer: waits for bind, confirms one at a time, and leaves failed input to host', async () => {
  const h = host(), a = msg('a'), b = msg('b'), model = msg('model', 'context', 'model');
  const w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'steer' });
  h.insert('next-step', a); h.insert('next-turn', b); h.insert('next-step', model);
  assert.deepEqual(h.logs, []);
  const ga = gate(), gb = gate(), seen = [];
  w.bind(m => { seen.push(m.id); return m === a ? ga.promise : gb.promise; });
  await flush();
  assert.deepEqual(seen, ['a']); assert.deepEqual(h.q['next-step'], [a, model]);
  ga.resolve(true); await flush();
  assert.deepEqual(seen, ['a', 'b']);
  assert.deepEqual(h.logs, [{ type: 'user/message', message: a, opts: { surfaceOp: 'append' } }]);
  assert.deepEqual(h.q['next-turn'], [b]);
  h.emit(a); gb.resolve(true); await flush();
  assert.deepEqual(seen, ['a', 'b']); assert.deepEqual(h.logs.map(l => l.message), [a, b]);
  await w.close();
  for (const reply of [false, 'yes', undefined, new Error('rpc failed')]) {
    const f = host(), wf = watchFollowUps(f.ctx, { agent: f.agent, mode: 'steer' });
    f.insert('next-step', msg('x')); f.insert('next-step', msg('y'));
    let calls = 0;
    wf.bind(async () => { calls++; if (reply instanceof Error) throw reply; return reply; });
    await flush(); await wf.close();
    assert.equal(calls, 1, 'a rejection stops this step');
    assert.deepEqual(f.q['next-step'], [msg('x'), msg('y')]); assert.deepEqual(f.logs, []);
  }
});

test('steer: replacement and abort/close races keep input and never record stale messages', async () => {
  const h = host(), w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'steer' });
  const x = msg('x'), g = gate(), seen = [];
  h.insert('next-step', x);
  w.bind(m => { seen.push(m); return g.promise; });
  await flush(); h.agent.inbox.replace('x', msg('x', 'edited')); g.resolve(true); await flush();
  assert.deepEqual(seen, [x]); assert.deepEqual(h.logs, []);
  assert.deepEqual(h.q['next-step'], [msg('x', 'edited')]);
  await w.close();

  const c = host(), controller = new AbortController();
  const sent = msg('sent'), waiting = msg('waiting'), gc = gate(), ids = [];
  const wc = watchFollowUps(c.ctx, { agent: c.agent, mode: 'steer', signal: controller.signal });
  c.insert('next-step', sent); c.insert('next-step', waiting);
  wc.bind(m => { ids.push(m.id); return gc.promise; });
  await flush(); controller.abort();
  const closing = wc.close(), again = wc.close();
  gc.resolve(true); await Promise.all([closing, again]);
  assert.deepEqual(ids, ['sent']); assert.deepEqual(c.q['next-step'], [waiting]);
  assert.deepEqual(c.logs.map(l => l.message), [sent]);
});

test('close(true): each mode routes new user input until this session emits step/end', async () => {
  const q = host(), wq = watchFollowUps(q.ctx, { agent: q.agent, mode: 'queue' });
  await wq.close(true);
  q.insert('next-step', msg('a'));
  assert.deepEqual(q.q['next-turn'], [msg('a')]); assert.deepEqual(q.q['next-step'], []);
  q.insert('next-turn', msg('host'));
  assert.deepEqual(q.q['next-turn'], [msg('a'), msg('host')]);
  q.fire('session/event', { session: {} }, { type: 'step/end' });
  q.insert('next-step', msg('b'));
  assert.deepEqual(q.q['next-turn'], [msg('a'), msg('host'), msg('b')], 'another session does not release');
  q.fire('session/event', q.agent.session, { type: 'step/end' });
  assert.equal(q.listeners.get('session/event').size, 0); assert.equal(q.listeners.get('agent/inbox/inserted').size, 0);
  q.insert('next-step', msg('after-step'));
  assert.deepEqual(q.q['next-step'], [msg('after-step')]); assert.equal(q.q['next-turn'].length, 3);

  const s = host(), ws = watchFollowUps(s.ctx, { agent: s.agent, mode: 'steer' });
  let sends = 0;
  ws.bind(async () => { sends++; return true; }); await ws.close(true);
  s.insert('next-turn', msg('c')); s.insert('next-step', msg('d'));
  assert.deepEqual(s.q['next-step'], [msg('c'), msg('d')]); assert.deepEqual(s.q['next-turn'], []);
  s.fire('session/event', s.agent.session, { type: 'step/end' });
  assert.equal(s.listeners.get('session/event').size, 0);
  s.insert('next-turn', msg('after-step'));
  assert.deepEqual(s.q['next-step'], [msg('c'), msg('d')]); assert.deepEqual(s.q['next-turn'], [msg('after-step')]);
  assert.equal(sends, 0, 'gap never calls steer'); assert.deepEqual(s.logs, []);
});
