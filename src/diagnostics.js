const SESSION_HEADER = /(\bmcp-session-id["']?\s*[:=]\s*["']?)[a-f0-9]{48}(?![a-z0-9_-])/gi;
const AUTHORIZATION = /(\bauthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)[a-z0-9._~+/=-]+/gi;
const BEARER = /(\bBearer\s+)[a-z0-9._~+/=-]{16,}/gi;
const KEY = /(\b(?:openai_api_key|x-api-key|x_api_key|api[-_]key|(?:access|refresh|id)_token)["']?\s*[:=]\s*["']?)[a-z0-9._~+/=-]+/gi;

// Mask recognizable secrets in diagnostic text without discarding the surrounding error.
export function redactDiagnostic(value, keepOpenSessionId = false) {
  const maskSessionId = (match, prefix, index, input) => keepOpenSessionId && index + match.length === input.length
    ? match : `${prefix}[redacted]`;
  return value
    .replace(/(\/(?:mcp|bili-relay)\/)[a-f0-9]{48}(?![a-z0-9_-])/gi, maskSessionId)
    .replace(SESSION_HEADER, maskSessionId)
    .replace(AUTHORIZATION, '$1[redacted]')
    .replace(BEARER, '$1[redacted]')
    .replace(KEY, '$1[redacted]')
    // Require JSON-looking header and payload segments for an unlabeled signed JWT.
    .replace(/(?<![a-zA-Z0-9_-])eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]{16,}(?![a-zA-Z0-9_-])/g, '[redacted]')
    // Match each authority before consuming whole URLs: a path may contain another URL.
    .replace(/(\b(?:https?|wss?|socks5):\/\/)[^/?#\s"'<>]+@/gi, '$1[redacted]@')
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, url => url
      .replace(/[?#].*/, suffix => `${suffix[0]}[redacted]`));
}

const BLOCK_CHARS = 800;
const RAW_TAIL_CHARS = BLOCK_CHARS + 400;
const MASK = '[redacted]';
const WORD_END = /[\s"'<>]/;
const CREDENTIAL_REST = /^[a-z0-9._~+/=-]+/i;
const JWT_START = /(?<![a-zA-Z0-9_-])eyJ[a-zA-Z0-9_-]*(\.(?:e(?:y)?)?|\.eyJ[a-zA-Z0-9_-]*(\.[a-zA-Z0-9_-]*)?)?$/;
const JWT_REST = /^[a-zA-Z0-9_-]+/;

function stderrState() {
  return { tail: '', left: '', skip: null, urlPath: false, field: null, hasAt: false, jwtPhase: 0, sigChars: 0 };
}

function renderStderr(state) {
  const { tail, left, field, skip, hasAt, sigChars } = state;
  const detail = skip === 'authority' || skip === 'proxyAuthority'
    ? (hasAt ? tail + '@' : tail.slice(0, -MASK.length)) + renderStderr(field)
    : skip === 'jwt' && sigChars < 16 ? tail.slice(0, -MASK.length) + field : tail;
  return redactDiagnostic(left + detail).slice(left.length);
}

function appendStderr(state, text, scanUrls = true) {
  let { tail, left, skip, urlPath, field, hasAt, jwtPhase, sigChars } = state;
  function save() {
    if (tail.length > RAW_TAIL_CHARS) {
      const preceding = tail[tail.length - RAW_TAIL_CHARS - 1];
      // Keep just the lookbehind classes needed by \b and the JWT rule.
      left = /[a-z0-9_]/i.test(preceding) ? '0' : preceding === '-' ? '-' : '';
      tail = tail.slice(-RAW_TAIL_CHARS);
    }
    return Object.assign(state, { tail, left, skip, urlPath, field, hasAt, jwtPhase, sigChars });
  }
  if (skip === 'authority' || skip === 'proxyAuthority') {
    const end = text.search(/[/?#\s"'<>]/);
    const authority = end < 0 ? text : text.slice(0, end);
    const at = authority.lastIndexOf('@');
    hasAt ||= at >= 0;
    field = appendStderr(at >= 0 ? stderrState() : { ...field }, authority.slice(at + 1), false);
    if (end < 0) return save();
    tail = (hasAt ? tail + '@' : tail.slice(0, -MASK.length)) + renderStderr(field);
    text = text.slice(end);
    urlPath = skip === 'authority' && !WORD_END.test(text[0]);
    field = null;
    skip = null;
  } else if (skip === 'jwt') {
    let offset = 0;
    while (offset < text.length) {
      if (jwtPhase >= 1 && jwtPhase <= 3) {
        if (text[offset] !== 'eyJ'[jwtPhase - 1]) break;
        jwtPhase = jwtPhase === 3 ? 6 : jwtPhase + 1;
        offset++;
        continue;
      }
      const length = text.slice(offset).match(JWT_REST)?.[0].length ?? 0;
      if (jwtPhase === 6) {
        if (!length) break;
        jwtPhase = 4;
      }
      if (jwtPhase === 5) sigChars = Math.min(16, sigChars + length);
      offset += length;
      if (text[offset] !== '.' || jwtPhase === 5) break;
      jwtPhase = jwtPhase === 0 ? 1 : 5;
      offset++;
    }
    if (sigChars < 16) field = (field + text.slice(0, offset)).slice(-RAW_TAIL_CHARS);
    if (offset === text.length) return save();
    if (sigChars < 16) tail = tail.slice(0, -MASK.length) + field;
    field = '';
    text = text.slice(offset);
    skip = null;
  } else if (skip === 'query') {
    const end = text.search(WORD_END);
    if (end < 0) return state;
    text = text.slice(end);
    skip = null;
  }
  if (urlPath) {
    const end = text.search(/[?#\s"'<>]/);
    if (end >= 0) {
      urlPath = false;
      if (!WORD_END.test(text[end])) {
        const after = text.slice(end + 1).search(WORD_END);
        if (after < 0) skip = 'query';
        text = text.slice(0, end + 1) + '[redacted]' + (after < 0 ? '' : text.slice(end + 1 + after));
      }
    }
  }
  tail += text;
  if (tail.length <= RAW_TAIL_CHARS) return save();
  const joined = left + tail;
  const cut = joined.length - RAW_TAIL_CHARS;
  const safe = redactDiagnostic(joined, true);
  // Only the unclosed final field can continue into the next slice. Inspect
  // recognized starts now, while the part about to be discarded is still here.
  if (scanUrls) {
    let start = joined.length;
    while (start > 0 && !WORD_END.test(joined[start - 1])) --start;
    const word = joined.slice(start);
    const lastQuery = Math.max(word.lastIndexOf('?'), word.lastIndexOf('#'));
    const lastPath = word.lastIndexOf('/');
    for (const scheme of word.matchAll(/\b(https?|wss?|socks5):\/\//gi)) {
      const addressStart = scheme.index + scheme[0].length;
      const masksQuery = scheme[1].toLowerCase() !== 'socks5';
      if (masksQuery && lastQuery >= addressStart) { skip = 'query'; urlPath = false; break; }
      if (lastPath < addressStart && lastQuery < addressStart
        && (start + scheme.index < cut || word.length - addressStart > BLOCK_CHARS / 2)) {
        const address = word.slice(addressStart);
        const at = address.lastIndexOf('@');
        hasAt = at >= 0;
        field = appendStderr(stderrState(), address.slice(at + 1), false);
        skip = masksQuery ? 'authority' : 'proxyAuthority';
        tail = redactDiagnostic(joined.slice(0, start + scheme.index) + scheme[0]).slice(left.length) + MASK;
        return save();
      }
      if (masksQuery && start + scheme.index < cut) urlPath = true;
    }
  }
  const jwt = !skip && JWT_START.exec(joined);
  if (jwt && !jwt[0].startsWith('eyJ.') && !jwt[1]?.startsWith('.eyJ.')
    && (jwt.index < cut || (jwt[2]?.length ?? 0) > 16)) {
    skip = 'jwt';
    // First segment, the three characters of the second segment's prefix,
    // second segment, signature, or the first required payload character.
    jwtPhase = jwt[2] ? 5 : !jwt[1] ? 0 : jwt[1] === '.eyJ' ? 6 : jwt[1].startsWith('.eyJ') ? 4 : jwt[1].length;
    sigChars = Math.min(16, (jwt[2]?.length ?? 1) - 1);
    field = sigChars < 16 ? jwt[0].slice(-RAW_TAIL_CHARS) : '';
    tail = redactDiagnostic(joined.slice(0, jwt.index)).slice(left.length) + MASK;
    return save();
  }
  tail = safe.slice(left.length);
  return save();
}

// These structured fields can contain one another or overlap a URL component.
// Apply each regex pass before the next one can discard its recognition prefix.
// Normalized gaps are single spaces, so all prefixes (including the minimum
// value length) fit in fixed lookahead. Only the value continuation is unbounded.
const CREDENTIAL_PASSES = [
  { pattern: SESSION_HEADER, lookahead: 72, fixed: true },
  { pattern: AUTHORIZATION, lookahead: 32 },
  { pattern: BEARER, lookahead: 32 },
  { pattern: KEY, lookahead: 32 },
];

function maskCredentialPass(state, text, final) {
  const { pattern, lookahead, fixed } = state;
  text = state.left + state.pending + text;
  let offset = state.left.length;
  let output = '';
  if (state.skip) {
    offset += text.slice(offset).match(CREDENTIAL_REST)?.[0].length ?? 0;
    if (offset === text.length) return output;
    state.skip = false;
  }
  let safe = final ? text.length : Math.max(offset, text.length - lookahead);
  pattern.lastIndex = offset;
  for (let match; (match = pattern.exec(text)); ) {
    const end = pattern.lastIndex;
    if (fixed && !final && end === text.length) {
      // A 49th character may invalidate the required exact-width boundary.
      safe = Math.min(safe, match.index);
      break;
    }
    output += text.slice(offset, match.index) + match[1] + MASK;
    offset = end;
    if (!fixed && end === text.length) state.skip = true;
  }
  safe = Math.max(offset, safe);
  state.pending = text.slice(safe);
  state.left = /[a-z0-9_]/i.test(text[safe - 1] ?? '') ? '0' : '';
  return output + text.slice(offset, safe);
}

// Normalize before cutting: spaces (including cross-chunk spaces) can precede a
// credential value, and terminal control strings can themselves exceed the window.
export function createStderrTail(limit) {
  const state = stderrState();
  const passes = CREDENTIAL_PASSES.map(rule => ({ ...rule, pattern: new RegExp(rule.pattern), left: '', pending: '', skip: false }));
  let pending = '', escape = '', params = '', space = false, inString = false;

  function add(clean) {
    let start = 0;
    while (start < clean.length) {
      const end = start + BLOCK_CHARS - pending.length;
      pending += clean.slice(start, end);
      if (pending.length === BLOCK_CHARS) {
        appendStderr(state, pending);
        pending = '';
      }
      start = end;
    }
  }

  function accept(clean) {
    for (const pass of passes) clean = maskCredentialPass(pass, clean, false);
    add(clean);
  }

  function push(text) {
    if (!escape && !/[\u0000-\u001f\u007f]/.test(text)) {
      // Most stderr contains no control sequences. Bulk-collapse whitespace and
      // avoid allocating one string node per character on heavy output.
      const normalized = (space ? ' ' + text : text).replace(/\s+/g, ' ');
      space = normalized.endsWith(' ');
      accept(space ? normalized.slice(0, -1) : normalized);
      return;
    }
    for (let start = 0; start < text.length; start += RAW_TAIL_CHARS) {
      let clean = '';
      for (const ch of text.slice(start, start + RAW_TAIL_CHARS)) {
        if (escape === 'osc' || escape === 'string') {
          if (ch === '\u001b') escape = escape === 'string' ? 'stringEnd' : 'oscEnd';
          else if (escape === 'osc' && ch === '\u0007') { escape = inString ? 'string' : ''; inString = false; }
          continue;
        }
        if ((escape === 'stringEnd' || escape === 'oscEnd') && ch === '\\') {
          escape = escape === 'oscEnd' && inString ? 'string' : '';
          inString = false;
          continue;
        }
        if (escape === 'esc' || escape === 'stringEnd' || escape === 'oscEnd') {
          inString = ch === ']' && (escape === 'stringEnd' || inString);
          escape = ch === ']' ? 'osc' : 'PX^_'.includes(ch) ? 'string' : ch === '[' ? 'csi' : '';
          if (escape) continue;
        } else if (escape === 'csi') {
          if (/[0-9;?]/.test(ch)) {
            params = params.length < RAW_TAIL_CHARS * 2 ? params + ch : params.slice(-RAW_TAIL_CHARS) + ch;
            continue;
          }
          escape = '';
          const failed = !/[A-Za-z]/.test(ch);
          if (failed) { clean += (space ? ' ' : '') + '[' + params; space = false; }
          params = '';
          if (!failed) continue;
        }
        if (ch === '\u001b') { escape = 'esc'; space = true; }
        else if (/[\u0000-\u001f\u007f\s]/.test(ch)) space = true;
        else { if (space) clean += ' '; clean += ch; space = false; }
      }
      if (clean) accept(clean);
    }
  }

  return {
    push,
    read() {
      let suffix = escape === 'csi' ? ' [' + params : space ? ' ' : '';
      for (const pass of passes) suffix = maskCredentialPass({ ...pass }, suffix, true);
      const partial = pending + suffix;
      const view = partial ? appendStderr({ ...state }, partial) : state;
      return renderStderr(view).trim().slice(-limit);
    },
  };
}
