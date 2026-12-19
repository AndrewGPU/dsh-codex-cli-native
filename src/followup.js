// Watches input during one generation step: queue moves next-step to next-turn;
// steer offers newly inserted input once bound, and close(toolsPending) preserves
// routing across the tool gap. The caller creates one watcher per step.
export function watchFollowUps(ctx, { agent, signal, mode } = {}) {
  if (mode !== 'queue' && mode !== 'steer') {
    throw new TypeError(`watchFollowUps: invalid mode "${String(mode)}"`);
  }
  if (!ctx || typeof ctx.on !== 'function' || !agent?.inbox) {
    throw new TypeError('watchFollowUps: ctx.on and agent.inbox are required');
  }

  // Old or already-claimed ids: neither re-delivery nor our own move can loop.
  const known = new Set();
  for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) known.add(message.id);

  const pending = [];
  let sender;
  let running;
  let stopped = false;
  let closed = false;
  let gap = false;
  let failure;
  let off;
  let offStep;

  const present = (message) => agent.inbox.nextTurn.includes(message) || agent.inbox.nextStep.includes(message);
  // Logs carry neither content nor id: either may be private user text.
  const warn = (text) => {
    try { ctx.logger?.warn?.(text); } catch { /* logging must not change delivery */ }
  };

  function release() {
    gap = false;
    if (typeof off === 'function') off();
    off = undefined;
    if (typeof offStep === 'function') offStep();
    offStep = undefined;
    signal?.removeEventListener?.('abort', onAbort);
  }

  function onAbort() {
    release();
  }

  async function run() {
    try {
      while (!closed && !stopped && !signal?.aborted && sender && pending.length > 0) {
        const message = pending.shift();
        if (!present(message)) continue; // withdrawn or replaced while waiting
        let accepted = false;
        try { accepted = (await sender(message)) === true; } catch { /* unconfirmed */ }
        if (!accepted) {
          stopped = true; // keep it for the host; offer nothing more this step
          return;
        }
        // A confirmation is settled even if close/abort raced it. Removal and
        // history happen only for this exact object still pending: a replaced
        // or withdrawn message is never deduped or recorded under the old ack.
        if (!present(message) || agent.inbox.remove(message.id) !== true) continue;
        try {
          agent.session.append('user/message', message, { surfaceOp: 'append' });
        } catch (error) {
          failure = error; // rethrown by close; do not log the message or cause
          stopped = true;
          warn('watchFollowUps: failed to record a confirmed user message');
          return;
        }
      }
    } catch {
      stopped = true;
      warn('watchFollowUps: inbox update failed');
    } finally {
      running = undefined;
    }
  }

  function pump() {
    if (running || closed || stopped || signal?.aborted || !sender || pending.length === 0) return;
    // Run in a microtask so `running` is assigned before run()'s finally clears
    // it, even when every queued message is already withdrawn.
    running = Promise.resolve().then(run);
  }

  // Remove then append in the requested direction; restore in place on failure.
  function move(message, from, to) {
    const index = (from === 'next-step' ? agent.inbox.nextStep : agent.inbox.nextTurn).indexOf(message);
    if (index < 0) return;
    known.add(message.id);
    if (agent.inbox.remove(message.id) !== true) return;
    try {
      agent.inbox.append(to, message);
    } catch {
      // Restore the original position: a failed move loses neither input nor order.
      try {
        if (!present(message)) {
          if (typeof agent.inbox.splice === 'function') agent.inbox.splice(from, index, 0, [message]);
          else agent.inbox.append(from, message);
        }
      } catch {
        warn('watchFollowUps: failed to restore a queued user message');
      }
    }
  }

  function onInserted({ agent: owner, message } = {}) {
    if (signal?.aborted || owner !== agent || known.has(message?.id)) return;
    if (!message || message.source?.kind !== 'user' || typeof message.id !== 'string') return;
    if (gap) {
      // Tool gap: only route genuinely new user input; the host still owns delivery.
      if (!present(message)) return;
      if (mode === 'queue') move(message, 'next-step', 'next-turn');
      else move(message, 'next-turn', 'next-step');
      return;
    }
    if (closed) return;
    if (mode === 'queue') {
      move(message, 'next-step', 'next-turn');
      return;
    }
    if (!present(message)) return;
    known.add(message.id);
    pending.push(message);
    pump();
  }

  async function close(toolsPending = false) {
    if (!closed) {
      closed = true;
      sender = undefined; // no further steer RPC
      if (toolsPending && !signal?.aborted) {
        gap = true;
        offStep = ctx.on('session/event', (session, event) => {
          if (session === agent.session && event?.type === 'step/end') release();
        });
        signal?.addEventListener?.('abort', onAbort, { once: true });
      } else {
        release();
      }
    } else if (!toolsPending && gap) {
      release();
    }
    // Wait only for a confirmation already sent; unsent pending input stays with the host.
    while (running) await running;
    pending.length = 0;
    if (failure !== undefined) throw failure;
  }

  off = ctx.on('agent/inbox/inserted', onInserted);

  return {
    /** Supply the adapter's `(message) => Promise<boolean> | boolean` steer. */
    bind(steer) {
      if (closed) return;
      if (typeof steer !== 'function') throw new TypeError('watchFollowUps: bind requires a steer function');
      sender = steer;
      pump();
    },
    close,
  };
}
