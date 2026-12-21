'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = name => fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web', name), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function element() {
  const listeners = {}, children = new Map();
  return {
    disabled: false, open: false, textContent: '', value: '',
    setAttribute() {}, focus() { this.focused = true; },
    addEventListener(type, callback) { listeners[type] = callback; },
    emit(type, event = {}) { listeners[type]({ preventDefault() {}, ...event }); },
    showModal() { this.open = true; },
    close() { if (this.open) { this.open = false; this.emit('close'); } },
    remove() { this.removed = true; },
    querySelector(selector) {
      if (!children.has(selector)) children.set(selector, element());
      return children.get(selector);
    },
    querySelectorAll(selector) { return selector === 'input' ? Object.values(this.elements) : []; }
  };
}

function desktop() {
  const calls = [], notices = [], button = element();
  const session = { id: 'a', generation: 1, status: 'connected', host: { username: '<user>', address: '::1', port: 22 } };
  const document = {
    body: { append() {} },
    getElementById(name) { assert.equal(name, 'forwarding-button'); return button; },
    createElement(name) {
      assert.equal(name, 'dialog');
      const dialog = element();
      dialog.querySelector('form').elements = { localPort: element(), remoteHost: element(), remotePort: element() };
      return dialog;
    }
  };
  const app = vm.createContext({
    document, ready: true, authenticationGeneration: 1, authenticationState: { isAuthenticated: true },
    sessions: new Map([['a', session]]), activeSession: 'a',
    ui: (parts, ...values) => parts.reduce((out, part, i) => out + part + (values[i] ?? ''), ''),
    t: (key, ...args) => key.replace(/\{(\d+)\}/g, (_, i) => args[i]),
    toast: (...args) => notices.push(args),
    request(op, fields) {
      return new Promise((resolve, reject) => calls.push({
        op, fields: { ...fields }, reply: forwards => resolve({ forwards }), fail: text => reject(new Error(text))
      }));
    }
  });
  document.querySelector = selector => { assert.equal(selector, '#forwarding-button'); return button; };
  vm.runInContext(source('app.js').split('const bridge =')[0], app);
  vm.runInContext(source('forwarding.js'), app);
  function open() {
    button.emit('click');
    return vm.runInContext('forwardingPanel', app);
  }
  return {
    app, session, button, calls, notices, open,
    async load(forwards = []) { const panel = open(); calls.at(-1).reply(forwards); await flush(); return panel; }
  };
}

const first = { localPort: 15432, remoteHost: 'db.example.test', remotePort: 5432 };
const second = { localPort: 1024, remoteHost: '::1', remotePort: 65535 };
function start(panel, values = first) {
  for (const [key, value] of Object.entries(values)) panel.form.elements[key].value = String(value);
  panel.form.emit('submit');
}
function stop(panel, port) {
  panel.list.emit('click', { target: { closest: () => ({ dataset: { stopPort: String(port) } }) } });
}

test('only the active, validated SSH connection can open a forwarding panel', () => {
  for (const invalidate of [
    page => { page.app.ready = false; },
    page => { page.app.authenticationState.isAuthenticated = false; },
    page => { page.app.authenticationState.validationPending = true; },
    page => { page.app.authenticationGeneration++; },
    page => { page.session.status = 'connecting'; },
    page => { page.session.status = 'closed'; },
    page => { page.session.stopping = true; },
    page => { page.app.activeSession = null; }
  ]) {
    const page = desktop();
    invalidate(page);
    page.app.refreshForwarding();
    assert.ok(page.button.disabled);
    assert.equal(page.open(), null);
    assert.equal(page.calls.length, 0);
  }
});

test('list, start and stop are session-scoped, serialized and use the native snapshot', async () => {
  const page = desktop();
  const { calls } = page;
  const panel = page.open();
  assert.equal(page.open(), panel);
  assert.match(panel.dialog.innerHTML, /&lt;user&gt;@\[::1\]:22/);
  assert.match(panel.dialog.innerHTML, /127\.0\.0\.1/);
  start(panel);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'forwarding');
  assert.deepEqual(calls[0].fields, { sessionId: 'a', action: 'list' });
  calls[0].reply([first]);
  await flush();
  start(panel, second);
  start(panel, second);
  stop(panel, 15432);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].fields, { sessionId: 'a', action: 'start', ...second });
  let cancelled = false;
  panel.dialog.emit('cancel', { preventDefault() { cancelled = true; } });
  assert.ok(cancelled && panel.close.disabled);
  calls[1].reply([second, first]);
  await flush();
  assert.equal(panel.count.textContent, '2 / 8');
  assert.match(panel.list.innerHTML, /127\.0\.0\.1:1024/);
  assert.match(panel.list.innerHTML, /\[::1\]:65535/);
  assert.match(panel.list.innerHTML, /db\.example\.test:5432/);
  assert.equal(panel.form.elements.localPort.value, '');
  stop(panel, 9999);
  stop(panel, 15432);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].fields, { sessionId: 'a', action: 'stop', localPort: 15432 });
  calls[2].reply([second]);
  await flush();
  assert.doesNotMatch(panel.list.innerHTML, /db\.example/);
  panel.close.emit('click');
  assert.ok(panel.dialog.removed);
  assert.equal(calls.length, 3, 'closing the panel keeps the remaining forward alive');
});

test('invalid ports, protocols, duplicate entries and the eight-forward limit block start', async () => {
  const page = desktop();
  const panel = await page.load([first]);
  for (const override of [
    { localPort: 1023 }, { localPort: 65536 }, { localPort: '2e3' }, { localPort: 15432 },
    { remotePort: 0 }, { remotePort: 65536 }, { remotePort: '1.5' }, { remoteHost: '  ' },
    { remoteHost: 'http://example.test' }, { remoteHost: 'db.example:5432' }, { remoteHost: 'bad server' }
  ]) {
    panel.error.textContent = '';
    start(panel, { ...second, ...override });
    assert.ok(panel.error.textContent, JSON.stringify(override));
  }
  assert.equal(page.calls.length, 1);
  start(panel, { localPort: 65535, remotePort: 1, remoteHost: ' 127.0.0.1 ' });
  assert.deepEqual(page.calls[1].fields, { sessionId: 'a', action: 'start', localPort: 65535, remotePort: 1, remoteHost: '127.0.0.1' });
  page.calls[1].reply(Array.from({ length: 8 }, (_, i) => ({ ...first, localPort: 8000 + i })));
  await flush();
  assert.equal(panel.start.disabled, true);
  start(panel);
  assert.equal(page.calls.length, 2);
});

test('refresh recovers after failure, escapes addresses and leaves a failed start editable', async () => {
  const page = desktop();
  const panel = page.open();
  page.calls[0].fail('offline');
  await flush();
  assert.equal(panel.error.textContent, 'offline');
  assert.ok(panel.start.disabled && !panel.refresh.disabled);
  panel.refresh.emit('click');
  page.calls[1].reply([{ ...second, remoteHost: '<test>' }]);
  await flush();
  assert.match(panel.list.innerHTML, /&lt;test&gt;/);
  start(panel);
  page.calls[2].fail('<address in use>');
  await flush();
  assert.equal(panel.error.textContent, '<address in use>');
  assert.equal(panel.form.elements.localPort.value, '15432');
  assert.equal(panel.start.disabled, false);
  assert.equal(panel.close.disabled, false);
});

test('switching tabs, reconnecting the same object or locking discards stale replies', async () => {
  for (const change of [
    page => { page.app.activeSession = 'b'; page.app.sessions.set('b', { ...page.session, id: 'b' }); },
    page => { page.app.sessions.delete('a'); page.session.id = page.app.activeSession = 'b'; page.app.sessions.set('b', page.session); },
    page => { page.session.status = 'closed'; },
    page => { page.app.authenticationGeneration++; },
    page => { page.app.authenticationState.validationPending = true; }
  ]) {
    const page = desktop();
    const old = await page.load();
    start(old);
    change(page);
    page.app.refreshForwarding();
    assert.ok(old.dialog.removed);
    const current = page.open();
    page.calls[1].fail('stale');
    await flush();
    assert.equal(old.error.textContent, '');
    assert.equal(page.notices.length, 0);
    if (current) {
      assert.equal(current.error.textContent, '');
      assert.deepEqual(page.calls[2].fields, { action: 'list', sessionId: 'b' });
    }
    assert.equal(page.calls.filter(call => call.fields.action === 'start').length, 1);
  }
});

test('closed panels ignore late list responses and forwarding events respect the session ID', async () => {
  const page = desktop();
  const old = page.open();
  old.dialog.close();
  const panel = await page.load([second]);
  page.calls[0].reply([first]);
  await flush();
  assert.doesNotMatch(panel.list.innerHTML, /db\.example/);
  const event = { sessionId: 'a', localPort: 1024, error: 'unreachable' };
  page.app.forwardError({ ...event, sessionId: 'old' });
  assert.equal(panel.error.textContent, '');
  page.app.forwardError(event);
  assert.match(panel.error.textContent, /1024.*unreachable/);
  assert.equal(page.notices.length, 0);
  panel.dialog.close();
  page.app.forwardError(event);
  page.session.status = 'closed';
  page.app.forwardError(event);
  assert.equal(page.notices.length, 1);
  assert.match(page.notices[0][0], /1024.*unreachable/);
  assert.equal(page.notices[0][1], true);
});
