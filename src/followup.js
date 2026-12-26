// Watches input during one generation step: queue moves next-step to next-turn;
// steer offers newly inserted input once bound until seal(), which leaves all
// later (and any unsent) input in the host's native next-step lane. close(toolsPending)
// preserves routing across the tool gap. The caller creates one watcher per step.
export function watchFollowUps(ctx, { agent, signal, mode, onAdmitted } = {}) {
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
  let active;
  let stopped = false;
  let closed = false;
  let sealed = false;
  // A next-step move failed and its input stayed in next-turn; keep later input behind it.
  let stranded = false;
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
      while (!closed && !stopped && !sealed && !signal?.aborted && sender && pending.length > 0) {
        const message = pending.shift();
        if (!present(message)) continue; // truly withdrawn while waiting
        active = message;
        let accepted = false;
        try { accepted = (await sender(message, present)) === true; } catch { /* unconfirmed */ }
        active = undefined;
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
        if (typeof onAdmitted === 'function') {
          try { onAdmitted(message.id); } catch { /* admission tracking must not change delivery */ }
        }
      }
    } catch {
      stopped = true;
      warn('watchFollowUps: inbox update failed');
    } finally {
      active = undefined;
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
  // Return the live inbox object after the move: the real host snapshots appended
  // messages, so the queued copy is not the object passed to append().
  function move(message, from, to) {
    const index = (from === 'next-step' ? agent.inbox.nextStep : agent.inbox.nextTurn).indexOf(message);
    if (index < 0) return;
    known.add(message.id);
    if (agent.inbox.remove(message.id) !== true) return;
    let landed = to;
    try {
      agent.inbox.append(to, message);
    } catch {
      landed = from;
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
    const queue = landed === 'next-step' ? agent.inbox.nextStep : agent.inbox.nextTurn;
    return queue.find(item => item.id === message.id);
  }

  // New steer input joins next-step at insertion, in order. If that move fails
  // and is restored to next-turn, later input stays behind it in next-turn too.
  function routeSteerInput(message) {
    if (!stranded && agent.inbox.nextTurn.includes(message)) {
      const landed = move(message, 'next-turn', 'next-step');
      if (landed && agent.inbox.nextStep.includes(landed)) return landed;
      stranded = true;
      return landed ?? message;
    }
    if (stranded && agent.inbox.nextStep.includes(message)) {
      return move(message, 'next-step', 'next-turn') ?? message;
    }
    return message;
  }

  function onInserted({ agent: owner, message } = {}) {
    if (signal?.aborted || owner !== agent) return;
    if (!message || message.source?.kind !== 'user' || typeof message.id !== 'string') return;
    // A same-id host edit replaces the queued object in place: keep its pending slot.
    const pendingAt = pending.findIndex(item => item.id === message.id);
    if (pendingAt >= 0) {
      pending[pendingAt] = message;
      return;
    }
    // Editing the message already being sent must not let later pending input pass
    // the replacement the host now owns; the old receipt can never remove it.
    if (active && active.id === message.id) {
      stopped = true;
      return;
    }
    if (known.has(message.id)) return;
    if (!present(message)) return;
    if (mode === 'queue') {
      if (closed && !gap) return;
      // Remember a direct next-turn arrival so a later host steer to next-step
      // is left alone instead of being moved back into the queue.
      known.add(message.id);
      move(message, 'next-step', 'next-turn');
      return;
    }
    if (gap) {
      // Tool gap: only route genuinely new user input; the host still owns delivery.
      routeSteerInput(message);
      return;
    }
    if (closed) return;
    if (sealed) {
      // The host owns next-step after sealing; do not send another steer.
      routeSteerInput(message);
      return;
    }
    const live = routeSteerInput(message);
    known.add(live.id);
    pending.push(live);
    pump();
  }

  // Seal live steering for the rest of this step. Only a send that has already
  // started is awaited: its confirmation is recorded before the step's first
  // visible block may be released. Pending (unsent) input is never removed from
  // the host inbox; new input was already routed to next-step at insertion.
  function seal() {
    if (mode !== 'steer' || closed || gap || signal?.aborted) return;
    if (!sealed) {
      sealed = true;
      sender = undefined; // no further steer RPC, including a later bind
      pending.length = 0;
    }
    const inFlight = running;
    if (!inFlight) return;
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', done);
        resolve();
      };
      signal?.addEventListener?.('abort', done, { once: true });
      if (signal?.aborted) { done(); return; }
      inFlight.then(done, done);
    });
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
      if (closed || sealed) return;
      if (typeof steer !== 'function') throw new TypeError('watchFollowUps: bind requires a steer function');
      sender = steer;
      pump();
    },
    /** Stop live steering; resolves after an already-started send has settled. */
    seal,
    close,
  };
}
