'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = name => readFileSync(path.join(__dirname, '../TermLume.Windows/Web', name + '.js'), 'utf8');
const host = (id, fields = {}) => ({
  id, name: 'Server ' + id, address: '192.0.2.' + id, port: 22, username: 'ops',
  authType: 'password', group: 'West', favorite: false, ...fields
});

function fixture() {
  const hosts = [
    host('10', { favorite: true, lastConnectedAt: '2026-04-08T21:00:00Z', authType: 'key' }),
    host('3', { group: 'East', note: 'staging' }),
    host('2', { favorite: true, lastConnectedAt: '2026-03-02T01:00:00Z', note: 'main database' })
  ];
  const tags = { '2': ['Backend', '北京'], '3': ['backend'], '10': ['API'] };
  const context = vm.createContext({
    sessions: new Map([['active', { status: 'connected', host: hosts[2] }], ['old', { status: 'closed', host: hosts[0] }]]),
    workspace: { hosts }, workspaceSyncState: { routes: { '2': { type: 'jump', authentication: 'agent' } } },
    tags, hostTagsFor: id => tags[id] || [], isProductionHost: h => h.id === '2', productionBadge: h => h.id === '2' ? 'PROD' : '',
    query: '', currentView: 'hosts', currentGroup: null, selectedHostId: null, activeSession: null, sortRecent: false,
    t: (key, value) => key.replace('{0}', () => value), ui: String.raw, uiLocale: () => 'en',
    groupLabel: text => text, workspaceGroups: () => ['East', 'West'], icon: () => '',
    escapeHtml: text => String(text).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    $: () => null, FormData: class { constructor(form) { return Object.entries(form.values); } }
  });
  for (const name of ['routes', 'hosts']) vm.runInContext(source(name), context);
  const filter = value => {
    vm.runInContext('hostFilters = ' + JSON.stringify(value), context);
    return Array.from(context.visibleHosts(), h => h.id);
  };
  return { context, hosts, filter };
}

test('local host tags support Chinese and ASCII separators and enforce backend limits', () => {
  const { context: c } = fixture();
  assert.deepEqual([...c.parseHostTags('  WEB, web，华北 , , 华北，数据库 ')], ['WEB', '华北', '数据库']);
  assert.deepEqual([...c.parseHostTags(' ')], []);
  assert.equal(c.parseHostTags('x'.repeat(24)).length, 1);
  for (const invalid of ['x'.repeat(25), '🌍'.repeat(13), 'x\0y', 'a\u202eb', 'a\u2028b', 'a\u2029b', 'a\n']) {
    assert.throws(() => c.parseHostTags(invalid), /24/);
  }
  assert.throws(() => c.parseHostTags(Array.from({ length: 13 }, (_, i) => i).join(',')), /12/);
  assert.doesNotMatch(c.hostTagField(['local']), /\bname=/);
});

test('filters intersect search words, group, local tags, SSH status, route, effective auth and production', () => {
  const { context: c, filter } = fixture();
  assert.deepEqual(filter({}), ['2', '3', '10']);
  assert.deepEqual(filter({ tag: 'backend' }), ['2', '3']);
  assert.deepEqual(filter({ group: 'East', tag: 'backend' }), ['3']);
  assert.deepEqual(filter({ favorite: true, status: 'offline', auth: 'key', route: 'direct' }), ['10']);
  assert.deepEqual(filter({ route: 'jump', auth: 'password' }), []);
  c.query = '  北京  DB  ';
  assert.deepEqual(filter({}), []);
  c.query = '北   database ops@192.0 server';
  assert.deepEqual(filter({ tag: 'backend', group: 'West', favorite: true, status: 'online', production: true, route: 'jump', auth: 'agent' }), ['2']);
  c.query = '';
  c.currentView = 'recent';
  assert.deepEqual(filter({}), ['10', '2']);
  c.currentView = 'favorites';
  assert.deepEqual(filter({}), ['2', '10']);
  c.currentGroup = 'East';
  assert.deepEqual(filter({}), []);
  c.currentView = 'hosts';
  assert.deepEqual(filter({}), ['3']);
  c.currentGroup = null;
  c.resetHostFilters();
  assert.equal(c.visibleHosts().length, 3);
});

test('command palette finds local tags together with server connection details', () => {
  const { context: c } = fixture();
  c.sessions.clear();
  c.workspace.snippets = [];
  c.connectionSnapshot = h => ({ ...h });
  vm.runInContext(source('terminal-actions'), c);
  const entries = c.paletteEntries();
  assert.equal(c.filterPalette(entries, 'hosts', 'BACKEND').length, 2);
  assert.equal(c.filterPalette(entries, 'hosts', 'ops@192 北京')[0].name, 'Server 2');
  assert.equal(c.filterPalette(entries, 'hosts', 'east 北京').length, 0);
});

test('empty groups and dismissed onboarding do not offer read-only members an unusable create action', () => {
  const { context: c } = fixture();
  const results = {};
  c.$ = selector => selector === '#host-results' ? results : {};
  c.refreshShortcutHints = c.updateWorkspaceEditControls = () => {};
  c.workspaceSyncState.context = { canWrite: false, canEditHosts: false };
  let guideCalls = 0;
  c.firstRunHosts = () => { guideCalls++; return ''; };
  c.currentGroup = 'Empty';
  c.renderHostResults();
  assert.match(results.innerHTML, /data-view="collaboration"/);
  assert.doesNotMatch(results.innerHTML, /data-action="newHost"/);
  c.currentGroup = null;
  c.workspace.hosts = [];
  c.query = 'no match';
  c.renderHostResults();
  assert.match(results.innerHTML, /data-host-clear/);
  assert.equal(guideCalls, 0);
  c.query = '';
  c.renderHostResults();
  assert.equal(guideCalls, 1);
  assert.match(results.innerHTML, /data-view="collaboration"/);
  c.workspaceSyncState.context.canEditHosts = true;
  c.renderHostResults();
  assert.match(results.innerHTML, /data-action="newHost"/);
});

test('new hosts only receive local tags after a unique server match, including IPv6', async () => {
  const { context: c, hosts } = fixture();
  const current = host('4', { address: '2001:db8::1' });
  const values = { name: ' Server 4 ', address: '[2001:db8::1]', username: 'ops', port: '22' };
  const form = { values, querySelector: () => ({ value: 'Private,机房' }) };
  const saved = [], messages = [];
  c.toast = (...args) => messages.push(args);
  c.refreshWorkspace = updated => { c.workspace = updated; };
  c.saveHostTags = async (id, tags) => saved.push([id, ...tags]);
  c.request = async (op, payload) => {
    assert.equal(op, 'saveHost');
    assert.deepEqual({ ...payload }, { ...values, port: 22 });
    return { hosts: [...hosts, current] };
  };
  await c.saveHostEditor(form, {});
  assert.deepEqual(saved, [['4', 'Private', '机房']]);
  c.request = async () => ({ hosts: [...hosts, current, { ...current, id: '5' }, { ...current, id: '6' }] });
  await c.saveHostEditor(form, {});
  assert.equal(saved.length, 1);
  assert.match(messages.at(-1)[0], /主机已保存/);
  assert.equal(messages.at(-1)[1], true);
  assert.equal(c.workspace.hosts.length, 6);
});

test('a failed server write leaves local tags unchanged and failed local writes report partial success', async () => {
  const { context: c, hosts } = fixture();
  const writes = [];
  let notice;
  const form = { values: { port: '22' }, querySelector: () => ({ value: '' }) };
  c.toast = (...args) => { notice = args; };
  c.refreshWorkspace = () => {};
  c.request = async () => { throw new Error('unavailable'); };
  c.saveHostTags = async (id, tags) => {
    writes.push([id, ...tags]);
    throw new Error('disk full');
  };
  await assert.rejects(c.saveHostEditor(form, hosts[0]), /unavailable/);
  assert.equal(writes.length, 0);
  c.request = async () => ({ hosts });
  await c.saveHostEditor(form, hosts[0]);
  assert.deepEqual(writes, [[hosts[0].id]]);
  assert.match(notice[0], /主机已保存/);
  assert.equal(notice[1], true);
});

test('virtualized cards retain host commands, production marks, status and safe user text', () => {
  const { context: c, hosts } = fixture();
  c.tags['2'] = ['<unsafe>"'];
  const card = c.renderHostCard({ ...hosts[2], note: '"><a>', name: '<unsafe>' }, true, 1, 20);
  assert.match(card, /aria-posinset="2" aria-setsize="20"/);
  assert.match(card, /PROD/);
  assert.match(card, /host-online-dot/);
  for (const op of ['selectHost', 'editHost', 'deleteHost', 'editLocalTags', 'filterByTag', 'favorite', 'route', 'openSftp', 'connect']) {
    assert.ok(card.includes('data-action="' + op + '"'), op);
  }
  for (const markup of [card, c.hostFilterFields(), c.hostTagField(c.tags['2'])]) {
    assert.doesNotMatch(markup, /<unsafe>|<a>/);
    assert.match(markup, /&lt;unsafe&gt;/);
  }
});

test('host viewport stays bounded and covers visible rows from the first to the final partial row', () => {
  const { context: c } = fixture();
  const count = 50_003;
  for (const columns of [1, 2, 4, 7]) {
    const step = columns === 1 ? 66 : 148;
    const rows = Math.ceil(count / columns);
    for (const top of [-220, 0, 510_055, rows * step - 960, rows * step + 100]) {
      const range = c.hostWindowRange(count, columns, step, top, 960);
      assert.equal(range.rows, rows);
      assert.ok(range.first >= 0 && range.first < range.last && range.last <= rows);
      assert.ok(range.first <= Math.max(0, Math.floor(top / step)));
      assert.ok(range.last >= Math.min(rows, Math.ceil((top + 960) / step)));
      assert.ok(range.last - range.first <= Math.ceil(960 / step) + 5);
    }
  }
});
