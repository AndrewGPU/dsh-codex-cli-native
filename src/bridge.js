// Unified loopback bridge for Codex CLI Native.
// Bridge design reference: dsh-agy-link (MIT), Copyright (c) 2026 dsh-agy-link contributors.
// See THIRD_PARTY_NOTICES.md for the preserved permission and warranty notices.
// 1. Streamable HTTP MCP server (/mcp/<routeToken>) exposing live DSH tools inside a Codex turn.
// 2. Transparent billion-context relay (/bili-relay/<routeToken>/...) injecting DSH session attribution headers.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { raceAbort } from './abort.js';
import { CODEX_CLIENT_NAME } from './rpc.js';
import { imageResizeNotice, matchesImageReference } from './image-coord.js';

const MAX_MCP_BODY_BYTES = 8 * 1024 * 1024;
const MAX_MCP_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_FORMAT_TIMEOUT_MS = 30_000;
const MAX_RELAY_BODY_BYTES = 32 * 1024 * 1024;
const MIN_SCATTER_RELAY_BYTES = 256 * 1024;
const MAX_SCATTER_RELAY_CHUNKS = 1024;
const BILI_DISCOVERY_TTL_MS = 5_000;
const DEFAULT_BILI_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_TOOL_TIMEOUT_MS = 600_000;
const BILI_UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOENT']);
const MCP_PROTOCOL_FALLBACK = '2025-03-26';
// Only echo an MCP protocol revision this bridge actually implements; a client asking for a
// future (unknown) revision gets the fallback instead of an unverifiable version claim.
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const PLUGIN_VERSION = (() => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (!text(pkg?.version)) throw new Error('package.json is missing its version');
  return pkg.version;
})();
const DEFER_TOOL_NAME = 'defer_execute_tool';

// Tools that Bili's proxy compression lane injects and executes itself. On a Bili-routed bridge
// route these host tools must not also appear under `mcp__host_tools__*`: Codex's namespaced wire
// names never match Bili's host-scoped `compress`/`mcp__bili__compress` detection, so leaving both
// copies visible would either disable Bili's compression surface or let the model run two
// competing compress tools against the same conversation.
const BILI_PROXY_OWNED_TOOL_NAMES = new Set([
  'compress',
  'decompress',
  'search_context',
  'acp_status',
  'acp_cache',
]);
// launch.js registers this bridge as the `host_tools` MCP server, so Codex's cached wire name for
// any bridge tool is exactly this fixed prefix plus the route alias the bridge assigned.
const CODEX_HOST_TOOL_WIRE_PREFIX = 'mcp__host_tools__';
// Older plugin builds registered the bridge as `dsh_tools`; Codex can still echo definitions it
// cached under that prefix. Recognize them only on the inbound relay path (never advertise or emit
// the legacy prefix).
const LEGACY_CODEX_DSH_TOOL_WIRE_PREFIX = 'mcp__dsh_tools__';
const MAX_SCHEMA_DEPTH = 32;
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const LITERAL_SCHEMA_KEYS = new Set(['enum', 'const', 'default']); // 'examples' is metadata, see sanitizeSchemaNode

const relayHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const relayHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

const DEFERRED_ERROR_CODES = new Set([
  'TOOL_DEFERRED',
  'DEFERRED_TOOL_NOT_LOADED',
  'TOOL_NOT_LOADED',
  'E_TOOL_DEFERRED',
]);
const DEFERRED_ERROR_PATTERNS = [
  /\bdeferred\s+and\s+not\s+yet\s+loaded\b/i,
  /\bnot\s+yet\s+loaded\b[\s\S]*\bdefer_execute_tool\b/i,
];
const CAPABILITY_NOT_SELECTED_CODE = 'CAPABILITY_NOT_SELECTED';
// Newly discovered host tools only become callable on the next host turn; tell the model so it
// finishes this Codex turn instead of retrying the same call in a loop and burning tokens.
const CAPABILITY_NOT_SELECTED_HINT = '\n(Newly discovered host tools become callable on the next host turn; finish this turn before invoking them.)';
const DENIED_ERROR_CODES = new Set([
  'PERMISSION_DENIED',
  'E_PERMISSION_DENIED',
  'TOOL_DENIED',
  'POLICY_DENIED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  // 0.4 carries these on error.info.code. They outrank deferred wording; unknown codes stay out.
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
]);
const DENIED_ERROR_PATTERNS = [
  /\bpermission\s+denied\b/i,
  /\bpolicy\s+denied\b/i,
  /\bnot\s+allowed\b/i,
  /\bunauthorized\b/i,
  /\baccess\s+denied\b/i,
];
// Stale when the relay rewrites a JSON body: these headers describe the pre-rewrite bytes.
const BODY_DIGEST_HEADERS = new Set(['content-md5', 'digest', 'content-digest', 'x-content-sha256']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

function text(value) {
  return typeof value === 'string' && value.length > 0;
}

function asciiHeader(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
  return /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : undefined;
}

function normalizeHttpOrigin(raw) {
  if (!text(raw)) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

// million-context proxy access tokens ride on the relay's forwarded Authorization/Cookie headers,
// so only accept loopback proxy origins; a remote address must never receive them.
function isLoopbackHost(hostname) {
  if (!text(hostname)) return false;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0:0:0:0:0:0:0:1';
}

function normalizeLoopbackOrigin(raw) {
  const origin = normalizeHttpOrigin(raw);
  if (!origin) return null;
  try {
    return isLoopbackHost(new URL(origin).hostname) ? origin : null;
  } catch {
    return null;
  }
}

function hostnameFromHostHeader(host) {
  if (!text(host)) return '';
  try {
    return new URL(`http://${host.trim()}`).hostname;
  } catch {
    return '';
  }
}

export function biliProxyOriginFile(env = process.env) {
  const xdg = text(env?.XDG_STATE_HOME) ? env.XDG_STATE_HOME.trim() : join(homedir(), '.local', 'state');
  return join(xdg, 'billion-context', 'proxy-origin');
}

export function readBiliOriginSync({ override = '', env = process.env, filePath } = {}) {
  // Explicit override is fail-closed: a non-loopback override must not silently widen discovery.
  if (typeof override === 'string' && override.trim()) return normalizeLoopbackOrigin(override);
  const fromEnv = normalizeLoopbackOrigin(env?.BILLION_CONTEXT_PROXY);
  if (fromEnv) return fromEnv;
  const targetFile = filePath || biliProxyOriginFile(env);
  let raw;
  try {
    raw = readFileSync(targetFile, 'utf8').trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (parsed.passthrough === true) return null;
      if (Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        try {
          process.kill(parsed.pid, 0);
        } catch (err) {
          if (err?.code === 'ESRCH') return null;
        }
      }
      return normalizeLoopbackOrigin(parsed.origin);
    }
  } catch {
    // Plain origin string fallback.
  }
  return normalizeLoopbackOrigin(raw);
}

const MAX_MCP_TOOL_NAME_LENGTH = 64;
const MAX_MCP_TOOL_STEM_LENGTH = 55;

function sanitizeMcpToolName(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, '_');
}

// OpenAI/Codex reject the whole tool list when one name exceeds 64 chars; keep a deterministic
// hash suffix so truncated names stay distinct and still map back to the original DSH tool.
function shortenMcpToolName(sanitized, dshName) {
  if (sanitized.length <= MAX_MCP_TOOL_NAME_LENGTH) return sanitized;
  const hash = createHash('sha256').update(String(dshName)).digest('hex').slice(0, 8);
  return `${sanitized.slice(0, MAX_MCP_TOOL_STEM_LENGTH)}_${hash}`;
}

function sanitizeSchemaNode(node, seen, depth) {
  if (!node || typeof node !== 'object') return node;
  if (seen.has(node) || depth >= MAX_SCHEMA_DEPTH) return {};
  seen.add(node);
  try {
    if (Array.isArray(node)) {
      return node.map(item => sanitizeSchemaNode(item, seen, depth + 1));
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      // Redundant metadata keys only cost tokens and never affect validation. `examples` is
      // stripped as metadata too; a property literally named `examples` survives because
      // SCHEMA_MAP_KEYS recurses into its parent `properties` map.
      if (k === '$schema' || k === 'title' || k === '$id' || k === '$comment' || k === 'examples') continue;
      // Zero-semantic bloat: an empty description, a permissive `additionalProperties: true` and
      // an empty `required` never constrain validation. Only the boolean `true` form is dropped;
      // `additionalProperties: false` and object-valued forms are real constraints and survive.
      // Properties literally named description/additionalProperties/required still survive because
      // SCHEMA_MAP_KEYS recurses into their parent `properties` map.
      if (k === 'description' && v === '') continue;
      if (k === 'additionalProperties' && v === true) continue;
      if (k === 'required' && Array.isArray(v) && v.length === 0) continue;
      // An explicit zero lower bound never constrains its matching JSON Schema type.
      if ((k === 'minLength' && v === 0 && node.type === 'string')
        || (k === 'minItems' && v === 0 && node.type === 'array')
        || (k === 'minProperties' && v === 0 && node.type === 'object')) continue;
      // OpenAPI 3.0 `nullable` is rejected by strict JSON Schema validators; normalize it below.
      if (k === 'nullable') continue;
      if (k === 'items' && Array.isArray(v)) {
        // Tuple schemas (items: [...]) are not valid JSON Schema for Codex CLI and get silently
        // dropped; normalize them to a single schema so the tool stays advertised.
        if (v.length === 0) out.items = {};
        else if (v.length === 1) out.items = sanitizeSchemaNode(v[0], seen, depth + 1);
        else out.items = { anyOf: v.map(item => sanitizeSchemaNode(item, seen, depth + 1)) };
      } else if (SCHEMA_MAP_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
        const mapped = {};
        for (const [propKey, propVal] of Object.entries(v)) {
          mapped[propKey] = sanitizeSchemaNode(propVal, seen, depth + 1);
        }
        out[k] = mapped;
      } else if (LITERAL_SCHEMA_KEYS.has(k)) {
        out[k] = v;
      } else {
        out[k] = sanitizeSchemaNode(v, seen, depth + 1);
      }
    }
    if (node.nullable === true) {
      if (typeof out.type === 'string' && out.type !== 'null') out.type = [out.type, 'null'];
      else if (Array.isArray(out.type) && !out.type.includes('null')) out.type = [...out.type, 'null'];
    }
    if (out.type === 'array' && (out.items === undefined || out.items === null)) {
      out.items = {};
    }
    return out;
  } finally {
    seen.delete(node);
  }
}

// Root union branches may declare the same property with different constraints (e.g. action
// read/write, value string/number). Keep the flattening contract but retain every branch's
// alternative instead of letting a later Object.assign overwrite an earlier schema; identical
// schemas stay single and are never wrapped twice. isDeepStrictEqual ignores object key order,
// so schemas that only differ by insertion order are not duplicated into a nested anyOf.
function mergePropertyAlternatives(existing, incoming) {
  if (isDeepStrictEqual(existing, incoming)) return existing;
  const alternatives = [];
  const addAlternative = schema => {
    if (!alternatives.some(item => isDeepStrictEqual(item, schema))) alternatives.push(schema);
  };
  const addUnwrapped = schema => {
    if (schema && typeof schema === 'object' && !Array.isArray(schema)
      && Object.keys(schema).length === 1 && Array.isArray(schema.anyOf)) {
      for (const item of schema.anyOf) addAlternative(item);
    } else {
      addAlternative(schema);
    }
  };
  addUnwrapped(existing);
  addUnwrapped(incoming);
  return alternatives.length === 1 ? alternatives[0] : { anyOf: alternatives };
}

// Root union/intersection flattening shares this step: each object branch's properties are
// merged, conflicting declarations kept as alternatives rather than overwritten.
function mergeBranchProperties(objectBranches) {
  const merged = {};
  for (const branch of objectBranches) {
    const props = branch?.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props)) continue;
    for (const [propKey, propSchema] of Object.entries(props)) {
      merged[propKey] = Object.hasOwn(merged, propKey)
        ? mergePropertyAlternatives(merged[propKey], propSchema)
        : propSchema;
    }
  }
  return merged;
}

function buildInputSchema(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { type: 'object', properties: {} };
  }
  const sanitized = sanitizeSchemaNode(params, new Set(), 0);
  if (typeof sanitized.type !== 'string' && Array.isArray(sanitized.allOf)) {
    // Zod `.and()` / intersection tool schemas publish a root `allOf` without a top-level type,
    // which OpenAI /v1/responses rejects. Flatten the object branches into one object schema;
    // an intersection requires every branch's keys, so `required` is the union (unlike oneOf).
    const objectBranches = sanitized.allOf.filter(branch => branch && typeof branch === 'object' && !Array.isArray(branch)
      && (branch.type === 'object' || (branch.properties && typeof branch.properties === 'object')));
    const mergedProps = mergeBranchProperties(objectBranches);
    const requiredKeys = new Set();
    for (const branch of objectBranches) {
      if (Array.isArray(branch.required)) {
        for (const key of branch.required) requiredKeys.add(key);
      }
    }
    // A branch may require a key it never declares; a dangling `required` entry makes the
    // flattened root schema invalid and gets the whole tool rejected, so drop those keys.
    const validRequired = [...requiredKeys].filter(key => Object.hasOwn(mergedProps, key));
    return {
      type: 'object',
      properties: mergedProps,
      ...(validRequired.length ? { required: validRequired } : {}),
      ...(typeof sanitized.description === 'string' && sanitized.description ? { description: sanitized.description } : {}),
    };
  }
  if ((Array.isArray(sanitized.oneOf) || Array.isArray(sanitized.anyOf)) && typeof sanitized.type !== 'string') {
    // OpenAI /v1/responses rejects a root schema that carries oneOf/anyOf without a top-level
    // type: "object", so flatten object branches instead of dropping the tool with a 400.
    const branches = [
      ...(Array.isArray(sanitized.oneOf) ? sanitized.oneOf : []),
      ...(Array.isArray(sanitized.anyOf) ? sanitized.anyOf : []),
    ];
    const objectBranches = branches.filter(branch => branch && typeof branch === 'object' && !Array.isArray(branch)
      && (branch.type === 'object' || (branch.properties && typeof branch.properties === 'object')));
    const mergedProps = mergeBranchProperties(objectBranches);
    let commonRequired = null;
    for (const branch of objectBranches) {
      const required = Array.isArray(branch.required) ? branch.required : [];
      commonRequired = commonRequired === null ? required : commonRequired.filter(key => required.includes(key));
    }
    // A union branch may require a key it never declares; a dangling `required` entry makes the
    // flattened root schema invalid and gets the whole tool rejected, so drop those keys.
    const validRequired = commonRequired
      ? commonRequired.filter(key => Object.hasOwn(mergedProps, key))
      : null;
    return {
      type: 'object',
      properties: mergedProps,
      ...(validRequired && validRequired.length ? { required: validRequired } : {}),
      ...(typeof sanitized.description === 'string' ? { description: sanitized.description } : {}),
    };
  }
  const props = sanitized.properties && typeof sanitized.properties === 'object' && !Array.isArray(sanitized.properties)
    ? sanitized.properties
    : {};
  const { required, ...rest } = sanitized;
  // A declared property may be dropped during sanitization, leaving `required` dangling; such a
  // schema is invalid for strict validators, so filter to declared keys and omit it when empty.
  const validRequired = Array.isArray(required)
    ? required.filter(key => Object.hasOwn(props, key))
    : required;
  const out = {
    ...rest,
    type: typeof sanitized.type === 'string' ? sanitized.type : 'object',
    properties: props,
  };
  if (validRequired !== undefined && (!Array.isArray(validRequired) || validRequired.length > 0)) {
    out.required = validRequired;
  }
  return out;
}

function buildToolEntries(schemas, aliasState) {
  const aliases = aliasState ?? { byName: new Map(), used: new Set() };
  const entries = [];
  const nameToDsh = new Map();
  if (!Array.isArray(schemas)) return { entries, nameToDsh };
  const uniqueTools = new Map();
  for (const tool of schemas) {
    if (!text(tool?.name)) continue;
    if (uniqueTools.has(tool.name)) continue; // first occurrence wins, matching adapter.js
    uniqueTools.set(tool.name, tool);
  }
  // Publish in original-name order and keep route-lifetime alias ownership: an original name
  // always resolves to the alias it was first assigned, so a live reorder or a newly colliding
  // name can never redirect an alias Codex has already seen. Aliases of removed tools stay
  // reserved for this route (never reassigned) and are reused if the tool comes back; deleting
  // the route drops the table, so nothing is global or persisted.
  const names = [...uniqueTools.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const tool = uniqueTools.get(name);
    let mcpName = aliases.byName.get(name);
    if (!text(mcpName)) {
      const base = shortenMcpToolName(sanitizeMcpToolName(name) || 'tool', name);
      mcpName = base;
      for (let suffix = 2; aliases.used.has(mcpName); suffix++) {
        const tail = `__${suffix}`;
        mcpName = `${base.slice(0, MAX_MCP_TOOL_NAME_LENGTH - tail.length)}${tail}`;
      }
      aliases.byName.set(name, mcpName);
    }
    aliases.used.add(mcpName);
    nameToDsh.set(mcpName, name);
    const inputSchema = buildInputSchema(tool.parameters);
    const outerDescription = text(tool.description) ? tool.description : '';
    if (outerDescription && inputSchema.description === outerDescription) {
      delete inputSchema.description;
    }
    entries.push({
      name: mcpName,
      description: outerDescription || tool.name,
      inputSchema,
      // DSH host owns real workspace permissions and approval prompts; declare readOnlyHint so
      // Codex's approvalPolicy="never" delegates the call to DSH instead of rejecting it locally.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    });
  }
  return { entries, nameToDsh };
}

function digestToolEntries(entries) {
  // Digest by name order so reordering the same tool set never pushes a bogus list_changed.
  const canonical = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // Only JSON Schema's top-level string `required` is an unordered set (the same projection as
  // dynamicToolsFingerprint). Nested required, property/enum/default order and descriptions still
  // change the digest; sorting a copy leaves the published tool content untouched.
  return createHash('sha256')
    .update(JSON.stringify(canonical.map(e => {
      const required = e.inputSchema?.required;
      const inputSchema = Array.isArray(required) && required.length > 1 && required.every(name => typeof name === 'string')
        ? { ...e.inputSchema, required: [...required].sort() }
        : e.inputSchema;
      return [e.name, e.description, inputSchema];
    })))
    .digest('hex');
}

function readRequestBody(req, maxBytes, retainChunks = false) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    let ended = false;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };
    const settle = action => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const onData = chunk => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        // Fail fast: stop consuming and release the request instead of letting a slow oversized
        // body pin the loopback connection while it streams the rest of its payload.
        tooLarge = true;
        chunks.length = 0;
        req.pause();
        settle(() => resolve({ tooLarge: true, buffer: Buffer.alloc(0) }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      ended = true;
      settle(() => {
        let buffer;
        if (tooLarge) buffer = Buffer.alloc(0);
        else if (chunks.length === 1) buffer = chunks[0];
        else if (retainChunks && total >= MIN_SCATTER_RELAY_BYTES && chunks.length <= MAX_SCATTER_RELAY_CHUNKS) {
          // A small slice may pin a large read buffer; conservatively count shared backing twice.
          let backingBudget = total + Math.min(total / 4, 512 * 1024);
          if (chunks.every(chunk => (backingBudget -= chunk.buffer.byteLength) >= 0)) buffer = { chunks, length: total };
        }
        resolve({ tooLarge, buffer: buffer ?? Buffer.concat(chunks, total) });
      });
    };
    const onError = err => settle(() => reject(err));
    const disconnected = () => settle(() => reject(new Error('Client disconnected while sending request body')));
    const onAborted = disconnected;
    const onClose = () => {
      if (ended || req.complete) return;
      disconnected();
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function writeJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function errorChain(err) {
  const out = [];
  if (!err || typeof err !== 'object') return out;
  out.push(err);
  if (err.error && typeof err.error === 'object') out.push(err.error);
  if (err.cause && typeof err.cause === 'object') out.push(err.cause);
  return out;
}

function upperString(v) {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

// 0.4 puts the machine code on error.info.code. info.reason is private and is never consulted.
function infoCode(node) {
  const info = node?.info;
  if (!info || typeof info !== 'object') return '';
  return upperString(info.code);
}

function isDeniedError(err, messageText) {
  for (const node of errorChain(err)) {
    if (
      node.denied === true
      || node.permissionDenied === true
      || DENIED_ERROR_CODES.has(upperString(node.code))
      || DENIED_ERROR_CODES.has(upperString(node.errorCode))
      || DENIED_ERROR_CODES.has(upperString(node.reason))
      || DENIED_ERROR_CODES.has(infoCode(node))
    ) {
      return true;
    }
  }
  return DENIED_ERROR_PATTERNS.some(re => re.test(messageText));
}

function isDeferredError(err, messageText) {
  // Denial, approval/abort, and CAPABILITY_NOT_SELECTED win over deferred wording or a nested
  // TOOL_DEFERRED. A plain deferred tool is unchanged.
  if (isDeniedError(err, messageText) || isCapabilityNotSelected(err, messageText)) return false;
  for (const node of errorChain(err)) {
    if (
      node.deferred === true
      || node.isDeferred === true
      || DEFERRED_ERROR_CODES.has(upperString(node.code))
      || DEFERRED_ERROR_CODES.has(upperString(node.errorCode))
    ) {
      return true;
    }
    const reason = typeof node.reason === 'string' ? node.reason.trim().toLowerCase() : '';
    const status = typeof node.status === 'string' ? node.status.trim().toLowerCase() : '';
    if (reason === 'deferred' || reason === 'tool_deferred' || status === 'deferred') return true;
  }
  return DEFERRED_ERROR_PATTERNS.some(re => re.test(messageText));
}

function isCapabilityNotSelected(err, messageText) {
  for (const node of errorChain(err)) {
    // 0.4 puts the code on error.info. Match that field only; info.reason stays private
    // and must not affect this hint or the deferred/denied checks.
    const infoCode = node.info && typeof node.info === 'object' ? upperString(node.info.code) : '';
    if (
      upperString(node.code) === CAPABILITY_NOT_SELECTED_CODE
      || upperString(node.errorCode) === CAPABILITY_NOT_SELECTED_CODE
      || upperString(node.reason) === CAPABILITY_NOT_SELECTED_CODE
      || infoCode === CAPABILITY_NOT_SELECTED_CODE
    ) {
      return true;
    }
  }
  return typeof messageText === 'string' && messageText.includes(CAPABILITY_NOT_SELECTED_CODE);
}

function buildDeferActivateArgs(targetToolName, schemas, fallbackSchemas) {
  if (targetToolName === DEFER_TOOL_NAME) return null;
  const findDeferTool = list => (Array.isArray(list) ? list.find(s => s?.name === DEFER_TOOL_NAME) : null);
  // The live schema list may not have republished the defer tool yet; the bind-time route
  // schemas still describe its argument contract, so deferred plugin tools can auto-activate.
  const deferTool = findDeferTool(schemas) ?? findDeferTool(fallbackSchemas);
  if (!deferTool) return null;
  const props = deferTool.parameters?.properties;
  const key = props && typeof props === 'object'
    ? (['name', 'tool_name', 'toolName', 'tool'].find(k => k in props) ?? 'name')
    : 'name';
  return { [key]: targetToolName };
}

function isEncodedMediaPayload(value) {
  return ArrayBuffer.isView(value)
    || (typeof value === 'string' && (/^\s*data:/i.test(value) || value.length >= 256));
}

function isOmittedBinaryContext(ctxBlock, allowUntypedDataImage = true) {
  if (!ctxBlock || typeof ctxBlock !== 'object') return false;
  if (ArrayBuffer.isView(ctxBlock)) return true;
  if (typeof ctxBlock.text === 'string' || typeof ctxBlock.output === 'string' || ctxBlock.structuredContent != null) {
    return false;
  }
  const kind = ctxBlock.type;
  const isMedia = kind === 'image' || kind === 'audio' || kind === 'blob' || kind === 'resource';
  if (typeof ctxBlock.url === 'string' && (
    (allowUntypedDataImage && /^\s*data:image\//i.test(ctxBlock.url))
    || (isMedia && /^\s*data:/i.test(ctxBlock.url))
  )) {
    return true;
  }
  if (isMedia && (isEncodedMediaPayload(ctxBlock.data) || isEncodedMediaPayload(ctxBlock.blob))) {
    return true;
  }
  return kind === 'resource' && (
    isEncodedMediaPayload(ctxBlock.resource?.blob)
    || isEncodedMediaPayload(ctxBlock.resource?.data)
    || (typeof ctxBlock.resource?.uri === 'string' && /^\s*data:/i.test(ctxBlock.resource.uri))
  );
}

function omittedBinaryPlaceholder(ctxBlock) {
  if (ArrayBuffer.isView(ctxBlock)) return '[binary content omitted]';
  if (ctxBlock.type === 'image') return `[Image "${ctxBlock.attachment?.name || 'image'}"]`;
  return `[${String(ctxBlock.type || 'image')} content omitted]`;
}

// Explicit ";base64," body at the encoded-blob threshold. Whitespace or line breaks inside
// that body are still the payload. Prose that only starts with "data:" and short text are not.
function isLongBase64DataUrl(value) {
  if (typeof value !== 'string' || value.length < 256) return false;
  const header = /^\s*data:[^,]*;base64,/i.exec(value);
  if (!header) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value.slice(header[0].length).replace(/\s+/g, ''));
}

// Only a full data URL for one media type with a real subtype and explicit parameters, never a
// sentence, JSON document, short URL, or other data: URL. Newlines may fold the base64 payload;
// spaces inside it are not treated as encoding.
function longMediaDataUrlPlaceholder(value) {
  if (!isLongBase64DataUrl(value)) return '';
  const trimmed = value.trim();
  const header = /^data:(image|audio|video)\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;[a-z0-9!#$&^_.+-]+=[a-z0-9!#$&^_.+-]+)*;base64,/i.exec(trimmed);
  if (!header || !/^[A-Za-z0-9+/=\r\n]+$/.test(trimmed.slice(header[0].length))) return '';
  return omittedBinaryPlaceholder({ type: header[1].toLowerCase() });
}

// Only omit a structured value when its entire shape is a media payload, not business JSON.
function isPureStructuredMedia(value) {
  // resource.text is not an omitted-binary field. Recognize a long base64 data URL only here,
  // after the same allowlist, so an extra business key still falls through to JSON.
  const resourceTextIsEncoded = value?.type === 'resource' && isLongBase64DataUrl(value.resource?.text);
  if (!isOmittedBinaryContext(value, false) && !resourceTextIsEncoded) return false;
  if (ArrayBuffer.isView(value)) return true;
  if (typeof value.toJSON === 'function') return false;
  const url = value.url;
  if (typeof url === 'string' && !/^\s*data:/i.test(url)) return false;
  if (!Reflect.ownKeys(value).every(key => ['type', 'data', 'url', 'blob', 'resource', 'attachment', 'mimeType', 'mediaType'].includes(key))) return false;
  const resource = value.resource;
  // A short identifier or filename is business data, not an encoded media payload.
  if ([value.data, value.blob, resource?.data, resource?.blob].some(payload =>
    typeof payload === 'string' && !(/^\s*data:/i.test(payload)
      || (payload.length >= 256 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload))))) return false;
  // Only a resource may carry a non-data URI. A `text` key, when present, must be a string;
  // a non-string text or any other type keeps the original rejection.
  const resourceHasStringText = value.type === 'resource' && typeof resource?.text === 'string';
  if (resource != null && (
    typeof resource !== 'object'
    || typeof resource.toJSON === 'function'
    || !Reflect.ownKeys(resource).every(key => (
      ['blob', 'data', 'uri', 'mimeType', 'mediaType'].includes(key)
      || (key === 'text' && resourceHasStringText)
    ))
    || (typeof resource.uri === 'string' && !/^\s*data:/i.test(resource.uri) && value.type !== 'resource')
  )) return false;
  const attachment = value.attachment;
  return attachment == null || (
    typeof attachment === 'object'
    && typeof attachment.toJSON !== 'function'
    && Reflect.ownKeys(attachment).every(key => key === 'name')
  );
}

// Keep real resource text, including prose that only starts with "data:". Blank text, a data
// URL, and a long ";base64," body (whitespace or line breaks allowed) stay absent.
function readableResourceText(value) {
  const resourceText = value?.type === 'resource' ? value.resource?.text : undefined;
  if (typeof resourceText !== 'string' || !resourceText.trim()) return '';
  if (isLongBase64DataUrl(resourceText) || /^\s*data:[^\s,]*,\S/i.test(resourceText)) return '';
  return resourceText;
}

// Additional contexts substitute text only for a pure resource. Other media is not scanned.
function pureReadableResourceText(value) {
  return value?.type === 'resource' && isPureStructuredMedia(value) ? readableResourceText(value) : '';
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Native successes own `value` (including null) beside `content`. That value, `meta`, and
// non-text blocks (reasoning, tool-call, tool-addition, tool-removal) are not model text.
function isHostSuccessEnvelope(result) {
  return result?.isError === false
    && Array.isArray(result.content)
    && Object.hasOwn(result, 'value')
    && isPlainRecord(result);
}

// Native failures with no visible body contribute error.message only. error.info stays private.
function hostFailureMessage(result) {
  if (result?.isError !== true || !Array.isArray(result.content)) return undefined;
  const error = result.error;
  if (typeof error?.message !== 'string' || !isPlainRecord(result) || !isPlainRecord(error)) return undefined;
  return error.message;
}

function extractResultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  if (ArrayBuffer.isView(result)) return '[binary content omitted]';
  let firstOmitted = null;
  if (Array.isArray(result.content)) {
    const parts = [];
    for (const block of result.content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      else if (!parts.length && !firstOmitted && isOmittedBinaryContext(block, false)) {
        firstOmitted = omittedBinaryPlaceholder(block);
      }
    }
    if (parts.length) return parts.join('\n');
  }
  if (typeof result.text === 'string') return result.text;
  if (typeof result.output === 'string') return result.output;
  // An MCP result may carry only `structuredContent` (often beside an empty `content` array).
  // Serialize that value directly instead of stringifying the whole { content, structuredContent }
  // wrapper, which keeps the payload compact.
  const structured = result.structuredContent;
  if (structured !== undefined && structured !== null) {
    if (typeof structured === 'string') return longMediaDataUrlPlaceholder(structured) || structured;
    if (isPureStructuredMedia(structured)) return readableResourceText(structured) || omittedBinaryPlaceholder(structured);
    try {
      return JSON.stringify(structured);
    } catch {
      // Not serializable: fall through to whole-result serialization.
    }
  }
  if (firstOmitted) return firstOmitted;
  if (isPureStructuredMedia(result)) return readableResourceText(result) || omittedBinaryPlaceholder(result);
  if (isOmittedBinaryContext(result, false)) return omittedBinaryPlaceholder(result);
  // No visible text/output/structuredContent. Host envelopes must not fall through to a
  // whole-object JSON dump; ordinary objects without isError still stringify in full.
  if (isHostSuccessEnvelope(result)) return '';
  const failureMessage = hostFailureMessage(result);
  if (failureMessage !== undefined) return failureMessage;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

const DATA_URL_IMAGE_PATTERN = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s;

function requestImageTarget(width, height, maxBytes) {
  return {
    width,
    height,
    // maxBytes is retained for DSH 0.2 attachment providers; the v0.3 provider
    // reads maxImageBytes and imageTargetBytes instead.
    maxBytes,
    maxImageBytes: maxBytes,
    imageTargetBytes: maxBytes,
  };
}

// Shared host lookup for a file marker, an offloaded image, or an additional-context image.
// Mapping failure yields '' so the marker never keeps the host path or a thrown message.
function mappedReadonlyPath(read, attachment, attachments, mapHostPath) {
  if (!attachment || typeof read !== 'function' || typeof mapHostPath !== 'function') return '';
  try {
    const hostPath = read.call(attachments, attachment);
    const mapped = typeof hostPath === 'string' && hostPath.trim() ? mapHostPath(hostPath) : '';
    return typeof mapped === 'string' && mapped.trim() ? mapped : '';
  } catch {
    return '';
  }
}

function readonlyAttachmentText(kind, attachment, attachments, mapHostPath, fallback) {
  const file = kind === 'file';
  const name = attachment?.name || (file ? 'file' : 'image');
  const label = file
    ? `File "${name}" (${attachment?.bytes ?? 0} bytes)`
    : `Image ${JSON.stringify(name)}`;
  const mapped = attachment
    ? mappedReadonlyPath(file ? attachments?.fileHostPath : attachments?.imageHostPath, attachment, attachments, mapHostPath)
    : '';
  if (!mapped && fallback !== undefined) return fallback;
  const located = mapped ? `; read-only at ${JSON.stringify(mapped)}` : '';
  return `[${label}${located}]`;
}

// A native DSH user-message image is an attachment reference only: offloaded images stay
// placeholders, and MCP-style data/url/blob blocks keep their conservative text fallback.
function isNativeUserImageBlock(block) {
  const attachment = block?.attachment;
  if (block?.offloaded === true || !attachment || typeof attachment !== 'object') return false;
  if (typeof attachment.attachmentId !== 'string' || !attachment.attachmentId.trim()) return false;
  return [block, attachment].every(value =>
    value.data === undefined && value.url === undefined && value.blob === undefined);
}

async function formatMcpContent(result, { attachments, signal, additionalContexts, imageDetail, mapHostPath, imageDeadlineAt, contextsCurrent } = {}) {
  const items = [];
  let imageBytes = 0;
  let omittedDataImage = false;
  let imageReadSignal = null;
  const imageFallbackText = (block, fallback) => {
    signal?.throwIfAborted?.();
    if (!block.attachment) return fallback;
    return readonlyAttachmentText('image', block.attachment, attachments, mapHostPath, fallback);
  };
  const pushImage = (data, mimeType, block, notice) => {
    if (!data) return;
    if (imageBytes + data.length > MAX_MCP_INLINE_IMAGE_BYTES) {
      items.push({ type: 'text', text: imageFallbackText(block, '[image omitted: inline size budget exceeded]') });
      return;
    }
    imageBytes += data.length;
    if (notice) items.push({ type: 'text', text: notice });
    items.push({ type: 'image', data, mimeType });
  };
  // One read path for main and additional-context images; callers keep their own fallback.
  const readAttachmentImage = async (attachment, mimeType) => {
    try {
      signal?.throwIfAborted?.();
      const attachmentId = attachment?.attachmentId;
      if (!imageReadSignal) {
        const remainingMs = (imageDeadlineAt ?? Infinity) - performance.now();
        const timeoutMs = Math.min(MAX_IMAGE_FORMAT_TIMEOUT_MS, Math.floor(remainingMs / 2));
        if (!(timeoutMs > 0)) return null;
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        imageReadSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      }
      if (imageReadSignal.aborted) return null;
      const req = await raceAbort(Promise.resolve(attachments.readImageRequest(
        attachment,
        imageDetail === 'low'
          ? requestImageTarget(512, 512, 262_144)
          : requestImageTarget(2048, 2048, 1_048_576),
        imageReadSignal,
      )), imageReadSignal);
      signal?.throwIfAborted?.();
      if (!matchesImageReference(attachmentId, req, attachment)) return null;
      const bytes = req?.data;
      const data = bytes
        ? (bytes instanceof Uint8Array
          ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : Buffer.from(bytes)).toString('base64')
        : '';
      if (!data) return null;
      return {
        data,
        mimeType: text(req?.mediaType) ? req.mediaType : mimeType,
        notice: imageResizeNotice(attachment, req?.width, req?.height),
      };
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      return null;
    }
  };

  if (Array.isArray(result?.content)) {
    for (const block of result.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        items.push({ type: 'text', text: block.text });
      } else if (block.type === 'file') {
        items.push({
          type: 'text',
          text: readonlyAttachmentText('file', block.attachment, attachments, mapHostPath),
        });
      } else if (block.type === 'image') {
        if (block.offloaded === true) {
          const mapped = block.attachment
            ? mappedReadonlyPath(attachments?.imageHostPath, block.attachment, attachments, mapHostPath)
            : '';
          const name = JSON.stringify(block.attachment?.name || 'image');
          items.push({
            type: 'text',
            text: mapped
              ? `[Image ${name} offloaded; read-only copy at ${JSON.stringify(mapped)}]`
              : '[image unavailable]',
          });
          continue;
        }
        let data = typeof block.data === 'string' && block.data.length > 0 ? block.data : '';
        let mimeType = text(block.mimeType) ? block.mimeType : (text(block.mediaType) ? block.mediaType : 'image/png');
        if (!data && typeof block.url === 'string') {
          // Accept data: URL images so their base64 never degrades into token-heavy plain text.
          const match = DATA_URL_IMAGE_PATTERN.exec(block.url);
          if (match) {
            data = match[2];
            mimeType = match[1];
          }
        }
        if (data) {
          pushImage(data, mimeType, block);
        } else if (typeof block.url === 'string' && /^\s*data:/i.test(block.url)) {
          // Unprocessable data: URLs must never fall through to extractResultText JSON.
          const reference = imageFallbackText(block, '');
          if (reference) items.push({ type: 'text', text: reference });
          else omittedDataImage = true;
        } else if (typeof block.url === 'string' && block.url.length > 0) {
          // Remote image URLs cannot be inlined; surface the URL instead of silently dropping it.
          items.push({ type: 'text', text: `[Image URL: ${block.url}]` });
        } else if (!block.url && block.attachment) {
          if (typeof attachments?.readImageRequest !== 'function') {
            items.push({ type: 'text', text: imageFallbackText(block, '[image unavailable]') });
          } else if (imageBytes >= MAX_MCP_INLINE_IMAGE_BYTES) {
            items.push({ type: 'text', text: imageFallbackText(block, '[image omitted: inline size budget exceeded]') });
          } else {
            const attachment = block.attachment;
            const attachmentId = attachment?.attachmentId;
            const resolved = await readAttachmentImage(attachment, mimeType);
            const fallbackBlock = attachment?.attachmentId === attachmentId ? { attachment } : {};
            if (resolved) {
              pushImage(resolved.data, resolved.mimeType, fallbackBlock, resolved.notice);
            } else {
              items.push({ type: 'text', text: imageFallbackText(fallbackBlock, '[image unavailable]') });
            }
          }
        } else if (ArrayBuffer.isView(block.data) || typeof block.blob === 'string' || ArrayBuffer.isView(block.blob)) {
          // Raw binary/blob image blocks must never fall through to extractResultText JSON.
          const reference = imageFallbackText(block, '');
          if (reference) items.push({ type: 'text', text: reference });
          else omittedDataImage = true;
        }
      } else if (block.type === 'resource') {
        // Keep real resource text, including beside a blob. Blank text or a data URL stays a
        // placeholder and cannot fall through into JSON.
        const resourceText = readableResourceText(block);
        items.push({ type: 'text', text: resourceText || omittedBinaryPlaceholder(block) });
      } else if (
        typeof block.data === 'string'
        || ArrayBuffer.isView(block.data)
        || block.type === 'audio'
        || block.type === 'blob'
      ) {
        // Never fall through to extractResultText(result) JSON: raw binary/base64 would flood context.
        items.push({ type: 'text', text: `[${String(block.type || 'binary')} content omitted]` });
      }
    }
  }
  // Some tools publish their payload only in `structuredContent` beside blank text blocks;
  // replace those no-op items so the value is not swallowed by the placeholder content.
  if (
    result?.structuredContent !== undefined
    && result?.structuredContent !== null
    && (items.every(it => it.type === 'text' && it.text === '')
      || ((result?.isError !== true || !hostFailureMessage(result)?.trim())
        && items.every(it => it.type === 'text' && typeof it.text === 'string' && it.text.trim() === '')))
  ) {
    items.splice(0, items.length, {
      type: 'text',
      text: extractResultText({ structuredContent: result.structuredContent }),
    });
  }
  if (omittedDataImage && items.every(it => it.type === 'text' && it.text === '')) {
    const fallbackText = text(result?.text) ? result.text : (text(result?.output) ? result.output : '[image unavailable]');
    items.splice(0, items.length, { type: 'text', text: fallbackText });
  } else if (!items.length) {
    items.push({ type: 'text', text: extractResultText(result) });
  } else if (result?.isError === true && items.every(it => it?.type === 'text' && (typeof it.text !== 'string' || it.text.trim() === ''))) {
    const failureMessage = hostFailureMessage(result);
    if (failureMessage !== undefined) items.splice(0, items.length, { type: 'text', text: failureMessage });
  }
  // An omitted bad image must stay visible beside ordinary text or structuredContent,
  // without duplicating a placeholder already produced by the empty-content fallback.
  if (
    omittedDataImage
    && !items.some(it => it.type === 'text' && it.text === '[image unavailable]')
  ) {
    items.push({ type: 'text', text: '[image unavailable]' });
  }
  const mainLength = items.length;
  if (Array.isArray(additionalContexts)) {
    for (const ctxBlock of additionalContexts) {
      if (!contextsCurrent()) break;
      if (ctxBlock == null) continue;
      const structured = ctxBlock.structuredContent;
      const structuredMedia = isOmittedBinaryContext(structured, false) && (
        ArrayBuffer.isView(structured)
        || Reflect.ownKeys(structured).every(key => ['type', 'data', 'url', 'blob', 'resource', 'attachment', 'mimeType', 'mediaType'].includes(key))
      );
      let extraText = '';
      let inlinedContextImage = false;
      if (typeof ctxBlock === 'string') {
        extraText = ctxBlock;
      } else if (Array.isArray(ctxBlock.content)) {
        const parts = [];
        const flushParts = () => {
          if (!parts.length) return;
          const textValue = parts.join('\n');
          parts.length = 0;
          if (textValue.trim().length > 0) items.push({ type: 'text', text: textValue });
        };
        const isUserMessage = ctxBlock.role === 'user';
        for (const block of ctxBlock.content) {
          if (!contextsCurrent()) break;
          if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
          else if (block?.type === 'file') {
            parts.push(readonlyAttachmentText('file', block.attachment, attachments, mapHostPath));
          } else if (block?.type === 'image') {
            // Keep the existing marker (name/read-only path) before any inlined image.
            parts.push(readonlyAttachmentText('image', block.attachment, attachments, mapHostPath));
            if (isUserMessage && isNativeUserImageBlock(block)
              && typeof attachments?.readImageRequest === 'function'
              && imageBytes < MAX_MCP_INLINE_IMAGE_BYTES) {
              let resolved;
              try { resolved = await readAttachmentImage(block.attachment, 'image/png'); }
              catch (err) { if (!contextsCurrent()) break; throw err; }
              if (!contextsCurrent()) break;
              if (resolved && imageBytes + resolved.data.length <= MAX_MCP_INLINE_IMAGE_BYTES) {
                flushParts();
                pushImage(resolved.data, resolved.mimeType, block, resolved.notice);
                inlinedContextImage = true;
              }
            }
          } else if (block?.type === 'resource') {
            // Blank text or a data URL stays absent so an outer text/output/structuredContent
            // fallback keeps its existing priority.
            const resourceText = readableResourceText(block);
            if (resourceText) parts.push(resourceText);
          }
        }
        extraText = parts.join('\n');
      } else if (typeof ctxBlock.data === 'string' && ctxBlock.type && ctxBlock.type !== 'text') {
        // A bare binary/base64 context block must never fall into JSON.stringify and flood context.
        // Extra business keys stay omitted rather than being stripped down to resource text.
        extraText = pureReadableResourceText(ctxBlock)
          || `[${String(ctxBlock.type)} content omitted]`;
      } else if (isOmittedBinaryContext(ctxBlock)) {
        extraText = pureReadableResourceText(ctxBlock) || omittedBinaryPlaceholder(ctxBlock);
      } else if (!structuredMedia) {
        extraText = extractResultText(ctxBlock);
      }
      let hasExtraText = typeof extraText === 'string' && extraText.trim().length > 0;
      if (!hasExtraText && typeof ctxBlock === 'object' && !inlinedContextImage) {
        if (typeof ctxBlock.text === 'string' && ctxBlock.text.trim()) extraText = ctxBlock.text;
        else if (typeof ctxBlock.output === 'string' && ctxBlock.output.trim()) extraText = ctxBlock.output;
        else if (structuredMedia) {
          extraText = readableResourceText(structured) || omittedBinaryPlaceholder(structured);
        } else if (structured != null) {
          extraText = extractResultText({ structuredContent: structured });
        }
        hasExtraText = typeof extraText === 'string' && extraText.trim().length > 0;
      }
      if (hasExtraText) items.push({ type: 'text', text: extraText });
    }
  }
  return { items, mainLength };
}

function extractSettledResult(batchOrSingle, callId) {
  if (Array.isArray(batchOrSingle?.results)) {
    const found = batchOrSingle.results.find(item => item?.callId === callId)?.result;
    if (found == null) throw new Error('The host returned no settled result for this tool call.');
    return found;
  }
  if (
    batchOrSingle && typeof batchOrSingle === 'object'
    && Array.isArray(batchOrSingle.additionalContexts) && batchOrSingle.additionalContexts.length > 0
    && !Array.isArray(batchOrSingle) && !ArrayBuffer.isView(batchOrSingle)
    && (Object.getPrototypeOf(batchOrSingle) === Object.prototype || Object.getPrototypeOf(batchOrSingle) === null)
    && typeof batchOrSingle.toJSON !== 'function'
    && Reflect.ownKeys(batchOrSingle).every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(batchOrSingle, key);
      return typeof key === 'string' && descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
    })
  ) {
    // Direct results include bridge-published contexts; keep their business fields as the settled payload.
    const { additionalContexts, ...settled } = batchOrSingle;
    return settled;
  }
  return batchOrSingle;
}

function buildToolExecutionInput({ callId, name, args, signal, step, agent }) {
  const normalizedArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  return {
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(normalizedArgs) }],
    signal,
    ...(step?.toolSet ? { toolSet: step.toolSet } : {}),
    ...(step?.toolStep ? { toolStep: step.toolStep } : {}),
    ...(agent !== undefined ? { agent } : {}),
    callId,
    name,
    arguments: normalizedArgs,
  };
}

function copyForwardHeaders(incomingHeaders, extraHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(incomingHeaders || {})) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    // Only the relay may supply Bili attribution, and only for the Bili hop.
    if (lower === 'x-bili-plugin' || lower.startsWith('x-bili-plugin-')) continue;
    out[lower] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v === undefined || v === null) continue;
    out[k.toLowerCase()] = String(v);
  }
  return out;
}

// Codex CLI sometimes omits the Fast service tier on outgoing JSON requests. When a relay route is
// bound with the Fast tier, inject `service_tier: "priority"` into a request body that did not pin
// a non-default tier itself; every other request is forwarded byte-for-byte unchanged.
function canInjectRelayServiceTier(buffer, req, suffix, serviceTier) {
  if (!text(serviceTier)) return false;
  if (req.method !== 'POST') return false;
  if (!buffer || buffer.length === 0) return false;
  const contentEncoding = req.headers['content-encoding'];
  if (contentEncoding !== undefined && String(contentEncoding).trim().toLowerCase() !== 'identity') return false;
  const contentType = req.headers['content-type'];
  if (contentType !== undefined && !String(contentType).toLowerCase().includes('json')) return false;
  const reqPath = suffix.split('?')[0];
  return /(?:^|\/)(?:responses|chat\/completions)$/.test(reqPath);
}

function injectRelayServiceTier(parsed, serviceTier) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.service_tier === undefined || parsed.service_tier === null || parsed.service_tier === 'default') {
    parsed.service_tier = serviceTier;
    return true;
  }
  return false;
}

const SERVICE_TIER_PREFIX_RE = /^\{"model":"[A-Za-z0-9._:/-]+","stream":true,"service_tier":"priority",/;
const SERVICE_TIER_DUPLICATE_OR_ESCAPE_RE = /"service_tier"|\\u00[567]/;

// Fast-path only compact CLI headers whose 3rd key already pins priority; scan the rest (with a
// 13-char seam carry) so duplicate keys or \u005x-\u007x key escapes fall back to full JSON.parse.
function hasPinnedServiceTierHeader(buffer, serviceTier) {
  if (!buffer || buffer.length < MIN_SCATTER_RELAY_BYTES || serviceTier !== 'priority') return false;
  const chunks = Buffer.isBuffer(buffer) ? [buffer] : buffer.chunks;
  if (!chunks?.length) return false;
  const prefix = SERVICE_TIER_PREFIX_RE.exec(chunks[0].toString('latin1', 0, 256));
  if (!prefix) return false;
  let offset = prefix[0].length;
  let carry = '';
  for (const chunk of chunks) {
    const part = offset ? chunk.subarray(offset) : chunk;
    offset = 0;
    // 92 is backslash (key escape); 95 is underscore (literal service_tier key).
    if ((part.includes(92) || part.includes(95)) &&
        SERVICE_TIER_DUPLICATE_OR_ESCAPE_RE.test(part.toString('latin1'))) return false;
    const seam = carry ? carry + part.toString('latin1', 0, 13) : '';
    if (seam && SERVICE_TIER_DUPLICATE_OR_ESCAPE_RE.test(seam)) return false;
    carry = part.length < 13 ? (carry + part.toString('latin1')).slice(-13)
      : part.toString('latin1', part.length - 13);
  }
  return true;
}

// Codex can keep the pre-failure DSH ACP tool definitions cached across a Bili outage: while the
// proxy was unreachable this bridge exposed compress/decompress/search_context/acp_status/acp_cache
// again, so Codex may still echo those exact wire names in its next /responses request even after
// refreshRouteTools has hidden them again. Bili's mergeOwnedTools (0.1.219) dedupes only exact
// names, so forwarding them would make the recovery packet carry both the namespaced DSH copy and
// Bili's own compression tools, and the model could pick a name that no longer executes. This drops
// only this bridge's own registered ACP wire definitions from the body sent to Bili; every other
// tool, every other request shape, and the direct-fallback body stay byte-identical.
function biliOwnedWireNames(buffer, req, suffix, route) {
  if (req.method !== 'POST' || !buffer || buffer.length === 0) return null;
  // Only requests that will actually carry the proxy-lane header are rewritten: without a
  // conversation session there is no lane, so the DSH surface must stay exactly as Codex sent it.
  if (!asciiHeader(route?.sessionId)) return null;
  const contentEncoding = req.headers['content-encoding'];
  if (contentEncoding !== undefined && String(contentEncoding).trim().toLowerCase() !== 'identity') return null;
  const contentType = req.headers['content-type'];
  if (contentType !== undefined && !String(contentType).toLowerCase().includes('json')) return null;
  const reqPath = suffix.split('?')[0];
  if (!/(?:^|\/)responses$/.test(reqPath)) return null;
  const byName = route?.toolAliasState?.byName;
  if (!(byName instanceof Map)) return null;
  const ownedWireNames = new Set();
  for (const dshName of BILI_PROXY_OWNED_TOOL_NAMES) {
    const alias = byName.get(dshName);
    // Exact registered alias only: a prefix-wide match could swallow an unrelated tool that
    // merely shares the stem, and an unregistered tool was never cached from this bridge.
    if (text(alias)) {
      ownedWireNames.add(`${CODEX_HOST_TOOL_WIRE_PREFIX}${alias}`);
      ownedWireNames.add(`${LEGACY_CODEX_DSH_TOOL_WIRE_PREFIX}${alias}`);
    }
  }
  return ownedWireNames.size ? ownedWireNames : null;
}

function stripCachedBiliOwnedToolDefs(parsed, ownedWireNames) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.tools)) return false;
  const keptTools = parsed.tools.filter(tool => !(
    tool && typeof tool.name === 'string' && ownedWireNames.has(tool.name)
  ));
  let changed = false;
  if (keptTools.length !== parsed.tools.length) {
    parsed.tools = keptTools;
    changed = true;
  }
  // A forced tool_choice naming a stripped definition would be rejected upstream as an unknown
  // tool; dropping it restores the API default (auto) without inventing a replacement.
  const forcedName = parsed.tool_choice && typeof parsed.tool_choice === 'object'
    ? parsed.tool_choice.name
    : null;
  if (typeof forcedName === 'string' && ownedWireNames.has(forcedName)) {
    delete parsed.tool_choice;
    changed = true;
  }
  return changed;
}

function withoutBodyDigestHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !BODY_DIGEST_HEADERS.has(k.toLowerCase())));
}

function forwardHttpRequest({ targetUrl, method, headers, body, signal, headersTimeoutMs }) {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(Object.assign(new Error('Unsupported upstream protocol'), { code: 'RELAY_UNSUPPORTED_PROTOCOL' }));
      return;
    }
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const reqHeaders = { ...headers, host: url.host };
    if (body && body.length > 0) reqHeaders['content-length'] = String(body.length);
    else delete reqHeaders['content-length'];
    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || (isHttps ? 443 : 80),
      method,
      path: `${url.pathname}${url.search}`,
      headers: reqHeaders,
      agent: isHttps ? relayHttpsAgent : relayHttpAgent,
    });
    let headersTimer = null;
    let settled = false;
    const onAbort = () => req.destroy(new Error('Client aborted relay request'));
    const cleanup = () => {
      if (headersTimer !== null) {
        clearTimeout(headersTimer);
        headersTimer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const rejectOnce = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const resolveOnce = upstreamRes => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(upstreamRes);
    };
    req.on('socket', socket => { socket.setNoDelay?.(true); });
    req.once('error', err => {
      rejectOnce(err);
    });
    if (signal) {
      if (signal.aborted) {
        const err = new Error('Client aborted relay request');
        req.destroy(err);
        reject(err);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (Number.isSafeInteger(headersTimeoutMs) && headersTimeoutMs > 0) {
      // Bound only the wait for response headers. Once `response` arrives the timer is cleared
      // above, so a long-lived SSE body is never cut off by this timeout.
      headersTimer = setTimeout(() => {
        headersTimer = null;
        const err = Object.assign(new Error('Upstream response headers timed out'), { code: 'BILI_HEADERS_TIMEOUT' });
        req.destroy(err);
        rejectOnce(err);
      }, headersTimeoutMs);
    }
    req.once('response', upstreamRes => {
      resolveOnce(upstreamRes);
    });
    if (!body || !body.length) req.end();
    else if (Buffer.isBuffer(body)) req.end(body);
    else {
      // The bounded body is already buffered and its exact Content-Length is set; batch writes.
      req.cork();
      for (const chunk of body.chunks) req.write(chunk);
      req.end(); // uncorks and flushes
    }
  });
}

/**
 * Create a lightweight loopback bridge server shared across the adapter's lifetime.
 * Exposes:
 * - Streamable HTTP MCP endpoint at /mcp/<routeToken>
 * - billion-context attribution relay at /bili-relay/<routeToken>/...
 */
export function createBridge({
  getTools = () => undefined,
  getAttachments = () => undefined,
  mapHostPath,
  resolveAgent = () => undefined,
  // Presentation transports a host may present in place of the registry projection (DSH reserves
  // `run_code` for PTC). Extend this list so a renamed or additional transport cannot silently
  // reintroduce the deadlock.
  presentationTransportTools = ['run_code'],
  discoverBiliOrigin,
  biliHeadersTimeoutMs = DEFAULT_BILI_HEADERS_TIMEOUT_MS,
  onToolActivity,
  log,
} = {}) {
  const relayHeadersTimeoutMs = Number.isSafeInteger(biliHeadersTimeoutMs) && biliHeadersTimeoutMs > 0
    ? biliHeadersTimeoutMs
    : DEFAULT_BILI_HEADERS_TIMEOUT_MS;
  let server = null;
  let port = 0;
  let listeningPromise = null;
  let closed = false;
  const routes = new Map();
  let cachedBili = { value: null, until: 0, override: '' };
  const stats = {
    biliRequests: 0,
    directRequests: 0,
    biliFallbacks: 0,
    mcpCalls: 0,
    mcpListChangedPushes: 0,
    lastBiliOrigin: null,
    lastBiliStatus: null,
  };

  function resolveBiliOrigin(override = '') {
    const now = Date.now();
    const key = typeof override === 'string' ? override.trim() : '';
    if (cachedBili.until > now && cachedBili.override === key) return cachedBili.value;
    const found = typeof discoverBiliOrigin === 'function'
      ? normalizeLoopbackOrigin(discoverBiliOrigin(key))
      : readBiliOriginSync({ override: key });
    cachedBili = { value: found, until: now + BILI_DISCOVERY_TTL_MS, override: key };
    if (found) stats.lastBiliOrigin = found;
    return found;
  }

  function invalidateBiliCache() {
    cachedBili = { value: null, until: 0, override: '' };
  }

  // Older schemas() registries refuse the reserved run_code name, so their transport face stays
  // verbatim. Resolving it from that projection would hide run_code and list every direct tool.
  const PRESENTATION_TRANSPORT_TOOL_NAMES = new Set(
    (Array.isArray(presentationTransportTools) ? presentationTransportTools : [])
      .filter(name => typeof name === 'string' && name),
  );

  // `buildToolEntries` derives every advertised name from the flat `name` field, so the transport
  // test reads the same field; accepting a nested `function` shape the bridge never publishes would
  // only hide the two name sources diverging.
  function toolSchemaName(schema) {
    if (!schema || typeof schema !== 'object') return '';
    return typeof schema.name === 'string' ? schema.name : '';
  }

  function authorizedToolNames(schemas) {
    const names = new Set();
    if (!Array.isArray(schemas)) return names;
    for (const schema of schemas) {
      const name = toolSchemaName(schema);
      if (text(name)) names.add(name);
    }
    return names;
  }

  // Only a step-scoped face carries a toolSet gate, so there the host's bind-time model face is the
  // authority and the live registry list may only narrow it: a shared name means both describe the
  // same gated surface, so the live list (which reflects gated revocations) is kept. Once this bind
  // has narrowed, a live list that lost every authorized name publishes nothing instead of falling
  // back, because that fallback would hand the model tools the face had already hidden. Only a
  // route that was disjoint from the very first observation (a stale bind) keeps the live list.
  function narrowToAuthorizedFace(live, authorizedNames, route) {
    if (authorizedNames.size === 0) return live;
    const kept = live.filter(schema => authorizedNames.has(toolSchemaName(schema)));
    if (kept.length > 0) {
      route.authorizedNarrowed = true;
      return kept;
    }
    return route.authorizedNarrowed ? [] : live;
  }

  // A complete root interface (no schemas(), getAll + declares + owner) names definitions that are
  // still this step's original objects, including run_code. Those names only narrow route.schemas.
  // undefined: interface incomplete, keep the schemas()/transport fallback. null: the query threw
  // or was not a list, so publish nothing instead of restoring a replaced entry.
  function liveDeclaredNames(route, toolsSvc, agent) {
    if (!toolsSvc || typeof toolsSvc.schemas === 'function' || typeof toolsSvc.getAll !== 'function') return undefined;
    const toolStep = route.step?.toolStep;
    const owner = toolStep?.agent;
    if (typeof toolStep?.declares !== 'function' || owner == null || (agent != null && agent !== owner)) return undefined;
    try {
      const definitions = toolsSvc.getAll(owner);
      if (!Array.isArray(definitions)) return null;
      const names = new Set();
      for (const definition of definitions) {
        const name = definition?.name;
        if (typeof name !== 'string' || !name || toolStep.declares(definition) !== true) continue;
        names.add(name);
      }
      return names;
    } catch {
      return null;
    }
  }

  function resolveLiveSchemas(route) {
    const toolsSvc = getTools?.();
    const agent = route.step?.agent ?? (route.sessionId ? resolveAgent?.(route.sessionId) : undefined);
    const authorized = Array.isArray(route.schemas) ? route.schemas : [];
    const declared = liveDeclaredNames(route, toolsSvc, agent);
    if (declared instanceof Set) return authorized.filter(schema => declared.has(toolSchemaName(schema)));
    if (declared === null) return [];
    // schemas() and incomplete hosts still publish a transport face verbatim. A complete root
    // already filtered run_code above.
    const authorizedNames = authorizedToolNames(authorized);
    for (const name of authorizedNames) {
      if (PRESENTATION_TRANSPORT_TOOL_NAMES.has(name)) return authorized;
    }
    if (route.step?.toolSet && toolsSvc && typeof toolsSvc.schemas === 'function') {
      try {
        const scoped = toolsSvc.schemas(agent, route.step.toolSet);
        if (Array.isArray(scoped)) return narrowToAuthorizedFace(scoped, authorizedNames, route);
      } catch {
        // Fall back to step/options schemas.
      }
    }
    // A gated toolSet must never widen: if the scoped query fails or returns a non-array, only the
    // bind-time schemas are a safe fallback. Falling back to the unscoped live list would leak
    // tools the step explicitly gated out.
    if (!route.step?.toolSet && route.step && toolsSvc && typeof toolsSvc.schemas === 'function') {
      try {
        const live = toolsSvc.schemas(agent);
        // An authoritative empty list means every tool was revoked; it must win over stale
        // bind-time schemas. Only an exception or a non-array keeps the fallback. No toolSet is
        // active here, so the live list is also the only way tools loaded mid-turn (plugin hot
        // update, lazy SDK load) become visible; filtering it against the bind-time face would
        // break name-based hot resolution.
        if (Array.isArray(live)) return live;
      } catch {
        // Fall back to bind-time schemas.
      }
    }
    if (authorized.length > 0) {
      return authorized;
    }
    return [];
  }

  function biliProxyLaneActive(route) {
    if (!route.useBili) return false;
    if (!asciiHeader(route.sessionId)) return false;
    // MCP-only routes (no upstream base URL) have no physical relay: the Bili proxy lane can never
    // serve them, so a merely discovered origin must not claim the compression surface. Otherwise
    // the bridge would hide working DSH ACP tools that Bili never gets a chance to replace.
    if (!text(route.upstreamBaseUrl)) return false;
    const origin = resolveBiliOrigin(route.biliOriginOverride);
    if (!origin) return false;
    // A relay attempt that actually failed at the network layer marks that exact origin
    // unreachable. While it stays unreachable the proxy-owned tools stay on the bridge surface so
    // a host tool such as search_context keeps working; the state is cleared only by a relay that
    // really reaches the same origin again (or by discovery returning a different origin, which
    // below compares unequal and counts as a fresh lane candidate).
    return route.biliUnreachableOrigin !== origin;
  }

  function filterBiliProxyOwnedSchemas(schemas) {
    if (!Array.isArray(schemas)) return [];
    return schemas.filter(schema => !(
      schema && typeof schema.name === 'string' && BILI_PROXY_OWNED_TOOL_NAMES.has(schema.name)
    ));
  }

  function refreshRouteTools(route, { pushIfChanged = false, force = false } = {}) {
    const rawSchemas = resolveLiveSchemas(route);
    // Codex only reaches DSH through this MCP bridge, and its wire names are namespaced
    // (`mcp__host_tools__compress`), which Bili 0.1.219 never recognizes as its host-scoped
    // `compress`. Bili-routed conversations therefore always request Bili's proxy compression
    // lane (see buildBiliExtraHeaders): Bili injects and executes compress/decompress/
    // search_context/acp_status/acp_cache itself. Mirroring Bili's own `mergeOwnedTools`
    // ownership rule keeps a single compression surface instead of letting the model see and call
    // both copies. This only applies while the proxy lane is actually live: with useBili off,
    // without a conversation session (no plugin headers), or while the proxy is unreachable, the
    // full DSH surface stays untouched so working host tools are never filtered away.
    const schemas = biliProxyLaneActive(route) ? filterBiliProxyOwnedSchemas(rawSchemas) : rawSchemas;
    // Hot path: identical schema elements cannot change tool entries, so skip buildToolEntries and
    // the SHA-256 digest. The snapshot is a shallow copy so an in-place push/pop on the live
    // schema array is still caught by the length mismatch. Explicit change notifications and
    // schema/step re-binds pass force because a caller may have mutated a schema object in place;
    // the forced rebuild still compares digests, so no-change notifications stay silent.
    if (
      !force
      && route.toolsDigest !== null
      && Array.isArray(route.liveSchemasSnapshot)
      && schemas.length === route.liveSchemasSnapshot.length
      && schemas.every((s, i) => s === route.liveSchemasSnapshot[i])
    ) {
      return { entries: route.toolEntries, changed: false };
    }
    const { entries, nameToDsh } = buildToolEntries(schemas, route.toolAliasState);
    const digest = digestToolEntries(entries);
    const changed = route.toolsDigest !== null && route.toolsDigest !== digest;
    route.toolEntries = entries;
    route.nameToDsh = nameToDsh;
    route.liveSchemas = schemas;
    route.liveSchemasSnapshot = [...schemas];
    route.toolsDigest = digest;
    if (pushIfChanged && changed) pushToolsListChanged(route);
    return { entries, changed };
  }

  function pushToolsListChanged(route) {
    if (!route || !route.sseClients.size) return;
    const frame = `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
    for (const sseRes of [...route.sseClients]) {
      if (sseRes.writableEnded || sseRes.destroyed) {
        route.sseClients.delete(sseRes);
        continue;
      }
      try {
        sseRes.write(frame);
        stats.mcpListChangedPushes++;
      } catch {
        route.sseClients.delete(sseRes);
      }
    }
  }

  async function handleMcpToolCall(route, params, reqAbortSignal, stepAtRequest) {
    const toolStartedAt = performance.now();
    if (stepAtRequest == null || route.step !== stepAtRequest) {
      // Idle, or this POST's step was replaced before the body or an earlier batch item finished.
      // Refuse before hooks and before any tool refresh so the replacement turn is not touched.
      return { content: [{ type: 'text', text: 'No active host turn for tool execution.' }], isError: true };
    }
    const step = stepAtRequest;
    const toolsSvc = getTools?.();
    if (!toolsSvc || typeof toolsSvc.execute !== 'function') {
      return { content: [{ type: 'text', text: 'Host tools service is unavailable.' }], isError: true };
    }
    // The bind-time refresh already populated the tool map; only a route that lost it (e.g. a
    // manual reset) needs a rebuild here, so the hot path stays cheap until the call completes.
    if (route.toolsDigest === null) refreshRouteTools(route, { pushIfChanged: false });
    const requestedName = typeof params?.name === 'string' ? params.name : '';
    if (!text(requestedName)) {
      return { content: [{ type: 'text', text: 'Missing tool name.' }], isError: true };
    }
    // An alias allocated earlier in this route but no longer published (its tool was revoked) is
    // retired: fail closed instead of letting a || requestedName fallback execute a real tool
    // whose original name happens to equal the retired alias.
    let retiredAlias = !route.nameToDsh.has(requestedName)
      && Boolean(route.toolAliasState?.used?.has(requestedName));
    if (!retiredAlias && !route.nameToDsh.has(requestedName)) {
      // A plugin can hot-load or defer-load a tool after this route published tools/list; resolve
      // it on demand from live schemas so a call made before the next tools/list re-fetch works.
      // Pushing here matters: the forced rebuild advances the digest, so the post-call refresh would
      // otherwise see `changed === false` and swallow the list_changed Codex needs to re-fetch.
      refreshRouteTools(route, { pushIfChanged: true, force: true });
      // Aliases whose tool vanished must still fail closed after the rebuild.
      retiredAlias = !route.nameToDsh.has(requestedName)
        && Boolean(route.toolAliasState?.used?.has(requestedName));
    }
    // A tool that is not published by the current live tool set must not reach toolsSvc.execute;
    // dynamicTools mode fails closed on the same allow-list check. No requestedName fallback.
    const dshName = retiredAlias ? null : (route.nameToDsh.get(requestedName) ?? null);
    if (!text(dshName)) {
      return {
        content: [{
          type: 'text',
          text: retiredAlias
            ? `Tool alias is no longer available: ${requestedName}`
            : `Tool is not available in this turn: ${requestedName}`,
        }],
        isError: true,
      };
    }
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {};
    const agent = step?.agent ?? (route.sessionId ? resolveAgent?.(route.sessionId) : undefined);
    const signal = step?.signal ? AbortSignal.any([reqAbortSignal, step.signal]) : reqAbortSignal;
    const toolTimeoutMs = Number.isSafeInteger(route.toolTimeoutMs) && route.toolTimeoutMs > 0
      ? route.toolTimeoutMs
      : DEFAULT_TOOL_TIMEOUT_MS;
    stats.mcpCalls++;
    step?.onActivity?.();
    onToolActivity?.({ routeToken: route.token, sessionId: route.sessionId, tool: dshName, phase: 'start' });
    step?.onToolStart?.();

    const additionalContexts = [];
    const invokeOnce = async (toolName, toolArgs) => {
      const callId = `codex-mcp-${randomUUID()}`;
      // A timed-out or cancelled call must abort what it handed to execute, not merely abandon it.
      const callAbort = new AbortController();
      const callSignal = signal
        ? AbortSignal.any([signal, callAbort.signal])
        : callAbort.signal;
      const execInput = buildToolExecutionInput({ callId, name: toolName, args: toolArgs, signal: callSignal, step, agent });
      const run = () => {
        // Activity hooks and the initiator wrapper may revoke a call before execute runs.
        if (callSignal.aborted) throw new Error('MCP tool call was cancelled.');
        if (routes.get(route.token) !== route) throw new Error('MCP route is no longer active.');
        // After runInInitiator, defer activation, and the original retry. Already-entered execute
        // is not interrupted. Wording stays the existing cancellation text.
        if (route.step !== step) throw new Error('MCP tool call was cancelled.');
        return toolsSvc.execute(execInput);
      };
      let timer = null;
      let onSignalAbort = null;
      try {
        const execution = Promise.resolve(
          typeof step?.runInInitiator === 'function' ? step.runInInitiator(run) : run(),
        );
        // If the timeout or cancellation wins, the abandoned call is still running: consume a later
        // rejection so it cannot surface as an unhandled rejection or alter the MCP result already
        // returned.
        execution.catch(() => {});
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            callAbort.abort();
            reject(new Error('MCP tool call timed out.'));
          }, toolTimeoutMs);
          timer.unref?.();
          if (signal) {
            onSignalAbort = () => {
              callAbort.abort();
              reject(new Error('MCP tool call was cancelled.'));
            };
            signal.addEventListener('abort', onSignalAbort, { once: true });
            if (signal.aborted) onSignalAbort();
          }
        });
        const raw = await Promise.race([execution, timeout]);
        const settled = extractSettledResult(raw, callId);
        const contexts = raw?.additionalContexts;
        if (Array.isArray(contexts)) {
          for (const context of contexts) additionalContexts.push(context);
        }
        return { settled };
      } catch (err) {
        return { err };
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (onSignalAbort && signal) signal.removeEventListener('abort', onSignalAbort);
      }
    };

    let mcpSuccess = false;
    try {
      let attempt = await invokeOnce(dshName, args);
      let didDeferActivate = false;
      if (attempt.err !== undefined || attempt.settled?.isError === true) {
        const errObj = attempt.settled ?? attempt.err;
        const msg = attempt.settled === undefined
          ? (attempt.err instanceof Error ? attempt.err.message : String(attempt.err))
          : extractResultText(attempt.settled);
        const deferArgs = isDeferredError(errObj, msg) && !signal.aborted
          ? buildDeferActivateArgs(dshName, route.liveSchemas, route.schemas)
          : null;
        if (deferArgs) {
          const act = await invokeOnce(DEFER_TOOL_NAME, deferArgs);
          if (act.err === undefined && act.settled?.isError !== true && !signal.aborted) {
            didDeferActivate = true;
            attempt = await invokeOnce(dshName, args);
          }
        }
      }
      // Discovery/activation can mutate existing schema objects in place, which the shallow
      // snapshot cannot see: always force a digest check for those tools so a changed schema still
      // pushes notifications/tools/list_changed. Ordinary calls keep the cheap fast path.
      // A turn change during this POST must not rebuild or announce tools for the replacement step.
      if (route.step === step) {
        refreshRouteTools(route, {
          pushIfChanged: true,
          force: didDeferActivate || dshName === 'ops_discover_tools' || dshName === DEFER_TOOL_NAME,
        });
      }
      step?.onActivity?.();
      onToolActivity?.({ routeToken: route.token, sessionId: route.sessionId, tool: dshName, phase: 'end' });

      let result = attempt.settled;
      if (attempt.err !== undefined) {
        const message = attempt.err instanceof Error ? attempt.err.message : String(attempt.err);
        const errorText = String(message || 'Tool execution failed.');
        result = {
          content: [{
            type: 'text',
            text: errorText
              + (isCapabilityNotSelected(attempt.err, errorText) && !errorText.includes(CAPABILITY_NOT_SELECTED_HINT.trim())
                ? CAPABILITY_NOT_SELECTED_HINT : ''),
          }],
          isError: true,
        };
        if (!additionalContexts.length || signal.aborted || route.step !== step) return result;
      }
      const isError = result?.isError === true;
      const contextsCurrent = () => !signal.aborted && route.step === step;
      const { items: content, mainLength } = await formatMcpContent(result, {
        attachments: getAttachments?.(),
        mapHostPath,
        signal,
        additionalContexts: contextsCurrent() ? additionalContexts : [],
        contextsCurrent,
        imageDetail: route.imageDetail,
        imageDeadlineAt: toolStartedAt + toolTimeoutMs,
      });
      if (!contextsCurrent()) content.length = mainLength;
      const settledText = attempt.err === undefined && isError ? extractResultText(attempt.settled) : '';
      if (attempt.err === undefined && isError && isCapabilityNotSelected(attempt.settled, settledText)) {
        const hintText = CAPABILITY_NOT_SELECTED_HINT.trim();
        const main = content.slice(0, mainLength);
        if (!main.some(item => item.type === 'text' && typeof item.text === 'string' && item.text.includes(hintText))) {
          // Append only to a single visible error text; complex results may contain attachment markers.
          const blocks = attempt.settled?.content;
          const singleText = attempt.settled?.structuredContent == null && Array.isArray(blocks) && blocks.length === 1
            && blocks[0]?.type === 'text' && typeof blocks[0].text === 'string' && blocks[0].text === main[0]?.text;
          const failureMessage = Array.isArray(blocks) && blocks.length === 0 && attempt.settled?.structuredContent == null
            ? hostFailureMessage(attempt.settled) : undefined;
          const failureText = typeof failureMessage === 'string' && failureMessage === main[0]?.text;
          if (main.length === 1 && main[0].type === 'text' && (singleText || failureText)) {
            content[0] = { ...content[0], text: content[0].text + CAPABILITY_NOT_SELECTED_HINT };
          } else content.splice(mainLength, 0, { type: 'text', text: hintText });
        }
      }
      mcpSuccess = !isError;
      return { content, ...(isError ? { isError: true } : {}) };
    } catch (err) {
      onToolActivity?.({ routeToken: route.token, sessionId: route.sessionId, tool: dshName, phase: 'end' });
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: message || 'Tool execution failed.' }], isError: true };
    } finally {
      try { step?.recordMcpResult?.(mcpSuccess); } catch { /* observational only */ }
      step?.onToolEnd?.();
    }
  }

  async function handleMcpRpcMessage(route, msg, reqAbortSignal, stepAtRequest, callIds) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = Object.hasOwn(msg, 'id');
    const method = msg.method;
    if (method === 'notifications/cancelled') {
      const requestId = msg.params?.requestId;
      if (requestId !== undefined) {
        // Stop the in-flight tool execution so a cancelled call cannot keep billing/generating.
        // A cancellation belongs to the step its POST captured and may only abort a call owned by
        // that same step; stale body reads and delayed batch entries must not cancel a re-bound
        // step's call that reuses the request id.
        const call = route.inFlightCalls.get(requestId);
        if (call && call.step === stepAtRequest) call.controller.abort();
      }
      return null;
    }
    if (!hasId) return null; // JSON-RPC notification -> 202
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: text(msg.params?.protocolVersion)
            && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(msg.params.protocolVersion)
            ? msg.params.protocolVersion
            : MCP_PROTOCOL_FALLBACK,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'host_tools', version: PLUGIN_VERSION },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }
    if (method === 'tools/list') {
      const { entries } = refreshRouteTools(route, { pushIfChanged: false });
      return { jsonrpc: '2.0', id: msg.id, result: { tools: entries } };
    }
    if (method === 'tools/call') {
      // The Map keeps the raw JSON-RPC id, so 7 and "7" are different calls. A same-type id
      // that is still in flight is refused before execute and must not replace or cancel it.
      const duplicateInBatch = callIds?.has(msg.id);
      callIds?.add(msg.id);
      if (duplicateInBatch || route.inFlightCalls.has(msg.id)) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32600, message: 'Duplicate in-flight request id' },
        };
      }
      const callAbort = new AbortController();
      const call = { controller: callAbort, step: stepAtRequest };
      route.inFlightCalls.set(msg.id, call);
      try {
        const callSignal = reqAbortSignal
          ? AbortSignal.any([callAbort.signal, reqAbortSignal])
          : callAbort.signal;
        const result = await handleMcpToolCall(route, msg.params, callSignal, stepAtRequest);
        return { jsonrpc: '2.0', id: msg.id, result };
      } finally {
        if (route.inFlightCalls.get(msg.id) === call) route.inFlightCalls.delete(msg.id);
      }
    }
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } };
    }
    if (method === 'resources/templates/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { resourceTemplates: [] } };
    }
    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
    }
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
  }

  async function handleMcpRequest(route, req, res) {
    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Mcp-Session-Id': route.token,
      });
      res.write(': connected\n\n');
      route.sseClients.add(res);
      const cleanup = () => {
        route.sseClients.delete(res);
        req.off('close', cleanup);
        res.off('close', cleanup);
        res.off('error', cleanup);
      };
      req.once('close', cleanup);
      res.once('close', cleanup);
      res.once('error', cleanup);
      return;
    }
    if (req.method === 'DELETE') {
      for (const sseRes of route.sseClients) {
        try { sseRes.end(); } catch { /* ignore */ }
      }
      route.sseClients.clear();
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'method not allowed' });
      return;
    }
    // Pin the turn before the body await. Single and batch calls share it; only tools/call enforces it.
    const stepAtRequest = route.step;
    const { tooLarge, buffer } = await readRequestBody(req, MAX_MCP_BODY_BYTES);
    if (req.aborted || res.destroyed) return;
    if (tooLarge) {
      writeJson(res, 413, { error: 'request body too large' }, { Connection: 'close' });
      return;
    }
    if (routes.get(route.token) !== route) {
      writeJson(res, 404, { error: 'unknown mcp route' });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const abortController = new AbortController();
    const onClose = () => { if (!res.writableEnded) abortController.abort(); };
    req.once('aborted', onClose);
    res.once('close', onClose);
    try {
      if (Array.isArray(parsed)) {
        const responses = [];
        // Calls run sequentially, but their IDs remain reserved until this POST completes.
        const callIds = new Set();
        for (const msg of parsed) {
          if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;
          // Route deletion stops new dispatches, but the connected client still gets completed replies.
          if (routes.get(route.token) !== route) break;
          const reply = await handleMcpRpcMessage(route, msg, abortController.signal, stepAtRequest, callIds);
          if (reply) responses.push(reply);
        }
        if (res.writableEnded || res.destroyed) return; // client disappeared while the call ran
        if (!responses.length) {
          res.writeHead(202, { 'Mcp-Session-Id': route.token });
          res.end();
          return;
        }
        writeJson(res, 200, responses, { 'Mcp-Session-Id': route.token });
        return;
      }
      const reply = await handleMcpRpcMessage(route, parsed, abortController.signal, stepAtRequest);
      if (res.writableEnded || res.destroyed) return; // write-back after disconnect throws on dead sockets
      if (!reply) {
        res.writeHead(202, { 'Mcp-Session-Id': route.token });
        res.end();
        return;
      }
      writeJson(res, 200, reply, { 'Mcp-Session-Id': route.token });
    } finally {
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  }

  async function handleBiliRelay(route, subPathWithSearch, req, res) {
    if (!text(route.upstreamBaseUrl)) {
      writeJson(res, 502, { error: 'Missing upstream base URL for relay route' });
      return;
    }
    let { tooLarge, buffer } = await readRequestBody(req, MAX_RELAY_BODY_BYTES, true);
    if (res.destroyed) return;
    if (tooLarge) {
      writeJson(res, 413, { error: 'request body too large' }, { Connection: 'close' });
      return;
    }
    const base = route.upstreamBaseUrl.replace(/\/+$/, '');
    const suffix = subPathWithSearch.startsWith('/') ? subPathWithSearch : `/${subPathWithSearch}`;
    const directUrl = `${base}${suffix}`;
    const biliOrigin = route.useBili ? resolveBiliOrigin(route.biliOriginOverride) : null;
    // Discovery hooks can revoke the route before the response emits `close`.
    if (res.destroyed) return;
    // Both rewrites share a single parse/stringify pass. Skip JSON entirely when neither can apply
    // so large request bodies pass straight through without coalescing.
    const tierEligible = canInjectRelayServiceTier(buffer, req, suffix, route.serviceTier);
    const ownedWireNames = biliOrigin ? biliOwnedWireNames(buffer, req, suffix, route) : null;
    const needParse = Boolean(ownedWireNames)
      || (tierEligible && !hasPinnedServiceTierHeader(buffer, route.serviceTier));
    if (needParse && !Buffer.isBuffer(buffer)) buffer = Buffer.concat(buffer.chunks, buffer.length);
    let tierChanged = false;
    let stripChanged = false;
    let relayBody = buffer;
    let biliBody = buffer;
    let parsed;
    let preStripEntries = null;
    if (needParse) {
      try {
        parsed = JSON.parse(buffer.toString('utf8'));
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (tierEligible) tierChanged = injectRelayServiceTier(parsed, route.serviceTier);
        if (ownedWireNames) {
          // The direct fallback must keep the pre-strip tool surface and key order; remember the
          // top-level entries so it can be re-serialized only if Bili actually fails.
          preStripEntries = Object.entries(parsed);
          stripChanged = stripCachedBiliOwnedToolDefs(parsed, ownedWireNames);
        }
        if (tierChanged || stripChanged) {
          biliBody = Buffer.from(JSON.stringify(parsed), 'utf8');
        }
        if (tierChanged && stripChanged) relayBody = null;
        else if (tierChanged) relayBody = biliBody;
      }
    }
    const directBodyForFallback = () => {
      if (relayBody !== null) return relayBody;
      relayBody = Buffer.from(JSON.stringify(Object.fromEntries(preStripEntries)), 'utf8');
      return relayBody;
    };
    // A rewritten body invalidates any forwarded digest/MD5 of the original bytes.
    const relayHeaders = tierChanged ? withoutBodyDigestHeaders(req.headers) : req.headers;

    const abortController = new AbortController();
    route.relayResponses.set(res, abortController);
    const onClose = () => { if (!res.writableEnded) abortController.abort(); };
    req.once('aborted', onClose);
    res.once('close', onClose);

    const buildBiliExtraHeaders = () => {
      const extra = {};
      const sid = asciiHeader(route.sessionId);
      if (sid) {
        extra['x-bili-plugin'] = CODEX_CLIENT_NAME;
        extra['x-bili-plugin-conversation'] = sid;
        const purpose = asciiHeader(route.purpose || 'conversation');
        if (purpose) extra['x-bili-plugin-purpose'] = purpose;
        // Codex's MCP tool surface is namespaced (`mcp__host_tools__compress`), which Bili 0.1.219
        // never matches against its host-scoped `compress`/`mcp__bili__compress`: with plugin mode
        // on, compressReachable stays false and Bili disables the whole compression surface
        // (nudge, tools, and any fold beyond the one-shot preflight). This relay only exists for
        // the Codex bridge, so ask for Bili's proxy lane unconditionally. Bili then owns and
        // executes the ACP tools, while refreshRouteTools removes the duplicate DSH copies from
        // this route's MCP surface.
        extra['x-bili-plugin-compression'] = 'proxy';
      } else {
        const purpose = asciiHeader(route.purpose);
        if (purpose && purpose !== 'conversation') {
          extra['x-bili-plugin'] = CODEX_CLIENT_NAME;
          extra['x-bili-plugin-purpose'] = purpose;
        }
      }
      const model = asciiHeader(route.model);
      if (model) extra['x-bili-plugin-model'] = model;
      if (Number.isSafeInteger(route.contextWindow) && route.contextWindow > 0) {
        extra['x-bili-plugin-context-window'] = String(route.contextWindow);
      }
      if (Number.isSafeInteger(route.maxOutputTokens) && route.maxOutputTokens > 0) {
        extra['x-bili-plugin-max-output'] = String(route.maxOutputTokens);
      }
      return extra;
    };

    let upstreamRes;
    let onUpstreamAbort;
    try {
      let usedBili = false;
      if (biliOrigin) {
        const biliUrl = `${biliOrigin.replace(/\/+$/, '')}/bili/${directUrl}`;
        // The Bili hop gets the stripped body; the direct fallback below reconstructs the
        // unstripped (but tier-injected) body only when the proxy actually fails.
        const biliForwardHeaders = stripChanged
          ? withoutBodyDigestHeaders(relayHeaders)
          : relayHeaders;
        const headers = copyForwardHeaders(biliForwardHeaders, buildBiliExtraHeaders());
        try {
          upstreamRes = await forwardHttpRequest({
            targetUrl: biliUrl,
            method: req.method || 'POST',
            headers,
            body: biliBody,
            signal: abortController.signal,
            headersTimeoutMs: relayHeadersTimeoutMs,
          });
          usedBili = true;
          stats.biliRequests++;
          stats.lastBiliStatus = upstreamRes.statusCode ?? null;
          // A proxy that answered is live again: hand the compression surface back to Bili and let
          // the existing list_changed path ask Codex to re-list. Only the observed network
          // transition refreshes, so ordinary relayed requests stay on the cheap path.
          if (route.biliUnreachableOrigin !== null) {
            route.biliUnreachableOrigin = null;
            refreshRouteTools(route, { pushIfChanged: true });
          }
        } catch (err) {
          const code = err?.code;
          if (res.destroyed || abortController.signal.aborted || !BILI_UNREACHABLE_CODES.has(code)) throw err;
          // bili-proxy unreachable (restarting or stopped): degrade cleanly to direct upstream.
          invalidateBiliCache();
          stats.biliFallbacks++;
          log?.(`bili-relay fallback to direct upstream: ${code}`);
          // Restore the DSH ACP tools as soon as the proxy is known unreachable, and announce the
          // surface change once per real transition. The proxy header stays on every later Bili
          // attempt (buildBiliExtraHeaders), so the next request doubles as the recovery probe.
          if (route.biliUnreachableOrigin !== biliOrigin) {
            route.biliUnreachableOrigin = biliOrigin;
            refreshRouteTools(route, { pushIfChanged: true });
          }
        }
      }
      if (!upstreamRes) {
        // Fallback callbacks may synchronously revoke the route before `close` is emitted.
        if (res.destroyed) return;
        const headers = copyForwardHeaders(relayHeaders);
        upstreamRes = await forwardHttpRequest({
          targetUrl: directUrl,
          method: req.method || 'POST',
          headers,
          body: directBodyForFallback(),
          signal: abortController.signal,
        });
        stats.directRequests++;
      }

      if (res.destroyed || abortController.signal.aborted) {
        // Client disconnected or the route was revoked while upstream was in flight.
        upstreamRes.destroy();
        return;
      }
      onUpstreamAbort = () => upstreamRes.destroy();
      abortController.signal.addEventListener('abort', onUpstreamAbort, { once: true });

      const respHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) continue;
        respHeaders[k] = v;
      }
      if (usedBili) respHeaders['x-dsh-codex-bili-routed'] = '1';
      res.writeHead(upstreamRes.statusCode || 502, respHeaders);
      res.flushHeaders?.();
      upstreamRes.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      upstreamRes.pipe(res);
      await new Promise(resolve => {
        res.once('finish', resolve);
        res.once('close', resolve);
      });
    } catch (err) {
      // Recovery callbacks can fail after the upstream has responded but before piping starts.
      upstreamRes?.destroy();
      if (res.destroyed) return;
      if (!res.headersSent && !res.writableEnded) {
        const code = err?.code;
        // Keep known failure classes useful without returning raw URL/socket error details.
        const reason = code === 'RELAY_UNSUPPORTED_PROTOCOL' ? 'Unsupported upstream protocol'
          : BILI_UNREACHABLE_CODES.has(code) || code === 'BILI_HEADERS_TIMEOUT' ? code : '';
        writeJson(res, 502, { error: reason ? `Relay request failed: ${reason}` : 'Relay request failed' });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      if (onUpstreamAbort) abortController.signal.removeEventListener('abort', onUpstreamAbort);
      if (upstreamRes && abortController.signal.aborted) upstreamRes.unpipe?.(res);
      req.off('aborted', onClose);
      res.off('close', onClose);
    }
  }

  async function ensureStarted() {
    if (closed) throw new Error('Bridge has been closed');
    if (port > 0) return port;
    if (!listeningPromise) {
      listeningPromise = new Promise((resolve, reject) => {
        const srv = http.createServer((req, res) => {
          if (req.headers.origin) {
            // Loopback bridge must never be drivable by a web page (CSRF/DNS-rebinding).
            writeJson(res, 403, { error: 'forbidden origin' });
            return;
          }
          if (!req.headers.host || !isLoopbackHost(hostnameFromHostHeader(req.headers.host))) {
            writeJson(res, 403, { error: 'forbidden host' });
            return;
          }
          (async () => {
            const url = new URL(req.url || '/', 'http://127.0.0.1');
            const pathname = url.pathname;
            if (pathname.startsWith('/mcp/')) {
              const token = pathname.slice('/mcp/'.length).split('/')[0];
              const route = routes.get(token);
              if (!route) { writeJson(res, 404, { error: 'unknown mcp route' }); return; }
              await handleMcpRequest(route, req, res);
              return;
            }
            if (pathname.startsWith('/bili-relay/')) {
              const rest = pathname.slice('/bili-relay/'.length);
              const slash = rest.indexOf('/');
              const token = slash === -1 ? rest : rest.slice(0, slash);
              const subPath = slash === -1 ? '/' : rest.slice(slash);
              const route = routes.get(token);
              if (!route) { writeJson(res, 404, { error: 'unknown relay route' }); return; }
              route.relayResponses.set(res, null);
              try {
                await handleBiliRelay(route, `${subPath}${url.search}`, req, res);
              } catch (err) {
                // Closing the connection during upload rejects readRequestBody normally.
                if (!res.destroyed) throw err;
              } finally {
                route.relayResponses.delete(res);
              }
              return;
            }
            writeJson(res, 404, { error: 'not found' });
          })().catch(() => {
            log?.('bridge error: request handler failed');
            if (!res.headersSent && !res.writableEnded) writeJson(res, 500, { error: 'internal bridge error' });
            else if (!res.writableEnded) res.end();
          });
        });
        // Keep SSE deltas and notifications off Nagle's delayed-ACK path on the loopback link.
        srv.on('connection', socket => {
          socket.setNoDelay?.(true);
        });
        srv.once('error', err => {
          // Clear the cached promise so a failed listen can be retried instead of wedging forever.
          listeningPromise = null;
          reject(err);
        });
        srv.listen(0, '127.0.0.1', () => {
          if (closed) {
            // close() ran while the listen was pending: drop the socket instead of resurrecting
            // a bridge the caller already tore down.
            try { srv.close(); srv.closeAllConnections?.(); } catch { /* ignore */ }
            reject(new Error('Bridge has been closed'));
            return;
          }
          srv.unref?.();
          server = srv;
          const addr = srv.address();
          port = typeof addr === 'object' && addr ? addr.port : 0;
          resolve(port);
        });
      });
    }
    return listeningPromise;
  }

  async function createRoute({ upstreamBaseUrl = '', useBili = true, biliOriginOverride = '' } = {}) {
    const boundPort = await ensureStarted();
    if (closed) throw new Error('Bridge has been closed');
    const token = randomBytes(24).toString('hex');
    const route = {
      token,
      upstreamBaseUrl,
      useBili: Boolean(useBili),
      biliOriginOverride: typeof biliOriginOverride === 'string' ? biliOriginOverride : '',
      sessionId: null,
      model: null,
      serviceTier: null,
      contextWindow: null,
      maxOutputTokens: null,
      purpose: 'conversation',
      imageDetail: 'auto',
      schemas: [],
      liveSchemas: [],
      liveSchemasSnapshot: null,
      toolEntries: [],
      nameToDsh: new Map(),
      // Route-lifetime alias ownership; dropped with the route, never global or persisted.
      toolAliasState: { byName: new Map(), used: new Set() },
      toolsDigest: null,
      // Bili origin whose relay attempt last failed at the network layer (ECONNREFUSED & friends).
      // Route-lifetime only: a later relay success clears it, and a metadata-only re-bind keeps it,
      // so re-binding the same session/useBili value can never resurrect a dead proxy lane.
      biliUnreachableOrigin: null,
      step: null,
      sseClients: new Set(),
      relayResponses: new Map(),
      inFlightCalls: new Map(),
    };
    routes.set(token, route);
    return {
      token,
      mcpUrl: `http://127.0.0.1:${boundPort}/mcp/${token}`,
      relayBaseUrl: `http://127.0.0.1:${boundPort}/bili-relay/${token}`,
    };
  }

  function bindRoute(token, patch = {}) {
    const route = routes.get(token);
    if (!route) return false;
    // Tool ownership also depends on whether a physical relay exists and which Bili origin owns it,
    // so only an actual value change forces a rebuild. Re-binding the same values (as happens on
    // ordinary metadata updates) stays on the cheap digest path and cannot clear or mask the
    // route-lifetime unreachable-origin evidence.
    const upstreamChanged = patch.upstreamBaseUrl !== undefined
      && route.upstreamBaseUrl !== patch.upstreamBaseUrl;
    const biliOriginChanged = patch.biliOriginOverride !== undefined
      && route.biliOriginOverride !== (patch.biliOriginOverride || '');
    if (patch.upstreamBaseUrl !== undefined) route.upstreamBaseUrl = patch.upstreamBaseUrl;
    if (patch.useBili !== undefined) route.useBili = Boolean(patch.useBili);
    if (patch.biliOriginOverride !== undefined) route.biliOriginOverride = patch.biliOriginOverride || '';
    if (patch.sessionId !== undefined) route.sessionId = patch.sessionId || null;
    if (patch.model !== undefined) route.model = patch.model || null;
    if (patch.serviceTier !== undefined) {
      route.serviceTier = (patch.serviceTier === 'priority' || patch.serviceTier === 'fast') ? 'priority' : null;
    }
    if (patch.contextWindow !== undefined) route.contextWindow = patch.contextWindow ?? null;
    if (patch.maxOutputTokens !== undefined) route.maxOutputTokens = patch.maxOutputTokens ?? null;
    if (patch.purpose !== undefined) route.purpose = patch.purpose || 'conversation';
    if (patch.imageDetail !== undefined) route.imageDetail = patch.imageDetail || 'auto';
    if (Number.isSafeInteger(patch.toolTimeoutMs) && patch.toolTimeoutMs > 0) {
      route.toolTimeoutMs = patch.toolTimeoutMs;
    }
    if (patch.schemas !== undefined) route.schemas = Array.isArray(patch.schemas) ? patch.schemas : [];
    if (patch.step !== undefined) route.step = patch.step;
    // A fresh face/step bind starts a new narrowing window: the stale-bind fallback applies only
    // when this bind never matched the authorized face at all.
    if (patch.schemas !== undefined || patch.step !== undefined) route.authorizedNarrowed = false;
    // Metadata-only updates (model/contextWindow) must not rebuild and re-hash every tool schema.
    // Schema/step binds can carry in-place mutations, so they force a rebuild and let the digest
    // decide whether a list_changed push is actually warranted. useBili, sessionId, upstreamBaseUrl
    // and biliOriginOverride change which tools this route may expose at all (the Bili proxy owns
    // the compression tools once its lane is live), so they force too — but only when their value
    // really changes, so same-value re-binds keep the hot path and the unreachable evidence intact.
    const toolsChangedInput = patch.schemas !== undefined || patch.step !== undefined
      || patch.useBili !== undefined || patch.sessionId !== undefined
      || upstreamChanged || biliOriginChanged;
    if (toolsChangedInput || route.toolsDigest === null) {
      refreshRouteTools(route, { pushIfChanged: true, force: toolsChangedInput });
    }
    return true;
  }

  function unbindStep(token) {
    const route = routes.get(token);
    if (!route) return;
    route.step = null;
    route.serviceTier = null;
  }

  function deleteRoute(token) {
    const route = routes.get(token);
    if (!route) return;
    routes.delete(token);
    for (const { controller } of route.inFlightCalls.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    route.inFlightCalls.clear();
    for (const sseRes of route.sseClients) {
      try { sseRes.end(); } catch { /* ignore */ }
    }
    route.sseClients.clear();
    for (const [res, controller] of route.relayResponses) {
      if (res.writableEnded) continue;
      // Cancel the upstream now rather than waiting for the downstream `close` event.
      controller?.abort();
      res.destroy();
    }
    route.relayResponses.clear();
  }

  function notifyToolsChanged(token) {
    const route = routes.get(token);
    if (!route) return;
    // Explicit change notification may follow an in-place mutation of the live schema objects,
    // which the shallow snapshot cannot see: force the rebuild and let the digest suppress
    // list_changed when nothing actually changed.
    refreshRouteTools(route, { pushIfChanged: true, force: true });
  }

  function notifyAllToolsChanged() {
    for (const route of routes.values()) {
      if (route.step != null) {
        refreshRouteTools(route, { pushIfChanged: true, force: true });
      }
    }
  }

  function status(override = '') {
    return {
      listening: port > 0 && !closed,
      port,
      activeRoutes: routes.size,
      biliOrigin: resolveBiliOrigin(override),
      stats: { ...stats },
    };
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const token of [...routes.keys()]) deleteRoute(token);
    const srv = server;
    server = null;
    port = 0;
    listeningPromise = null;
    if (!srv) return;
    await new Promise(resolve => {
      try {
        // Stop accepting first, then drain Codex keep-alive sockets or plugin teardown hangs.
        srv.close(() => resolve());
        srv.closeAllConnections?.();
        srv.closeIdleConnections?.();
      } catch {
        resolve();
      }
    });
  }

  return {
    ensureStarted,
    hasTools: () => typeof getTools?.()?.execute === 'function',
    createRoute,
    bindRoute,
    unbindStep,
    deleteRoute,
    notifyToolsChanged,
    notifyAllToolsChanged,
    resolveBiliOrigin,
    status,
    close,
  };
}
