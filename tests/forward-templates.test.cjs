'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const flush = () => new Promise(resolve => setImmediate(resolve));
const source = name => fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web', name), 'utf8');

function element() {
  const children = {}, handlers = {};
  return {
    textContent: '', value: '', open: false, disabled: false,
    showModal() { this.open = true; }, close() { this.open = false; }, focus() { this.focused = true; },
    addEventListener(event, handler) { handlers[event] = handler; },
    emit(event, target) { return handlers[event]({ target, preventDefault() {} }); },
    querySelector(selector) { return children[selector] ??= element(); },
    querySelectorAll() { return []; }, setAttribute() {}
  };
}

async function open() {
  const dialog = element(), calls = [];
  const inputs = dialog.querySelector('form').elements = { localPort: element(), remoteHost: element(), remotePort: element() };
  const session = { generation: 1, status: 'connected', host: { id: 'host', address: 'example.test', username: 'test', port: 22 } };
  const active = { localPort: 15432, remoteHost: 'db.example.test', remotePort: 5432 };
  const template = { id: 'one', hostId: 'host', name: '<test>', localPort: 2111, remoteHost: '::1', remotePort: 1234 };
  const app = vm.createContext({
    document: { body: { append() {} }, getElementById: element, createElement: () => dialog },
    ready: true, authenticationGeneration: 1, authenticationState: { isAuthenticated: true },
    workspaceSyncState: { context: { id: 'workspace' } }, sessions: new Map([['a', session]]), activeSession: 'a',
    ui: (parts, ...values) => parts.reduce((out, part, i) => out + part + (values[i] ?? ''), ''),
    t: key => key, confirmAction: async () => true,
    async request(op, payload) {
      calls.push([op, { ...payload }]);
      if (op === 'forwarding') return { forwards: [active] };
      if (op === 'forwardTemplates') return { templates: payload.action === 'delete' ? [] : [template] };
      throw new Error(op);
    }
  });
  vm.runInContext(source('app.js').split('const bridge =')[0], app);
  vm.runInContext(source('forwarding.js') + '\nopenForwarding()', app);
  await flush();
  const panel = vm.runInContext('forwardingPanel', app);
  return { panel, presets: panel.presets, calls, inputs, app, active };
}

test('templates prefill escaped fields and require an explicit start', async () => {
  const { panel, presets, calls, inputs } = await open();
  assert.match(presets.select.innerHTML, /&lt;test&gt;/);
  presets.select.value = 'one';
  presets.select.emit('change');
  assert.equal(inputs.remoteHost.value, '::1');
  assert.equal(inputs.localPort.value, '2111');
  assert.equal(calls.length, 2);
  panel.form.emit('submit');
  assert.deepEqual(calls.at(-1), ['forwarding', {
    sessionId: 'a', action: 'start', localPort: 2111, remoteHost: '::1', remotePort: 1234
  }]);
});

test('save an active forward without starting another and delete only the selected template', async () => {
  const { panel, presets, calls, active } = await open();
  const scope = { workspaceId: 'workspace', sessionId: 'a', hostId: 'host' };
  panel.list.emit('click', { closest: selector => selector === '[data-copy-port]' ? { dataset: { copyPort: '15432' } } : null });
  assert.equal(presets.name.focused, true);
  presets.save.emit('click');
  assert.equal(calls.length, 2);
  presets.name.value = ' PostgreSQL ';
  presets.save.emit('click');
  assert.deepEqual(calls.at(-1), ['forwardTemplates', { ...scope, action: 'save', name: 'PostgreSQL', ...active }]);
  await flush();
  presets.select.value = 'one';
  presets.select.emit('change');
  await presets.remove.emit('click');
  assert.deepEqual(calls.at(-1), ['forwardTemplates', { ...scope, action: 'delete', id: 'one' }]);
  assert.equal(calls.filter(([op]) => op === 'forwarding').length, 1);
});

test('stale template actions cannot target a different session during confirmation', async () => {
  const { presets, calls, app } = await open();
  presets.select.value = 'one';
  presets.select.emit('change');
  const confirmation = presets.remove.emit('click');
  app.activeSession = 'b';
  await confirmation;
  presets.name.value = 'duplicate';
  presets.save.emit('click');
  assert.equal(calls.length, 2);
});
