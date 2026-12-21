'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/sftp-places.js'), 'utf8');

function setup(responder) {
  const requests = [], navigation = [], events = {};
  const state = {
    sessionId: 'first',
    local: { listing: { path: 'computer:', computer: true } },
    remote: { listing: { path: '/home/fixture' } }
  };
  const dialog = {
    querySelector: () => null, setAttribute() {}, addEventListener: (name, fn) => { events[name] = fn; },
    showModal() { this.open = true; }, close() { this.open = false; }, remove() {}, replaceChildren() { this.innerHTML = ''; }
  };
  const context = vm.createContext({
    ready: true, authenticationGeneration: 1, workspaceSyncState: { context: { id: 'workspace' } },
    platformName: 'Windows', sftpState: state, sftpVisible: () => true,
    document: { addEventListener() {}, querySelector: () => null, createElement: () => dialog, body: { append() {} } },
    $: () => null, icon: () => '', ui: String.raw, t: text => text,
    escapeHtml: text => text.replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    request: async (op, payload) => {
      assert.equal(op, 'sftpPlaces');
      requests.push(payload);
      return responder(payload);
    },
    sftpLoad: (...args) => navigation.push(args)
  });
  const run = code => vm.runInContext(code, context);
  run(source);
  function click(placeAction, placeIndex) {
    events.click({ target: { closest: () => ({ dataset: { placeAction, placeIndex } }) } });
  }
  return { context, state, run, requests, navigation, click, dialog };
}

test('directory renders record visits once and never open a restored location', async () => {
  const { run, state, requests, navigation } = setup(() => ({ favorites: ['C:\\folder'], recent: [], remember: true }));
  run("sftpPlacesToolbar('local'); sftpPlacesToolbar('local')");
  await run('sftpPlaces.local.chain');
  assert.deepEqual(requests.map(item => item.action), ['read']);
  state.local.busy = true;
  state.local.listing = { path: 'C:\\Folder' };
  run("sftpPlacesToolbar('local')");
  assert.equal(requests.length, 1);
  state.local.busy = false;
  run("sftpPlacesToolbar('local')");
  await run('sftpPlaces.local.chain');
  assert.match(run("sftpPlacesToolbar('local')"), /pinned/);
  assert.deepEqual(requests.map(item => item.action), ['read', 'visit']);
  assert.equal(requests[1].workspaceId, 'workspace');
  assert.equal(requests[1].path, 'C:\\Folder');
  assert.deepEqual(navigation, []);
});

test('late and queued operations do not affect another session, account or workspace', async () => {
  for (const change of ["sftpState.sessionId = 'second'", 'authenticationGeneration++', "workspaceSyncState.context.id = 'other'"]) {
    let done;
    const { run, requests } = setup(() => new Promise(resolve => { done = resolve; }));
    run("sftpPlacesToolbar('remote'); const first = sftpPlaces.remote");
    await Promise.resolve();
    run("changeSftpPlaces(first, 'pin', '/saved')");
    run(change);
    done({ favorites: ['/saved'], recent: [], remember: true });
    await run('first.chain');
    assert.equal(run('first.data'), null);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].sessionId, 'first');
  }
});

test('only explicit navigation sends a raw path to the normal loader and reset erases the modal', async () => {
  const raw = '/<input value="text">';
  const { run, dialog, click, navigation } = setup(() => ({ favorites: [raw], recent: [], remember: true }));
  run("sftpPlacesToolbar('remote')");
  await run('sftpPlaces.remote.chain');
  run('openSftpPlaces(sftpPlaces.remote)');
  assert.doesNotMatch(dialog.innerHTML, /<input/);
  assert.match(dialog.innerHTML, /&lt;input/);
  assert.deepEqual(navigation, []);
  click('open', '0');
  assert.deepEqual(navigation, [['remote', raw]]);
  assert.equal(dialog.open, false);
  run('openSftpPlaces(sftpPlaces.remote); resetSftpPlaces()');
  assert.equal(dialog.innerHTML, '');
  assert.equal(run('sftpPlaces.remote'), null);
});

test('when recent folders are off, visiting another path does not record it', async () => {
  const { run, state, requests, click } = setup(({ action }) => ({ favorites: [], recent: [], remember: action !== 'pause' }));
  run("sftpPlacesToolbar('remote')");
  await run('sftpPlaces.remote.chain');
  run('openSftpPlaces(sftpPlaces.remote)');
  click('recent');
  click('history');
  await run('sftpPlaces.remote.chain');
  run('closeSftpPlaces()');
  state.remote.listing = { path: '/another' };
  run("sftpPlacesToolbar('remote')");
  await run('sftpPlaces.remote.chain');
  assert.deepEqual(requests.map(item => item.action), ['visit', 'pause']);
});
