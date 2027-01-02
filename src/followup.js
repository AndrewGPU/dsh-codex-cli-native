import { isDeepStrictEqual } from 'node:util';
import { codedError } from './rpc.js';

// Watches input during one generation step: queue moves non-UI next-step input to
// next-turn while owner RPC steers use the shared live path; steer offers newly
// inserted input once bound. seal() leaves all later (and any unsent) input in
// the host's native next-step lane. close(toolsPending) preserves routing across
// the tool gap. The caller creates one watcher per step.
// A confirmed steer whose local queue/history update fails cannot be safely
// retried: the CLI already has it. Keep the report fixed so no message text, id,
// or raw host exception can leak, and reuse the non-retryable steer category.
const unrecordedMessage = 'Codex CLI already received the steering message, but DSH could not update its queue or history. The message and attachments may already have reached the current turn. Check pending input and the queue; this step was stopped without retrying or resending.';
const queuedGuardMessage = 'Codex already received a queued message. Keep a copy of any attachments, then edit or remove that message before continuing.';

/** Refuse real inbox claims of exact queued messages whose confirmed write failed. */
export function createFollowUpGuard(ctx) {
  const guardedSessions = new WeakMap();
  const dispose = typeof ctx?.on === 'function'
    ? ctx.on('session/before-append', (session, event) => {
        if (event?.type !== 'agent/inbox/spliced') return;
        const record = guardedSessions.get(session);
        if (!record) return;
        const data = event.data;
        if (!data || data.outcome !== undefined || !Array.isArray(data.inserted) || data.inserted.length !== 0) return;
        const { target, start, removedCount } = data;
        if ((target !== 'next-step' && target !== 'next-turn') || !Number.isSafeInteger(start) || start < 0
          || !Number.isSafeInteger(removedCount) || removedCount <= 0) return;
        const queue = target === 'next-step' ? record.inbox.nextStep : record.inbox.nextTurn;
        if (!Array.isArray(queue)) return;
        const end = Math.min(start + removedCount, queue.length);
        for (let i = start; i < end; i++) {
          if (record.messages.has(queue[i])) return codedError(queuedGuardMessage, 'CODEX_STEER_UNCONFIRMED');
        }
      })
    : null;
  return {
    protect(agent, message) {
      const session = agent?.session;
      const inbox = agent?.inbox;
      if (!session || !inbox || !message || typeof message.id !== 'string') return;
      let record = guardedSessions.get(session);
      if (!record) {
        record = { inbox, messages: new WeakSet() };
        guardedSessions.set(session, record);
      }
      record.inbox = inbox;
      record.messages.add(message);
    },
    dispose() {
      try { dispose?.(); } catch { /* ignore */ }
    },
  };
}

export function watchFollowUps(ctx, { agent, signal, mode, onAdmitted, protect } = {}) {
  if (mode !== 'queue' && mode !== 'steer') {
    throw new TypeError(`watchFollowUps: invalid mode "${String(mode)}"`);
  }
  if (!ctx || typeof ctx.on !== 'function' || !agent?.inbox) {
    throw new TypeError('watchFollowUps: ctx.on and agent.inbox are required');
  }

  // The owner's UI-origin prompt identity distinguishes an explicit DSH lane choice.
  const isRpcHuman = message => {
    const source = message?.source;
    return source?.kind === 'user'
      && typeof source.rpcId === 'string' && source.rpcId.length > 0
      && source.principal === undefined;
  };

  // Pre-existing non-UI ids start known; handled RPC ids join them to prevent loops.
  const known = new Set();
  for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
    if (!isRpcHuman(message)) known.add(message.id);
  }

  const pending = [];
  let sender;
  let failureCallback;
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
  const isLive = () => ctx.fiber?.isLive !== false && ctx.fiber?.isDisposed !== true;
  // Logs carry neither content nor id: either may be private user text.
  const warn = (text) => {
    try { ctx.logger?.warn?.(text); } catch { /* logging must not change delivery */ }
  };
  const failUnrecorded = (text) => {
    const first = failure === undefined;
    failure ??= codedError(unrecordedMessage, 'CODEX_STEER_UNCONFIRMED');
    stopped = true;
    if (first && typeof failureCallback === 'function') {
      try { failureCallback(failure); } catch { /* reporting must not change recovery or close */ }
    }
    warn(text);
  };
  const notifyProtected = (message) => {
    if (!message || typeof message.id !== 'string' || typeof protect !== 'function') return;
    try { protect(message); } catch { /* host protection is best-effort */ }
  };

  // Restore the exact queued message at its original lane and position without
  // overwriting or duplicating a message the host already owns under that id.
  // Return the host's live queued snapshot, or undefined when nothing was added.
  function restore(message, lane, index) {
    try {
      if ([...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(item => item?.id === message.id)) return;
      if (typeof agent.inbox.splice === 'function') agent.inbox.splice(lane, index, 0, [message]);
      else agent.inbox.append(lane, message);
      const queue = lane === 'next-step' ? agent.inbox.nextStep : agent.inbox.nextTurn;
      const live = queue.find(item => item?.id === message.id);
      return live && isDeepStrictEqual(live, message) ? live : undefined;
    } catch {
      warn('watchFollowUps: failed to restore a queued user message');
    }
  }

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
    let confirmed = false;
    try {
      while (!closed && !stopped && !sealed && !signal?.aborted && sender && pending.length > 0) {
        const message = pending.shift();
        confirmed = false;
        if (!present(message)) continue; // truly withdrawn while waiting
        // An owner RPC steer may not overtake an earlier human next-step item
        // that is still waiting for the host's normal delivery.
        if (isRpcHuman(message)
          && agent.inbox.nextStep.find(item => item?.source?.kind === 'user') !== message) {
          stopped = true;
          return;
        }
        active = message;
        let accepted = false;
        try { accepted = (await sender(message, present)) === true; } catch { /* unconfirmed */ }
        active = undefined;
        if (!accepted) {
          stopped = true; // keep it for the host; offer nothing more this step
          return;
        }
        confirmed = true;
        // A confirmation is settled even if close/abort raced it. Removal and
        // history happen only for this exact object still pending: a replaced
        // or withdrawn message is never deduped or recorded under the old ack.
        if (!present(message)) continue;
        const lane = agent.inbox.nextStep.includes(message) ? 'next-step' : 'next-turn';
        const index = (lane === 'next-step' ? agent.inbox.nextStep : agent.inbox.nextTurn).indexOf(message);
        let removed = false;
        try {
          removed = agent.inbox.remove(message.id) === true;
          if (!removed) continue; // withdrawn by the user: leave it withdrawn
          agent.session.append('user/message', message, { surfaceOp: 'append' });
        } catch {
          // Only a history write after a confirmed removal restores the exact
          // queued message; a rejected removal never resurrects withdrawn input.
          failUnrecorded('watchFollowUps: failed to update a confirmed user message');
          if (removed) notifyProtected(restore(message, lane, index));
          else if (present(message)) notifyProtected(message);
          return;
        }
        if (typeof onAdmitted === 'function') {
          try { onAdmitted(message.id); } catch { /* admission tracking must not change delivery */ }
        }
      }
    } catch {
      if (confirmed) failUnrecorded('watchFollowUps: inbox update failed');
      else {
        stopped = true;
        warn('watchFollowUps: inbox update failed');
      }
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
      restore(message, from, index);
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
    if (isRpcHuman(message)) {
      // An explicit next-turn queue stays queued; do not mark it, so a later
      // host move to next-step is handled once as a fresh steer attempt.
      if (agent.inbox.nextTurn.includes(message)) return;
      known.add(message.id);
      // Respect the host's next-step lane: use the shared steer path before the
      // first block; closed, sealed, stopped or failed input stays with the host.
      if (!closed && !gap && !sealed && !stopped) {
        pending.push(message);
        pump();
      }
      return;
    }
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
    if (closed || gap || signal?.aborted) return;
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
    const live = isLive();
    if (!closed) {
      closed = true;
      sender = undefined; // no further steer RPC
      if (toolsPending && !signal?.aborted && live) {
        gap = true;
        offStep = ctx.on('session/event', (session, event) => {
          if (session === agent.session && event?.type === 'step/end') release();
        });
        signal?.addEventListener?.('abort', onAbort, { once: true });
      } else {
        release();
      }
    } else if ((!toolsPending || !live) && gap) {
      release();
    }
    // Wait only for a confirmation already sent; unsent pending input stays with the host.
    while (running) await running;
    pending.length = 0;
    if (failure !== undefined) throw failure;
  }

  // Pre-watcher next-step RPC input (arrived during preparation) is offered
  // once through the same insertion entry, in queue order.
  if (isLive()) {
    for (const message of agent.inbox.nextStep) {
      if (isRpcHuman(message)) onInserted({ agent, message });
    }
    off = ctx.on('agent/inbox/inserted', onInserted);
  } else {
    closed = true;
  }

  return {
    /** Supply the adapter's `(message) => Promise<boolean> | boolean` steer and an optional failure callback. */
    bind(steer, onFailure) {
      if (closed || sealed) return;
      if (typeof steer !== 'function') throw new TypeError('watchFollowUps: bind requires a steer function');
      failureCallback = typeof onFailure === 'function' ? onFailure : undefined;
      sender = steer;
      pump();
    },
    /** Stop live steering; resolves after an already-started send has settled. */
    seal,
    close,
  };
}
