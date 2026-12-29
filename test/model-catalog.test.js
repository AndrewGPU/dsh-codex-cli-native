import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CATALOG_TTL_MS,
  MODEL_CATALOG_FILENAME,
  ensureDirectToolCatalog,
  hasCodeModeOnly,
  patchCatalog,
} from '../src/model-catalog.js';

function cache(models, fetchedAt = new Date().toISOString()) {
  return { fetched_at: fetchedAt, etag: 'etag-1', client_version: '0.174.0-alpha.17', identity: {}, models };
}

async function homeWithCache(models, fetchedAt) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-unit-'));
  await writeFile(join(home, 'models_cache.json'), JSON.stringify(cache(models, fetchedAt)));
  return home;
}

test('patchCatalog rewrites only code_mode_only models and counts them', () => {
  const input = cache([
    { slug: 'a', tool_mode: 'code_mode_only', apply_patch_tool_type: 'freeform' },
    { slug: 'b' },
    { slug: 'c', tool_mode: null },
    { slug: 'd', tool_mode: 'direct', apply_patch_tool_type: 'freeform' },
    { slug: 'e', tool_mode: 'code_mode_only' },
  ]);
  const { catalog, patched } = patchCatalog(input);
  assert.equal(patched, 2);
  assert.equal(catalog.models[0].tool_mode, 'direct');
  // Codex's own writer tool is dropped from patched surfaces so file edits stay on the bridge.
  assert.equal(catalog.models[0].apply_patch_tool_type, null);
  assert.equal(catalog.models[3].apply_patch_tool_type, 'freeform');
  assert.equal(Object.hasOwn(catalog.models[1], 'tool_mode'), false);
  assert.equal(catalog.models[2].tool_mode, null);
  assert.equal(catalog.models[3].tool_mode, 'direct');
  assert.equal(catalog.models[4].tool_mode, 'direct');
  // Top-level metadata survives so Codex accepts the file as a catalog.
  assert.equal(catalog.etag, 'etag-1');
  assert.equal(catalog.fetched_at, input.fetched_at);
});

test('patchCatalog returns a null catalog when nothing needs rewriting', () => {
  assert.deepEqual(patchCatalog(cache([{ slug: 'a' }, { slug: 'b', tool_mode: 'direct' }])), { catalog: null, patched: 0 });
  assert.deepEqual(patchCatalog(null), { catalog: null, patched: 0 });
  assert.deepEqual(patchCatalog({ models: 'nope' }), { catalog: null, patched: 0 });
});

test('patchCatalog drops the collaboration toolset from models that declare multi_agent_version', () => {
  const input = cache([
    { slug: 'direct', tool_mode: 'direct', multi_agent_version: 'v2', multi_agent_reasoning_effort: 'xhigh' },
    { slug: 'code-mode', tool_mode: 'code_mode_only', multi_agent_version: 'v1', multi_agent_reasoning_effort: 'high' },
    { slug: 'plain' },
  ]);
  const { catalog, patched } = patchCatalog(input);
  assert.equal(patched, 2);
  // Codex 0.176 advertises spawn_agent / followup_task / wait_agent from the model metadata,
  // not from the (now deprecated, still enabled) multi_agent feature, so the rewrite must
  // clear the version or a model-spawned sub-agent aborts the turn on subAgentActivity.
  for (const slug of ['direct', 'code-mode']) {
    const model = catalog.models.find(model => model.slug === slug);
    assert.equal(model.multi_agent_version, null);
    assert.equal(model.multi_agent_reasoning_effort, null);
  }
  // A direct-surface model keeps its tool mode; only the delegation keys are cleared.
  assert.equal(catalog.models[0].tool_mode, 'direct');
  assert.equal(Object.hasOwn(catalog.models[0], 'apply_patch_tool_type'), false);
  assert.equal(catalog.models[1].tool_mode, 'direct');
  assert.equal(catalog.models[1].apply_patch_tool_type, null);
  assert.equal(Object.hasOwn(catalog.models[2], 'multi_agent_version'), false);
  // The rewrite is stable: a second pass finds nothing left to patch.
  assert.deepEqual(patchCatalog(catalog), { catalog: null, patched: 0 });
});

test('hasCodeModeOnly detects the code-mode marker', () => {
  assert.equal(hasCodeModeOnly([{ tool_mode: 'code_mode_only' }]), true);
  assert.equal(hasCodeModeOnly([{ tool_mode: 'direct' }, {}]), false);
  assert.equal(hasCodeModeOnly(null), false);
});

test('ensureDirectToolCatalog patches a fresh cache without probing', async () => {
  const home = await homeWithCache([{ slug: 'gpt-6.1-sol', tool_mode: 'code_mode_only' }, { slug: 'gpt-5.5' }]);
  let probes = 0;
  try {
    const result = await ensureDirectToolCatalog({ codexHome: home, probe: async () => { probes += 1; } });
    assert.equal(probes, 0);
    assert.equal(result.path, join(home, MODEL_CATALOG_FILENAME));
    assert.equal(result.patched, 1);
    assert.equal(result.models, 2);
    const written = JSON.parse(await readFile(result.path, 'utf8'));
    assert.equal(written.models[0].tool_mode, 'direct');
    assert.equal(written.models[0].apply_patch_tool_type, null);
    assert.equal(Object.hasOwn(written.models[1], 'tool_mode'), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog is idempotent and skips writing identical content', async () => {
  const home = await homeWithCache([{ slug: 'a', tool_mode: 'code_mode_only' }]);
  try {
    const first = await ensureDirectToolCatalog({ codexHome: home });
    const firstContent = await readFile(first.path, 'utf8');
    const firstStat = await stat(first.path);
    const second = await ensureDirectToolCatalog({ codexHome: home });
    assert.equal(second.path, first.path);
    assert.equal(await readFile(second.path, 'utf8'), firstContent);
    const secondStat = await stat(second.path);
    assert.equal(secondStat.mtimeMs, firstStat.mtimeMs);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog reuses the successful catalog by stat and invalidates on change', async () => {
  const home = await homeWithCache([{ slug: 'a', tool_mode: 'code_mode_only' }]);
  try {
    const first = await ensureDirectToolCatalog({ codexHome: home });
    const cachePath = join(home, 'models_cache.json');
    // A stat-only hit must not need to read the (possibly large) cache file again.
    await chmod(cachePath, 0o000);
    let probes = 0;
    const second = await ensureDirectToolCatalog({ codexHome: home, probe: async () => { probes += 1; } });
    assert.equal(probes, 0);
    assert.deepEqual(second, first);
    assert.notEqual(second, first);
    await chmod(cachePath, 0o600);
    await writeFile(join(home, 'models_cache.json'), JSON.stringify({
      ...cache([{ slug: 'b', tool_mode: 'code_mode_only' }]), etag: 'etag-2',
    }));
    const next = new Date(Date.now() + 2000);
    await utimes(cachePath, next, next);
    const third = await ensureDirectToolCatalog({ codexHome: home });
    const written = JSON.parse(await readFile(third.path, 'utf8'));
    assert.deepEqual(written.models.map(model => model.slug), ['b']);
    // Atomic replacements can preserve both size and mtime.
    const fixed = new Date('2024-01-01T00:00:00.000Z');
    async function replaceWithSameTime(path, text) {
      const before = await stat(path);
      assert.equal(Buffer.byteLength(text), before.size);
      await utimes(path, fixed, fixed);
      await writeFile(`${path}.tmp`, text);
      await utimes(`${path}.tmp`, fixed, fixed);
      await rename(`${path}.tmp`, path);
      const after = await stat(path);
      assert.equal(after.mtimeMs, fixed.getTime());
      assert.notEqual(after.ino, before.ino);
    }
    // Refresh the remembered stat after setting the fixed timestamp.
    await utimes(cachePath, fixed, fixed);
    await ensureDirectToolCatalog({ codexHome: home });
    const generated = await readFile(third.path, 'utf8');
    await utimes(third.path, fixed, fixed);
    await ensureDirectToolCatalog({ codexHome: home });
    await replaceWithSameTime(third.path, generated.replace('"slug":"b"', '"slug":"d"'));
    const fourth = await ensureDirectToolCatalog({ codexHome: home });
    assert.equal(JSON.parse(await readFile(fourth.path, 'utf8')).models[0].slug, 'b');
    const source = await readFile(cachePath, 'utf8');
    await replaceWithSameTime(cachePath, source.replace('"slug":"b"', '"slug":"c"'));
    const fifth = await ensureDirectToolCatalog({ codexHome: home });
    assert.equal(JSON.parse(await readFile(fifth.path, 'utf8')).models[0].slug, 'c');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog returns null for a missing or unusable cache', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-missing-'));
  try {
    assert.equal(await ensureDirectToolCatalog({ codexHome: home }), null);
    await writeFile(join(home, 'models_cache.json'), '{not json');
    assert.equal(await ensureDirectToolCatalog({ codexHome: home }), null);
    await writeFile(join(home, 'models_cache.json'), JSON.stringify(cache([{ slug: 'a' }])));
    assert.equal(await ensureDirectToolCatalog({ codexHome: home }), null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog probes a stale cache, then patches the refreshed models', async () => {
  const home = await homeWithCache([{ slug: 'old', tool_mode: 'code_mode_only' }], '2020-01-01T00:00:00.000Z');
  let probes = 0;
  try {
    const result = await ensureDirectToolCatalog({
      codexHome: home,
      probe: async () => {
        probes += 1;
        await writeFile(join(home, 'models_cache.json'), JSON.stringify(cache([
          { slug: 'new', tool_mode: 'code_mode_only' },
          { slug: 'newer' },
        ])));
      },
    });
    assert.equal(probes, 1);
    const written = JSON.parse(await readFile(result.path, 'utf8'));
    assert.deepEqual(written.models.map(model => model.slug), ['new', 'newer']);
    assert.equal(written.models[0].tool_mode, 'direct');
    assert.equal(written.models[0].apply_patch_tool_type, null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog tolerates a failing probe and keeps the stale cache', async () => {
  const home = await homeWithCache([{ slug: 'stale', tool_mode: 'code_mode_only' }], '2020-01-01T00:00:00.000Z');
  try {
    const result = await ensureDirectToolCatalog({ codexHome: home, probe: async () => { throw new Error('offline'); } });
    assert.equal(result.path, join(home, MODEL_CATALOG_FILENAME));
    const written = JSON.parse(await readFile(result.path, 'utf8'));
    assert.equal(written.models[0].slug, 'stale');
    assert.equal(written.models[0].tool_mode, 'direct');
    assert.equal(written.models[0].apply_patch_tool_type, null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog probes only beyond the TTL boundary', async () => {
  const fetchedAt = new Date(Date.now() - DEFAULT_CATALOG_TTL_MS + 60_000).toISOString();
  const home = await homeWithCache([{ slug: 'a', tool_mode: 'code_mode_only' }], fetchedAt);
  let probes = 0;
  try {
    await ensureDirectToolCatalog({ codexHome: home, probe: async () => { probes += 1; } });
    assert.equal(probes, 0);
    await ensureDirectToolCatalog({
      codexHome: home,
      now: Date.now() + 5 * 60_000,
      probe: async () => { probes += 1; },
    });
    assert.equal(probes, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog probes a missing cache and uses the probe catalog', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-nocache-'));
  let probes = 0;
  try {
    const result = await ensureDirectToolCatalog({
      codexHome: home,
      probe: async () => {
        probes += 1;
        return cache([{ slug: 'probed', tool_mode: 'code_mode_only' }, { slug: 'plain' }]);
      },
    });
    assert.equal(probes, 1);
    assert.equal(result.path, join(home, MODEL_CATALOG_FILENAME));
    const written = JSON.parse(await readFile(result.path, 'utf8'));
    assert.deepEqual(written.models.map(model => model.slug), ['probed', 'plain']);
    assert.equal(written.models[0].tool_mode, 'direct');
    assert.equal(written.models[0].apply_patch_tool_type, null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog probes a corrupt cache and falls back to the probe catalog', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-corrupt-'));
  let probes = 0;
  try {
    await writeFile(join(home, 'models_cache.json'), '{not json');
    const result = await ensureDirectToolCatalog({
      codexHome: home,
      probe: async () => { probes += 1; return { models: [{ slug: 'probed', tool_mode: 'code_mode_only' }] }; },
    });
    assert.equal(probes, 1);
    const written = JSON.parse(await readFile(result.path, 'utf8'));
    assert.deepEqual(written.models.map(model => model.slug), ['probed']);
    assert.equal(written.models[0].tool_mode, 'direct');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog returns null when a missing cache cannot be probed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-noprobe-'));
  try {
    assert.equal(await ensureDirectToolCatalog({ codexHome: home, probe: async () => { throw new Error('offline'); } }), null);
    assert.equal(await ensureDirectToolCatalog({ codexHome: home, probe: async () => null }), null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog propagates aborts instead of swallowing them', async () => {
  const home = await homeWithCache([{ slug: 'a', tool_mode: 'code_mode_only' }], '2020-01-01T00:00:00.000Z');
  const controller = new AbortController();
  try {
    await assert.rejects(
      ensureDirectToolCatalog({
        codexHome: home,
        signal: controller.signal,
        probe: async combined => {
          controller.abort();
          await new Promise(resolve => setTimeout(resolve, 5));
          combined.throwIfAborted();
          return null;
        },
      }),
      error => error.name === 'AbortError',
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog returns null when the home is not a directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-codex-catalog-file-'));
  try {
    const file = join(root, 'home-file');
    await writeFile(file, 'x');
    assert.equal(await ensureDirectToolCatalog({ codexHome: file }), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ensureDirectToolCatalog returns null when the catalog cannot be written', async () => {
  const home = await homeWithCache([{ slug: 'a', tool_mode: 'code_mode_only' }]);
  try {
    await chmod(home, 0o500);
    assert.equal(await ensureDirectToolCatalog({ codexHome: home }), null);
    await chmod(home, 0o700);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
