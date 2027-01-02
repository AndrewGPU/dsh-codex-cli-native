import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');

test('public npm metadata keeps host peers external and disables automatic host installation', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.name, 'dsh-codex-cli-native');
  assert.notEqual(pkg.private, true);
  assert.deepEqual(pkg.publishConfig, { access: 'public', registry: 'https://registry.npmjs.org/' });
  assert.equal(pkg.repository.url, 'git+https://github.com/AndrewGPU/dsh-codex-cli-native.git');
  assert.equal(pkg.engines.dsh, pkg.peerDependencies['@deepseek-ai/dsh-llm']);
  assert.deepEqual(pkg.engines.dsh.split(' || '), [
    '>=0.2.2-rc.5 <0.3.0-0', '>=0.2.3-alpha.4 <0.2.3', '>=0.3.0-rc.1 <0.4.0-0',
    '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1',
    '0.4.1-alpha.2',
  ]);
  assert.deepEqual(pkg.peerDependencies['@deepseek-ai/schemastery'].split(' || '), [
    '~3.19.0', '~3.20.0-alpha.3', '3.20.2-alpha.3', '3.20.2-alpha.4', '3.21.0', '3.21.1-alpha.1',
    '3.21.1-alpha.3',
  ]);
  assert.deepEqual(pkg.peerDependenciesMeta, {
    '@deepseek-ai/dsh-llm': { optional: true },
    '@deepseek-ai/schemastery': { optional: true },
  });
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}), []);
  assert.deepEqual(pkg.bundledDependencies ?? pkg.bundleDependencies ?? [], []);
  assert.deepEqual(pkg.scripts, { test: 'node --test' }, 'publishing and installation must not add lifecycle hooks');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
});

test('npm installation documentation and the exact shipped allowlist match the package version', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const readme = await read('README.md');
  const notesPath = `docs/release-notes-${pkg.version}.md`;
  const notes = await read(notesPath);
  assert.ok(readme.includes(`npm install ${pkg.name}@${pkg.version}`));
  assert.ok(notes.includes(`npm install ${pkg.name}@${pkg.version}`));
  assert.ok(readme.includes(`https://www.npmjs.com/package/${pkg.name}`));
  assert.ok(readme.includes(notesPath));
  const assetUrl = `https://github.com/AndrewGPU/${pkg.name}/releases/download/v${pkg.version}/${pkg.name}-${pkg.version}.tgz`;
  assert.ok((await read('docs/market-entry.yml.example')).includes(`tarball: ${assetUrl}\n`));
  assert.ok(notes.includes(assetUrl));
  assert.ok(readme.includes('不会自动向正在运行的 DSH 登记插件'));
  assert.ok(readme.includes('64 位 SHA-256'));
  assert.deepEqual(pkg.files, [
    'index.js', 'client.js', 'src/', 'cordis.patch.yml', 'locale/', 'icon.svg',
    'LICENSE', 'THIRD_PARTY_NOTICES.md', 'docs/licensing.md', 'docs/releasing.md',
    'docs/market-entry.yml.example', 'docs/release-notes-0.2.6.md', 'docs/release-notes-0.2.7.md',
    'docs/release-notes-0.2.8.md', 'docs/release-notes-0.2.9.md',
    'docs/release-notes-0.2.11.md', 'docs/release-notes-0.2.12.md',
    'docs/release-notes-0.2.13.md', 'docs/release-notes-0.2.14.md',
    'docs/release-notes-0.2.15.md',
    'docs/release-notes-0.2.16.md',
    'docs/release-notes-0.2.17.md',
    'docs/release-notes-0.2.18.md', 'docs/release-notes-0.2.19.md', 'docs/release-notes-0.2.20.md', 'docs/release-notes-0.2.21.md', 'docs/release-notes-0.2.22.md', 'docs/release-notes-0.2.23.md', 'docs/release-notes-0.2.24.md', 'docs/release-notes-0.2.25.md', 'docs/release-notes-0.2.26.md', 'docs/release-notes-0.2.27.md', 'docs/release-notes-0.2.28.md', 'docs/release-notes-0.2.29.md', 'docs/release-notes-0.2.30.md', 'docs/release-notes-0.2.31.md', 'docs/release-notes-0.2.32.md', 'docs/release-notes-0.2.33.md', 'docs/release-notes-0.2.34.md', 'docs/release-notes-0.2.35.md', 'docs/release-notes-0.2.36.md', 'docs/release-notes-0.2.37.md', 'docs/release-notes-0.2.38.md', 'docs/release-notes-0.2.39.md', 'docs/release-notes-0.2.40.md', 'docs/release-notes-0.2.41.md', 'docs/release-notes-0.2.42.md', 'docs/release-notes-0.2.43.md', 'docs/release-notes-0.2.44.md', 'docs/release-notes-0.2.45.md', 'docs/release-notes-0.2.46.md', 'docs/release-notes-0.2.47.md', 'docs/release-notes-0.2.48.md', 'docs/release-notes-0.2.49.md', 'docs/release-notes-0.2.50.md', 'docs/release-notes-0.2.51.md', 'docs/release-notes-0.2.52.md', 'docs/release-notes-0.2.53.md', 'docs/release-notes-0.2.54.md', 'docs/release-notes-0.3.0.md', 'docs/release-notes-0.3.1.md', 'docs/release-notes-0.3.2.md', 'docs/release-notes-0.3.3.md', 'docs/release-notes-0.3.4.md', 'docs/release-notes-0.3.5.md', 'docs/release-notes-0.3.6.md', notesPath,
  ]);
});
