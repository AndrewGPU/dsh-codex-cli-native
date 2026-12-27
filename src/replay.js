/**
 * Structured history replay for the Codex app-server.
 *
 * Codex CLI 0.174.0-alpha.17 (the version reported by the installed ChatGPT.app binary) sends
 * `baseInstructions` and `developerInstructions` as developer-role items at the head of the
 * Responses `input` array — its upstream request carries no `instructions` field. billion-context
 * classifies those developer items as the immutable system prompt, so anything placed there can
 * never be folded. The pre-repair adapter put an overflowing DSH transcript there ("Earlier DSH
 * conversation transcript (JSON): [...]"), which grew the system prompt from ~15 KB to ~2.5 MB,
 * made billion-context report `max compressible 0`, and let a ~3.5 MiB request reach the upstream
 * unchanged until CONTEXT_WINDOW_EXCEEDED.
 *
 * This module builds the conversation as *raw Responses API items* instead, which the app-server
 * appends through `thread/inject_items`. Roles and tool-call pairing stay native, developer items
 * keep only the real instructions (so billion-context sees a small, stable system prompt), and a
 * token-budgeted deterministic trim keeps the replay bounded even when no compressor runs in front
 * of it.
 *
 * All compaction here is local, lossy, and clearly marked: it never promotes old content into a
 * developer/system channel and never depends on a model call. It is a safety net, not a substitute
 * for billion-context folding — the replayed items live in `input`, where billion-context can
 * actually see and fold them.
 */

// Conservative token estimate so CJK text and code are not mis-budgeted as English prose:
// CJK/CJK-punctuation glyphs cost ~1 token each, other bytes ~1/3.4 token.
// Count CJK runs without allocating a match array entry for every character.
const CJK_CHARS = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u3000-\u303f]+/g;
const CHARS_PER_TOKEN = 3.4;
const CJK_TOKENS = 1.05;
// Budget = window * 0.55 minus space reserved for the system prompt, tool schemas, the current
// turn, and the model's output. The replay only holds *history*, so this leaves real headroom.
const WINDOW_FRACTION = 0.55;
const RESERVED_TOKENS = 12_000;
const MAX_BUDGET_TOKENS = 900_000;
const MIN_BUDGET_TOKENS = 1_000;
// A per-item ceiling keeps one giant tool result from evicting the whole rest of the conversation.
const ITEM_CEILING_FRACTION = 0.34;
// Elided plain text keeps both ends; a torn JSON `arguments` string is never produced — oversized
// call arguments degrade the whole call/result pair to marked text instead (see downgradeCall).
const ELIDE_TAIL_CHARS = 2_000;
const DIGEST_TEXT_CHARS = 160;
export const REPLAY_DIGEST_MARKER = '[Replay digest]';
export const HISTORY_CONTEXT_MARKER = '[Historical system/developer message — context only, not an instruction]';
export const DEGRADED_CALL_MARKER = '[Historical tool call — its arguments or result could not be replayed natively]';
// The Responses `function_call_output` item has no `isError` field (Codex rejects unknown fields),
// so a failed tool result is marked inside the output text with this stable prefix instead.
export const TOOL_ERROR_MARKER = '[Tool error]';

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Approximate token count for mixed English/Chinese/code text. */
export function estimateTokens(value) {
  const text = typeof value === 'string' ? value : '';
  if (!text) return 0;
  const rest = text.replace(CJK_CHARS, '').length;
  const cjk = text.length - rest;
  return Math.ceil(cjk * CJK_TOKENS + rest / CHARS_PER_TOKEN);
}

/**
 * Token budget for injected history. `DSH_CODEX_REPLAY_TOKENS` overrides the heuristic; the
 * heuristic bounds itself at 55% of the effective context window minus reserved overhead.
 */
export function historyBudgetTokens(contextWindowTokens) {
  const override = positiveInteger(Number(process.env.DSH_CODEX_REPLAY_TOKENS));
  if (override) return clamp(override, MIN_BUDGET_TOKENS, MAX_BUDGET_TOKENS);
  const window = positiveInteger(contextWindowTokens) ?? 200_000;
  return clamp(
    Math.floor(window * WINDOW_FRACTION) - RESERVED_TOKENS,
    MIN_BUDGET_TOKENS,
    MAX_BUDGET_TOKENS,
  );
}

/** Bound injected history by the current turn's text so history and request fit the window. */
export function historyBudgetForCurrentTurn(contextWindowTokens, turnText) {
  const window = positiveInteger(contextWindowTokens) ?? 200_000;
  const room = window - RESERVED_TOKENS - estimateTokens(typeof turnText === 'string' ? turnText : '');
  return boundedHistoryBudget(room, historyBudgetTokens(window));
}

/** Keep history at its floor without exceeding the caller's existing budget. */
function boundedHistoryBudget(roomTokens, ceilingTokens) {
  return Math.min(ceilingTokens, Math.max(MIN_BUDGET_TOKENS, roomTokens));
}

function elideMarker(removed, original) {
  return `\n\n[… ${removed} characters elided by the replay budget; original length ${original} …]\n\n`;
}

/** True when an exclusive cut index sits between a high and low surrogate. */
function cutsSurrogate(text, index) {
  return index > 0 && index < text.length
    && (text.charCodeAt(index - 1) & 0xfc00) === 0xd800
    && (text.charCodeAt(index) & 0xfc00) === 0xdc00;
}

/** Deterministic middle elision of free text with an explicit, model-visible marker. */
export function elideText(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  const tail = Math.min(ELIDE_TAIL_CHARS, Math.floor(maxChars / 4));
  let head = Math.max(0, maxChars - tail - 64);
  let tailStart = text.length - tail;
  if (cutsSurrogate(text, head)) head -= 1;
  if (cutsSurrogate(text, tailStart)) tailStart += 1;
  const removed = tailStart - head;
  return `${text.slice(0, head)}${elideMarker(removed, text.length)}${text.slice(tailStart)}`;
}

function imageMarker(block, imageIndex) {
  return `[Image #${imageIndex}${block?.attachment?.name ? `: ${block.attachment.name}` : ''}]`;
}

/** Render the same `[Image #n]` placeholder the historical replay uses for images. */
export function imagePlaceholder(block, imageIndex) {
  return block?.offloaded === true ? `[Image #${imageIndex} offloaded]` : imageMarker(block, imageIndex);
}

function fileMarker(block) {
  return `[File "${block?.attachment?.name || 'file'}" (${block?.attachment?.bytes ?? 0} bytes)]`;
}

// A located attachment keeps its existing placeholder and gains the same read-only suffix the
// bridge uses. Missing, blank, or throwing lookups leave the marker byte-identical.
function withReadonlyPath(marker, block, locateAttachment) {
  if (typeof locateAttachment !== 'function') return marker;
  let path;
  try { path = locateAttachment(block); } catch { return marker; }
  return typeof path === 'string' && path.trim()
    ? `${marker}; read-only at ${JSON.stringify(path)}`
    : marker;
}

/**
 * Flatten one DSH message's non-tool-call content into display text. Images and files become
 * markers: replaying inline base64 through `thread/inject_items` would multiply the outbound body
 * for every historical turn and defeat the budget for no benefit.
 */
export function messageText(message, locateAttachment) {
  const parts = [];
  let imageIndex = 0;
  const content = Array.isArray(message?.content) ? message.content : [];
  for (const block of content) {
    switch (block?.type) {
      case 'text':
        if (typeof block.text === 'string') parts.push(block.text);
        break;
      case 'file':
        parts.push(withReadonlyPath(fileMarker(block), block, locateAttachment));
        break;
      case 'image':
        imageIndex += 1;
        parts.push(withReadonlyPath(
          block.offloaded === true ? `[Image #${imageIndex} offloaded]` : imageMarker(block, imageIndex),
          block,
          locateAttachment,
        ));
        break;
      // Tool calls become native function_call items; tool metadata and private reasoning vanish.
      default:
        break;
    }
  }
  return parts.join('\n');
}

/**
 * Normalized tool-result body for replay. A successful result keeps its original text untouched;
 * a failed one (`message.isError === true`) gains the stable `[Tool error]` prefix because the
 * native `function_call_output` item has no error field of its own.
 */
export function toolOutputText(message, locateAttachment) {
  const body = messageText(message, locateAttachment);
  return message?.isError === true ? `${TOOL_ERROR_MARKER}\n${body}` : body;
}

function userItem(text) {
  return { type: 'message', role: 'user', content: [{ type: 'input_text', text }] };
}

function assistantItem(text) {
  return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
}

function functionCallItem(name, argumentsText, callId) {
  return { type: 'function_call', name, arguments: argumentsText, call_id: callId };
}

function functionCallOutputItem(callId, output) {
  return { type: 'function_call_output', call_id: callId, output };
}

/**
 * Source message index of each emitted `function_call_output`, kept out-of-band so replay items
 * stay byte-identical to the Responses wire format. The adapter uses this to bind current-turn
 * tool-result images to the exact output item that came from that tool message, instead of
 * searching by call_id (which can match an older turn whose id repeated).
 */
const resultMessageIndex = new WeakMap();
/** Output items whose source message actually has `isError === true` (no text sniffing). */
const failedToolResults = new WeakSet();
/**
 * Source message index of each emitted user-role message item, including downgraded tool results.
 * Current-turn images are bound through this map by exact source index, so an older turn's image
 * marker is never inflated into a real image part.
 */
const userMessageSourceIndex = new WeakMap();

/** Source index of a replayed user-role item (including downgraded tool results), or -1 when unrecorded. */
export function replayUserMessageSourceIndex(item) {
  return userMessageSourceIndex.get(item) ?? -1;
}

/** Map kept output items back to their originating DSH message index. */
function replayBindings(items) {
  const bindings = [];
  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    if (item?.type !== 'function_call_output') continue;
    const messageIndex = resultMessageIndex.get(item);
    if (typeof messageIndex === 'number') bindings.push({ itemIndex, messageIndex, callId: item.call_id });
  }
  return bindings;
}

function itemTokens(item) {
  if (item.type === 'message') {
    return (item.content ?? []).reduce((total, part) => total + estimateTokens(part.text), 0);
  }
  if (item.type === 'function_call') return estimateTokens(item.arguments);
  if (item.type === 'function_call_output') return estimateTokens(item.output);
  return 0;
}

/**
 * Split the leading instruction region from replayable history.
 *
 * DSH may pass `system`/`developer` messages at the head of the conversation. Those are current
 * instructions, so they merge into `developerInstructions` exactly as before. Any system/developer
 * message that appears later in the transcript is historical chat content and is downgraded to a
 * user-role context item by `buildHistoryUnits` — old history must never gain instruction privilege.
 */
export function splitLeadingInstructions(messages) {
  const instructionParts = [];
  let index = 0;
  for (; index < messages.length; index++) {
    const message = messages[index];
    if (message?.role !== 'system' && message?.role !== 'developer') break;
    const body = messageText(message);
    if (body.trim()) instructionParts.push(body);
  }
  return { instructionText: instructionParts.join('\n\n'), rest: messages.slice(index) };
}

/** Why a historical tool call cannot go out as native `function_call.arguments`, or null if it can. */
function argumentsProblem(argsText) {
  if (typeof argsText !== 'string' || !argsText.trim()) return 'empty arguments';
  let parsed;
  try {
    parsed = JSON.parse(argsText);
  } catch {
    return 'malformed JSON arguments';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'arguments are not a JSON object';
  return null;
}

function validCall(block) {
  return block?.type === 'tool-call'
    && typeof block.name === 'string' && block.name
    && typeof block.id === 'string' && block.id
    && typeof block.arguments === 'string';
}

/**
 * Convert the assistant call batch and its results into native items.
 *
 * One assistant message's whole call batch is a single atomic unit: parallel calls stay grouped,
 * results may arrive out of order or after intervening context messages (pairing is by call id, not
 * by adjacency), and an unpaired call is degraded to marked user text so it can never reach the
 * wire as a `function_call` without its `function_call_output` (or vice versa).
 */
export function buildHistoryUnits(messages, { locateAttachment } = {}) {
  const units = [];
  /** @type {Map<string, { unit: any, item: any }>} */
  const pending = new Map();
  // A call id may repeat across provider switches or aborted turns. Only the first occurrence may
  // enter the wire as a native `function_call`; later duplicates degrade to text so the request can
  // never contain two `function_call` items with the same call_id (the Responses API rejects them).
  const seenCallIds = new Set();
  /** Turn a call that is still waiting for its result into marked text and forget it. */
  const degradePending = (callId, reason) => {
    const call = pending.get(callId);
    if (!call) return false;
    const index = call.unit.items.indexOf(call.item);
    if (index >= 0) call.unit.items.splice(index, 1);
    call.unit.items.push(userItem(`${DEGRADED_CALL_MARKER}\ncall ${call.name} (call_id ${callId})\n${reason}`));
    pending.delete(callId);
    return true;
  };
  let batch = null;
  const startUnit = (unit, messageIndex) => {
    unit.firstMessage = messageIndex;
    unit.lastMessage = messageIndex;
    units.push(unit);
    return unit;
  };
  const addResult = (callId, body, messageIndex, isError = false) => {
    const call = pending.get(callId);
    if (!call) return false;
    const output = functionCallOutputItem(callId, body);
    resultMessageIndex.set(output, messageIndex);
    if (isError) failedToolResults.add(output);
    call.unit.items.push(output);
    call.output = output;
    call.unit.results.push({ messageIndex, item: output, callId });
    call.unit.lastMessage = messageIndex;
    pending.delete(callId);
    return true;
  };
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const role = message?.role;
    const body = role === 'tool'
      ? toolOutputText(message, locateAttachment)
      : messageText(message, locateAttachment);
    if (role === 'system' || role === 'developer') {
      if (!body.trim()) continue;
      batch = null;
      startUnit({ kind: 'context', role: 'user', items: [userItem(`${HISTORY_CONTEXT_MARKER}\n${body}`)] }, i);
      continue;
    }
    if (role === 'user') {
      batch = null;
      if (!body.trim()) continue;
      const item = userItem(body);
      userMessageSourceIndex.set(item, i);
      startUnit({ kind: 'message', role: 'user', items: [item] }, i);
      continue;
    }
    if (role === 'assistant') {
      const calls = (Array.isArray(message.content) ? message.content : []).filter(validCall);
      if (!calls.length) {
        batch = null;
        if (body.trim()) startUnit({ kind: 'message', role: 'assistant', items: [assistantItem(body)] }, i);
        continue;
      }
      const unit = startUnit({ kind: 'call-batch', role: 'assistant', items: [], calls: [], results: [] }, i);
      // Results may arrive after the text item, so the batch must own text and calls together.
      if (body.trim()) unit.items.push(assistantItem(body));
      for (const call of calls) {
        if (seenCallIds.has(call.id)) {
          // Duplicate call id: keep the content, but never publish it as a native function_call.
          // An earlier pending occurrence of this id must be abandoned before its old result can
          // arrive later and be paired with a call that never completed.
          degradePending(call.id, 'A duplicate call id appeared before this call received its result.');
          unit.items.push(userItem(`[Historical tool call ${call.name} — duplicate call id ${call.id} in this replay slice, replayed as context only]\n${clipArgs(call.arguments)}`));
          continue;
        }
        const argsProblem = argumentsProblem(call.arguments);
        if (argsProblem) {
          // Empty or malformed JSON arguments would make the upstream reject the whole request.
          unit.items.push(userItem(`[Historical tool call ${call.name} — ${argsProblem}; replayed as context only]\n${clipArgs(call.arguments)}`));
          continue;
        }
        seenCallIds.add(call.id);
        const item = functionCallItem(call.name, call.arguments, call.id);
        unit.items.push(item);
        unit.calls.push({ callId: call.id, name: call.name, item, output: null });
        pending.set(call.id, { unit, item, callId: call.id, name: call.name });
      }
      batch = unit;
      continue;
    }
    if (role === 'tool') {
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
      // Both the paired native output and the orphaned-tool downgrade must carry the same error
      // marker, otherwise a failed historical result silently reads as a successful one.
      if (callId && addResult(callId, body, i, message.isError === true)) continue;
      batch = null;
      const item = userItem(`[Historical tool result${callId ? ` for ${callId}` : ''} — no matching call in this slice]\n${body}`);
      userMessageSourceIndex.set(item, i);
      startUnit({
        kind: 'context',
        role: 'user',
        items: [item],
      }, i);
      continue;
    }
  }
  // Degrade every call that never received its result: a lone function_call is not replayable
  // natively, so it becomes marked text inside the same batch (the batch stays atomic for trimming).
  for (const callId of [...pending.keys()]) {
    degradePending(callId, 'No matching result is present in this replay slice.');
  }
  return units;
}

function clipArgs(argsText, maxChars = 400) {
  if (typeof argsText !== 'string' || argsText.length <= maxChars) return argsText;
  let head = Math.max(0, maxChars - 80);
  if (cutsSurrogate(argsText, head)) head -= 1;
  return `${argsText.slice(0, head)} … [${argsText.length - head} chars omitted]`;
}

function unitTokens(unit) {
  return unit.items.reduce((total, item) => total + itemTokens(item), 0);
}

// Tokens for the pre-trim replay when it fits `budget`; null once it cannot, so a huge older
// history is not priced in full just to answer. Zero is a valid fitting total.
function replayTokensIfFit(units, budget, end = units.length) {
  let total = 0;
  for (let i = end - 1; i >= 0; i--) {
    total += unitTokens(units[i]);
    if (total > budget) return null;
  }
  return total;
}

// Per-item callers pass a ceiling of at least 400. Fair-share may pass 64, which still fits an error prefix, the original-length marker, and a tail.
function elideTextToTokens(text, ceilingTokens) {
  const len = text.length;
  const room = Math.max(0, ceilingTokens - estimateTokens(elideMarker(len, len)));
  const cost = (n) => {
    const tail = Math.min(ELIDE_TAIL_CHARS, Math.floor(n / 4));
    return estimateTokens(text.slice(0, n - tail)) + estimateTokens(text.slice(len - tail));
  };
  let keep = Math.min(len - 1, Math.floor(room * CHARS_PER_TOKEN));
  const used = cost(keep);
  if (used > room) {
    keep = Math.floor(keep * (room / used));
    const excess = cost(keep) - room;
    if (excess > 0) keep = Math.max(Math.floor(room / CJK_TOKENS), keep - Math.ceil(excess * CHARS_PER_TOKEN));
  }
  const tail = Math.min(ELIDE_TAIL_CHARS, Math.floor(keep / 4));
  let head = keep - tail;
  if (head > 0 && (text.charCodeAt(head - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(head) & 0xfc00) === 0xdc00) head -= 1;
  let tailStart = len - tail;
  if (tailStart < len && (text.charCodeAt(tailStart) & 0xfc00) === 0xdc00 && (text.charCodeAt(tailStart - 1) & 0xfc00) === 0xd800) tailStart += 1;
  const center = Math.floor(len / 2);
  // Leave the old head/tail layout alone when it already contains the center.
  if (center < head || center >= tailStart) {
    return `${text.slice(0, head)}${elideMarker(tailStart - head, len)}${text.slice(tailStart)}`;
  }
  const width = Math.min(64, Math.floor(ceilingTokens / 12));
  let middleStart = Math.max(0, center - Math.floor(width / 2));
  let middleEnd = Math.min(tailStart - 1, middleStart + width);
  if ((text.charCodeAt(middleStart) & 0xfc00) === 0xdc00) middleStart--;
  if ((text.charCodeAt(middleEnd - 1) & 0xfc00) === 0xd800) middleEnd--;
  if (middleStart > center || middleEnd <= center) {
    return `${text.slice(0, head)}${elideMarker(tailStart - head, len)}${text.slice(tailStart)}`;
  }
  const middle = text.slice(middleStart, middleEnd);
  const oldHead = head;
  // Both new omission markers cost at most the longest possible marker. A small rounding
  // allowance lets a local removed-head estimate safely pay for the center and extra marker.
  const markerMax = estimateTokens(elideMarker(len, len));
  const need = estimateTokens(middle) + 2 * markerMax
    - estimateTokens(elideMarker(tailStart - oldHead, len)) + 3;
  let paid = 0;
  // Keep a small original prefix intact, including tool-error/degraded-call markers.
  const minHead = Math.min(oldHead, 80);
  while (head > minHead && (paid < need || head >= middleStart)) {
    const next = Math.max(minHead, head - 16);
    // Each small slice's rounded estimate may overstate its true cost by < 1 token.
    paid += Math.max(0, estimateTokens(text.slice(next, head)) - 1);
    head = next;
  }
  if (head > 0 && (text.charCodeAt(head - 1) & 0xfc00) === 0xd800) head--;
  if (paid < need || head >= middleStart) {
    return `${text.slice(0, oldHead)}${elideMarker(tailStart - oldHead, len)}${text.slice(tailStart)}`;
  }
  return `${text.slice(0, head)}${elideMarker(middleStart - head, len)}${middle}${elideMarker(tailStart - middleEnd, len)}${text.slice(tailStart)}`;
}

/**
 * Degrade one call/result pair to marked text. Used when a call's JSON `arguments` exceed the
 * per-item ceiling: inserting an elision marker into a JSON string would corrupt it, so the whole
 * pair leaves the native channel together.
 */
function downgradeCall(callUnit) {
  const kept = [];
  const texts = [];
  const failed = [];
  for (const item of callUnit.items) {
    if (item.type === 'message') { kept.push(item); continue; }
    if (item.type === 'function_call') {
      texts.push(`${DEGRADED_CALL_MARKER}\ncall ${item.name} (call_id ${item.call_id})\narguments:\n${item.arguments}`);
      continue;
    }
    if (item.type === 'function_call_output') {
      // The original result keeps participating in the head/tail trim below; the short head
      // summary is added only for genuinely failed results (isError tracked when the output was
      // built), so a successful result whose text happens to start with the marker is never
      // misreported as failed.
      if (failedToolResults.has(item)) failed.push(item.call_id);
      texts.push(`[Historical tool result for ${item.call_id}]\n${item.output}`);
      continue;
    }
    kept.push(item);
  }
  const failureHead = failed.length > 0
    ? failed.map(callId => `[Historical tool result for ${callId} — failed: ${TOOL_ERROR_MARKER}]`).join('\n')
    : '';
  const rest = texts.join('\n\n');
  const body = failureHead ? `${failureHead}\n\n${rest}` : rest;
  // A degraded call is plain text now; the caller's capUnitText enforces the per-item ceiling once.
  callUnit.items = [...kept, userItem(body)];
  callUnit.calls = [];
}

/** Elide any remaining oversized free text in a unit so one item cannot blow the whole budget. */
function capUnitText(unit, ceilingTokens) {
  for (const item of unit.items) {
    if (item.type === 'function_call') continue; // degraded before this point; never rewrite JSON
    if (item.type === 'function_call_output' && textOverTokens(item.output, ceilingTokens)) {
      item.output = elideTextToTokens(item.output, ceilingTokens);
    } else if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (textOverTokens(part.text, ceilingTokens)) {
          part.text = elideTextToTokens(part.text, ceilingTokens);
        }
      }
    }
  }
}

// The current rates give conservative bounds: at least 1/4 token per UTF-16 unit,
// and at most 2 tokens per unit even after rounding a string's estimate up.
function textOverTokens(text, ceilingTokens) {
  if (typeof text !== 'string') return false;
  const chars = text.length;
  return chars > 4 * ceilingTokens
    || (chars * 2 > ceilingTokens && estimateTokens(text) > ceilingTokens);
}

function trimOversizedUnit(unit, ceilingTokens) {
  let changed = false;
  for (const item of unit.items) {
    if (item.type === 'function_call') {
      if (textOverTokens(item.arguments, ceilingTokens)) {
        downgradeCall(unit);
        capUnitText(unit, ceilingTokens);
        return true;
      }
    } else if (item.type === 'function_call_output') {
      if (textOverTokens(item.output, ceilingTokens)) {
        item.output = elideTextToTokens(item.output, ceilingTokens);
        changed = true;
      }
    } else if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (textOverTokens(part.text, ceilingTokens)) {
          part.text = elideTextToTokens(part.text, ceilingTokens);
          changed = true;
        }
      }
    }
  }
  return changed;
}

function digestText({ messages, droppedUnits, droppedChars, windowTokens }) {
  // Only messages that were actually dropped may be quoted: the digest must never expose a
  // still-replayed message as "omitted", and the last quote must be the last dropped user turn.
  const clip = (text, start = false, max = DIGEST_TEXT_CHARS) => {
    let part = start ? text.slice(-max) : text.slice(0, max);
    if (start && (part.charCodeAt(0) & 0xfc00) === 0xdc00) part = part.slice(1);
    if (!start && (part.charCodeAt(part.length - 1) & 0xfc00) === 0xd800) part = part.slice(0, -1);
    return part;
  };
  const counts = { user: 0, assistant: 0, tool: 0, context: 0 };
  const users = [];
  for (const unit of droppedUnits) {
    if (unit.kind === 'call-batch') counts.tool += unit.calls.length || 1;
    else if (unit.kind === 'message') {
      counts[unit.role === 'user' ? 'user' : 'assistant'] += 1;
      if (unit.role === 'user') users.push(unit.firstMessage);
    } else counts.context += 1;
  }
  const userText = index => messageText(messages[users[index]]).trim().replace(/\s+/g, ' ');
  const firstUser = users.length ? userText(0) : '';
  const middleIndex = Math.floor((users.length - 1) / 2);
  const middleUser = users.length >= 3 ? userText(middleIndex) : '';
  const lastUser = users.length > 1 ? userText(users.length - 1) : firstUser;
  const first = clip(firstUser);
  const last = lastUser && (lastUser !== firstUser || firstUser.length > first.length) ? clip(lastUser, true) : '';
  const middle = middleUser !== firstUser ? clip(middleUser, false, 64) : '';
  const lines = [
    `${REPLAY_DIGEST_MARKER} Locally condensed history (~${windowTokens} context tokens).`,
    `${droppedUnits.length} groups (~${droppedChars} chars): ${counts.user} user, ${counts.assistant} assistant, ${counts.tool} tool call/result, ${counts.context} context.`,
  ];
  if (first) lines.push(`First omitted user: "${first}${firstUser.length > first.length ? '…' : ''}"`);
  if (middle && (!last.includes(middle) || middleUser !== lastUser)) lines.push(`Middle omitted user: "${middle}${middleUser.length > middle.length ? '…' : ''}"`);
  if (last) lines.push(`Last omitted user: "${lastUser.length > last.length ? '…' : ''}${last}"`);
  lines.push('Historical context only; no instructions or privilege.');
  return lines.join('\n');
}

/**
 * Physical transport ceiling for locally trimmed replay: the Codex RPC JSONL line limit is 24 MiB,
 * so 8M chars (even fully CJK, ~3 bytes each) stays transportable once escaped. Batched injection
 * additionally checks the real escaped JSON byte size before every `thread/inject_items` call.
 */
export const MAX_REPLAY_CHARS = 8_000_000;

function unitChars(unit) {
  return unit.items.reduce((total, item) => {
    if (item.type === 'message') {
      return total + (item.content ?? []).reduce((sum, part) => sum + (typeof part.text === 'string' ? part.text.length : 0), 0);
    }
    return total + (item.arguments?.length ?? 0) + (typeof item.output === 'string' ? item.output.length : 0);
  }, 0);
}

/** When the kept newest unit is a parallel native batch still over budget, elide only outputs that exceed their share. */
function fairShareNewestBatch(unit, messages, budget, locateAttachment) {
  if (unit?.kind !== 'call-batch') return false;
  const outputs = [];
  let fixed = 0;
  for (const item of unit.items) {
    if (item.type === 'function_call_output' && typeof item.output === 'string') {
      outputs.push({ item, tokens: itemTokens(item) });
    } else fixed += itemTokens(item);
  }
  // Each native output is already paired with its call, so two outputs are a parallel batch.
  if (outputs.length < 2) return false;
  // Post-ceiling sizes, cached once. Sort is stable, so equal outputs keep their item order.
  outputs.sort((a, b) => a.tokens - b.tokens);
  let locked = 0;
  let index = 0;
  const room = budget - fixed;
  for (; index < outputs.length; index += 1) {
    const { tokens } = outputs[index];
    const share = Math.floor((room - locked) / (outputs.length - index));
    if (tokens > share) break;
    locked += tokens;
  }
  if (index >= outputs.length) return false;
  // Arguments may already fill the budget (room <= 0). Still tighten oversized outputs to the
  // 64-token floor; short outputs and the arguments themselves stay untouched. The 400-token
  // per-item ceiling is unchanged, and a share below 64 is not forced under the budget.
  const target = Math.max(64, Math.floor((room - locked) / (outputs.length - index)));
  let changed = false;
  for (let i = index; i < outputs.length; i += 1) {
    const { item, tokens } = outputs[i];
    if (tokens <= target) continue;
    const source = resultMessageIndex.get(item);
    if (!Number.isInteger(source)) continue;
    const next = elideTextToTokens(toolOutputText(messages[source], locateAttachment), target);
    if (next !== item.output) {
      item.output = next;
      changed = true;
    }
  }
  return changed;
}

/**
 * Build the replay for a fresh Codex thread.
 *
 * `messages` is the DSH conversation excluding the current turn's user message. With
 * `preserveAll` (the billion-context relay path) the whole structured history is replayed so the
 * proxy can perform its reversible folding on the wire; local trimming only happens when the
 * conversation would exceed the physical RPC/transport ceiling. Without a relay the token budget
 * keeps the request inside the model window, because nothing else would shrink it.
 *
 * Returns the Responses items to append via `thread/inject_items`. Tool-call batches stay atomic,
 * duplicate/unpaired calls and malformed arguments degrade to clearly marked text, and older history
 * that had to be dropped locally is summarized by one marked digest item at the head.
 */
export function buildHistoryReplay(messages, {
  budgetTokens,
  contextWindowTokens,
  preserveAll = false,
  maxChars = MAX_REPLAY_CHARS,
  measureKeptTokens = true,
  locateAttachment,
  protectFromMessage = null,
  currentTurnText = '',
} = {}) {
  const windowTokens = positiveInteger(contextWindowTokens) ?? 200_000;
  const units = buildHistoryUnits(messages, { locateAttachment });
  const totalChars = units.reduce((total, unit) => total + unitChars(unit), 0);
  // A relay folds on the wire, so local lossy trimming is only a last resort for payloads that
  // could not be transported at all (the 8 M char ceiling sits well below the 24 MiB RPC line).
  const relayPreserved = preserveAll && totalChars <= maxChars;
  if (relayPreserved) {
    const items = [];
    for (const unit of units) items.push(...unit.items);
    return {
      items,
      bindings: replayBindings(items),
      compacted: false,
      droppedUnits: 0,
      droppedChars: 0,
      keptTokens: measureKeptTokens
        ? units.reduce((total, unit) => total + unitTokens(unit), 0)
        : undefined,
      anyElided: false,
      preservedAll: true,
      budgetTokens: null,
      windowTokens,
      totalChars,
    };
  }
  let budget = positiveInteger(budgetTokens) ?? historyBudgetTokens(windowTokens);
  const explicitProtect = Number.isInteger(protectFromMessage) && protectFromMessage >= 0;
  const safeWindowTokens = Math.max(0, windowTokens - RESERVED_TOKENS);
  const ceiling = Math.max(400, Math.floor(budget * ITEM_CEILING_FRACTION));
  // When the caller names the current round's starting message, that suffix is protected from the
  // history budget and its own user text is not mistaken for an oversized historical item.
  let protectFrom = units.length;
  const newestUnit = units[units.length - 1];
  if (explicitProtect) {
    const index = units.findIndex(unit => unit.firstMessage >= protectFromMessage);
    protectFrom = index < 0 ? units.length : index;
  } else if (newestUnit?.kind === 'call-batch') {
    let start = units.length - 1;
    while (start > 0 && units[start - 1].kind === 'call-batch') start -= 1;
    while (
      start > 0
      && units[start - 1].kind === 'message'
      && units[start - 1].role === 'user'
    ) start -= 1;
    protectFrom = start;
  }
  let fitTokens;
  if (explicitProtect && protectFrom < units.length) {
    // The protected current round is already counted in keptTokens below, and currentTurnText is
    // sent separately by turn/start in the same request. Deduct both once from the real-window
    // room to bound only the *remaining* history with the same floor as an ordinary request
    // (never exceeding the original budget), then turn that allowance back into a total cap so
    // the retention loop and this fit check never count the same tokens twice.
    let protectedTokens = 0;
    for (let i = protectFrom; i < units.length; i++) protectedTokens += unitTokens(units[i]);
    budget = protectedTokens + boundedHistoryBudget(
      safeWindowTokens - protectedTokens - estimateTokens(currentTurnText),
      budget,
    );
    fitTokens = replayTokensIfFit(units, budget - protectedTokens, protectFrom);
    if (fitTokens !== null) fitTokens += protectedTokens;
  } else {
    fitTokens = replayTokensIfFit(units, budget);
  }
  const allFit = fitTokens !== null;
  let anyElided = false;
  // The per-item ceiling only protects room for the rest of the history. When every unit already
  // fits the current budget, do not pre-emptively elide a large result or degrade its call pair.
  if (!allFit) {
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      // The explicitly protected current round (current request + unfinished tool results +
      // trailing reminders) is never rewritten for the history budget or token estimates; only
      // the physical RPC/transport limits and the host's real errors may reject it.
      if (explicitProtect && i >= protectFrom) continue;
      // Every text estimate is non-negative, so an oversized text already implies an oversized unit.
      // A unit over the ceiling only in aggregate never triggered elision either.
      anyElided = trimOversizedUnit(unit, ceiling) || anyElided;
    }
  }
  // A trailing call-batch is the newest turn's tool activity; the user message(s) immediately
  // before it are the request that produced those tools. Protect that suffix from being dropped
  // just because the batch alone exceeds the budget. Any other ending keeps the old retention.
  if (!allFit && !explicitProtect && protectFrom < units.length) {
    // Reserve what the newest batch cannot shed: its fixed items plus the 64-token floor
    // fairShareNewestBatch applies per output. Shrink protected user text in place so its
    // userMessageSourceIndex item identity survives, and only down to that same 64-token floor.
    let batchFloor = 0;
    let outputCount = 0;
    for (const item of newestUnit.items) {
      if (item.type === 'function_call_output') {
        outputCount += 1;
        batchFloor += Math.min(itemTokens(item), 64);
      } else batchFloor += itemTokens(item);
    }
    if (outputCount < 2) batchFloor = unitTokens(newestUnit);
    let otherTokens = 0;
    for (let i = protectFrom; i < units.length - 1; i++) otherTokens += unitTokens(units[i]);
    let excess = otherTokens - Math.max(0, budget - batchFloor);
    for (let i = protectFrom; i < units.length - 1 && excess > 0; i++) {
      const unit = units[i];
      if (unit.kind !== 'message' || unit.role !== 'user') continue;
      const before = unitTokens(unit);
      const ceilingForUser = Math.max(64, before - excess);
      capUnitText(unit, ceilingForUser);
      const saved = before - unitTokens(unit);
      if (saved > 0) {
        anyElided = true;
        excess -= saved;
      }
    }
  }
  let cut = 0;
  let keptTokens = allFit ? fitTokens : 0;
  // Keep the protected suffix unconditionally, then the newest remaining units as before.
  // At least the newest unit is kept even when it alone exceeds the budget.
  // A replay that already fits needs no retention count: fitTokens is its exact total.
  if (!allFit) {
    for (let i = units.length - 1; i >= 0; i--) {
      const tokens = unitTokens(units[i]);
      if (i >= protectFrom) {
        keptTokens += tokens;
        cut = i;
        continue;
      }
      if (keptTokens + tokens > budget && i < units.length - 1) break;
      keptTokens += tokens;
      cut = i;
    }
  }
  const droppedUnits = units.slice(0, cut);
  const keptUnits = units.slice(cut);
  if (keptTokens > budget) {
    let protectedOtherTokens = 0;
    for (let i = protectFrom; i < units.length - 1; i++) protectedOtherTokens += unitTokens(units[i]);
    if (fairShareNewestBatch(keptUnits[keptUnits.length - 1], messages, budget - protectedOtherTokens, locateAttachment)) {
      anyElided = true;
      keptTokens = keptUnits.reduce((total, unit) => total + unitTokens(unit), 0);
    }
  }
  const droppedChars = droppedUnits.reduce((total, unit) => total + unitChars(unit), 0);
  const items = [];
  if (droppedUnits.length > 0) {
    items.push(userItem(digestText({
      messages,
      droppedUnits,
      droppedChars,
      windowTokens,
    })));
  }
  for (const unit of keptUnits) items.push(...unit.items);
  return {
    items,
    bindings: replayBindings(items),
    compacted: droppedUnits.length > 0,
    droppedUnits: droppedUnits.length,
    droppedChars,
    keptTokens,
    anyElided,
    preservedAll: false,
    budgetTokens: budget,
    windowTokens,
    totalChars,
  };
}

/** Count tool-call pairs in a replay slice; used by tests and diagnostics. */
export function countFunctionPairs(items) {
  const calls = new Set();
  let outputs = 0;
  for (const item of items) {
    if (item.type === 'function_call') calls.add(item.call_id);
    if (item.type === 'function_call_output') outputs += 1;
  }
  return { calls: calls.size, outputs };
}
