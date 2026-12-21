'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = name => fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web', name), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const listing = path => ({ path, entries: [] });

// 使用真实的 SFTP 状态机、认证锁和桥接回调，测试时只替换系统时钟、原生消息和界面节点。
function desktop() {
  let now = 0, sequence = 0, notify, changeHost;
  const calls = [], timers = new Map(), elements = new Map();
  const classList = { add() {}, remove() {}, toggle() {} };
  const document = {
    body: { classList },
    addEventListener(type, callback) { if (type === 'change') changeHost = callback; },
    querySelectorAll() { return []; },
    querySelector(selector) {
      if (selector === 'dialog[open]' || selector.startsWith('#sftp-') || selector === '#validation-notice') return null;
      if (!elements.has(selector)) elements.set(selector, {
        classList, parentElement: { classList }, addEventListener() {}, replaceChildren() {}, close() {}, click() {}
      });
      return elements.get(selector);
    }
  };
  const context = vm.createContext({
    document, crypto, isMacOS: false, ui: String.raw, msg: String.raw, t: text => text,
    window: { addEventListener() {}, termlume: {
      addEventListener(_, callback) { notify = data => callback({ data }); },
      postMessage(call) { calls.push(call); }
    } },
    performance: { now: () => now },
    setTimeout(callback, delay) { timers.set(++sequence, { at: now + delay, callback }); return sequence; },
    clearTimeout(id) { timers.delete(id); },
    resetSftpPlaces() {}, closeProfileSync() {}, resetWorkspaceReview() {}, resetSnippetFilters() {}, closeSftpEditor() {}, sftpPlacesToolbar() { return ""; },
    resetCollaboration() {}, resetUpdates() {}, clearTerminalLayout() {}, knownHostRecords: [], knownHostsLoaded: false,
    logsLoaded: false, logSnapshot: {}, logRefreshTimer: null, connectionSettingsError: '',
    connectionSettings: { autoReconnect: true }
  });
  const run = code => vm.runInContext(code, context);
  run(source('sftp.js'));
  run(source('authentication.js'));
  run(source('app.js').split('new ResizeObserver(')[0]);
  run('ready = true; authenticationState.isAuthenticated = true;');
  const state = run('sftpState');
  const host = { id: 'alpha', name: 'Original', username: 'user', address: 'original.test', port: 2222, authType: 'password' };
  run('workspace').hosts.push(host, { ...host, id: 'beta', address: 'other.test' });
  state.hostId = host.id;
  state.local.initialized = true;
  const commands = op => calls.filter(call => call.op === op);
  const latest = op => commands(op).at(-1);
  function reply(op, result, error) {
    notify({ type: 'reply', id: latest(op).id, ok: !error, result, ...error });
  }
  async function connect(sessionId = 'first', path = '/home') {
    const connecting = context.sftpConnect();
    reply('sftpConnect', { sessionId, listing: listing(path) });
    await connecting;
  }
  async function advance(seconds) {
    const until = now + seconds * 1000;
    for (;;) {
      const [id, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!next || next.at > until) break;
      timers.delete(id);
      now = next.at;
      next.callback();
      await flush();
    }
    now = until;
  }
  return {
    context, run, host, state, connect, commands, latest, reply, advance,
    end(retryable = true) { notify({ type: 'sftpEnded', sessionId: state.sessionId, retryable, error: 'network' }); },
    changeHost(id) { changeHost({ target: { id: 'sftp-host', value: id } }); },
    async failedDownload() {
      const started = context.queueSftpFile({ direction: 'download', path: '/work/file.txt', localPath: '/tmp' });
      const job = { id: 'original-job', sessionId: state.sessionId, status: 'queued' };
      reply('sftpTransfer', job);
      await started;
      notify({ type: 'sftpProgress', job: { ...job, status: 'failed' } });
      return job.id;
    }
  };
}

test('manual SFTP disconnect wins when network loss races its pending reply', async () => {
  const page = desktop();
  await page.connect();
  const closing = page.context.sftpDisconnect();
  await page.context.sftpDisconnect();
  assert.equal(page.commands('sftpDisconnect').length, 1);
  page.end();
  page.reply('sftpDisconnect', true);
  await closing;
  await page.advance(90);
  assert.equal(page.state.sessionId, null);
  assert.equal(page.state.remote.error, '');
  assert.equal(page.state.resumePath, null);
  assert.equal(page.state.retry, null);
  assert.equal(page.commands('sftpConnect').length, 1);
});

test('only retryable SFTP errors allow up to five attempts after 3, 5, 10, 20 and 30 seconds', async () => {
  const page = desktop();
  await page.connect();
  page.end();
  let count = 1;
  for (const seconds of [3, 5, 10, 20, 30]) {
    await page.advance(seconds - 1);
    assert.equal(page.commands('sftpConnect').length, count);
    await page.advance(1);
    assert.equal(page.commands('sftpConnect').length, ++count);
    page.reply('sftpConnect', null, { error: 'network', retryable: true });
    await flush();
  }
  await page.advance(120);
  assert.equal(page.commands('sftpConnect').length, 6);
  assert.equal(page.state.retry, null);
  await page.connect('manual');
  page.end(false);
  await page.advance(120);
  assert.equal(page.commands('sftpConnect').length, 7);
});

test('SFTP reconnect waits for IAM, restores the remote directory and leaves every transfer to the user', async () => {
  const page = desktop();
  await page.connect('first', '/work');
  const id = await page.failedDownload();
  page.end();
  page.run('authenticationState.validationPending = true');
  await page.advance(30);
  assert.equal(page.commands('sftpConnect').length, 1);
  page.run('authenticationState.validationPending = false');
  await page.advance(3);
  assert.equal(page.latest('sftpConnect').payload.expectedTarget.address, page.host.address);
  page.reply('sftpConnect', { sessionId: 'second', listing: listing('/home') });
  await flush();
  assert.deepEqual({ ...page.latest('sftpList').payload }, { sessionId: 'second', path: '/work' });
  page.reply('sftpList', listing('/work'));
  await flush();
  assert.equal(page.state.remote.listing.path, '/work');
  assert.equal(page.commands('sftpTransfer').length, 1);
  const retry = page.context.retrySftpFile(id);
  await page.context.retrySftpFile(id);
  assert.equal(page.commands('sftpTransfer').length, 2);
  assert.deepEqual({ ...page.latest('sftpTransfer').payload }, { ...page.commands('sftpTransfer')[0].payload, sessionId: 'second' });
  page.reply('sftpTransfer', { id: 'retry', sessionId: 'second', status: 'queued' });
  await retry;
  assert.equal(page.state.retryJobs.has(id), false);
});

test('live SFTP target remains visible after a workspace edit, and a new target cannot retry old files', async () => {
  const page = desktop();
  await page.connect('first', '/work');
  const id = await page.failedDownload();
  page.host.address = 'changed.test';
  page.context.renderSftp();
  const markup = page.context.document.querySelector('#page').innerHTML;
  assert.match(markup, /user@original\.test:2222/);
  assert.doesNotMatch(markup, /changed\.test/);
  page.end();
  await page.advance(10);
  assert.equal(page.commands('sftpConnect').length, 1);
  await page.connect('second');
  assert.equal(page.commands('sftpList').length, 0);
  assert.equal(page.context.canRetrySftpJob(page.state.jobs.get(id)), false);
  await page.context.retrySftpFile(id);
  assert.equal(page.commands('sftpTransfer').length, 1);
});

test('SFTP countdown stops on logout, account or host change, cancellation or disabling automatic retries', async () => {
  for (const stop of [
    page => page.context.lockWorkspace(),
    page => page.run('authenticationGeneration++'),
    page => page.changeHost('beta'),
    page => { page.host.port = 2244; },
    page => { page.host.username = 'changed'; },
    page => page.context.cancelSftpReconnect(),
    page => { page.context.connectionSettings.autoReconnect = false; }
  ]) {
    const page = desktop();
    await page.connect();
    page.end();
    await page.advance(2);
    stop(page);
    await page.advance(90);
    assert.equal(page.state.retry, null);
    assert.equal(page.commands('sftpConnect').length, 1);
  }
});

test('logout discards pending SFTP retry results, previous paths and file retry metadata', async () => {
  const page = desktop();
  await page.connect('first', '/work');
  await page.failedDownload();
  page.end();
  await page.advance(3);
  assert.equal(page.commands('sftpConnect').length, 2);
  page.context.lockWorkspace();
  page.reply('sftpConnect', { sessionId: 'obsolete', listing: listing('/private') });
  await flush();
  assert.equal(page.state.sessionId, null);
  assert.equal(page.state.remote.listing, null);
  assert.equal(page.state.resumePath, null);
  assert.equal(page.state.retryJobs.size, 0);
  assert.equal(page.state.jobs.size, 0);
  assert.equal(page.commands('sftpList').length, 0);
});
