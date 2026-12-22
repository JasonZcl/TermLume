'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const source = name => fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web', name), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

// Exercise the production bridge listener, timer, shortcut and tab logic with a virtual clock.
function desktop(autoReconnect = true) {
  let notify, click, now = 0, sequence = 0;
  const calls = [], timers = new Map(), elements = new Map();
  const element = () => ({
    dataset: {}, style: {setProperty() {}}, classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, addEventListener() {}, append() {}, remove() {}, querySelector() {return {dataset:{}};}
  });
  const document = {
    addEventListener(type, callback) { if (type === 'click') click = callback; },
    createElement: element,
    querySelector(selector) {
      if (selector === 'dialog[open]') return null;
      if (!elements.has(selector)) elements.set(selector, element());
      return elements.get(selector);
    }
  };
  const context = vm.createContext({
    document, crypto, isMacOS: false, ui: String.raw, uiHtml: text => text, msg: String.raw,
    t: (key, ...args) => key.replace(/\{(\d+)\}/g, (_, index) => args[index]),
    window: { termlume: {
      addEventListener(_, callback) { notify = data => callback({ data }); },
      postMessage(call) { calls.push(call); }
    } },
    Terminal: class {
      cols = 80; rows = 24; history = ''; options = {};
      loadAddon() {} open() {} focus() {} dispose() { this.disposed = true; }
      onData(callback) { this.type = callback; }
      onResize(callback) { this.resize = size => { Object.assign(this, size); callback(size); }; }
      write(text, ack) { this.history += text; if (ack) this.ack = ack; }
      writeln(text) { this.write(text + '\n'); }
      paste(text) { this.type(text); }
    },
    FitAddon: { FitAddon: class { fit() {} } }, requestAnimationFrame() {},
    setTimeout(callback, delay) { timers.set(++sequence, { callback, at: now + delay }); return sequence; },
    clearTimeout(id) { timers.delete(id); }, performance: { now: () => now },
    authenticationGeneration: 1, authenticationState: { isAuthenticated: true }, connectionSettings: { autoReconnect },
    sftpState: {}, workspaceSyncState: { routes: {} }, lastSnippetSession: null, renderSnippetPanel() {}, updateSynchronizationNotice() {},
    requireConnectionValidation() { if (context.authenticationState.validationPending) throw new Error('IAM pending'); }
  });
  const run = code => vm.runInContext(code, context);
  run(source('preferences.js'));
  run(source('routes.js'));
  run(source('terminal-tabs.js'));
  run('function closeServerMonitor() {} function closeTerminalSearch() {} function closeTerminalActions() {}');
  run(source('app.js').split('new ResizeObserver(')[0]);
  run('ready = true; applyPreferences = renderSidebar = renderPage = renderHosts = () => {}; confirmAction = async () => true;');
  const host = { id: 'alpha', address: 'test.local', port: 22, username: 'test', authType: 'password', name: 'Test' };
  const workspace = run('workspace');
  workspace.hosts.push(host);
  const commands = operation => calls.filter(call => call.op === operation);
  const latest = operation => commands(operation).at(-1);
  const reply = (call, fields = {}) => notify({ type: 'reply', id: call.id, ok: true, result: { workspace }, ...fields });
  async function connect() {
    const connecting = context.connectHost(host.id);
    const call = latest('connect');
    notify({ type: 'connected', sessionId: call.payload.sessionId });
    reply(call);
    await connecting;
    return call.payload.sessionId;
  }
  async function advance(seconds) {
    const until = now + seconds * 1000;
    for (;;) {
      const [id, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!next || next.at > until) break;
      now = next.at;
      timers.delete(id);
      next.callback();
      await flush();
    }
    now = until;
  }
  return {
    context, run, host, commands, latest, reply, connect, advance, notify, sessions: run('sessions'),
    end(sessionId, retryable = true) { notify({ type: 'ended', sessionId, retryable, error: 'fixture' }); },
    click(action) { return click({ target: { closest(selector) { return selector === '[data-action]' ? { dataset: { action } } : null; } } }); },
    state: () => document.querySelector('#terminal-state').textContent
  };
}

test('PTY uses the final size after resizing during SSH setup without replaying events on the reply', async () => {
  for (const connectedEvent of [true, false]) {
    const page = desktop(false);
    const opening = page.context.connectHost(page.host.id);
    const call = page.latest('connect');
    const { sessionId, columns, rows } = call.payload;
    const { terminal } = page.sessions.get(sessionId);
    assert.deepEqual([columns, rows], [80, 24]);
    terminal.resize({ cols: 90, rows: 28 });
    terminal.resize({ cols: 180, rows: 49 });
    assert.equal(page.commands('resize').length, 0);
    if (connectedEvent) {
      page.notify({ type: 'connected', sessionId });
      assert.equal(page.commands('resize').length, 1);
    }
    page.reply(call);
    await opening;
    assert.deepEqual(page.commands('resize').map(call => ({ ...call.payload })), [
      { sessionId, columns: 180, rows: 49 }
    ]);
  }
});

test('an unchanged PTY size needs no extra resize when the connection opens', async () => {
  const page = desktop(false);
  await page.connect();
  assert.equal(page.commands('resize').length, 0);
});

test('reconnect keeps tab position, history and live keyboard routing with all twelve tabs occupied', async () => {
  const page = desktop(false);
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(await page.connect());
  const previous = ids[4];
  page.context.showSession(previous);
  const { terminal } = page.sessions.get(previous);
  page.notify({ type: 'output', sessionId: previous, data: 'before disconnect' });
  const paste = page.context.runShortcut('paste');
  page.end(previous);
  await page.advance(20);
  assert.equal(page.commands('connect').length, 12);
  const reconnecting = page.context.runShortcut('reconnect');
  const request = page.latest('connect');
  const current = request.payload.sessionId;
  assert.notEqual(current, previous);
  assert.equal(request.payload.expectedTarget.address, page.host.address);
  ids[4] = current;
  assert.deepEqual([...page.sessions.keys()], ids);
  assert.equal(page.run('activeSession'), current);
  assert.equal(page.sessions.get(current).terminal, terminal);
  page.reply(request);
  await reconnecting;
  page.notify({ type: 'output', sessionId: previous, data: 'stale output' });
  page.end(previous);
  terminal.ack();
  page.reply(page.latest('paste'), { result: 'old clipboard\n' });
  await paste;
  assert.match(terminal.history, /before disconnect/);
  assert.doesNotMatch(terminal.history, /stale output/);
  assert.equal(page.commands('ack').length, 0);
  assert.equal(page.commands('input').length, 0);
  terminal.type('x');
  terminal.resize({ cols: 90, rows: 30 });
  assert.equal(page.latest('input').payload.sessionId, current);
  assert.equal(page.latest('resize').payload.sessionId, current);
});

test('a changed or removed jump host and a route switch prevent automatic connection to a different endpoint', async () => {
  for (const change of ['changed', 'removed', 'switched']) {
    const page = desktop();
    const hosts = page.run('workspace.hosts');
    const jump = { ...page.host, id: 'bastion', address: 'jump.local' };
    hosts.push(jump);
    const route = { type: 'jump', jumpHost: { ...jump }, target: { ...page.host } };
    page.context.workspaceSyncState.routes.alpha = route;
    const id = await page.connect();
    assert.equal(page.latest('connect').payload.route.jumpHost.address, jump.address);
    page.end(id);
    await page.advance(1);
    if (change === 'changed') jump.address = 'other.local';
    if (change === 'removed') hosts.pop();
    if (change === 'switched') delete page.context.workspaceSyncState.routes.alpha;
    await page.advance(15);
    assert.equal(page.commands('connect').length, 1);
    assert.equal(page.sessions.get(id).retry, null);
  }
});

test('only explicit network errors retry, on the bounded 3/5/10/20/30 second schedule', async () => {
  const page = desktop();
  const opening = page.context.connectHost(page.host.id);
  const fail = () => page.reply(page.latest('connect'), { ok: false, error: 'network error', retryable: true });
  fail();
  await opening;
  let count = 1;
  for (const delay of [3, 5, 10, 20, 30]) {
    assert.match(page.state(), new RegExp('^' + delay + ' 秒后重连'));
    await page.advance(delay - 1);
    assert.equal(page.commands('connect').length, count);
    await page.advance(1);
    assert.equal(page.commands('connect').length, ++count);
    fail();
    await flush();
  }
  await page.advance(120);
  assert.equal(page.commands('connect').length, 6);
  assert.equal(new Set(page.commands('connect').map(call => call.payload.sessionId)).size, 6);
  assert.equal(page.state(), '连接已关闭');
});

test('auto reconnect pauses for IAM and other credential dialogs and never switches the active tab', async () => {
  const page = desktop();
  const first = await page.connect();
  const second = await page.connect();
  page.end(first);
  page.end(second);
  page.context.authenticationState.validationPending = true;
  await page.advance(8);
  assert.match(page.state(), /等待重连/);
  page.context.authenticationState.validationPending = false;
  page.context.sftpState.connecting = true;
  await page.advance(8);
  assert.equal(page.commands('connect').length, 2);
  page.context.sftpState.connecting = false;
  await page.advance(8);
  assert.equal(page.commands('connect').length, 3);
  assert.equal(page.run('activeSession'), second);
  page.reply(page.latest('connect'), { ok: false, error: 'cancelled', retryable: false });
  await flush();
  await page.advance(1);
  assert.equal(page.commands('connect').length, 4);
  page.reply(page.latest('connect'), { ok: false, error: 'password refused' });
  await flush();
  await page.advance(60);
  assert.equal(page.commands('connect').length, 4);
});

test('cancel, closing the tab, changed target, disabled preference or new account discard scheduled retries', async () => {
  for (const stop of [
    page => page.click('cancelReconnect'),
    (page, id) => page.context.closeSession(id),
    page => { page.host.address = 'different.test'; },
    page => { page.host.username = 'changed'; },
    page => { page.host.privateKeyPath = 'other'; },
    page => { page.context.connectionSettings.autoReconnect = false; },
    page => { page.context.authenticationGeneration++; },
    page => page.context.cancelAllReconnects()
  ]) {
    const page = desktop();
    const id = await page.connect();
    page.end(id);
    await page.advance(2);
    await stop(page, id);
    await page.advance(10);
    assert.equal(page.commands('connect').length, 1);
  }
});

test('manual disconnect and non-network EOF never trigger an automatic retry', async () => {
  const page = desktop();
  const id = await page.connect();
  const closing = page.click('disconnect');
  await flush();
  page.end(id);
  page.reply(page.latest('disconnect'));
  await closing;
  await page.advance(10);
  assert.equal(page.commands('connect').length, 1);
  const reconnecting = page.click('reconnect');
  page.reply(page.latest('connect'));
  await reconnecting;
  page.end(page.run('activeSession'), false);
  await page.advance(10);
  assert.equal(page.commands('connect').length, 2);
  assert.equal(page.sessions.size, 1);
});

test('cancel during an in-flight retry ignores a late connection and any late output', async () => {
  const page = desktop();
  page.end(await page.connect());
  await page.advance(3);
  const call = page.latest('connect');
  const sessionId = call.payload.sessionId;
  const cancel = page.click('cancelReconnect');
  const stop = page.latest('disconnect');
  assert.equal(stop.payload.sessionId, sessionId);
  page.reply(stop);
  await cancel;
  page.notify({ type: 'connected', sessionId });
  page.notify({ type: 'output', sessionId, data: 'must not leak' });
  page.reply(call);
  await flush();
  await page.advance(90);
  const session = page.sessions.get(sessionId);
  assert.doesNotMatch(session.terminal.history, /must not leak/);
  assert.equal(session.status, 'closed');
  assert.equal(page.commands('connect').length, 2);
});

test('rapid drops do not reset the retry budget, but a stable connection does', async () => {
  const page = desktop();
  page.end(await page.connect());
  for (const delay of [3, 5, 10]) {
    assert.match(page.state(), new RegExp('^' + delay + ' 秒后重连'));
    await page.advance(delay);
    page.reply(page.latest('connect'));
    await flush();
    await page.advance(delay === 10 ? 30 : 2);
    page.end(page.run('activeSession'));
  }
  assert.match(page.state(), /^3 秒后重连/);
});

test('layout restore skips deleted hosts, remaps split peers and never starts SSH or replays input', async () => {
  const page = desktop();
  const tab = { hostId: page.host.id, name: '', pinned: false };
  page.context.restoreTerminalLayout({
    restore: true, productionHosts: [page.host.id],
    tabs: [
      { ...tab, name: 'Left', pinned: true, peer: 2, direction: 'columns', ratio: 40 },
      { ...tab, hostId: 'deleted' }, { ...tab, name: 'Right' },
      { ...tab, peer: 4, direction: 'rows', ratio: 50 }, { ...tab, hostId: 'deleted' }
    ]
  });
  const [left, right, single] = page.sessions.values();
  assert.equal(page.sessions.size, 3);
  assert.equal(left.split.second, right);
  assert.equal(right.split.first, left);
  assert.equal(single.split, null);
  assert.ok([...page.sessions.values()].every(s => !s.terminal && !s.fit), 'restored tabs are unloaded until shown');
  assert.equal(page.context.isProductionHost(left.host), true);
  page.context.showSession(left.id);
  assert.ok(left.terminal && right.terminal && !single.terminal, 'only visible split panes allocate xterm objects');
  left.terminal.type('not a command');
  await page.advance(90);
  assert.ok([...page.sessions.values()].every(s => s.status === 'closed' && s.restored));
  assert.equal(page.commands('connect').length, 0);
  assert.equal(page.commands('input').length, 0);
  assert.deepEqual(JSON.parse(page.run('JSON.stringify(layoutSnapshot())')), [
    { ...tab, name: 'Left', pinned: true, peer: 1, direction: 'columns', ratio: 40 },
    { ...tab, name: 'Right' }, tab
  ]);
});

test('pinning, moving and reconnecting split tabs preserve the pair and closing one focuses its partner', async () => {
  const page = desktop(false);
  const left = page.sessions.get(await page.connect());
  const right = page.sessions.get(await page.connect());
  const other = page.sessions.get(await page.connect());
  page.context.pairTabs(left, right, 'columns');
  page.context.showSession(left.id);
  right.pinned = true;
  page.context.reorderTabs(right, null, false);
  page.context.reorderTabs(left, other, true);
  assert.deepEqual([...page.sessions.keys()], [right.id, other.id, left.id]);
  assert.equal(page.run('activeSession'), left.id);
  page.context.openSplit('rows');
  assert.equal(right.split.direction, 'rows');
  page.context.resizeSplit(left.split, 99);
  assert.equal(right.split.ratio, 75);
  page.context.resizeSplit(right.split, 1);
  assert.equal(left.split.ratio, 25);
  const oldId = left.id;
  page.end(oldId);
  const opening = page.context.reconnectSession(oldId);
  page.reply(page.latest('connect'));
  await opening;
  assert.notEqual(left.id, oldId);
  assert.equal(right.split.first, left);
  assert.deepEqual([...page.sessions.keys()], [right.id, other.id, left.id]);
  const closing = page.context.closeSession(left.id, false);
  assert.equal(page.latest('disconnect').payload.sessionId, left.id);
  page.reply(page.latest('disconnect'));
  await closing;
  assert.equal(page.run('activeSession'), right.id);
  assert.equal(right.split, null);
  assert.equal(right.status, 'connected');
  page.context.pairTabs(right, other, 'columns');
  page.context.separateSplit();
  assert.equal(page.sessions.size, 2);
  assert.equal(right.split, null);
  assert.equal(other.split, null);
  assert.equal(page.commands('disconnect').length, 1);
});

test('layout saves contain only tab metadata and queued saves are dropped on account or workspace change', async () => {
  for (const changeAccount of [true, false]) {
    const page = desktop();
    page.context.workspaceSyncState.context = { id: 'one' };
    const session = page.sessions.get(await page.connect());
    page.context.restoreTerminalLayout({ restore: true, tabs: [], productionHosts: [] });
    session.terminal.write('private output');
    session.tabName = 'Custom';
    page.context.saveTerminalLayout();
    session.tabName = 'Later';
    page.context.saveTerminalLayout();
    await flush();
    assert.equal(page.commands('terminalLayout').length, 1);
    const first = page.latest('terminalLayout');
    assert.deepEqual(JSON.parse(JSON.stringify(first.payload)), {
      workspaceId: 'one', action: 'save', restore: true,
      tabs: [{ hostId: page.host.id, name: 'Custom', pinned: false }]
    });
    if (changeAccount) page.context.authenticationGeneration++;
    else page.context.workspaceSyncState.context.id = 'two';
    page.reply(first);
    await flush();
    assert.equal(page.commands('terminalLayout').length, 1);
  }
});

test('paste confirmation becomes invalid when focus moves to the other pane or the connection is replaced', async () => {
  for (const reconnect of [false, true]) {
    const page = desktop(false);
    const left = page.sessions.get(await page.connect());
    const right = page.sessions.get(await page.connect());
    page.context.pairTabs(left, right, 'columns');
    let confirm;
    page.context.confirmAction = () => new Promise(resolve => { confirm = resolve; });
    const paste = page.context.runShortcut('paste');
    page.reply(page.latest('paste'), { result: 'one\ntwo' });
    await flush();
    assert.equal(typeof confirm, 'function');
    if (reconnect) {
      page.end(right.id);
      const opening = page.context.reconnectSession(right.id);
      page.reply(page.latest('connect'));
      await opening;
    } else page.context.showSession(left.id);
    confirm(true);
    await paste;
    assert.equal(page.commands('input').length, 0);
  }
});

test('paste rejects unsafe controls and oversized input, prompts for tabs, newlines and production', async () => {
  const page = desktop();
  const session = page.sessions.get(await page.connect());
  const paste = text => page.context.guardedTerminalPaste(session, text);
  const prompts = [];
  page.context.confirmAction = async (title, preview) => { prompts.push({ title, preview }); return false; };
  for (const text of ['a\x00b', '\x1b[201~', '\x7f', '\x9b', 'x'.repeat(256 * 1024 + 1)])
    await assert.rejects(paste(text), /控制字符/);
  assert.equal(prompts.length, 0);
  assert.equal(page.commands('input').length, 0);
  await paste('plain');
  assert.equal(page.latest('input').payload.data, 'plain');
  for (const text of ['a\tb', 'a\rb', 'a\nb']) await paste(text);
  assert.equal(prompts.length, 3);
  assert.match(prompts.at(-1).preview, /a\nb/);
  page.context.restoreTerminalLayout({ restore: false, tabs: [], productionHosts: [page.host.id] });
  await paste('private clipboard text');
  assert.equal(prompts.length, 4);
  assert.match(prompts.at(-1).title, /生产/);
  assert.match(prompts.at(-1).preview, /test\.local/);
  assert.doesNotMatch(prompts.at(-1).preview, /private clipboard text/);
  assert.equal(page.commands('input').length, 1);
});
