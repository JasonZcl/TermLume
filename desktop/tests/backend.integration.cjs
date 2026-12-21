'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../backend.cjs');
const { createOidcFixture } = require('../../tests/oidc-fixture.cjs');

const runtime = `${process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`;
const executable = path.resolve(__dirname, '../backend', runtime, process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');

async function until(predicate, milliseconds = 15000) {
  const limit = Date.now() + milliseconds;
  while (!(await predicate())) { if (Date.now() >= limit) throw new Error('Timed out waiting for isolated fixture'); await delay(30); }
}

test('saved IAM login survives repeated restarts and shutdown during refresh', { timeout: 45000 }, async () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-restart-test-')));
  const oidc = await createOidcFixture();
  const env = {
    TERMLUME_IAM_ISSUER: oidc.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
    TERMLUME_IAM_REDIRECT_URI: await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL: oidc.issuer
  };
  const original = Object.keys(env).map(key => [key, process.env[key]]);
  let backend, browserCalls = 0;
  const start = () => {
    backend = new Backend(executable, directory, () => {}, async (operation, payload) => {
      if (operation !== 'openBrowser' || ++browserCalls !== 1) throw new Error('Unexpected prompt during restoration');
      await oidc.openBrowser(payload.url);
      return true;
    }, () => {});
  };
  const call = async op => {
    const reply = await backend.request({ id: op, op, payload: {} });
    assert.equal(reply.ok, true, reply.error);
    return reply.result;
  };
  const close = async () => { await backend.close(); await until(() => backend.stopped); };
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  const restores = [];
  const reopen = async () => {
    const before = oidc.requests.length;
    start();
    const state = (await call('authStatus')).authentication;
    assert.equal(state.isAuthenticated, true, 'A valid saved login must restore automatically');
    assert.equal(state.user.subject, 'synthetic-subject');
    assert.equal(browserCalls, 1);
    restores.push(oidc.requests.slice(before).map(r => r.method + ' ' + r.path + (r.body.grant_type ? ' ' + r.body.grant_type : '')));
    await call('workspace');
  };
  Object.assign(process.env, env);
  try {
    start();
    assert.equal((await call('authStatus')).authentication.isAuthenticated, false);
    await call('authLogin');
    await close();
    for (let i = 0; i < 3; i++) { await reopen(); await close(); }

    oidc.setBehavior({ stopAfterKeys: true });
    start();
    const offline = (await call('authStatus')).authentication;
    assert.equal(offline.isAuthenticated, false);
    assert.equal(offline.canRetrySession, true);
    oidc.setBehavior({});
    await oidc.resume();
    assert.equal((await call('authStatus')).authentication.isAuthenticated, true);
    assert.equal(browserCalls, 1, 'A disconnect before sending the refresh form must not require a browser');
    await close();

    oidc.setBehavior({ beforeRefreshResponse() { received.resolve(); return release.promise; } });
    start();
    const restoring = backend.request({ id: 'restore', op: 'authStatus', payload: {} });
    await Promise.race([received.promise, restoring.then(() => assert.fail('No refresh request received'))]);
    // 请求按顺序分派。等到 shutdown 之后的 status 被拒绝，再允许 IAM 回应，避免靠定时猜测关窗时机。
    const closing = backend.close();
    const barrier = backend.request({ id: 'closing', op: 'status', payload: {} })
      .then(reply => assert.equal(reply.ok, false)).finally(release.resolve);
    await Promise.all([closing, barrier, restoring]);
    await until(() => backend.stopped);
    oidc.setBehavior({});
    await reopen();
    for (const paths of restores) assert.deepEqual(paths, [
      'GET /.well-known/openid-configuration', 'GET /.well-known/jwks.json',
      'POST /oauth/token refresh_token', 'GET /oauth/userinfo'
    ]);
    assert.deepEqual(oidc.browserErrors, []);
  } finally {
    release.resolve();
    try {
      if (backend && backend.stopped) start();
      if (backend) { await call('authLogout'); await close(); }
    } finally {
      if (backend && !backend.stopped) backend.child.kill();
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await oidc.close();
    }
  }
});

test('stdio bridge preserves SSH, SFTP, credentials, trust, logs and saved data', { timeout: 90000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-bridge-test-')));
  const dataDirectory = path.join(root, 'workspace');
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python', [path.resolve(__dirname, '../../tests/TermLume.SecurityTests/ssh_fixture.py'), root], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let errors = '';
  fixture.stderr.on('data', chunk => { errors += chunk.toString(); });
  let backend;
  const oidc = await createOidcFixture();
  const originalIssuer = process.env.TERMLUME_IAM_ISSUER;
  const originalClient = process.env.TERMLUME_IAM_CLIENT_ID;
  const originalRedirect = process.env.TERMLUME_IAM_REDIRECT_URI;
  const originalWorkspaceApi = process.env.TERMLUME_WORKSPACE_API_URL;
  process.env.TERMLUME_IAM_ISSUER = oidc.issuer;
  process.env.TERMLUME_IAM_CLIENT_ID = 'termlume-desktop';
  process.env.TERMLUME_IAM_REDIRECT_URI = await oidc.callbackUri();
  process.env.TERMLUME_WORKSPACE_API_URL = oidc.issuer;
  try {
    await until(() => { if (fixture.exitCode !== null) throw new Error(errors); return fs.existsSync(path.join(root, 'port.txt')); });
    const port = Number(fs.readFileSync(path.join(root, 'port.txt'), 'utf8'));
    const events = [];
    const prompts = [];
    let credentials = [];
    let exportPath = path.join(root, 'export.json');
    const startInteractive = () => new Backend(executable, dataDirectory, message => {
      events.push(message);
      if (message.type === 'output') void backend.request({ id: 'ack', op: 'ack', payload: { sessionId: message.sessionId } });
    }, async (operation, payload) => {
      prompts.push({ operation, payload });
      if (operation === 'openBrowser') { await oidc.openBrowser(payload.url); return true; }
      if (operation === 'credential') {
        const answer = credentials.shift();
        return typeof answer === 'function' ? answer() : answer ?? null;
      }
      if (operation === 'trustHost') return true;
      if (operation === 'pickFolder') return root;
      if (operation === 'exportLogs') return exportPath;
      throw new Error('Unexpected native operation');
    }, () => {});
    backend = startInteractive();
    const call = async (op, payload = {}, nativePaths) => {
      const reply = await backend.request({ id: crypto.randomUUID(), op, payload }, nativePaths);
      assert.equal(reply.ok, true, reply.error);
      return reply.result;
    };
    const denied = await backend.request({ id: 'before-login', op: 'workspace', payload: {} });
    assert.equal(denied.ok, false); assert.equal(denied.errorCode, 'authentication_required');
    await call('authLogin');
    const workspace = await call('workspace');
    assert.equal(workspace.hosts.length, 0);
    const settings = { connectTimeoutSeconds: 12, keepAliveSeconds: 0, sftpTimeoutSeconds: 18, autoReconnect: true };
    await t.test('connection and update options stay local and invalid changes are rejected', async () => {
      assert.equal((await call('connectionSettings')).autoReconnect, false);
      assert.deepEqual(await call('connectionSettings', { settings }), settings);
      assert.deepEqual((await call('workspaceSync')).connectionSettings, settings);
      const invalid = await backend.request({ id: crypto.randomUUID(), op: 'connectionSettings', payload: { settings: { ...settings, keepAliveSeconds: 1 } } });
      assert.equal(invalid.ok, false);
      assert.deepEqual(await call('connectionSettings'), settings);
      assert.equal((await call('updates', { action: 'configure', enabled: false })).automatic, false);
      assert.equal((await call('updates', { action: 'automatic' })).checked, false);
      assert.doesNotMatch(JSON.stringify(oidc.requests), /keepAliveSeconds|autoReconnect|skippedVersion/);
    });
    await call('saveGroup', { name: 'Synthetic group' });
    const profile = { name: 'Loopback only', address: '127.0.0.1', port, username: 'echo', authType: 'password', group: 'Synthetic group', note: '', privateKeyPath: '' };
    const host = (await call('saveHost', profile)).hosts[0];
    const hostId = host.id;
    const restricted = (await call('saveHost', { ...profile, name: 'Key only', username: 'publickey-only' })).hosts.find(item => item.username === 'publickey-only');
    const passwordChecks = () => fs.statSync(path.join(root, 'password-checks.bin')).size;
    const connect = async (op, answers, { target = host, sessionId = crypto.randomUUID(), checks = answers.filter(value => value !== null).length } = {}) => {
      const start = prompts.length;
      const before = passwordChecks();
      credentials = [...answers];
      const payload = { hostId: target.id, expectedTarget: target, ...(op === 'connect' ? { sessionId, columns: 80, rows: 24 } : {}) };
      const reply = await backend.request({ id: crypto.randomUUID(), op, payload });
      const dialogs = prompts.slice(start).filter(prompt => prompt.operation === 'credential').map(prompt => prompt.payload);
      assert.deepEqual(dialogs.map(dialog => dialog.retry), answers.map((_, index) => index > 0));
      assert.ok(dialogs.every(dialog => dialog.key === false && dialog.endpoint === `${target.username}@127.0.0.1:${port}`));
      assert.doesNotMatch(JSON.stringify(dialogs), /test-only|wrong-password/);
      assert.equal(passwordChecks() - before, checks);
      return reply;
    };
    const cancelled = await connect('connect', [null]);
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.retryable, false);
    await t.test('a changed target is rejected before prompting or using a password', async () => {
      for (const op of ['connect', 'sftpConnect']) {
        const changed = await connect(op, [], { target: { ...host, username: 'stale' } });
        assert.equal(changed.ok, false);
        assert.equal(changed.retryable, false);
        assert.match(changed.error, /配置已更改/);
        const edited = await connect(op, [async () => {
          await call('saveHost', { ...host, username: 'new-user' });
          return 'test-only';
        }], { checks: 0 });
        assert.equal(edited.ok, false);
        assert.match(edited.error, /配置已更改/);
        await call('saveHost', host);
      }
    });
    assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
    // 每次重试都应重新询问凭据。取消或达到上限后不得保留半开的会话。
    for (const op of ['connect', 'sftpConnect']) {
      const aborted = await connect(op, ['wrong-password', null]);
      assert.equal(aborted.ok, false);
      assert.match(aborted.error, /取消/);
      assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
      const failed = await connect(op, Array(3).fill('wrong-password'));
      assert.equal(failed.ok, false);
      assert.equal(failed.retryable, false);
      assert.equal(failed.connectionError, 'authentication');
      assert.match(failed.error, /密码认证连续失败 3 次/);
      assert.doesNotMatch(failed.error, /Permission denied|wrong-password/);
      assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
      const unsupported = await connect(op, ['test-only'], { target: restricted, checks: 0 });
      assert.equal(unsupported.ok, false);
      assert.match(unsupported.error, /服务器未接受密码认证/);
      assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
    }
    await call('deleteHost', { id: restricted.id });
    // 关闭原标签后，即使重试对话框稍晚才返回正确密码，也不能建立连接。
    const pendingId = crypto.randomUUID();
    const interrupted = await connect('connect', ['wrong-password', async () => {
      await call('disconnect', { sessionId: pendingId });
      return 'test-only';
    }], { sessionId: pendingId, checks: 1 });
    assert.equal(interrupted.ok, false);
    assert.match(interrupted.error, /取消/);
    assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
    assert.ok(!events.some(event => ['connected', 'ended', 'sftpEnded'].includes(event.type)));
    const sessionId = crypto.randomUUID();
    const ssh = await connect('connect', ['wrong-password', 'test-only'], { sessionId });
    assert.equal(ssh.ok, true, ssh.error);
    assert.deepEqual(events.filter(event => event.sessionId === sessionId).map(event => event.type), ['connected']);
    assert.ok(prompts.some(prompt => prompt.operation === 'trustHost' && prompt.payload.message.includes('SHA256:')));
    await call('input', { sessionId, data: 'finish\n' });
    await until(() => events.some(event => event.type === 'ended' && event.sessionId === sessionId));
    assert.equal(events.find(event => event.type === 'ended' && event.sessionId === sessionId).retryable, false);
    assert.equal((await call('knownHosts')).length, 1);
    assert.equal((await call('sftpDefaultLocal')).computer, true);
    await call('sftpPickLocal');
    const retried = await connect('sftpConnect', ['wrong-password', 'wrong-password', 'test-only']);
    assert.equal(retried.ok, true, retried.error);
    const sftp = retried.result;
    assert.ok(!events.some(event => event.type === 'sftpEnded'));
    assert.equal(prompts.filter(prompt => prompt.operation === 'trustHost').length, 1);
    const source = path.join(root, 'source.txt');
    fs.writeFileSync(source, 'Finder 拖放 → SFTP ✓');
    const invalidPaths = await backend.request({ id: 'invalid-paths', op: 'sftpDropUpload', payload: { sessionId: sftp.sessionId, path: '/' } }, 42);
    assert.equal(invalidPaths.ok, false);
    const forgedPaths = await backend.request({ id: 'forged-paths', op: 'sftpDropUpload', payload: { sessionId: sftp.sessionId, path: '/' }, nativePaths: [source] });
    assert.equal(forgedPaths.ok, false);
    const queued = await call('sftpDropUpload', { sessionId: sftp.sessionId, path: '/' }, [source]);
    assert.ok(queued);
    await until(() => events.some(event => event.type === 'sftpProgress' && event.job.status === 'completed'));
    assert.equal(fs.readFileSync(path.join(root, 'remote/source.txt'), 'utf8'), fs.readFileSync(source, 'utf8'));
    const download = path.join(root, 'downloads'); fs.mkdirSync(download);
    await call('sftpTransfer', { sessionId: sftp.sessionId, direction: 'download', path: '/source.txt', localPath: download });
    await until(() => fs.existsSync(path.join(download, 'source.txt')));
    assert.deepEqual(fs.readFileSync(path.join(download, 'source.txt')), fs.readFileSync(source));
    await until(() => events.filter(event => event.type === 'sftpProgress' && event.job.status === 'completed').length === 2);
    const logs = await call('logs');
    const entries = logs.entries;
    assert.ok(entries.length);
    assert.equal(await call('exportLogs', { ids: entries.map(entry => entry.id) }), true);
    assert.ok(fs.existsSync(exportPath));
    const scopedDirectory = (await call('workspaceSync')).dataDirectory;
    assert.ok(scopedDirectory.startsWith(path.join(dataDirectory, 'accounts') + path.sep));
    exportPath = path.join(scopedDirectory, 'workspace.json');
    const before = fs.readFileSync(exportPath);
    const blocked = await backend.request({ id: 'blocked-export', op: 'exportLogs', payload: { ids: entries.map(entry => entry.id) } });
    assert.equal(blocked.ok, false);
    assert.deepEqual(fs.readFileSync(exportPath), before);
    exportPath = path.join(scopedDirectory, 'WORKSPACE.JSON');
    const caseVariant = await backend.request({ id: 'case-variant-export', op: 'exportLogs', payload: { ids: entries.map(entry => entry.id) } });
    assert.equal(caseVariant.ok, false);
    assert.deepEqual(fs.readFileSync(path.join(scopedDirectory, 'workspace.json')), before);
    exportPath = path.join(dataDirectory, 'workspace-import-owner.json');
    assert.equal((await backend.request({ id: 'claim-export', op: 'exportLogs', payload: { ids: entries.map(entry => entry.id) } })).ok, false);
    assert.equal(fs.existsSync(exportPath), false);
    await backend.close();
    await until(() => backend.stopped);
    let reopenBrowserCalls = 0;
    backend = new Backend(executable, dataDirectory, () => {}, async () => { reopenBrowserCalls++; throw new Error('Restoration must not open an interactive prompt'); }, () => {});
    const restored = (await call('authStatus')).authentication;
    assert.equal(restored.isAuthenticated, true);
    assert.equal(restored.user.subject, 'synthetic-subject');
    assert.deepEqual(await call('connectionSettings'), settings);
    assert.equal((await call('updates', { action: 'automatic' })).automatic, false);
    assert.equal((await call('workspace')).hosts[0].id, hostId);
    assert.equal(reopenBrowserCalls, 0);
    const signedOut = await call('authLogout');
    assert.equal(signedOut.revocationSucceeded, true);
    assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
    assert.equal((await backend.request({ id: 'after-logout', op: 'workspace', payload: {} })).errorCode, 'authentication_required');
    await backend.close();
    await until(() => backend.stopped);
    for (const name of ['workspace.json', 'activity-log.json']) assert.doesNotMatch(fs.readFileSync(path.join(scopedDirectory, name), 'utf8'), /test-only|wrong-password/);
    backend = startInteractive();
    assert.equal((await call('authStatus')).authentication.isAuthenticated, false);
    await call('authLogin');
    assert.equal((await call('workspace')).hosts[0].id, hostId);
    assert.equal((await call('knownHosts')).length, 1);
    await t.test('late SFTP progress and logs cannot reach another account', async () => {
      await call('sftpPickLocal');
      const { sessionId } = (await connect('sftpConnect', ['test-only'])).result;
      fs.writeFileSync(path.join(root, 'remote/delayed-read.txt'), 'synthetic data');
      const job = await call('sftpTransfer', { sessionId, direction: 'download', path: '/delayed-read.txt', localPath: download });
      await until(() => fs.existsSync(path.join(root, 'read-started')));
      await call('authLogout');
      const start = events.length;
      oidc.setBehavior({ otherAccount: true });
      try {
        assert.equal((await call('authLogin')).user.subject, 'other-subject');
        await call('workspace');
        assert.notEqual((await call('workspaceSync')).dataDirectory, scopedDirectory);
        assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 1 });
      } finally {
        fs.writeFileSync(path.join(root, 'release-read'), '');
      }
      await until(async () => (await call('status')).transfers === 0);
      assert.ok(!events.slice(start).some(event => event.type === 'sftpProgress' && event.job.id === job.id));
      assert.ok(!(await call('logs')).entries.some(entry => entry.sessionId === sessionId));
      assert.equal(fs.existsSync(path.join(download, 'delayed-read.txt')), false);
    });
    await call('authLogout');
    await backend.close();
    await until(() => backend.stopped);
    console.log(`Isolated bridge data: ${root}`);
    assert.deepEqual(oidc.browserErrors, []);
  } finally {
    if (backend && !backend.stopped) { backend.child.stdin.end(); await until(() => backend.stopped, 5000).catch(() => backend.child.kill()); }
    fixture.stdin.end('stop\n');
    await until(() => fixture.exitCode !== null, 5000).catch(() => fixture.kill());
    await oidc.close();
    if (originalIssuer === undefined) delete process.env.TERMLUME_IAM_ISSUER; else process.env.TERMLUME_IAM_ISSUER = originalIssuer;
    if (originalClient === undefined) delete process.env.TERMLUME_IAM_CLIENT_ID; else process.env.TERMLUME_IAM_CLIENT_ID = originalClient;
    if (originalRedirect === undefined) delete process.env.TERMLUME_IAM_REDIRECT_URI; else process.env.TERMLUME_IAM_REDIRECT_URI = originalRedirect;
    if (originalWorkspaceApi === undefined) delete process.env.TERMLUME_WORKSPACE_API_URL; else process.env.TERMLUME_WORKSPACE_API_URL = originalWorkspaceApi;
  }
});

test('a corrupted workspace fails closed without overwriting user data', { timeout: 15000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-corrupt-workspace-'));
  const file = path.join(root, 'workspace.json');
  const original = '{synthetic invalid JSON';
  fs.writeFileSync(file, original);
  let failures = 0;
  const backend = new Backend(executable, root, () => {}, () => null, () => { failures++; });
  await assert.rejects(backend.ready, /SSH service stopped/);
  await until(() => backend.child.exitCode !== null || backend.child.signalCode !== null);
  assert.equal(failures, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(root, 'activity-log.json')), false);
});
