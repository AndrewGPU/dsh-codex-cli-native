import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL(path, root), 'utf8');

test('package SPDX identifier agrees with the project MIT license', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const license = await read('LICENSE');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.repository.url, 'git+https://github.com/AndrewGPU/dsh-codex-cli-native.git');
  assert.equal(pkg.homepage, 'https://github.com/AndrewGPU/dsh-codex-cli-native#readme');
  assert.equal(pkg.bugs.url, 'https://github.com/AndrewGPU/dsh-codex-cli-native/issues');
  assert.ok(license.startsWith('MIT License\n'));
  assert.ok(license.includes('Copyright (c) 2026 andrew'));
  assert.ok(license.includes('The above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.'));
  assert.ok(license.includes('THE SOFTWARE IS PROVIDED "AS IS"'));
});

test('release allowlist retains license, notices, and the dependency audit', async () => {
  const pkg = JSON.parse(await read('package.json'));
  for (const path of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'docs/licensing.md']) {
    assert.ok(pkg.files.includes(path), `${path} must be explicitly retained in the release`);
    assert.ok((await read(path)).trim(), `${path} must not be empty`);
  }
  // Adding shipped dependencies or SDKs requires reviewing and updating the audit.
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
  assert.equal((pkg.bundledDependencies ?? pkg.bundleDependencies ?? []).length, 0);
  assert.ok(!pkg.files.some(path => /(?:^|\/)(?:node_modules|vendor)(?:\/|$)/.test(path)));
});

test('third-party notice preserves upstream MIT texts without relicensing external tools', async () => {
  const license = await read('LICENSE');
  const notices = await read('THIRD_PARTY_NOTICES.md');
  for (const owner of ['Copyright (c) 2026 dsh-agy-link contributors', 'Copyright (c) 2026 DeepSeek', 'Copyright (c) 2021-present Shigma', 'Copyright (c) Meta Platforms, Inc. and affiliates.']) {
    const upstreamLicense = license.replace('Copyright (c) 2026 andrew', owner).trim();
    assert.ok(notices.includes(upstreamLicense), `the original copyright and complete MIT terms must survive: ${owner}`);
  }
  for (const component of ['@deepseek-ai/dsh-llm', '@deepseek-ai/schemastery', 'React', 'Codex', 'billion-context']) {
    assert.ok(notices.includes(component), `missing dependency boundary: ${component}`);
  }
  assert.ok(notices.includes('不随插件分发'));
  const biliText = /### billion-context 0\.1\.219[^\n]*\n[\s\S]*?```text\n([\s\S]*?)\n```/.exec(notices)?.[1];
  assert.ok(biliText, 'retain the exact installed billion-context version and full supplemental terms');
  // SHA-256 of the independently read installed LICENSE after trimming only outer whitespace.
  assert.equal(createHash('sha256').update(biliText.trim()).digest('hex'), '838f2c9c15655fcea216bfca23fc374a2bdd5fa685b49af5ceed4251195bc1d8');
  const readme = await read('README.md');
  assert.ok(readme.includes('使用 [billion-context](https://github.com/ranxianglei/billion-context)'));
  assert.ok(readme.includes('[acp-kernel](https://github.com/ranxianglei/acp-kernel)'));
  const credits = readme.indexOf('## 可选集成出处');
  assert.ok(credits >= 0 && credits < readme.indexOf('## 支持的能力'), 'keep product attribution prominent in the shipped documentation');
});

test('community submission and release notes match the licensed versioned repository', async () => {
  const pkg = JSON.parse(await read('package.json'));
  const entry = await read('docs/market-entry.yml.example');
  const notes = await read(`docs/release-notes-${pkg.version}.md`);
  const repository = 'https://github.com/AndrewGPU/dsh-codex-cli-native';
  const tarball = `${repository}/releases/download/v${pkg.version}/${pkg.name}-${pkg.version}.tgz`;
  assert.ok(entry.startsWith(`url: ${repository}\nname: AndrewGPU/${pkg.name}\ncategory: model\n`));
  assert.ok(entry.includes('MIT-licensed'));
  assert.ok(entry.includes(`tarball: ${tarball}\n`));
  assert.ok(notes.startsWith(`# ${pkg.name} ${pkg.version}\n`));
  assert.ok(notes.includes(tarball));
  assert.ok(notes.includes(`${repository}/releases/download/v${pkg.version}/SHA256SUMS.txt`));
  assert.ok(notes.includes('[MIT](../LICENSE)'));
  assert.ok(notes.includes('[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)'));
  assert.ok(notes.includes('产品可见出处附加条款'));
  assert.ok(notes.includes('不分发其代码或二进制'));
  for (const content of [entry, notes]) {
    assert.doesNotMatch(content, /UNLICENSED|FULL_COMMIT_SHA|ARCHIVE_SHA256|REPOSITORY_URL|github\.com\/OWNER\//);
  }
});
