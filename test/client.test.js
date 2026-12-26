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

function setupPlugin(React, form, { modelDirectories } = {}) {
  const def = loadClientModule();
  const plugin = def.factory(id => {
    if (id === 'react') return React;
    throw new Error(`Unexpected require: ${id}`);
  });
  const locales = [];
  const slotInjects = [];
  const slotRegistrations = [];
  const injectedDeps = [];
  const ctx = {
    get(service) {
      if (service === 'modelDirectories') return modelDirectories;
      return undefined;
    },
    inject(deps, fn) {
      injectedDeps.push(deps);
      return fn(ctx);
    },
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
  return { def, plugin, locales, slotInjects, slotRegistrations, injectedDeps };
}

test('module metadata and ctx.apply registrations', () => {
  const harness = createReactHarness();
  const { def, plugin, locales, slotInjects, slotRegistrations, injectedDeps } = setupPlugin(harness.React, null);

  assert.equal(def.id, 'dsh-codex-cli-native');
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms']);
  assert.deepEqual(injectedDeps, [['modelDirectories']]);
  assert.equal(locales.length, 1);
  assert.equal(locales[0].ns, 'codexCliNative');
  assert.ok(locales[0].dicts.zh && locales[0].dicts.en);
  assert.deepEqual(Object.keys(locales[0].dicts.zh).sort(), Object.keys(locales[0].dicts.en).sort());

  assert.deepEqual(slotInjects, ['plugins.bundle.config', 'conversation.input.right']);
  assert.equal(slotRegistrations.length, 2);
  assert.deepEqual(slotRegistrations[0].meta, {
    name: 'plugins.bundle.config',
    key: 'dsh-codex-cli-native',
    locale: 'codexCliNative',
  });
  assert.equal(slotRegistrations[1].meta.name, 'conversation.input.right');
  assert.equal(slotRegistrations[1].meta.id, 'codex-cli-native-speed');
  assert.equal(typeof slotRegistrations[1].meta.inject, 'function');

  const renderer = slotRegistrations[0].renderer;
  const t = key => key;
  assert.equal(renderer({ view: 'summary', t }), null);
  const el = renderer({ view: 'page', t });
  assert.equal(typeof el.type, 'function');
  assert.equal(el.props.t, t);
});

test('transport and follow-up hints are localized in zh/en', () => {
  const { en, zh } = setupPlugin(createReactHarness().React, null).locales[0].dicts;
  for (const [dict, direct, noFallback, turn, wait] of [[en, /direct/i, /does not fall back to SSE/i, /whole turn/i, /tool waits/i], [zh, /直接连接|直连/, /不回退 SSE/, /整轮结算/, /工具等待/]]) {
    for (const key of ['transportLabel', 'transportAuto', 'transportSse', 'transportWebsocket', 'followUpModeLabel', 'followUpQueue', 'followUpSteer']) assert.ok(dict[key], key);
    for (const re of [/WebSocket/, direct, noFallback, /billion-context/, /Fast HTTP/, /native Fast|原生 Fast/]) assert.match(dict.transportHint, re);
    for (const re of [turn, wait, /Token Monitor/, /dynamicTools/, /tok\/s/, /DSH/]) assert.match(dict.mcpBridgeHint, re);
  }
});

test('ConfigPage validates, saves all 13 fields, and resets to defaults', async () => {
  const harness = createReactHarness();
  const mutations = [];
  let snapshot = {
    status: 'ready',
    value: {
      executable: '/usr/local/bin/codex',
      codexHome: '/Users/alice/.codex',
      speedMode: 'standard',
      outputVerbosity: 'default',
      reasoningSummary: 'auto',
      imageDetail: 'auto',
      transport: 'auto',
      idleTimeoutSec: 600,
      toolUsageWaitMs: 1500,
      mcpBridge: true,
      billionContext: true,
      billionContextOrigin: '',
    },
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
  const getBtn = label => getButtons().find(b => b.props.children[0] === label);
  const getToggle = label => getButtons().filter(b => b.props.children[0] === label);
  const getSaveBtn = () => getButtons().find(b => b.props.children[0] === 'save' || b.props.children[0] === 'saving');
  const getResetBtn = () => getBtn('reset');
  const getStatuses = () => harness.findAll(n => n.type === 'p' && n.props.role === 'status');

  // Numeric settings use text + numeric inputMode so partial edits are preserved without scroll-wheel mutation.
  assert.equal(getInputs()[2].props.type, 'text');
  assert.equal(getInputs()[2].props.inputMode, 'numeric');
  assert.equal(getInputs()[2].props.autoComplete, 'off');
  assert.equal(getInputs()[3].props.type, 'text');
  assert.equal(getInputs()[3].props.inputMode, 'numeric');
  assert.equal(getInputs()[3].props.autoComplete, 'off');

  // Edit and revert: Save enables while the field diverges and re-disables when it matches the saved value.
  getInputs()[0].props.onChange({ target: { value: 'codex2' } });
  assert.equal(getSaveBtn().props.disabled, false);
  getInputs()[0].props.onChange({ target: { value: '/usr/local/bin/codex' } });
  assert.equal(getSaveBtn().props.disabled, true);

  // Choice fields default to auto/queue; changing one marks the form dirty and reverting clears it.
  assert.equal(getBtn('transportAuto').props['aria-pressed'], true);
  assert.equal(getBtn('followUpQueue').props['aria-pressed'], true);
  getBtn('transportWebsocket').props.onClick();
  assert.equal(getSaveBtn().props.disabled, false);
  getBtn('transportAuto').props.onClick();
  assert.equal(getSaveBtn().props.disabled, true);
  getBtn('transportSse').props.onClick();
  assert.equal(getSaveBtn().props.disabled, false);
  getBtn('transportAuto').props.onClick();
  assert.equal(getSaveBtn().props.disabled, true);
  getBtn('followUpSteer').props.onClick();
  assert.equal(getSaveBtn().props.disabled, false);
  getBtn('followUpQueue').props.onClick();
  assert.equal(getSaveBtn().props.disabled, true);

  // Invalid ~ and relative codexHome values are rejected client-side without calling mutate.
  getInputs()[1].props.onChange({ target: { value: '  ~/.codex-alt  ' } });
  await getSaveBtn().props.onClick();
  assert.equal(mutations.length, 0);
  assert.equal(getStatuses().at(-1).props.children[0], 'invalidCodexHome');

  getInputs()[1].props.onChange({ target: { value: 'relative/.codex' } });
  await getSaveBtn().props.onClick();
  assert.equal(mutations.length, 0);
  assert.equal(getStatuses().at(-1).props.children[0], 'invalidCodexHome');

  // Restore valid codexHome, then verify idleTimeoutSec rejects <30, >3600, decimals, and non-numeric strings.
  getInputs()[1].props.onChange({ target: { value: '/Users/alice/.codex' } });
  for (const bad of ['29', '3601', '12.5', 'abc', '']) {
    getInputs()[2].props.onChange({ target: { value: bad } });
    await getSaveBtn().props.onClick();
    assert.equal(mutations.length, 0, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.equal(getStatuses().at(-1).props.children[0], 'invalidIdleTimeout');
  }
  // Restore a valid idle timeout so the usage-wait validation is the one being exercised.
  getInputs()[2].props.onChange({ target: { value: '600' } });
  for (const bad of ['299', '1501', '12.5', 'abc', '']) {
    getInputs()[3].props.onChange({ target: { value: bad } });
    await getSaveBtn().props.onClick();
    assert.equal(mutations.length, 0, `expected ${JSON.stringify(bad)} usage wait to be rejected`);
    assert.equal(getStatuses().at(-1).props.children[0], 'invalidToolUsageWait');
  }

  // billionContextOrigin accepts blank/loopback origins but rejects remote or non-http(s) ones.
  getInputs()[3].props.onChange({ target: { value: '1500' } });
  for (const bad of ['http://example.com:18787', 'ftp://127.0.0.1:18787', 'http://127.0.0.2:18787']) {
    getInputs()[4].props.onChange({ target: { value: bad } });
    await getSaveBtn().props.onClick();
    assert.equal(mutations.length, 0, `expected ${JSON.stringify(bad)} origin to be rejected`);
    assert.equal(getStatuses().at(-1).props.children[0], 'invalidBillionContextOrigin');
  }

  // Valid trimmed paths + all choice fields + both toggles + loopback origin call form.mutate with set ops and expected revision.
  getInputs()[0].props.onChange({ target: { value: '  /opt/homebrew/bin/codex  ' } });
  getInputs()[1].props.onChange({ target: { value: '  /Users/alice/.codex-dsh  ' } });
  getBtn('speedFast').props.onClick();
  getBtn('verbosityHigh').props.onClick();
  getBtn('reasoningSummaryDetailed').props.onClick();
  getBtn('imageDetailOriginal').props.onClick();
  getBtn('transportWebsocket').props.onClick();
  getBtn('followUpSteer').props.onClick();
  getToggle('toggleOff')[0].props.onClick();
  getToggle('toggleOff')[1].props.onClick();
  getInputs()[2].props.onChange({ target: { value: '300' } });
  getInputs()[3].props.onChange({ target: { value: '900' } });
  getInputs()[4].props.onChange({ target: { value: '  http://127.0.0.1:19001/  ' } });
  await getSaveBtn().props.onClick();

  assert.equal(mutations.length, 1);
  assert.deepEqual(mutations[0], {
    ops: [
      { op: 'set', path: ['executable'], value: '/opt/homebrew/bin/codex' },
      { op: 'set', path: ['codexHome'], value: '/Users/alice/.codex-dsh' },
      { op: 'set', path: ['speedMode'], value: 'fast' },
      { op: 'set', path: ['outputVerbosity'], value: 'high' },
      { op: 'set', path: ['reasoningSummary'], value: 'detailed' },
      { op: 'set', path: ['imageDetail'], value: 'original' },
      { op: 'set', path: ['transport'], value: 'websocket' },
      { op: 'set', path: ['followUpMode'], value: 'steer' },
      { op: 'set', path: ['idleTimeoutSec'], value: 300 },
      { op: 'set', path: ['toolUsageWaitMs'], value: 900 },
      { op: 'set', path: ['mcpBridge'], value: false },
      { op: 'set', path: ['billionContext'], value: false },
      { op: 'set', path: ['billionContextOrigin'], value: 'http://127.0.0.1:19001' },
    ],
    revision: 7,
  });
  assert.equal(getStatuses().at(-1).props.children[0], 'saveSuccess');
  assert.equal(getBtn('verbosityHigh').props['aria-pressed'], true);
  assert.equal(getBtn('reasoningSummaryDetailed').props['aria-pressed'], true);
  assert.equal(getBtn('imageDetailOriginal').props['aria-pressed'], true);
  assert.equal(getBtn('transportWebsocket').props['aria-pressed'], true);
  assert.equal(getBtn('followUpSteer').props['aria-pressed'], true);
  assert.equal(getToggle('toggleOff')[0].props['aria-pressed'], true);
  assert.equal(getToggle('toggleOff')[1].props['aria-pressed'], true);
  assert.equal(getInputs()[2].props.value, '300');
  assert.equal(getInputs()[3].props.value, '900');
  assert.equal(getInputs()[4].props.value, 'http://127.0.0.1:19001');

  // Reset calls form.mutate with unset ops for all 13 fields and resets local state to defaults.
  await getResetBtn().props.onClick();
  assert.equal(mutations.length, 2);
  assert.deepEqual(mutations[1], {
    ops: [
      { op: 'unset', path: ['executable'] },
      { op: 'unset', path: ['codexHome'] },
      { op: 'unset', path: ['speedMode'] },
      { op: 'unset', path: ['outputVerbosity'] },
      { op: 'unset', path: ['reasoningSummary'] },
      { op: 'unset', path: ['imageDetail'] },
      { op: 'unset', path: ['transport'] },
      { op: 'unset', path: ['followUpMode'] },
      { op: 'unset', path: ['idleTimeoutSec'] },
      { op: 'unset', path: ['toolUsageWaitMs'] },
      { op: 'unset', path: ['mcpBridge'] },
      { op: 'unset', path: ['billionContext'] },
      { op: 'unset', path: ['billionContextOrigin'] },
    ],
    revision: 8,
  });
  assert.equal(getInputs()[0].props.value, '');
  assert.equal(getInputs()[1].props.value, '');
  assert.equal(getInputs()[2].props.value, '600');
  assert.equal(getInputs()[3].props.value, '1500');
  assert.equal(getInputs()[4].props.value, '');
  assert.equal(getBtn('speedFast').props['aria-pressed'], true);
  assert.equal(getBtn('verbosityDefault').props['aria-pressed'], true);
  assert.equal(getBtn('reasoningSummaryAuto').props['aria-pressed'], true);
  assert.equal(getBtn('imageDetailAuto').props['aria-pressed'], true);
  assert.equal(getBtn('transportAuto').props['aria-pressed'], true);
  assert.equal(getBtn('followUpQueue').props['aria-pressed'], true);
  assert.equal(getToggle('toggleOn')[0].props['aria-pressed'], true);
  assert.equal(getToggle('toggleOn')[1].props['aria-pressed'], true);
  assert.equal(getSaveBtn().props.disabled, true);
  assert.equal(getResetBtn().props.disabled, true);
  assert.equal(getStatuses().at(-1).props.children[0], 'resetSuccess');

  harness.unmount();
});

test('ConfigPage falls back to fast speed and auto transport when snapshot omits them', () => {
  const harness = createReactHarness();
  const snapshot = { status: 'ready', value: {}, revision: 1, writable: true };
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async () => true,
  };
  const { slotRegistrations } = setupPlugin(harness.React, form);
  harness.mount(slotRegistrations[0].renderer({ view: 'page', t: k => k }));
  const buttons = harness.findAll(n => n.type === 'button');
  const pressed = key => buttons.find(b => b.props.children[0] === key).props['aria-pressed'];
  assert.equal(pressed('speedFast'), true);
  assert.equal(pressed('speedStandard'), false);
  assert.equal(pressed('transportAuto'), true);
  assert.equal(pressed('transportSse'), false);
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
  const getSaveBtn = () => getButtons().find(b => b.props.children[0] === 'save' || b.props.children[0] === 'saving');
  const getResetBtn = () => getButtons().find(b => b.props.children[0] === 'reset');
  const getStatuses = () => harness.findAll(n => n.type === 'p' && n.props.role === 'status');

  assert.equal(getStatuses()[0].props.children[0], 'loading');
  assert.equal(getSaveBtn().props.disabled, true);
  assert.equal(getResetBtn().props.disabled, true);

  emit({ status: 'unavailable', value: {}, revision: 1, writable: false });
  assert.equal(getStatuses()[0].props.children[0], 'unavailable');
  assert.equal(getInputs()[0].props.disabled, true);

  emit({
    status: 'ready',
    value: {
      executable: 'codex',
      codexHome: '',
      speedMode: 'standard',
      outputVerbosity: 'low',
      reasoningSummary: 'concise',
      imageDetail: 'high',
      transport: 'websocket',
      followUpMode: 'steer',
      idleTimeoutSec: 120,
    },
    revision: 2,
    writable: false,
  });
  assert.equal(getStatuses()[0].props.children[0], 'readOnly');
  assert.equal(getInputs()[0].props.value, 'codex');
  assert.equal(getInputs()[2].props.value, '120');
  assert.equal(getButtons().find(b => b.props.children[0] === 'verbosityLow').props['aria-pressed'], true);
  assert.equal(getButtons().find(b => b.props.children[0] === 'reasoningSummaryConcise').props['aria-pressed'], true);
  assert.equal(getButtons().find(b => b.props.children[0] === 'imageDetailHigh').props['aria-pressed'], true);
  const transportWs = getButtons().find(b => b.props.children[0] === 'transportWebsocket');
  const followUpSteer = getButtons().find(b => b.props.children[0] === 'followUpSteer');
  assert.equal(transportWs.props['aria-pressed'], true);
  assert.equal(transportWs.props.disabled, true);
  assert.equal(followUpSteer.props['aria-pressed'], true);
  assert.equal(followUpSteer.props.disabled, true);
  assert.equal(getSaveBtn().props.disabled, true);
  assert.equal(getResetBtn().props.disabled, true);

  emit({
    status: 'ready',
    value: {
      executable: 'codex',
      codexHome: '',
      speedMode: 'standard',
      outputVerbosity: 'low',
      reasoningSummary: 'concise',
      imageDetail: 'high',
      transport: 'websocket',
      followUpMode: 'steer',
      idleTimeoutSec: 120,
    },
    revision: 2,
    writable: true,
  });
  assert.equal(getButtons().find(b => b.props.children[0] === 'transportWebsocket').props.disabled, false);
  assert.equal(getSaveBtn().props.disabled, true); // unchanged
  assert.equal(getResetBtn().props.disabled, false); // non-default values present

  // Accepts Windows absolute path and handles false / thrown errors without leaking stack traces.
  getInputs()[1].props.onChange({ target: { value: 'C:\\Users\\alice\\.codex' } });
  await getSaveBtn().props.onClick();
  assert.equal(getStatuses().at(-1).props.children[0], 'saveRejected');

  mutateImpl = async () => {
    throw new Error('INTERNAL_STACK_SECRET');
  };
  await getSaveBtn().props.onClick();
  const errorText = getStatuses().at(-1).props.children[0];
  assert.equal(errorText, 'saveFailed');
  assert.ok(!errorText.includes('INTERNAL_STACK_SECRET'));

  harness.unmount();
});

test('SpeedShortcut lightning button renders only for codex-cli-native and toggles speedMode live', async () => {
  const harness = createReactHarness();
  const setCalls = [];
  let running = false;
  let formSnap = { status: 'ready', value: { speedMode: 'standard' }, revision: 1, writable: true };
  const formListeners = new Set();
  const form = {
    getSnapshot: () => formSnap,
    subscribe(fn) { formListeners.add(fn); return () => formListeners.delete(fn); },
    async set(field, value) {
      setCalls.push([field, value]);
      formSnap = { ...formSnap, value: { ...formSnap.value, [field]: value }, revision: formSnap.revision + 1 };
      for (const fn of formListeners) fn();
      return true;
    },
  };
  let dirSnap = { current: { provider: 'openai-codex', model: 'gpt-6-sol' } };
  const dirListeners = new Set();
  const store = {
    getSnapshot: () => dirSnap,
    subscribe(fn) { dirListeners.add(fn); return () => dirListeners.delete(fn); },
  };
  const modelDirectories = {
    directoryFor(id) {
      if (id === 'bad') throw new Error('no scope');
      return { store };
    },
  };

  const { slotRegistrations, locales } = setupPlugin(harness.React, form, { modelDirectories });
  const shortcut = slotRegistrations[1];
  // Safe when sessionId is undefined or directoryFor throws.
  assert.equal(shortcut.meta.inject(undefined).directory, null);
  assert.equal(shortcut.meta.inject('bad').directory, null);

  const injected = shortcut.meta.inject('sess-1');
  let pressure;
  const t = (key, params) => locales[0].dicts.zh[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''));
  const element = harness.React.createElement(shortcut.renderer, {
    ...injected, t, locked: false, useSession: select => select({ running }),
    useProjection: key => { assert.equal(key, 'contextPressure'); return pressure; },
  });
  const button = () => harness.findAll(n => n.type === 'button')[0];
  const hint = () => harness.findAll(n => n.props?.className === 'codexCliNativeWindowHint')[0];
  const shown = () => {
    const { props } = button();
    return [props['data-speed'], props['aria-pressed']];
  };
  const setRunning = value => { running = value; harness.mount(element); };
  harness.mount(element);
  // Hidden when another provider is selected.
  assert.equal(harness.getTree(), null);
  pressure = { contextWindow: 272000 };
  harness.mount(element);
  assert.equal(hint(), undefined);

  // Appears when codex-cli-native is selected and toggles standard <-> fast.
  dirSnap = { current: { provider: 'codex-cli-native', model: 'gpt-6-sol' } };
  for (const fn of dirListeners) fn();
  let btn = button();
  assert.ok(btn);
  assert.deepEqual(shown(), ['standard', false]);
  assert.equal(hint().props.title, '最近一次请求的窗口上限：272000 token，尚无用量数据');
  assert.equal(hint().props['aria-label'], hint().props.title);
  assert.deepEqual(hint().props.children.map(c => c.props?.children ?? c), [['窗口'], '272k']);
  assert.equal(btn.props.title, t('speedShortcutToFast'));
  for (const p of [{ contextWindow: 0 }, { contextWindow: 1.5 }, { contextWindow: 272000, pressureTokens: 0 }, { contextWindow: 272000, projectedTokens: 0 }, { contextWindow: 272000, projectedTokens: null, pressureTokens: 0 }, { contextWindow: 272000, pressureTokens: null }]) {
    pressure = p;
    harness.mount(element);
    assert.equal(hint(), undefined, JSON.stringify(p));
  }
  pressure = { contextWindow: 272000 };
  harness.mount(element);

  await btn.props.onClick();
  assert.deepEqual(setCalls, [['speedMode', 'fast']]);
  assert.deepEqual(shown(), ['fast', true]);
  btn = button();
  await btn.props.onClick();
  assert.deepEqual(setCalls, [['speedMode', 'fast'], ['speedMode', 'standard']]);

  // While running, clicks stage/cancel visually; only going idle commits a single click once.
  setCalls.length = 0;
  setRunning(true);
  btn = button();
  await btn.props.onClick();
  assert.deepEqual(setCalls, []);
  assert.deepEqual(shown(), ['fast', true]);
  btn = button();
  await btn.props.onClick();
  assert.deepEqual(shown(), ['standard', false]);
  setRunning(false);
  await Promise.resolve();
  assert.deepEqual(setCalls, []);

  setRunning(true);
  await button().props.onClick();
  assert.deepEqual(setCalls, []);
  assert.deepEqual(shown(), ['fast', true]);
  setRunning(false);
  setRunning(false);
  await Promise.resolve();
  assert.deepEqual(setCalls, [['speedMode', 'fast']]);
  assert.deepEqual(shown(), ['fast', true]);
  harness.unmount();
});

test('ConfigPage fences expected revision at dirty base when external updates advance snapshot', async () => {
  const harness = createReactHarness();
  const seenRevisions = [];
  let snapshot = {
    status: 'ready',
    value: {
      executable: '/usr/local/bin/codex',
      codexHome: '',
      speedMode: 'standard',
      outputVerbosity: 'default',
      reasoningSummary: 'auto',
      imageDetail: 'auto',
      idleTimeoutSec: 600,
    },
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
      seenRevisions.push(revision);
      return revision === snapshot.revision;
    },
  };

  const { slotRegistrations } = setupPlugin(harness.React, form);
  harness.mount(slotRegistrations[0].renderer({ view: 'page', t: k => k }));

  const getButtons = () => harness.findAll(n => n.type === 'button');
  const getSaveBtn = () => getButtons().find(b => b.props.children[0] === 'save' || b.props.children[0] === 'saving');
  const getStatuses = () => harness.findAll(n => n.type === 'p' && n.props.role === 'status');

  // Select non-default transport/follow-up at revision 7 so ConfigPage becomes dirty.
  getButtons().find(b => b.props.children[0] === 'transportWebsocket').props.onClick();
  getButtons().find(b => b.props.children[0] === 'followUpSteer').props.onClick();

  // External update (e.g. SpeedShortcut) bumps snapshot to revision 8 while dirty === true.
  snapshot = { ...snapshot, value: { ...snapshot.value, speedMode: 'fast' }, revision: 8 };
  for (const fn of listeners) fn();

  // Clicking Save submits base revision 7 (not 8) so host rejects stale mutation cleanly.
  await getSaveBtn().props.onClick();
  assert.deepEqual(seenRevisions, [7]);
  assert.equal(getStatuses().at(-1).props.children[0], 'saveRejected');

  // A retry after the rejection submits the refreshed base revision 8 and succeeds.
  await getSaveBtn().props.onClick();
  assert.deepEqual(seenRevisions, [7, 8]);
  assert.equal(getStatuses().at(-1).props.children[0], 'saveSuccess');
  harness.unmount();
});

test('SpeedShortcut ignores rapid duplicate clicks while form.set is pending', async () => {
  const harness = createReactHarness();
  const setCalls = [];
  let resolvePending;
  let formSnap = { status: 'ready', value: { speedMode: 'standard' }, revision: 1, writable: true };
  const formListeners = new Set();
  const form = {
    getSnapshot: () => formSnap,
    subscribe(fn) { formListeners.add(fn); return () => formListeners.delete(fn); },
    set(field, value) {
      setCalls.push([field, value]);
      return new Promise(resolve => {
        resolvePending = () => {
          formSnap = { ...formSnap, value: { ...formSnap.value, [field]: value }, revision: formSnap.revision + 1 };
          for (const fn of formListeners) fn();
          resolve(true);
        };
      });
    },
  };
  const store = {
    getSnapshot: () => ({ current: { provider: 'codex-cli-native', model: 'gpt-6-sol' } }),
    subscribe: () => () => {},
  };

  const { slotRegistrations } = setupPlugin(harness.React, form, { modelDirectories: { directoryFor: () => ({ store }) } });
  const shortcut = slotRegistrations[1];
  const injected = shortcut.meta.inject('sess-1');
  harness.mount(harness.React.createElement(shortcut.renderer, { ...injected, t: k => k, locked: false }));

  const btn = harness.findAll(n => n.type === 'button')[0];
  const first = btn.props.onClick();
  const second = btn.props.onClick();
  assert.equal(setCalls.length, 1);

  resolvePending();
  await Promise.all([first, second]);
  assert.deepEqual(setCalls, [['speedMode', 'fast']]);
  harness.unmount();
});
