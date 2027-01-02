import test from 'node:test';
import assert from 'node:assert/strict';
import { createFollowUpGuard, watchFollowUps } from '../src/followup.js';

const msg = (id, text = id, kind = 'user') => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind } });
const rpcMsg = (id, text = id) => ({ ...msg(id, text), source: { kind: 'user', rpcId: `rpc-${id}` } });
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
      // Session appends snapshot the payload, so a queued append never keeps the caller's object.
      append(target, message) { if (fail === target) { fail = undefined; throw new Error('append failed'); } const copy = structuredClone(message); q[target].push(copy); emit(copy); },
      remove(id) { const at = locate(id); if (!at) return false; q[at.target].splice(at.index, 1); return true; },
      splice(target, start, count, inserted) { const copies = inserted.map(message => structuredClone(message)); q[target].splice(start, count, ...copies); copies.forEach(m => emit(m)); },
      replace(id, message) { const at = locate(id); if (!at) return false; const copy = structuredClone(message); q[at.target].splice(at.index, 1, copy); emit(copy); return true; },
      failNextAppend(target = 'next-turn') { fail = target; },
    },
  };
  const ctx = { logger: { warn() {} }, on(name, listener) { (listeners.get(name) ?? listeners.set(name, new Set()).get(name)).add(listener); return () => listeners.get(name).delete(listener); } };
  return { agent, ctx, q, logs, emit, fire, listeners, insert: (target, message) => agent.inbox.append(target, message) };
}

test('queue: routes new user input, restores a failed move, and releases on close', async () => {
  const oldStep = msg('old-step'), oldTurn = msg('old-turn'), model = msg('model', 'context', 'model');
  const h = host({ nextStep: [oldStep], nextTurn: [oldTurn] });
  const w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'queue' });
  let sends = 0;
  w.bind(() => { sends++; return true; });
  h.insert('next-step', msg('a')); h.emit(msg('alien'), {}); h.insert('next-step', model); h.insert('next-step', msg('b'));
  assert.deepEqual(h.q['next-step'], [oldStep, model]);
  assert.deepEqual(h.q['next-turn'], [oldTurn, msg('a'), msg('b')]);
  const steered = msg('steered', 'manual steer');
  steered.content.push({ type: 'image', attachment: { attachmentId: 'img_1', mediaType: 'image/png' } });
  h.insert('next-turn', steered);
  h.agent.inbox.remove(steered.id);
  h.agent.inbox.append('next-step', steered);
  await flush();
  assert.deepEqual(h.q['next-step'], [oldStep, model, steered], 'host steer keeps its attachment and lane');
  assert.deepEqual(h.q['next-turn'], [oldTurn, msg('a'), msg('b')], 'other queued items keep their order');
  assert.equal(sends, 0, 'queue mode never calls the live steer sender');
  assert.equal(w.seal(), undefined, 'queue never exposes a seal wait');
  h.insert('next-step', msg('c'));
  assert.deepEqual(h.q['next-turn'], [oldTurn, msg('a'), msg('b'), msg('c')], 'seal does not affect queue');
  h.agent.inbox.failNextAppend();
  const stuck = msg('stuck');
  h.insert('next-step', stuck);
  assert.deepEqual(h.q['next-step'], [oldStep, model, steered, stuck], 'failed move restored in place');
  assert.deepEqual(h.q['next-turn'], [oldTurn, msg('a'), msg('b'), msg('c')]);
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
  w.bind(m => { seen.push(m.id); return m.id === a.id ? ga.promise : gb.promise; });
  await flush();
  assert.deepEqual(seen, ['a']); assert.deepEqual(h.q['next-step'], [a, b, model]);
  ga.resolve(true); await flush();
  assert.deepEqual(seen, ['a', 'b']);
  assert.deepEqual(h.logs, [{ type: 'user/message', message: a, opts: { surfaceOp: 'append' } }]);
  assert.deepEqual(h.q['next-step'], [b, model]); assert.deepEqual(h.q['next-turn'], []);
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

test('steer: input keeps insertion order across queues, and seal waits only for an in-flight confirmation', async () => {
  const h = host(), a = msg('a'), b = msg('b'), c = msg('c'), ga = gate(), seen = [];
  const w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'steer' });
  w.bind((m, isCurrent) => { seen.push(m.id); assert.equal(isCurrent(m), true); return m.id === a.id ? ga.promise : true; });
  h.insert('next-turn', a); h.insert('next-step', b); h.insert('next-turn', c);
  assert.deepEqual(h.q['next-step'], [a, b, c], 'new input is ordered by insertion, not by queue');
  assert.deepEqual(h.q['next-turn'], []);
  await flush();
  let sealDone = false;
  const sealing = w.seal().then(() => { sealDone = true; });
  assert.deepEqual(seen, ['a'], 'only the in-flight steer was sent');
  await flush();
  assert.equal(sealDone, false, 'seal waits for the in-flight steer confirmation');
  assert.deepEqual(h.logs, []);
  h.insert('next-step', msg('d')); h.insert('next-turn', msg('e'));
  assert.deepEqual(h.q['next-step'], [a, b, c, msg('d'), msg('e')]);
  assert.deepEqual(seen, ['a'], 'sealed watcher starts no new steer');
  ga.resolve(true); await sealing;
  assert.deepEqual(h.logs.map(l => l.message), [a]);
  assert.deepEqual(h.q['next-step'], [b, c, msg('d'), msg('e')]);
  await w.close();

  // A failed in-flight steer keeps its place ahead of every later input.
  const f = host(), x = msg('x'), y = msg('y'), gx = gate();
  const wf = watchFollowUps(f.ctx, { agent: f.agent, mode: 'steer' });
  wf.bind(m => m.id === x.id ? gx.promise : true);
  f.insert('next-turn', x); f.insert('next-step', y);
  assert.deepEqual(f.q['next-step'], [x, y]);
  await flush();
  const failing = wf.seal();
  gx.resolve(false); await failing;
  assert.deepEqual(f.q['next-step'], [x, y]); assert.deepEqual(f.logs, []);
  f.insert('next-turn', msg('z'));
  assert.deepEqual(f.q['next-step'], [x, y, msg('z')]);
  await wf.close();

  // Moving snapshots the message; a later edit still replaces that live queue copy.
  const r = host(), rx = msg('rx'), gr = gate();
  const wr = watchFollowUps(r.ctx, { agent: r.agent, mode: 'steer' });
  wr.bind(() => gr.promise);
  r.insert('next-turn', rx); await flush();
  assert.deepEqual(r.q['next-step'], [rx]);
  r.agent.inbox.replace('rx', msg('rx', 'edited'));
  gr.resolve(true); await flush();
  assert.deepEqual(r.logs, []); assert.deepEqual(r.q['next-step'], [msg('rx', 'edited')]);
  await wr.close();

  // A same-id edit while pending keeps its slot and sends the edited live object.
  const e = host(), ea = msg('ea', 'old'), eb = msg('eb');
  const we = watchFollowUps(e.ctx, { agent: e.agent, mode: 'steer' });
  e.insert('next-step', ea); e.insert('next-step', eb);
  e.agent.inbox.replace('ea', msg('ea', 'edited'));
  const editOrder = [];
  we.bind(m => { editOrder.push(`${m.id}:${m.content[0].text}`); return true; });
  await flush();
  assert.deepEqual(editOrder, ['ea:edited', 'eb:eb']);
  assert.deepEqual(e.logs.map(l => l.message), [msg('ea', 'edited'), eb]);
  await we.close();

  // Editing the in-flight message stops later input from being steered past the replacement.
  const g2 = host(), ga2 = msg('ga', 'old'), gb2 = msg('gb'), gg = gate(), sent = [];
  const wg = watchFollowUps(g2.ctx, { agent: g2.agent, mode: 'steer' });
  let check, bound;
  wg.bind((m, isCurrent) => { bound = m; check = isCurrent; sent.push(m.id); return m.id === 'ga' ? gg.promise : true; });
  g2.insert('next-step', ga2); await flush(); g2.insert('next-step', gb2);
  assert.equal(check(bound), true, 'the bound queue object is current before the edit');
  g2.agent.inbox.replace('ga', msg('ga', 'edited'));
  assert.equal(check(bound), false, 'the edited-away object is no longer current');
  gg.resolve(true); await flush();
  assert.deepEqual(sent, ['ga']);
  assert.deepEqual(g2.q['next-step'], [msg('ga', 'edited'), gb2]);
  assert.deepEqual(g2.logs, []);
  await wg.close();

  // If the next-step move itself fails, the restored input keeps later input behind it.
  const s = host();
  s.agent.inbox.failNextAppend('next-step');
  const ws = watchFollowUps(s.ctx, { agent: s.agent, mode: 'steer' });
  s.insert('next-turn', msg('h')); s.insert('next-step', msg('i'));
  assert.deepEqual(s.q['next-turn'], [msg('h'), msg('i')]); assert.deepEqual(s.q['next-step'], []);
  await ws.close();

  // Cancellation must not leave seal waiting on an unsettled steer.
  const k = host(), kc = new AbortController(), gk = gate();
  const wk = watchFollowUps(k.ctx, { agent: k.agent, mode: 'steer', signal: kc.signal });
  wk.bind(() => gk.promise);
  k.insert('next-step', msg('w')); await flush();
  const cancelling = wk.seal();
  kc.abort(); await cancelling;
  assert.deepEqual(k.q['next-step'], [msg('w')]);
  gk.resolve(false); await wk.close();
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
  const gapHost = msg('host');
  q.insert('next-turn', gapHost);
  assert.deepEqual(q.q['next-turn'], [msg('a'), gapHost]);
  q.agent.inbox.remove(gapHost.id);
  q.agent.inbox.append('next-step', gapHost);
  assert.deepEqual(q.q['next-step'], [gapHost], 'a host steer during the tools gap stays in next-step');
  assert.deepEqual(q.q['next-turn'], [msg('a')]);
  q.fire('session/event', { session: {} }, { type: 'step/end' });
  q.insert('next-step', msg('b'));
  assert.deepEqual(q.q['next-turn'], [msg('a'), msg('b')], 'another session does not release');
  q.fire('session/event', q.agent.session, { type: 'step/end' });
  assert.equal(q.listeners.get('session/event').size, 0); assert.equal(q.listeners.get('agent/inbox/inserted').size, 0);
  q.insert('next-step', msg('after-step'));
  assert.deepEqual(q.q['next-step'], [gapHost, msg('after-step')]); assert.equal(q.q['next-turn'].length, 2);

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

test('close(true) does not register on a dead fiber and releases an existing gap', async () => {
  for (const fiber of [{ isLive: false }, { isDisposed: true }]) {
    const h = host(), w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'queue' });
    h.ctx.fiber = fiber;
    h.ctx.on = () => { throw new Error('NOT_LIVE'); };
    await w.close(true);
    assert.equal(h.listeners.get('agent/inbox/inserted').size, 0);
    assert.equal(h.listeners.has('session/event'), false);
    assert.deepEqual(h.logs, []);
  }
  const h = host(), w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'queue' });
  await w.close(true);
  h.ctx.fiber = { isLive: false };
  await w.close(true);
  assert.equal(h.listeners.get('session/event').size, 0);
  assert.equal(h.listeners.get('agent/inbox/inserted').size, 0);
});

test('non-live initialization leaves all input with the host', async () => {
  for (const fiber of [{ isLive: false }, { isDisposed: true }]) {
    for (const mode of ['queue', 'steer']) {
      const step = rpcMsg('step'), turn = rpcMsg('turn');
      const h = host({ nextStep: [step], nextTurn: [turn] });
      h.ctx.fiber = fiber;
      h.ctx.on = () => { throw new Error('non-live subscription'); };
      const w = watchFollowUps(h.ctx, { agent: h.agent, mode });
      let sends = 0;
      w.bind(() => { sends++; return true; });
      await flush();
      await w.close(true); await w.close();
      assert.equal(sends, 0);
      assert.deepEqual(h.q['next-step'], [step]);
      assert.deepEqual(h.q['next-turn'], [turn]);
      assert.deepEqual(h.logs, []);
    }
  }
});

test('rpc user steers honor the host lane in both modes', { timeout: 1000 }, async () => {
  for (const mode of ['queue', 'steer']) {
    const pre = rpcMsg('pre');
    const manual = rpcMsg('manual');
    manual.content.push({ type: 'image', attachment: { attachmentId: 'img_1', mediaType: 'image/png' } });
    const stay = rpcMsg('stay');
    const h = host({ nextStep: [pre], nextTurn: [manual, stay] });
    const w = watchFollowUps(h.ctx, { agent: h.agent, mode });
    const sent = [];
    w.bind(m => { sent.push(m.id); return true; });
    await flush();
    assert.deepEqual(sent, ['pre'], 'pre-watcher next-step RPC is steered');
    assert.deepEqual(h.q['next-turn'].map(m => m.id), ['manual', 'stay'], 'explicit next-turn stays queued');
    const queued = h.q['next-turn'][0];
    h.agent.inbox.remove(queued.id);
    h.insert('next-step', queued);
    await flush();
    assert.deepEqual(sent, ['pre', 'manual'], 'manual move to next-step is steered');
    h.insert('next-step', rpcMsg('direct'));
    h.insert('next-turn', rpcMsg('queued'));
    await flush();
    assert.deepEqual(sent, ['pre', 'manual', 'direct']);
    assert.deepEqual(h.q['next-turn'].map(m => m.id), ['stay', 'queued'], 'ordinary next-turn RPC stays queued');
    assert.deepEqual(h.logs.map(l => l.message.id), ['pre', 'manual', 'direct']);
    assert.deepEqual(h.logs[1].message.content.at(-1), { type: 'image', attachment: { attachmentId: 'img_1', mediaType: 'image/png' } });
    w.seal();
    h.insert('next-step', rpcMsg('late'));
    await flush();
    assert.deepEqual(sent, ['pre', 'manual', 'direct'], 'post-seal RPC is not sent');
    assert.deepEqual(h.q['next-step'].map(m => m.id), ['late'], 'post-seal RPC stays in next-step');
    assert.deepEqual(h.q['next-turn'].map(m => m.id), ['stay', 'queued']);
    await w.close();
  }
});

test('steer: rejected queue/history writes stop, restore only after removal, and never leak or admit', async () => {
  const cases = [
    { fail: 'remove', thrown: new Error('secret-remove-detail') }, { fail: 'remove', thrown: undefined },
    { fail: 'append', thrown: undefined }, { fail: 'append', thrown: new Error('secret-append-detail') },
    { fail: 'append', thrown: undefined, replace: true },
    { fail: 'append', thrown: undefined, reentrant: true },
    { fail: 'append', thrown: undefined, hold: 'seal' }, { fail: 'append', thrown: undefined, hold: 'close' },
  ];
  for (const c of cases) {
    const manual = msg('manual', 'keep', 'model'), target = rpcMsg('target', 'secret-body'), after = rpcMsg('after');
    target.content.push({ type: 'image', attachment: { attachmentId: 'img_1', mediaType: 'image/png' } });
    const replacement = rpcMsg('target', 'edited'), h = host({ nextStep: [manual, target, after] }), admitted = [], sent = [], notified = [], protectedMessages = [];
    let release, closedError;
    const held = c.hold && new Promise(resolve => { release = resolve; });
    if (c.fail === 'remove') h.agent.inbox.remove = () => { throw c.thrown; };
    else {
      const append = h.agent.session.append;
      h.agent.session.append = (type, message, opts) => {
        if (type !== 'user/message') return append(type, message, opts);
        if (c.replace) h.agent.inbox.splice('next-step', 1, 0, [replacement]);
        throw c.thrown;
      };
    }
    if (c.reentrant) {
      let edited = false;
      h.ctx.on('agent/inbox/inserted', ({ message }) => {
        if (!edited && message.id === 'target') {
          edited = true;
          h.agent.inbox.replace('target', replacement);
        }
      });
    }
    const w = watchFollowUps(h.ctx, { agent: h.agent, mode: 'steer', onAdmitted: id => admitted.push(id), protect: message => protectedMessages.push(message) });
    w.bind(m => { sent.push(m.id); return held ? held.then(() => true) : true; }, error => { notified.push(error); throw new Error('callback failed'); });
    await flush();
    const waiting = c.hold === 'seal' ? w.seal() : c.hold === 'close' ? w.close() : undefined;
    release?.(true);
    if (c.hold === 'seal') await waiting;
    await assert.rejects(c.hold === 'close' ? waiting : w.close(), error => {
      closedError = error;
      assert.equal(error.code, 'CODEX_STEER_UNCONFIRMED');
      assert.deepEqual(error.failure, { message: error.message, code: error.code });
      assert.match(error.message, /CLI already received/);
      assert.match(error.message, /Check pending input and the queue/);
      assert.match(error.message, /without retrying or resending/);
      for (const secret of ['secret-remove-detail', 'secret-append-detail', 'target', 'secret-body']) assert.equal(error.message.includes(secret), false);
      assert.equal('cause' in error, false); return true;
    });
    assert.equal(notified.length, 1); assert.equal(notified[0], closedError);
    assert.deepEqual(sent, ['target']); assert.deepEqual(admitted, []); assert.deepEqual(h.logs, []);
    assert.deepEqual(h.q['next-step'], [manual, c.replace || c.reentrant ? replacement : target, after]);
    assert.equal(protectedMessages.length, c.replace || c.reentrant ? 0 : 1);
    if (!c.replace && !c.reentrant) assert.equal(protectedMessages[0], h.q['next-step'][1]);
    assert.equal(new Set([...h.q['next-step'], ...h.q['next-turn']].map(m => m.id)).size, 3);
  }
});

test('follow-up guard vetoes real claims of an exact queued object and allows user changes', () => {
  const q = { 'next-step': [] }, listeners = new Map();
  const ctx = { on(event, fn) { (listeners.get(event) ?? listeners.set(event, new Set()).get(event)).add(fn); return () => listeners.get(event).delete(fn); } };
  const manual = msg('manual', 'keep', 'model'), target = rpcMsg('target', 'secret-body'), after = rpcMsg('after');
  target.content.push({ type: 'image', attachment: { attachmentId: 'img_1', mediaType: 'image/png' } });
  q['next-step'].push(manual, target, after);
  const agent = { session: { id: 'sess_guard' }, inbox: { get nextStep() { return q['next-step']; }, get nextTurn() { return []; } } };
  const guard = createFollowUpGuard(ctx);
  guard.protect(agent, target);
  const claim = (session, data) => [...(listeners.get('session/before-append') ?? [])].map(fn => fn(session, { type: 'agent/inbox/spliced', data })).find(Boolean);
  const event = { target: 'next-step', start: 1, removedCount: 1, inserted: [] };
  for (let i = 0; i < 2; i++) {
    const veto = claim(agent.session, event);
    assert.equal(veto?.code, 'CODEX_STEER_UNCONFIRMED');
    assert.match(veto.message, /Keep a copy of any attachments, then edit or remove that message before continuing/);
    assert.equal(veto.message.includes('target') || veto.message.includes('secret-body'), false);
  }
  assert.deepEqual(q['next-step'], [manual, target, after]);
  assert.equal(claim({ id: 'other' }, event), undefined);
  assert.equal(claim(agent.session, { ...event, start: 0, removedCount: 1 }), undefined);
  assert.equal(claim(agent.session, { ...event, outcome: 'canceled' }), undefined);
  assert.equal(claim(agent.session, { ...event, inserted: [after] }), undefined);
  q['next-step'].splice(1, 1, rpcMsg('target', 'edited'));
  assert.equal(claim(agent.session, event), undefined);
  guard.dispose();
  assert.equal(listeners.get('session/before-append').size, 0);
});
