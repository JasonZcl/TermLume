'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/local-security.js'), 'utf8');

async function panel(seconds = 0) {
  const events = [];
  const button = { dataset: { encrypt: 'disable' }, addEventListener(event, fn) { this.click = fn; } };
  const select = { addEventListener(event, fn) { this.change = fn; } };
  const area = {
    isConnected: true,
    querySelector: () => select,
    querySelectorAll: selector => selector === '[data-encrypt]' ? [button] : [button, select]
  };
  const app = vm.createContext({
    ready: true, authenticationGeneration: 1, workspaceSyncState: { context: { id: 'test' } },
    $: () => area, t: key => key, ui: String.raw, settingRow: (name, _, html) => name + html,
    toast() {}, confirmAction: async () => true,
    async request(operation, payload) {
      assert.equal(operation, 'localSecurity');
      events.push({ ...payload });
      if (payload.action === 'disable') throw new Error('interrupted');
      return { encrypted: events.length === 1, supported: true, seconds: payload.seconds ?? seconds };
    }
  });
  vm.runInContext(source, app);
  app.bindLocalSecurity();
  await new Promise(resolve => setImmediate(resolve));
  return { area, button, select, events };
}

test('interrupted local encryption changes reload status instead of showing the prior state', async () => {
  const { area, button, events } = await panel();
  assert.match(area.innerHTML, /本机配置已加密/);
  await button.click();
  assert.deepEqual(events.map(event => event.action), ['status', 'disable', 'status']);
  assert.match(area.innerHTML, /本机配置未加密/);
});

test('invalid clipboard settings can be reset directly to disabled', async () => {
  const { area, select, events } = await panel(null);
  assert.match(area.innerHTML, /value="" disabled selected/);
  await select.change({ target: { value: '0' } });
  assert.deepEqual(events.at(-1), { action: 'clipboard', seconds: 0 });
  assert.match(area.innerHTML, /value="0" selected/);
});
