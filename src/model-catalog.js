// Codex advertises most models with `tool_mode: "code_mode_only"`: every tool (including
// the dsh_tools MCP server) is then reachable only from inside the code-mode `exec`
// JavaScript host. DSH deliberately disables `code_mode_host`, so those models can never
// call a tool and each attempt fails closed with "code-mode host is disabled".
//
// Fix: derive a model catalog from Codex's own cache in which `tool_mode` is "direct",
// pass it with `-c model_catalog_json=<file>`, and keep the code-mode host disabled.
// Codex then exposes MCP tools to the model directly and DSH sees ordinary mcpToolCall
// items, which its adapter already accepts.
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MODEL_CATALOG_FILENAME = 'dsh-model-catalog.json';
export const DEFAULT_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

// Remember only successful on-disk catalogs, keyed by codexHome and validated by the
// (mtimeMs, size) of both files. The catalog's own fetched_at drives the TTL so an explicit
// `now` or a different `ttlMs` cannot be bypassed by the memory cache.
const CATALOG_CACHE_MAX = 4;
const catalogCache = new Map(); // codexHome -> { cacheMtimeMs, cacheSize, targetMtimeMs, targetSize, fetchedAtMs, result }

function sameFileState(info, mtimeMs, size) {
  return info && info.mtimeMs === mtimeMs && info.size === size;
}

function rememberCatalog(codexHome, entry) {
  catalogCache.delete(codexHome);
  catalogCache.set(codexHome, entry);
  while (catalogCache.size > CATALOG_CACHE_MAX) catalogCache.delete(catalogCache.keys().next().value);
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

// A usable catalog is any object carrying a models array; Codex writes the cache with
// extra metadata (fetched_at, etag, ...) that the override preserves.
function asCatalog(value) {
  return Array.isArray(value?.models) ? value : null;
}

export function hasCodeModeOnly(models) {
  return Array.isArray(models) && models.some(model => model?.tool_mode === 'code_mode_only');
}

const hasMultiAgentVersion = model => model?.multi_agent_version !== undefined && model?.multi_agent_version !== null;

// Returns { catalog, patched } where catalog is null when no entry needs rewriting.
export function patchCatalog(catalog) {
  const models = Array.isArray(catalog?.models) ? catalog.models : null;
  if (!models) return { catalog: null, patched: 0 };
  let patched = 0;
  const next = models.map(model => {
    const direct = model?.tool_mode === 'code_mode_only';
    const delegated = hasMultiAgentVersion(model);
    if (!direct && !delegated) return model;
    patched += 1;
    return {
      ...model,
      // Direct exposure also advertises Codex's own write tool. File edits must keep going
      // through the dsh_tools bridge so DSH approvals and the workspace file policy stay in
      // charge, so the patched models drop apply_patch from their surface.
      ...(direct ? { tool_mode: 'direct', apply_patch_tool_type: null } : {}),
      // Codex advertises spawn_agent / followup_task / wait_agent / list_agents from the
      // model's own `multi_agent_version`, not from `features.multi_agent`: in CLI 0.176+
      // the feature is deprecated and stays enabled, so the flag no longer removes the
      // collaboration toolset. A model that keeps it can spawn a sub-agent mid-turn; the
      // app-server then reports `subAgentActivity` items the DSH adapter must stop, aborting
      // the whole turn. Clearing the version removes the tools and their delegation
      // instructions, keeping all tool use on the dsh_tools bridge.
      ...(delegated ? { multi_agent_version: null, multi_agent_reasoning_effort: null } : {}),
    };
  });
  if (!patched) return { catalog: null, patched: 0 };
  return { catalog: { ...catalog, models: next }, patched };
}

function freshWithin(catalog, ttlMs, now) {
  const fetchedAt = Date.parse(catalog?.fetched_at ?? '');
  if (!Number.isFinite(fetchedAt)) return false;
  return now - fetchedAt <= ttlMs;
}

// A probe may rewrite the cache; only a catalog stamped later than the one already read
// counts as refreshed. When Codex cannot refresh (offline, custom provider), the cache is
// untouched and the `debug models` output is the only fresh copy.
function cacheIsNewer(refreshed, previous) {
  if (!refreshed) return false;
  if (!previous) return true;
  const before = Date.parse(previous?.fetched_at ?? '');
  const after = Date.parse(refreshed?.fetched_at ?? '');
  if (!Number.isFinite(after)) return false;
  return !Number.isFinite(before) || after > before;
}

async function withinProbeBudget(probe, signal, timeoutMs) {
  if (typeof AbortSignal?.timeout !== 'function') return probe(signal);
  const budget = AbortSignal.timeout(timeoutMs);
  const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, budget]) : budget;
  return probe(combined, budget);
}

async function writeCatalog(targetPath, catalog) {
  const json = JSON.stringify(catalog);
  const existing = await readFile(targetPath, 'utf8').catch(() => null);
  if (existing === json) return true;
  // Unique per call: concurrent open() calls in one process must never share a tmp name.
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, json, { mode: 0o600 });
    await rename(tmpPath, targetPath);
    return true;
  } catch {
    await rm(tmpPath, { force: true }).catch(() => {});
    return false;
  }
}

// Build (and cache on disk) a catalog whose code-mode-only models use the direct tool
// surface. Returns null when no rewrite is needed or the catalog cannot be produced,
// in which case the caller must launch Codex without the override.
export async function ensureDirectToolCatalog({
  codexHome,
  signal,
  probe,
  ttlMs = DEFAULT_CATALOG_TTL_MS,
  probeTimeoutMs = 15000,
  now = Date.now(),
} = {}) {
  signal?.throwIfAborted?.();
  if (typeof codexHome !== 'string' || !codexHome) return null;
  const cachePath = join(codexHome, 'models_cache.json');
  const targetPath = join(codexHome, MODEL_CATALOG_FILENAME);
  const cached = catalogCache.get(codexHome);
  if (cached?.result && Number.isFinite(cached.fetchedAtMs)) {
    const age = now - cached.fetchedAtMs;
    if (age >= 0 && age <= ttlMs) {
      const [cacheStat, targetStat] = await Promise.all([
        stat(cachePath).catch(() => null),
        stat(targetPath).catch(() => null),
      ]);
      signal?.throwIfAborted?.();
      if (sameFileState(cacheStat, cached.cacheMtimeMs, cached.cacheSize)
        && sameFileState(targetStat, cached.targetMtimeMs, cached.targetSize)) {
        rememberCatalog(codexHome, cached);
        return { ...cached.result };
      }
    }
  }
  let catalog = asCatalog(await readJson(cachePath));
  if (typeof probe === 'function' && (!catalog || !freshWithin(catalog, ttlMs, now))) {
    // Codex only refreshes this cache when it is stale, and a first launch, a custom
    // provider, or a corrupt cache may leave it missing entirely; `debug models` still
    // prints the built-in catalog on stdout, so that output is the fallback source.
    let probed = null;
    try { probed = asCatalog(await withinProbeBudget(probe, signal, probeTimeoutMs)); } catch { /* keep cache */ }
    signal?.throwIfAborted?.();
    const refreshed = asCatalog(await readJson(cachePath));
    catalog = cacheIsNewer(refreshed, catalog) ? refreshed : (probed ?? refreshed ?? catalog);
  }
  const { catalog: patched, patched: count } = patchCatalog(catalog);
  if (!patched) return null;
  const home = await stat(codexHome).catch(() => null);
  if (!home?.isDirectory()) return null;
  if (!(await writeCatalog(targetPath, patched))) return null;
  const result = { path: targetPath, patched: count, models: patched.models.length };
  const [cacheStat, targetStat] = await Promise.all([
    stat(cachePath).catch(() => null),
    stat(targetPath).catch(() => null),
  ]);
  if (cacheStat && targetStat) {
    rememberCatalog(codexHome, {
      cacheMtimeMs: cacheStat.mtimeMs,
      cacheSize: cacheStat.size,
      targetMtimeMs: targetStat.mtimeMs,
      targetSize: targetStat.size,
      fetchedAtMs: Date.parse(patched?.fetched_at ?? ''),
      result: { ...result },
    });
  }
  return result;
}
