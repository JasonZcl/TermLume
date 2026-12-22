'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/account-security.js'), 'utf8');
const appSource = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/app.js'), 'utf8');

function harness() {
  const controls = {};
  const handlers = {};
  const alert = {
    setAttribute() {}, querySelector: key => handlers[key] ??= {}, querySelectorAll: () => [],
    remove() { this.isConnected = false; delete controls['#account-device-alert']; }
  };
  controls['#workspace-sync-notice'] = { before(node) { node.isConnected = true; controls['#account-device-alert'] = node; } };
  const app = vm.createContext({
    document: { body: { classList: { contains: () => false } }, createElement: () => alert },
    ready: true, authenticationGeneration: 1, authenticationState: { isAuthenticated: true, user: { name: '<test>' } },
    workspaceSyncState: { connected: true, context: { id: 'work' } },
    t: key => key, escapeHtml: text => text.replaceAll('<', '&lt;'),
    $: key => key === '#account-device-alert' ? controls[key] : controls[key] ??= {}, clearTimeout() {}, setTimeout() {},
    openEditor(html, submit) { app.editor = { html, submit }; },
    editorHeader: title => title, editorFooter: label => label, FormData: class { constructor(value) { this.get = () => value; } }
  });
  vm.runInContext(source, app);
  return { app, alert, handlers, controls };
}

// Exercise the actual pending-request map. The native controller sends its sign-out event
// before finishing local account cleanup and replying to the deletion request.
function withBridge() {
  const { app, controls } = harness();
  let deliver, lastRequest;
  const messages = [];
  Object.assign(app, {
    pending: new Map(), crypto: require('node:crypto'), authenticationError: '',
    bridge: {
      addEventListener(name, callback) { if (name === 'message') deliver = data => callback({ data }); },
      postMessage(request) { lastRequest = request; }
    },
    receiveAuthentication(state) {
      if (app.authenticationState.isAuthenticated && !state.isAuthenticated) app.authenticationGeneration++;
      app.authenticationState = state;
      app.ready = state.isAuthenticated;
    },
    renderAuthentication() { messages.push(app.authenticationError); },
    toast(message) { messages.push(message); }
  });
  vm.runInContext(appSource.slice(appSource.indexOf('function request(op,'), appSource.indexOf('function refreshToast()')), app);
  app.adminRequest = (action, args = {}) => app.request('workspaceAdmin', { action, arguments: args });
  const reply = result => deliver({ type: 'reply', id: lastRequest.id, ok: true, result });
  const logout = () => deliver({ type: 'authenticationChanged', authentication: { isAuthenticated: false } });
  return { app, controls, messages, reply, logout };
}

test('account deletion shows cleanup and revocation warnings after the native sign-out event', async () => {
  const { app, controls, messages, reply, logout } = withBridge();
  app.bindAccountSecurity();
  const prepare = controls['#delete-account'].onclick();
  reply({ code: 'DELETE ABC123' });
  await prepare;
  const submit = app.editor.submit('DELETE ABC123');
  logout();
  logout();
  reply({ deleted: true, localCleared: false, revocationSucceeded: false });
  await submit;
  assert.match(messages.at(-1), /已注销 TermLume 账号.*本机部分数据未能清除.*撤销此应用的授权/);
  assert.equal(app.pending.size, 0);
});

test('other administrative results and late receipts cannot cross an active account boundary', async () => {
  for (const action of ['device.list', 'account.prepareDelete', 'account.delete']) {
    const { app, logout, reply } = withBridge();
    const result = app.adminRequest(action);
    logout();
    if (action === 'account.delete') app.receiveAuthentication({ isAuthenticated: true, user: { subject: 'second' } });
    reply({ deleted: true, localCleared: false, revocationSucceeded: false });
    await assert.rejects(result, /工作区已切换/);
  }
});

test('a delayed device alert cannot appear after logout', async () => {
  const { app, alert } = harness();
  let finish;
  app.adminRequest = () => new Promise(resolve => { finish = resolve; });
  const loading = app.watchAccountSecurity();
  app.resetAccountSecurity();
  finish([{ id: 'device', name: 'unrelated user' }]);
  await loading;
  assert.ok(!alert.innerHTML);
});

test('login review escapes device data and acknowledges only the displayed event', async () => {
  const { app, alert, handlers } = harness();
  const event = { id: 'device', eventId: 'event', platform: 'windows', name: '<script>', loginAt: Date.now() };
  const calls = [];
  app.adminRequest = async (action, payload) => {
    if (action === 'device.alerts') return calls.length ? [] : [event];
    calls.push([action, { ...payload }]);
  };
  await app.watchAccountSecurity();
  assert.match(alert.innerHTML, /&lt;script>/);
  assert.doesNotMatch(alert.innerHTML, /<script>/);
  await handlers['[data-review]'].onclick();
  assert.deepEqual(calls, [['device.review', { id: 'device', eventId: 'event' }]]);
  assert.ok(!alert.isConnected);
});

test('a typed confirmation is required and does not survive switching accounts', async () => {
  const { app, controls } = harness();
  const calls = [];
  app.adminRequest = async (action, args) => {
    calls.push([action, args]);
    return { code: 'DELETE ABC123' };
  };
  app.bindAccountSecurity();
  await controls['#delete-account'].onclick();
  assert.match(app.editor.html, /&lt;test>/);
  await assert.rejects(app.editor.submit('delete'), /确认码/);
  app.authenticationGeneration++;
  await app.editor.submit('DELETE ABC123');
  assert.deepEqual(calls, [['account.prepareDelete', undefined]]);
});
