'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function page(native) {
  const events = {};
  const calls = [];
  const nodes = {};
  function element() {
    const handlers = {};
    return {
      classList: { toggle(name, enabled) { this[name] = enabled; } },
      setAttribute(name, value) { this[name] = value; },
      addEventListener(name, callback) { handlers[name] = callback; },
      click() { return handlers.click(); },
      before(child) { nodes['#' + child.id] = child; }
    };
  }
  for (const id of ['.window-brand', '#configure-window-lock', '#lock-workspace-now', '#window-lock-state']) nodes[id] = element();
  const context = vm.createContext({
    window: {
      chrome: { webview: { addEventListener(type, cb) { events[type] = cb; } } },
      termlume: native ? undefined : { platform: 'darwin' }
    },
    document: { addEventListener(type, cb) { events[type] = cb; }, createElement: element },
    MutationObserver: class { observe() {} },
    request: async (op, payload) => { calls.push([op, JSON.stringify(payload)]); return { minutes:0, hello:false }; },
    t: (key, value) => key.replace('{0}', value), icon: () => '',
    toast: message => { throw new Error(message); },
    $: key => nodes[key]
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../TermLume.Windows/Web/window-lock.js'), 'utf8'), context);
  return { events, nodes, context, calls };
}

test('Application lock is offered only on the Windows WebView2 native bridge', () => {
  const { context, calls, events } = page(false);
  assert.equal(context.windowLockPanel(), '');
  context.bindWindowLock();
  assert.equal(events.DOMContentLoaded, undefined);
  assert.deepEqual(calls, []);
});

test('Window lock UI sends only state, configure and lock actions, never passwords or an unlock request', async () => {
  const { context, calls, events, nodes } = page(true);
  events.DOMContentLoaded();
  await Promise.resolve();
  context.bindWindowLock();
  assert.equal(nodes['#window-lock-button'].classList.hidden, true);
  assert.equal(nodes['#lock-workspace-now'].disabled, true);
  await nodes['#configure-window-lock'].click();
  events.message({ data: { type:'windowLockChanged', minutes:10, hello:true } });
  assert.equal(nodes['#window-lock-button'].classList.hidden, false);
  assert.equal(nodes['#lock-workspace-now'].disabled, false);
  assert.match(nodes['#window-lock-state'].textContent, /10.*Windows Hello/);
  await nodes['#window-lock-button'].click();
  await nodes['#lock-workspace-now'].click();
  events.message({ data: { type:'windowLockChanged', minutes:0, hello:false } });
  assert.equal(nodes['#window-lock-button'].classList.hidden, true);
  assert.equal(nodes['#lock-workspace-now'].disabled, true);
  assert.deepEqual(calls, ['status', 'configure', 'lock', 'lock'].map(action => ['windowLock', JSON.stringify({ action })]));
});
