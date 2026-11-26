import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const clientPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js');
const clientSource = readFileSync(clientPath, 'utf8');

function loadClientModule() {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let registered = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(def) {
        registered = def;
      },
    },
  };
  try {
    vm.runInThisContext(clientSource, { filename: clientPath });
    return registered;
  } finally {
    if (prevDescriptor) Object.defineProperty(globalThis, 'window', prevDescriptor);
    else delete globalThis.window;
  }
}

function createReactHarness() {
  const states = [];
  const refs = [];
  const effects = [];
  const cleanups = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let currentComponent = null;
  let currentProps = null;
  let tree = null;

  function createElement(type, props, ...children) {
    const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false);
    return { type, props: { ...(props || {}), children: flat } };
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  }

  const React = {
    createElement,
    useState(initial) {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
      return [
        states[idx],
        next => {
          const resolved = typeof next === 'function' ? next(states[idx]) : next;
          if (!Object.is(states[idx], resolved)) {
            states[idx] = resolved;
            render();
          }
        },
      ];
    },
    useRef(initial) {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useEffect(fn, deps) {
      const idx = effectIdx++;
      const prev = effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[idx] = { fn, deps, dirty: true };
      }
    },
  };

  function render() {
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    tree = currentComponent(currentProps);
    for (let i = 0; i < effects.length; i++) {
      if (effects[i]?.dirty) {
        effects[i].dirty = false;
        if (typeof cleanups[i] === 'function') cleanups[i]();
        cleanups[i] = effects[i].fn();
      }
    }
    return tree;
  }

  function mount(element) {
    currentComponent = element.type;
    currentProps = element.props;
    return render();
  }

  function unmount() {
    for (const cleanup of cleanups) {
      if (typeof cleanup === 'function') cleanup();
    }
  }

  function findAll(node, predicate, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (predicate(node)) out.push(node);
    for (const child of node.props?.children || []) findAll(child, predicate, out);
    return out;
  }

  return {
    React,
    mount,
    unmount,
    getTree: () => tree,
    findAll: predicate => findAll(tree, predicate),
  };
}

function setupPlugin(React, form) {
  const def = loadClientModule();
  const plugin = def.factory(id => {
    if (id === 'react') return React;
    throw new Error(`Unexpected require: ${id}`);
  });
  const locales = [];
  const slotInjects = [];
  const slotRegistrations = [];
  const ctx = {
    effect(fn, label) {
      const dispose = fn();
      return { label, dispose };
    },
    locale: {
      register(ns, dicts) {
        locales.push({ ns, dicts });
        return () => {};
      },
    },
    slots: {
      inject(slotName, fn) {
        slotInjects.push(slotName);
        return fn();
      },
      register(meta, renderer) {
        slotRegistrations.push({ meta, renderer });
        return () => {};
      },
    },
    configForms: {
      get(id) {
        return id === 'codex-cli-native' ? form : null;
      },
    },
  };
  plugin.apply(ctx);
  return { def, plugin, locales, slotInjects, slotRegistrations };
}

test('module metadata and ctx.apply registrations', () => {
  const harness = createReactHarness();
  const { def, plugin, locales, slotInjects, slotRegistrations } = setupPlugin(harness.React, null);

  assert.equal(def.id, 'dsh-codex-cli-native');
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms']);
  assert.equal(locales.length, 1);
  assert.equal(locales[0].ns, 'codexCliNative');
  assert.ok(locales[0].dicts.zh && locales[0].dicts.en);

  assert.deepEqual(slotInjects, ['plugins.bundle.config']);
  assert.equal(slotRegistrations.length, 1);
  assert.deepEqual(slotRegistrations[0].meta, {
    name: 'plugins.bundle.config',
    key: 'dsh-codex-cli-native',
    locale: 'codexCliNative',
  });

  const renderer = slotRegistrations[0].renderer;
  const t = key => key;
  assert.equal(renderer({ view: 'summary', t }), null);
  const el = renderer({ view: 'page', t });
  assert.equal(typeof el.type, 'function');
  assert.equal(el.props.t, t);
});

test('ConfigPage validates, saves trimmed paths, and resets to defaults', async () => {
  const harness = createReactHarness();
  const mutations = [];
  let snapshot = {
    status: 'ready',
    value: { executable: '/usr/local/bin/codex', codexHome: '/Users/alice/.codex' },
    revision: 7,
    writable: true,
  };
  const listeners = new Set();
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async mutate(ops, revision) {
      mutations.push({ ops, revision });
      const next = { ...snapshot.value };
      for (const op of ops) {
        if (op.op === 'set') next[op.path[0]] = op.value;
        if (op.op === 'unset') delete next[op.path[0]];
      }
      snapshot = { ...snapshot, value: next, revision: revision + 1 };
      for (const fn of listeners) fn();
      return true;
    },
  };

  const { slotRegistrations } = setupPlugin(harness.React, form);
  const el = slotRegistrations[0].renderer({ view: 'page', t: k => k });
  harness.mount(el);

  const getInputs = () => harness.findAll(n => n.type === 'input');
  const getButtons = () => harness.findAll(n => n.type === 'button');
  const getStatuses = () => harness.findAll(n => n.type === 'p' && n.props.role === 'status');

  // Invalid ~ and relative codexHome values are rejected client-side without calling mutate.
  getInputs()[1].props.onChange({ target: { value: '  ~/.codex-alt  ' } });
  await getButtons()[0].props.onClick();
  assert.equal(mutations.length, 0);
  assert.equal(getStatuses().at(-1).props.children[0], 'invalidCodexHome');

  getInputs()[1].props.onChange({ target: { value: 'relative/.codex' } });
  await getButtons()[0].props.onClick();
  assert.equal(mutations.length, 0);
  assert.equal(getStatuses().at(-1).props.children[0], 'invalidCodexHome');

  // Valid trimmed paths call form.mutate with set ops and expected revision.
  getInputs()[0].props.onChange({ target: { value: '  /opt/homebrew/bin/codex  ' } });
  getInputs()[1].props.onChange({ target: { value: '  /Users/alice/.codex-dsh  ' } });
  await getButtons()[0].props.onClick();

  assert.equal(mutations.length, 1);
  assert.deepEqual(mutations[0], {
    ops: [
      { op: 'set', path: ['executable'], value: '/opt/homebrew/bin/codex' },
      { op: 'set', path: ['codexHome'], value: '/Users/alice/.codex-dsh' },
    ],
    revision: 7,
  });
  assert.equal(getStatuses().at(-1).props.children[0], 'saveSuccess');

  // Reset calls form.mutate with unset ops and updated revision.
  await getButtons()[1].props.onClick();
  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations[1], {
    ops: [
      { op: 'unset', path: ['executable'] },
      { op: 'unset', path: ['codexHome'] },
    ],
    revision: 8,
  });
  assert.equal(getInputs()[0].props.value, '');
  assert.equal(getInputs()[1].props.value, '');
  assert.equal(getStatuses().at(-1).props.children[0], 'resetSuccess');

  harness.unmount();
});

test('ConfigPage handles loading, unavailable, read-only, Windows paths, and mutation failures safely', async () => {
  const harness = createReactHarness();
  let snapshot = { status: 'loading', value: undefined, revision: 0, writable: false };
  const listeners = new Set();
  let mutateImpl = async () => false;
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    mutate: (ops, revision) => mutateImpl(ops, revision),
  };

  const { slotRegistrations } = setupPlugin(harness.React, form);
  harness.mount(slotRegistrations[0].renderer({ view: 'page', t: k => k }));
  const emit = next => {
    snapshot = next;
    for (const fn of listeners) fn();
  };
  const getInputs = () => harness.findAll(n => n.type === 'input');
  const getButtons = () => harness.findAll(n => n.type === 'button');
  const getStatuses = () => harness.findAll(n => n.type === 'p' && n.props.role === 'status');

  assert.equal(getStatuses()[0].props.children[0], 'loading');
  assert.equal(getButtons()[0].props.disabled, true);
  assert.equal(getButtons()[1].props.disabled, true);

  emit({ status: 'unavailable', value: {}, revision: 1, writable: false });
  assert.equal(getStatuses()[0].props.children[0], 'unavailable');
  assert.equal(getInputs()[0].props.disabled, true);

  emit({ status: 'ready', value: { executable: 'codex', codexHome: '' }, revision: 2, writable: false });
  assert.equal(getStatuses()[0].props.children[0], 'readOnly');
  assert.equal(getInputs()[0].props.value, 'codex');
  assert.equal(getButtons()[0].props.disabled, true);
  assert.equal(getButtons()[1].props.disabled, true);

  emit({ status: 'ready', value: { executable: 'codex', codexHome: '' }, revision: 2, writable: true });
  assert.equal(getButtons()[0].props.disabled, true); // unchanged
  assert.equal(getButtons()[1].props.disabled, false); // executable is non-empty

  // Accepts Windows absolute path and handles false / thrown errors without leaking stack traces.
  getInputs()[1].props.onChange({ target: { value: 'C:\\Users\\alice\\.codex' } });
  await getButtons()[0].props.onClick();
  assert.equal(getStatuses().at(-1).props.children[0], 'saveRejected');

  mutateImpl = async () => {
    throw new Error('INTERNAL_STACK_SECRET');
  };
  await getButtons()[0].props.onClick();
  const errorText = getStatuses().at(-1).props.children[0];
  assert.equal(errorText, 'saveFailed');
  assert.ok(!errorText.includes('INTERNAL_STACK_SECRET'));

  harness.unmount();
});
