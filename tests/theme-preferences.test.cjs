'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(context, file) {
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../TermLume.Windows/Web', file), 'utf8'), context, { filename: file });
}

function themeFixture(storage, readOnly = false) {
  const dataset = {}, warning = { hidden: true };
  const system = { matches: false, addEventListener(name, callback) { this[name] = callback; } };
  const document = {
    currentScript: { hasAttribute: name => readOnly && name === 'data-theme-readonly' },
    documentElement: { dataset }, getElementById: () => warning,
    addEventListener(name, callback) { this[name] = callback; }
  };
  const context = vm.createContext({
    document, window: { localStorage: storage, matchMedia: () => system },
    ui: String.raw, t: String, escapeHtml: String
  });
  load(context, 'theme.js');
  return {
    dataset, warning, document,
    settings: () => vm.runInContext('interfaceTheme.settings()', context),
    changeSystem(dark) { system.matches = dark; system.change(); },
    choose(value) { document.change({ target: { name: 'interface-theme', value, checked: true } }); }
  };
}

test('device theme defaults to dark and only follows OS changes in system mode', () => {
  const saved = new Map();
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const page = themeFixture(storage);
  assert.equal(page.dataset.theme, 'dark');
  page.choose('system');
  assert.equal(page.dataset.theme, 'light');
  page.changeSystem(true);
  assert.equal(page.dataset.theme, 'dark');
  assert.match(page.settings(), /value="system" checked/);
  const restored = themeFixture(storage);
  assert.equal(restored.dataset.theme, 'light');
  restored.choose('light');
  restored.changeSystem(true);
  assert.equal(restored.dataset.theme, 'light');
  assert.match(restored.settings(), /value="light" checked/);
  assert.deepEqual([...saved], [['termlume.interfaceTheme', 'light']]);
  restored.choose('dark');
  restored.changeSystem(false);
  assert.equal(restored.dataset.theme, 'dark');
});

test('invalid or inaccessible theme storage cannot prevent startup or temporary changes', () => {
  assert.equal(themeFixture({ getItem: () => '__proto__' }).dataset.theme, 'dark');
  const fail = () => { throw new Error('unavailable'); };
  const storage = { getItem: fail, setItem: fail };
  const page = themeFixture(storage);
  assert.equal(page.dataset.theme, 'dark');
  page.choose('light');
  assert.equal(page.dataset.theme, 'light');
  assert.equal(page.warning.hidden, false);
  storage.setItem = () => {};
  page.choose('system');
  assert.equal(page.warning.hidden, true);
});

test('the read-only prompt follows the device theme without listening to form changes', () => {
  const page = themeFixture({ getItem: () => 'system' }, true);
  assert.equal(page.document.change, undefined);
  assert.equal(page.dataset.theme, 'light');
  page.changeSystem(true);
  assert.equal(page.dataset.theme, 'dark');
});

function preferencesFixture(platform) {
  const calls = [];
  const document = {
    body: { dataset: {}, classList: { toggle() {} } },
    addEventListener(name, callback) { this[name] = callback; },
    querySelector: () => null, querySelectorAll: () => []
  };
  const shortcuts = {};
  const context = vm.createContext({
    window: { termlume: { platform } }, document, ready: true, activeSession: null, tabMenu: null,
    workspace: { preferences: { shortcuts, fontSize: 17 } }, sessions: new Map(),
    toggleSnippets: () => calls.push('snippets'),
    t: String, $: () => null, setUiLanguage: () => true, updateWindowState() {}, windowMaximized: false,
    terminalTheme: () => ({ background: '#101419' }), openHostEditor: () => calls.push('host'),
    openCommandPalette: () => calls.push('palette'), openTerminalSearch: () => calls.push('find')
  });
  load(context, 'platform.js');
  load(context, 'preferences.js');
  const api = vm.runInContext('preferenceRuntimeReady = true; ({ validateShortcut, applyPreferences })', context);
  function press(code, overrides = {}) {
    let prevented = false;
    document.keydown({
      code, ctrlKey: platform === 'win32', metaKey: platform === 'darwin', shiftKey: true,
      target: { closest: () => null }, preventDefault() { prevented = true; }, stopImmediatePropagation() {},
      ...overrides
    });
    return prevented;
  }
  return { context, calls, shortcuts, press, ...api };
}

for (const platform of ['win32', 'darwin']) {
  test(platform + ' reserves built-in combinations for new assignments while honoring existing shortcuts', () => {
    const { context, calls, shortcuts, press, validateShortcut } = preferencesFixture(platform);
    const prefix = platform === 'darwin' ? 'Meta+Shift+' : 'Ctrl+Shift+';
    assert.throws(() => validateShortcut('newHost', prefix + 'KeyP'), /命令面板/);
    assert.throws(() => validateShortcut('newHost', prefix + 'KeyF'), /搜索终端内容/);
    assert.equal(press('KeyP', { target: context.document }), true);
    assert.equal(press('KeyF'), false);
    context.activeSession = 'connected';
    assert.equal(press('KeyF', { target: context.document }), true);
    shortcuts.newHost = prefix + 'KeyP';
    assert.equal(validateShortcut('newHost', shortcuts.newHost), shortcuts.newHost);
    assert.equal(press('KeyP'), true);
    assert.deepEqual(calls, ['palette', 'find', 'host']);
  });

  test(platform + ' leaves IME, edit and already handled keystrokes alone', () => {
    const { calls, shortcuts, press } = preferencesFixture(platform);
    for (const event of [{ isComposing: true }, { keyCode: 229 }, { key: 'Process' }, { key: 'Dead' }, { defaultPrevented: true }]) {
      assert.equal(press('KeyP', event), false);
    }
    const editing = { target: { closest: () => ({}) }, shiftKey: false };
    const plain = { ctrlKey: false, metaKey: false, shiftKey: false };
    shortcuts.newHost = '';
    assert.equal(press('', plain), false);
    assert.equal(press('KeyN', plain), false);
    shortcuts.copy = '';
    const prefix = platform === 'darwin' ? 'Meta+' : 'Ctrl+';
    for (const code of ['KeyC', 'KeyA', 'ArrowLeft']) {
      shortcuts.newHost = prefix + code;
      assert.equal(press(code, editing), false);
    }
    assert.deepEqual(calls, []);
    assert.equal(press('ArrowLeft', { shiftKey: false }), true);
    shortcuts.newHost = 'F12';
    assert.equal(press('F12', plain), true);
    assert.deepEqual(calls, ['host', 'host']);
  });

  test(platform + ' runs terminal-only shortcuts in xterm but preserves normal form editing', () => {
    const { context, calls, press } = preferencesFixture(platform);
    const xterm = { target: { closest: selector => selector.includes('textarea:not(.xterm-helper-textarea)') ? null : {} } };
    assert.equal(press('KeyS', xterm), false);
    context.activeSession = 'active';
    assert.equal(press('KeyS', { target: { closest: () => ({}) } }), false);
    assert.equal(press('KeyS', xterm), true);
    assert.deepEqual(calls, ['snippets']);
  });
}

test('deferred login rendering updates live terminal options without instantiating restored tabs', () => {
  const { context, applyPreferences } = preferencesFixture('win32');
  const live = { terminal: { options: {} } }, lazy = { terminal: null };
  context.sessions.set('live', live).set('lazy', lazy);
  applyPreferences({ deferRender: true });
  assert.equal(live.terminal.options.fontSize, 17);
  assert.equal(lazy.terminal, null);
  assert.equal(context.workspace.preferences.terminalTheme, 'midnight');
});
