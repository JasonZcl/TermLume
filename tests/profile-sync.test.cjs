'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function fixture() {
  const listeners = {}, calls = [];
  const dialog = {
    setAttribute() {}, addEventListener(name, handler) { listeners[name] = handler; },
    querySelector: () => ({focus() {}}),
    showModal() { this.open = true; }, close() { this.open = false; },
    replaceChildren() { this.innerHTML = ''; }, remove() {}
  };
  const context = vm.createContext({
    ready: true, savingConnectionSettings: false, authenticationGeneration: 3,
    currentView: 'settings', settingsSection: 'connections', renderSettingsPreservingFocus() {},
    workspaceSyncState: {context: {id: 'work', name: '<workspace>'}}, sftpState: {sessionId: 'session', hostId: 'h'},
    workspace: {hosts: [{id: 'h', address: 'test.example', username: 'user', port: 22,
      name: '<img src=unsafe>', privateKeyPath: 'private-path'}]},
    document: {body: {append() {}}, createElement: () => dialog},
    ui: String.raw, t: text => text, icon: name => name, toast() {}, confirmAction: async () => true,
    escapeHtml: text => String(text).replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    request: async (op, payload) => {
      calls.push({op, payload});
      if (op !== 'profileSync') throw new Error('Unexpected request: ' + op);
      const profile = {sftp: [{hostId: 'h', paths: ['/<script>', '/<svg/onload=bad>']}]};
      return {ticket: 'single', revision: 2, local: profile, cloud: null};
    }
  });
  for (const name of ['routes', 'profile-sync']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/' + name + '.js'), 'utf8'), context);
  }
  context.openProfileSync();
  const panel = vm.runInContext('profileSyncPanel', context);
  const choose = category => listeners.click({target: {closest: () => ({dataset: {category}})}});
  return {dialog, context, panel, choose, calls, run: action => context.runProfileSync(panel, action)};
}

test('opening or navigating personal sync is local, with no automatic transfer or connection', async () => {
  const {dialog, choose, run, calls, context} = fixture();
  assert.equal(dialog.open, true);
  assert.doesNotMatch(dialog.innerHTML, /<workspace>/);
  choose('sftp');
  assert.equal(calls.length, 0);
  await run('preview');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.action, 'preview');
  assert.match(dialog.innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(dialog.innerHTML, /<script>|<img|<svg|private-path/);
  context.confirmAction = async () => false;
  await run('upload');
  assert.equal(calls.length, 1);
  context.confirmAction = async () => true;
  await run('upload');
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), {op: 'profileSync', payload: {
    action: 'upload', category: 'sftp', sessionId: 'session', workspaceId: 'work', ticket: 'single', confirmed: true
  }});
  assert.equal(dialog.open, false);
  assert.equal(dialog.innerHTML, '');
});

test('account, workspace or SFTP changes during confirmation invalidate the consent', async () => {
  for (const mutate of [
    c => c.authenticationGeneration++,
    c => { c.workspaceSyncState.context.id = 'other'; },
    c => { c.sftpState.sessionId = 'other'; }
  ]) {
    const {context, choose, calls, run} = fixture();
    choose('sftp');
    await run('preview');
    context.confirmAction = async () => { mutate(context); return true; };
    await run('upload');
    assert.equal(calls.length, 1);
  }
});

test('switching categories discards the preview and credentials never appear in the comparison', async () => {
  const {context, choose, panel, run, calls} = fixture();
  choose('sftp');
  await run('preview');
  choose('routes');
  assert.equal(panel.preview, null);
  await run('upload');
  assert.equal(calls.length, 1);
  const rows = context.profileRows('routes', {routes: [{hostId: 'h', type: 'socks5', proxyHost: '::1',
    proxyPort: 3128, agentFingerprint: 'secret', authentication: 'agent'}]});
  assert.match(rows, /\[::1\]:3128/);
  assert.match(rows, /SSH Agent/);
  assert.doesNotMatch(rows, /secret|private-path|<img/);
});
