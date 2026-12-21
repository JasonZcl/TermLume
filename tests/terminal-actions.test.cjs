'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const script = name => fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web', name + '.js'), 'utf8');
function fixture() {
  const sent = [], opened = [], notices = [];
  function session(id) {
    return {
      id, status:'connected', generation:7, host:{
        id, name:'Example ' + id, address:id + '.example.test', port:22,
        username:'fixture', group:'Staging', production:id === 'beta'
      }
    };
  }
  const sessions = new Map(['alpha','beta','gamma'].map(id => [id, session(id)]));
  sessions.get('alpha').tabName = 'Editor';
  const context = vm.createContext({
    sessions, ready:true, activeSession:'alpha', authenticationGeneration:7, authenticationState:{isAuthenticated:true},
    workspaceSyncState:{context:{id:'work'}},
    workspace:{ hosts:[...sessions.values()].map(s => s.host), snippets:[{id:'command',name:'Print test',command:'echo sample'}] },
    request:async (op, data) => { sent.push({op, ...data}); return true; },
    connectionSnapshot:host => ({...host}), sameConnectionTarget:(old, now) => now && old.address === now.address,
    isProductionHost:host => !!host.production, openSnippetLauncher:item => opened.push(item.id),
    openHostEditor() {}, openTerminalSearch() {}, openServerMonitor() {}, openForwarding() {},
    connectHost:id => opened.push(id), showSession:id => opened.push(id),
    toast:key => notices.push(key), icon:() => '', t:key => key,
    escapeHtml:value => value.replaceAll('<','&lt;').replaceAll('>','&gt;')
  });
  vm.runInContext(script('routes'), context);
  vm.runInContext(script('terminal-actions'), context);
  const panel = vm.runInContext('terminalActionPanel = { generation:7, workspaceId:"work", dialog:{open:true} }', context);
  const deliveries = [];
  const targets = context.broadcastTargets();
  const deliver = (selection = targets) => context.deliverBroadcast(panel, selection, 'echo sample',
    (i, status) => deliveries.push([i, status]));
  return {sent, opened, sessions, context, panel, deliveries, targets, deliver};
}

test('palette finds renamed sessions, host groups, snippet commands and actions', () => {
  const {context, opened, sent} = fixture();
  const entries = context.paletteEntries();
  const search = (category, query) => context.filterPalette(entries, category, query);
  assert.equal(search('sessions','ALPHA Editor')[0].name, 'Editor');
  assert.equal(search('hosts', 'staging').length, 3);
  assert.equal(search('hosts', 'SSH beta')[0].production, true);
  assert.equal(search('all', 'echo sample').length, 1);
  assert.ok(search('actions', 'broadcast').length);
  search('sessions', 'editor')[0].invoke();
  search('snippets', 'echo')[0].invoke();
  assert.deepEqual(opened, ['alpha','command']);
  assert.deepEqual(sent, [], 'snippet activation must still go through the launcher');
});

test('a changed host, snippet or replaced session cannot be invoked from an old result', () => {
  const {context, opened, sessions} = fixture();
  const entries = context.paletteEntries();
  context.workspace.hosts[0].address = 'other.example.test';
  context.workspace.snippets[0].command = 'echo changed';
  sessions.set('alpha', {...sessions.get('alpha')});
  for (const kind of ['hosts','sessions','snippets']) {
    assert.throws(entries.find(item => item.kind === kind).invoke);
  }
  assert.deepEqual(opened, []);
});

test('only live, connected sessions from this account are offered, with escaped target labels', () => {
  const {context, sessions} = fixture();
  sessions.get('alpha').tabName = '<b>unsafe</b>\u202e';
  sessions.get('beta').status = 'closed';
  sessions.get('gamma').stopping = true;
  sessions.set('previous', {...sessions.get('alpha'), id:'previous', generation:6});
  const entries = context.broadcastTargets();
  assert.equal(entries.length, 1);
  const html = context.broadcastRow(entries[0], 0, true);
  assert.match(html, /&lt;b&gt;unsafe/);
  assert.doesNotMatch(html, /<b>|\u202e|checked/);
});

test('batch input is single-line and rejects control sequences or invisible direction changes', () => {
  const {context} = fixture();
  for (const invalid of [' ', 'abc\r','one\ntwo','a\tb','x\0y','\x1b[3J','abc\x7f','\u0085','\u2028','\u2029','a\u202eb','\ud800','x'.repeat(20001)]) {
    assert.throws(() => context.broadcastCommand(invalid));
  }
  const command = 'echo "🎨 终端" ';
  assert.equal(context.broadcastCommand(command), command);
});

test('only requested targets receive one line and exactly one Enter', async () => {
  const {targets, sent, deliver, deliveries} = fixture();
  await deliver([targets[1]]);
  assert.deepEqual(sent, [{op:'input',sessionId:'beta',data:'echo sample\r'}]);
  assert.deepEqual(deliveries, [[0,'queued']]);
});

test('reconnecting in the same tab, replacing a session or changing the destination blocks delivery', async () => {
  const {sessions, deliver, sent, deliveries} = fixture();
  sessions.get('alpha').id = 'new-id';
  sessions.set('beta',{...sessions.get('beta')});
  sessions.get('gamma').host.address = 'changed.example.test';
  await deliver();
  assert.deepEqual(sent, []);
  assert.deepEqual(deliveries, [[0,'skipped'],[1,'skipped'],[2,'skipped']]);
});

test('a rejected or uncertain enqueue is reported separately and never retried', async () => {
  const {context, deliver, deliveries} = fixture();
  let calls = 0;
  context.request = async () => {
    calls++;
    if (calls === 1) throw new Error('timeout');
    return calls === 2;
  };
  await deliver();
  assert.equal(calls, 3);
  assert.deepEqual(deliveries, [[0,'unknown'],[1,'queued'],[2,'unknown']]);
});

test('pending IAM verification or a new production marker prevents a silent send', async () => {
  const {context, deliver, targets, sent} = fixture();
  context.authenticationState.validationPending = true;
  await deliver();
  context.authenticationState.validationPending = false;
  context.sessions.get('alpha').host.production = true;
  await deliver([targets[0]]);
  assert.deepEqual(sent, []);
});

test('closing or losing the workspace during submission stops subsequent sends and ignores the late reply', async () => {
  for (const reason of ['logout','workspace','close','generation']) {
    const {context, panel, deliver, deliveries} = fixture();
    let calls = 0;
    context.request = async () => {
      calls++;
      if (reason === 'logout') context.authenticationState.isAuthenticated = false;
      if (reason === 'workspace') context.workspaceSyncState.context.id = 'other';
      if (reason === 'close') panel.dialog.open = false;
      if (reason === 'generation') context.authenticationGeneration++;
      return true;
    };
    await deliver();
    assert.equal(calls, 1);
    assert.deepEqual(deliveries, []);
  }
});
