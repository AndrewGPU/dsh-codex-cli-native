// Opt-in macOS Electron-as-Node preload:
// ELECTRON_RUN_AS_NODE=1 "$HOST" --import ./scripts/verify-dsh.mjs --test
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const peers = ['@deepseek-ai/dsh-llm', '@deepseek-ai/schemastery'];
const pkgs = ['@deepseek-ai/dsh', ...peers];
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifest = fileURLToPath(new URL('../package.json', import.meta.url));
const configuredRoot = process.env.DSH_VERIFY_NODE_MODULES;
if (configuredRoot !== undefined && (!configuredRoot.trim() || !path.isAbsolute(configuredRoot))) {
  console.error('[verify-dsh] FAIL DSH_VERIFY_NODE_MODULES must be a non-empty absolute node_modules path');
  process.exit(1);
}
const root = configuredRoot === undefined
  ? path.resolve(path.dirname(fs.realpathSync(process.execPath)), '..', 'Resources', 'app.asar', 'dsh', 'node_modules')
  : path.resolve(configuredRoot);
const files = Object.fromEntries(pkgs.map(name => [name, path.join(root, name, 'package.json')]));
const missing = Object.values(files).filter(file => !fs.existsSync(file));
if (missing.length) {
  console.error(`[verify-dsh] FAIL missing installed package under ${root}: ${missing.join(', ')}`);
  process.exit(1);
}
const packageJson = Object.fromEntries(pkgs.map(name => [name, read(files[name])]));
const hostRequire = createRequire(files['@deepseek-ai/dsh']);
const semver = hostRequire('semver');
const project = read(manifest);
const dshDependencies = {
  ...packageJson['@deepseek-ai/dsh'].devDependencies,
  ...packageJson['@deepseek-ai/dsh'].dependencies,
};
const checks = [
  ['@deepseek-ai/dsh', packageJson['@deepseek-ai/dsh'].version, project.engines?.dsh],
  ...peers.map(name => [name, packageJson[name].version, project.peerDependencies?.[name]]),
  ...(configuredRoot === undefined
    ? []
    : peers.map(name => [name, packageJson[name].version, dshDependencies[name]])),
];
const failed = checks.filter(([, version, range]) => !range || !semver.satisfies(version, range));
if (failed.length) {
  console.error(`[verify-dsh] FAIL version outside declaration: ${failed.map(([name, version, range]) => `${name}@${version} vs ${range || '<missing>'}`).join('; ')}`);
  process.exit(1);
}
for (const name of peers) {
  try { hostRequire.resolve(name); } catch (error) {
    console.error(`[verify-dsh] FAIL installed peer ${name} cannot resolve under ${root}: ${error.message}`);
    process.exit(1);
  }
  if (configuredRoot !== undefined) {
    let selectedManifest;
    try {
      selectedManifest = fs.realpathSync(hostRequire.resolve(`${name}/package.json`));
    } catch (error) {
      console.error(`[verify-dsh] FAIL installed peer ${name} package.json cannot resolve from DSH anchor under ${root}: ${error.message}`);
      process.exit(1);
    }
    if (selectedManifest !== fs.realpathSync(files[name])) {
      console.error(`[verify-dsh] FAIL selected ${name} package.json is outside ${root}: ${selectedManifest}`);
      process.exit(1);
    }
  }
}
const anchor = pathToFileURL(files['@deepseek-ai/dsh']).href;
registerHooks({
  resolve(specifier, context, next) {
    const forced = peers.some(name => specifier === name || specifier.startsWith(name + '/'));
    return forced && context.parentURL !== anchor ? next(specifier, { ...context, parentURL: anchor }) : next(specifier, context);
  },
});
const rootLabel = configuredRoot === undefined ? '' : ` root=${root}`;
console.log(`[verify-dsh] OK${rootLabel} ${pkgs.map(name => `${name.split('/')[1]}@${packageJson[name].version}`).join(' ')}`);
