'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const { once } = require('node:events');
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
      if (operation === 'exportLogs' || operation === 'exportDiagnostics') return exportPath;
      if (operation === 'openFeedback') return true;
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
    const noDiagnostics = await backend.request({ id: 'before-preview', op: 'diagnostics', payload: { action: 'preview' } });
    assert.equal(noDiagnostics.errorCode, 'authentication_required');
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
    await t.test('host tags and display settings are local, scoped and recover safely from invalid changes', async () => {
      const { context, dataDirectory } = await call('workspaceSync');
      const file = path.join(dataDirectory, 'workspace-display.json');
      const display = payload => call('workspaceDisplay', { workspaceId: context.id, ...payload });
      const reject = async payload => {
        const response = await backend.request({ id: crypto.randomUUID(), op: 'workspaceDisplay', payload: { workspaceId: context.id, ...payload } });
        assert.equal(response.ok, false);
      };
      const initial = await display({ action:'read' });
      assert.deepEqual(initial, { width:182, list:false, recent:false, dismissed:false, tags:{} });
      const start = oidc.requests.length;
      const tags = ['synthetic-tag', '主机'];
      await display({ action:'tags', hostId, tags });
      const layout = { action:'layout', width:237, list:true, recent:true, dismissed:true };
      await display(layout);
      const saved = await display({ action:'read' });
      assert.deepEqual(saved, { width:237, list:true, recent:true, dismissed:true, tags:{ [hostId]:tags } });
      const before = fs.readFileSync(file);
      for (const invalid of [[], ['name', 'NAME'], ['comma,'], ['中，文'], [' space'], ['line\nbreak'], ['x'.repeat(25)], Array.from({ length:13 }, (_,i) => String(i))]) {
        await reject({ action:'tags', hostId, tags:invalid, ...(invalid.length ? {} : { workspaceId:'stale' }) });
      }
      await reject({ action:'tags', hostId:'deleted', tags:['invalid'] });
      await reject({ ...layout, width:361 });
      await reject({ ...layout, width:167 });
      await reject({ ...layout, workspaceId:'stale' });
      assert.deepEqual(fs.readFileSync(file), before);
      assert.doesNotMatch(JSON.stringify(oidc.requests.slice(start)), /synthetic-tag/);
      assert.doesNotMatch(JSON.stringify(await call('workspace')), /synthetic-tag/);
      fs.writeFileSync(file, '{invalid');
      await reject(layout);
      assert.equal(fs.readFileSync(file, 'utf8'), '{invalid');
      fs.writeFileSync(file, before);
      await display({ action:'tags', hostId, tags:[] });
      await display({ ...initial, action:'layout' });
      assert.deepEqual(await display({ action:'read' }), initial);
    });
    const initialLayout = { restore: true, tabs: [], productionHosts: [] };
    const primary = { hostId, name: '日志', pinned: true, peer: 1, direction: 'columns', ratio: 35 };
    const secondary = { hostId: restricted.id, name: '', pinned: false };
    const savedLayout = { restore: true, tabs: [primary, { ...secondary, peer: null, direction: null, ratio: 50 }], productionHosts: [hostId] };
    const readLayout = () => call('terminalLayout', { action: 'read' });
    await t.test('terminal layouts stay local, validate tab pairs and reject stale workspace or host changes', async () => {
      const { context, dataDirectory: scoped } = await call('workspaceSync');
      const file = path.join(scoped, 'terminal-layout.json');
      const layout = payload => call('terminalLayout', { workspaceId: context.id, ...payload });
      const reject = async payload => {
        const reply = await backend.request({ id: crypto.randomUUID(), op: 'terminalLayout', payload: { workspaceId: context.id, ...payload } });
        assert.equal(reply.ok, false);
      };
      const save = { action: 'save', restore: true, tabs: [primary, secondary] };
      const mark = { action: 'production', hostId, expectedTarget: host, enabled: true };
      const start = oidc.requests.length;
      assert.deepEqual(await readLayout(), initialLayout);
      assert.equal(fs.existsSync(file), false);
      await layout(mark);
      assert.deepEqual(await layout(save), savedLayout);
      const before = fs.readFileSync(file, 'utf8');
      assert.deepEqual(JSON.parse(before), savedLayout);
      for (const change of [save, mark, { action: 'reset' }]) await reject({ ...change, workspaceId: 'stale' });
      await reject({ ...save, workspaceId: undefined });
      await reject({ ...mark, enabled: false, expectedTarget: { ...host, username: 'stale' } });
      await reject({ ...save, restore: false });
      for (const invalid of [
        { peer: 0 }, { peer: 2 }, { direction: 'diagonal' }, { ratio: 24 }, { ratio: 76 },
        { hostId: 'missing' }, { name: 'x'.repeat(49) }, { name: 'two\nlines' }, { command: 'synthetic' }
      ]) await reject({ ...save, tabs: [{ ...primary, ...invalid }, secondary] });
      await reject({ ...save, tabs: [primary, secondary, primary] });
      await reject({ ...save, tabs: Array(13).fill(secondary) });
      assert.equal(fs.readFileSync(file, 'utf8'), before, 'invalid changes must not overwrite the previous layout');
      assert.deepEqual(await layout({ action: 'reset' }), { restore: false, tabs: [], productionHosts: [hostId] });
      assert.deepEqual((await layout({ ...mark, enabled: false })).productionHosts, []);
      fs.writeFileSync(file, '{');
      await reject({ action: 'read' });
      await reject(save);
      assert.equal(fs.readFileSync(file, 'utf8'), '{');
      assert.deepEqual(await layout({ action: 'reset' }), { ...initialLayout, restore: false });
      await layout(save);
      assert.deepEqual(await layout(mark), savedLayout);
      assert.ok(!oidc.requests.slice(start).some(r => r.path.startsWith('/v1/workspace') && r.method === 'POST'));
    });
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
    await t.test('diagnostics export only the reviewed allowlist and never send the report to the browser', async () => {
      const initialPath = exportPath;
      const diagnostic = (action, extras = {}) => call('diagnostics', { action, ...extras });
      const old = await diagnostic('preview');
      const { previewId, json } = await diagnostic('preview');
      const report = JSON.parse(json);
      assert.deepEqual(Object.keys(report).sort(), ['schema', 'application', 'version', 'platform', 'systemVersion',
        'architecture', 'dotnetVersion', 'sshNetVersion', 'language', 'sync', 'updates'].sort());
      assert.deepEqual(Object.keys(report.updates).sort(), ['channel', 'delivery', 'status']);
      assert.equal(report.application, 'TermLume');
      assert.equal(report.updates.channel, 'stable');
      assert.doesNotMatch(json, /127\.0\.0\.1|test-only|synthetic|echo|loopback|private|secret|[\\/]|\.txt|\.json|@[a-z]/i);
      assert.ok(!json.includes(host.id) && !json.includes(previewId) && !json.includes(root));
      const deny = async payload => {
        const response = await backend.request({ id: crypto.randomUUID(), op: 'diagnostics', payload });
        assert.equal(response.ok, false);
        assert.ok(!JSON.stringify(response).includes(root));
      };
      const before = prompts.length;
      await deny({ action: 'export', previewId: old.previewId });
      await deny({ action: 'export', previewId, path: initialPath, json: 'forged' });
      await deny({ action: 'feedback', url: 'https://example.invalid' });
      assert.equal(prompts.length, before);
      const save = { action: 'export', previewId };
      exportPath = null;
      assert.equal(await diagnostic('export', { previewId }), false);
      exportPath = path.join(dataDirectory, 'extra.json');
      await deny(save);
      assert.ok(!fs.existsSync(exportPath));
      exportPath = path.join(root, 'report.txt');
      await deny(save);
      assert.ok(!fs.existsSync(exportPath));
      exportPath = path.join(root, 'report.json');
      assert.equal(await diagnostic('export', { previewId }), true);
      assert.equal(fs.readFileSync(exportPath, 'utf8'), json);
      fs.writeFileSync(exportPath, 'keep');
      await deny(save);
      assert.equal(fs.readFileSync(exportPath, 'utf8'), 'keep');
      const browserCalls = prompts.length;
      assert.equal(await diagnostic('feedback'), true);
      assert.equal(prompts.length, browserCalls + 1);
      assert.deepEqual(prompts.at(-1), { operation: 'openFeedback', payload: null });
      exportPath = initialPath;
    });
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
    assert.deepEqual(await readLayout(), savedLayout);
    assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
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
        assert.deepEqual(await readLayout(), initialLayout, 'a second account cannot inherit tabs or production labels');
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

async function checkLocalForwarding(call, request, sessionId, remotePort) {
  const address = '127.0.0.1';
  const manage = (action, options) => call('forwarding', { sessionId, action, ...options });
  assert.deepEqual(await manage('list'), { forwards: [] });
  for (const end of ['stop', 'disconnect']) {
    const probe = net.createServer(socket => socket.destroy());
    probe.listen(0, address);
    await once(probe, 'listening');
    const localPort = probe.address().port;
    const binding = { localPort, remoteHost: address, remotePort };
    try {
      const occupied = await request('forwarding', { sessionId, action: 'start', ...binding });
      assert.equal(occupied.ok, false, 'An occupied loopback port must be rejected');
      assert.deepEqual(await manage('list'), { forwards: [] });
    } finally { await new Promise(resolve => probe.close(resolve)); }
    // 释放端口后在同一会话原样重试，不得遗留上一次失败的监听或转发记录。
    assert.deepEqual(await manage('start', binding), { forwards: [binding] });
    assert.equal((await request('forwarding', { sessionId, action: 'start', ...binding })).ok, false);
    assert.deepEqual(await manage('list'), { forwards: [binding] });

    const socket = net.createConnection(localPort, address);
    const data = crypto.randomBytes(65537);
    const received = [];
    socket.on('data', chunk => received.push(chunk));
    socket.on('error', () => {}); // 主动断开 SSH 时，平台可能回报 ECONNRESET。
    try {
      await once(socket, 'connect');
      socket.write(data);
      await until(() => socket.destroyed || socket.bytesRead >= data.length);
      assert.deepEqual(Buffer.concat(received), data);
      if (end === 'stop') {
        assert.deepEqual(await manage('stop', { localPort }), { forwards: [] });
        assert.deepEqual(await manage('list'), { forwards: [] });
      } else {
        await call('disconnect', { sessionId });
        assert.equal((await request('forwarding', { sessionId, action: 'list' })).ok, false);
      }
      // 同时验证已有连接和监听端口均已关闭，不能只检查后端返回的列表。
      // 停止或断开操作返回时，监听必须已关闭。不能依赖旧套接字稍后结束来掩盖竞态。
      const next = net.createConnection(localPort, address);
      try { await assert.rejects(once(next, 'connect'), { code: 'ECONNREFUSED' }, end + ' left the forwarding port open'); }
      finally { next.destroy(); }
      await until(() => socket.destroyed, 20000);
    } finally { socket.destroy(); }
  }
}

test('loopback routes preserve SSH and SFTP identities and close local forwards', { timeout: 120000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-routes-')));
  const oidc = await createOidcFixture();
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python', [
    path.resolve(__dirname, '../../tests/TermLume.SecurityTests/ssh_fixture.py'), root, '--routes'
  ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let errors = '', backend;
  fixture.stderr.on('data', chunk => { errors += chunk.toString(); });
  fixture.on('error', error => { errors += error.message; });
  const request = (op, payload = {}) => backend.request({ id: crypto.randomUUID(), op, payload });
  const call = async (op, payload) => {
    const reply = await request(op, payload);
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  };
  try {
    const manifest = path.join(root, 'routes.json');
    await until(() => {
      if (errors || fixture.exitCode !== null) throw new Error(errors || 'SSH fixture stopped');
      return fs.existsSync(manifest);
    });
    const ports = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const count = name => fs.statSync(path.join(root, name + '.bin'), { throwIfNoEntry: false })?.size ?? 0;
    fs.writeFileSync(path.join(root, 'remote', 'loopback.txt'), 'synthetic data');
    const env = {
      TERMLUME_IAM_ISSUER: oidc.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
      TERMLUME_IAM_REDIRECT_URI: await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL: oidc.issuer
    };
    const original = Object.keys(env).map(key => [key, process.env[key]]);
    const credentials = [], trust = [], events = [];
    const jumpEndpoint = 'jump@127.0.0.1:' + ports.jump;
    const overrides = [];
    Object.assign(process.env, env);
    try {
      backend = new Backend(executable, path.join(root, 'workspace'), event => {
        events.push(event);
        if (event.type === 'output') void request('ack', { sessionId: event.sessionId });
      }, async (operation, payload) => {
        if (operation === 'openBrowser') {
          assert.equal(new URL(payload.url).origin, oidc.issuer);
          await oidc.openBrowser(payload.url);
          return true;
        }
        if (operation === 'credential') {
          credentials.push(payload.endpoint);
          if (overrides.length) return await overrides.shift()(payload);
          return payload.endpoint === jumpEndpoint ? 'jump-test-only' : 'test-only';
        }
        if (operation === 'trustHost') { trust.push(payload.message); return true; }
        throw new Error('Unexpected native operation ' + operation);
      }, () => {});
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    await call('authLogin');
    await call('workspace');
    const profile = { address: '127.0.0.1', port: ports.target, authType: 'password', group: 'Loopback', note: '', privateKeyPath: '' };
    await call('saveGroup', { name: profile.group });
    await call('saveHost', { ...profile, name: 'Jump', username: 'jump', port: ports.jump });
    await call('saveHost', { ...profile, name: 'Shell', username: 'echo' });
    const { hosts } = await call('saveHost', { ...profile, name: 'Files', username: 'sftp' });
    const jumpHost = hosts.find(host => host.username === 'jump');
    const echo = hosts.find(host => host.username === 'echo');
    const sftp = hosts.find(host => host.username === 'sftp');
    const target = host => ({ hostId: host.id, expectedTarget: host });
    const jump = { type: 'jump', jumpHost };
    // 同一地址与端口即使另存为其他账号，也不能用作自身的跳板。
    for (const self of [echo, sftp]) {
      assert.equal((await request('connectionRoute', { ...target(echo), route: { type: 'jump', jumpHost: self } })).ok, false);
    }
    for (const type of ['jump', 'socks5', 'http']) {
      const route = type === 'jump' ? jump : { type, proxyHost: profile.address, proxyPort: ports[type] };
      for (const host of [echo, sftp]) {
        const shell = host === echo;
        const op = shell ? 'connect' : 'sftpConnect';
        await t.test(type + ' ' + op, async () => {
          const { routes } = await call('connectionRoute', { ...target(host), route });
          assert.equal(routes[host.id].type, type);
          assert.equal(routes[host.id].target.port, ports.target);
          assert.deepEqual((await call('workspaceSync')).routes, routes);
          if (type === 'jump') {
            const nested = { type: 'http', proxyHost: profile.address, proxyPort: ports.http };
            assert.equal((await request('connectionRoute', { ...target(jumpHost), route: nested })).ok, false);
          }
          const sessionId = crypto.randomUUID();
          const payload = { ...target(host), ...(shell ? { sessionId, columns: 80, rows: 24 } : {}) };
          const before = count(type);
          credentials.length = trust.length = 0;
          assert.equal((await request(op, payload)).ok, false, 'Missing route must not fall back to direct');
          assert.deepEqual(credentials, []);
          assert.equal(count(type), before);
          const result = await call(op, { ...payload, route: routes[host.id] });
          assert.equal(count(type), before + 1, 'The fixture must see the tunnel, not a direct connection');
          const endpoint = host.username + '@127.0.0.1:' + ports.target;
          assert.deepEqual(credentials, type === 'jump' ? [jumpEndpoint, endpoint] : [endpoint]);
          const known = await call('knownHosts');
          assert.equal(known.length, 2);
          assert.equal(known.find(entry => entry.port === ports.jump)?.fingerprint, ports.jumpKey);
          assert.equal(known.find(entry => entry.port === ports.target)?.fingerprint, ports.targetKey);
          if (type === 'jump') {
            assert.equal(trust.length, 2);
            assert.ok(trust[0].includes(ports.jumpKey) && trust[1].includes(ports.targetKey));
          } else assert.deepEqual(trust, []);
          if (shell) {
            const data = type + ' loopback\n';
            await call('input', { sessionId, data });
            await until(() => events.filter(e => e.sessionId === sessionId && e.type === 'output').map(e => e.data).join('') === data);
            await call('disconnect', { sessionId });
            if (type === 'jump') {
              // 让 SFTP 也独立验证一次跳板与目标的首次信任流程。
              for (const { endpoint } of known) await call('forgetKey', { endpoint });
            }
          } else {
            const listing = await call('sftpList', { sessionId: result.sessionId, path: '/' });
            assert.ok(listing.entries.some(entry => entry.name === 'loopback.txt'));
            await call('sftpDisconnect', { sessionId: result.sessionId });
          }
        });
      }
    }
    await t.test('jump and destination password retries stay separate', async () => {
      const sessionId = crypto.randomUUID();
      const payload = { ...target(echo), route: jump, sessionId, columns: 80, rows: 24 };
      await call('connectionRoute', payload);
      credentials.length = 0;
      const before = count('jump');
      overrides.push(() => 'incorrect', () => 'jump-test-only', () => 'incorrect');
      await call('connect', payload);
      const endpoint = echo.username + '@127.0.0.1:' + ports.target;
      assert.deepEqual(credentials, [jumpEndpoint, jumpEndpoint, endpoint, endpoint]);
      assert.equal(count('jump'), before + 2);
      await call('disconnect', {sessionId});
    });
    await t.test('changing the route while entering a password cancels the connection before target authentication', async () => {
      const sessionId = crypto.randomUUID();
      const before = count('jump');
      overrides.push(() => 'jump-test-only', async () => {
        await call('connectionRoute', { ...target(echo), route: { type: 'direct' } });
        return 'test-only';
      });
      const reply = await request('connect', { ...target(echo), route: jump, sessionId, columns: 80, rows: 24 });
      assert.equal(reply.ok, false);
      assert.match(reply.error, /连接方式/);
      assert.equal(reply.retryable, false);
      assert.equal(overrides.length, 0);
      assert.equal(count('jump'), before);
      assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
    });
    await t.test('direct SSH forwards binary data until stopped or disconnected', async () => {
      const { routes } = await call('connectionRoute', { ...target(echo), route: { type: 'direct' } });
      assert.equal(routes[echo.id], undefined);
      const sessionId = crypto.randomUUID();
      await call('connect', { ...target(echo), sessionId, columns: 80, rows: 24 });
      await checkLocalForwarding(call, request, sessionId, ports.echo);
      assert.equal(count('forward'), 2);
    });
    await t.test('0.11 connection routes keep their proxy and default authentication after upgrade', async () => {
      const { routes, dataDirectory } = await call('workspaceSync');
      const file = path.join(dataDirectory, 'connection-routes.json');
      const original = fs.readFileSync(file);
      const legacy = JSON.parse(original.toString());
      assert.equal(legacy[sftp.id].type,'http');
      for (const item of Object.values(legacy)) {
        delete item.authentication;
        delete item.agentFingerprint;
      }
      try {
        fs.writeFileSync(file, JSON.stringify(legacy));
        assert.deepEqual((await call('workspaceSync')).routes, routes);
      } finally { fs.writeFileSync(file, original); }
    });

    await t.test('saved SSH credentials require consent and stay bound to this route and host', async () => {
      if (!['darwin', 'win32'].includes(process.platform)) return;
      const hostId = echo.id;
      const session = () => ({ ...target(echo), sessionId: crypto.randomUUID(), columns: 80, rows: 24 });
      const manual = (hasSaved, remember) => payload => {
        assert.equal(payload.authMode, 'manual');
        assert.equal(payload.hasSaved, hasSaved);
        assert.equal(payload.canRemember, true);
        return {secret: hasSaved ? '' : 'test-only', remember, useSaved: hasSaved};
      };
      try {
        overrides.push(manual(false, true), manual(true, false));
        for (let n = 0; n < 2; n++) {
          const args = session();
          await call('connect', args);
          await call('disconnect', {sessionId: args.sessionId});
        }
        assert.deepEqual(await call('sshCredentials', { action: 'list' }), [{hostId, name: 'Shell', key: false}]);
        const state = await call('workspaceSync');
        assert.doesNotMatch(fs.readFileSync(path.join(state.dataDirectory, 'ssh-credentials.json'), 'utf8'), /test-only/);
        const route = { type: 'jump', jumpHost };
        await call('connectionRoute', {...target(echo), route});
        overrides.push(() => 'jump-test-only', payload => { assert.equal(payload.hasSaved, false); return null; });
        assert.equal((await request('connect', {...session(), route})).connectionError, 'cancelled');
        await call('connectionRoute', {...target(echo), route: {type:'direct'}});
        assert.equal(overrides.length, 0);
      } finally {
        assert.deepEqual(await call('sshCredentials', {action: 'forget', hostId}), []);
      }
    });

    await t.test('keyboard-interactive over SSH and SFTP, including private key plus a second factor', async () => {
      for (const username of ['interactive', 'interactive-files', 'key-mfa']) {
        const files = username === 'interactive-files', key = username === 'key-mfa';
        const { hosts } = await call('saveHost', { ...profile, username, name: username,
          ...(key ? {authType: 'key', privateKeyPath: path.join(root, 'client-encrypted.key')} : {}) });
        const selected = hosts.find(h => h.username === username);
        const route = {type:'direct', authentication: key ? 'keyInteractive' : 'interactive'};
        const args = {...target(selected), route, sessionId: crypto.randomUUID(), columns: 80, rows: 24};
        assert.equal((await request('connectionRoute', {...args, route: {type: 'direct', authentication:'agent', agentFingerprint:'invalid'}})).ok, false);
        await call('connectionRoute', args);
        const answer = (mode, prompt, secret) => payload => {
          assert.equal(payload.authMode, mode);
          assert.equal(payload.prompt, prompt);
          assert.ok(!payload.hasSaved);
          if (mode === 'challenge') assert.ok(!payload.canRemember);
          return secret === null ? null : {secret, useSaved:false, remember:false};
        };
        const confirm = key ? answer('manual', undefined, 'synthetic-passphrase') : answer('interactive', undefined, '');
        if (username === 'interactive') {
          overrides.push(confirm, answer('challenge', 'Pass word:', null));
          const reply = await request('connect', {...args, sessionId: crypto.randomUUID()});
          assert.equal(reply.connectionError, 'cancelled', reply.error);
          assert.equal(reply.retryable, false);
        }
        overrides.push(confirm, answer('challenge', 'Pass word:', 'fixture-factor'), answer('challenge', 'Code:', 'fixture-code'));
        const result = await call(files ? 'sftpConnect' : 'connect', args);
        assert.equal(overrides.length, 0);
        if (files) await call('sftpDisconnect', {sessionId:result.sessionId});
        else await call('disconnect', {sessionId:args.sessionId});
        assert.deepEqual(await call('sshCredentials', {action:'list'}), []);
        assert.doesNotMatch(JSON.stringify([events,oidc.requests]), /fixture-factor|fixture-code|synthetic-passphrase|agentFingerprint":"SHA256:/);
      }
    });

    await t.test('a changed key passphrase prompts for input and can replace a saved passphrase', async () => {
      if (!['darwin', 'win32'].includes(process.platform)) return;
      const privateKeyPath = path.join(root, 'client-encrypted.key');
      const {hosts} = await call('saveHost', { ...profile, name:'Key rotation', username:'rotation', authType:'key', privateKeyPath });
      const host = hosts.find(h => h.username === 'rotation');
      const manual = (secret, retry) => payload => {
        assert.equal(payload.authMode, 'manual');
        assert.ok(payload.key && payload.canRemember && !payload.hasSaved);
        assert.equal(payload.retry, retry);
        return {secret, remember:true, useSaved:false};
      };
      const saved = payload => {
        assert.ok(payload.hasSaved && !payload.retry);
        return {secret:'', remember:false, useSaved:true};
      };
      try {
        overrides.push(manual('synthetic-passphrase',false), saved, manual('rotated-fixture',true), saved);
        for (let n = 0; n < 3; n++) {
          if (n === 1) fs.copyFileSync(path.join(root, 'client-rotated.key'), privateKeyPath);
          const sessionId = crypto.randomUUID();
          await call('connect', {...target(host), sessionId, columns:80, rows:24});
          await call('disconnect', {sessionId});
        }
        assert.equal(overrides.length, 0);
        assert.doesNotMatch(JSON.stringify([events,oidc.requests]), /rotated-fixture|synthetic-passphrase/);
      } finally {
        await call('sshCredentials', {action:'forget', hostId:host.id});
      }
    });

    await t.test('a damaged local route file blocks the connection before credentials and leaves the workspace usable', async () => {
      const state = await call('workspaceSync');
      const file = path.join(state.dataDirectory, 'connection-routes.json');
      const originalRoutes = fs.readFileSync(file);
      assert.doesNotMatch(originalRoutes.toString(), /test-only/);
      try {
        fs.writeFileSync(file, '{invalid');
        const prompts = credentials.length;
        const reply = await request('sftpConnect', target(sftp));
        assert.equal(reply.ok, false);
        assert.equal(reply.retryable, false);
        assert.match(reply.error, /connection-routes\.json/);
        assert.equal(credentials.length, prompts);
        assert.equal((await call('workspaceSync')).routes, null);
      } finally {
        fs.writeFileSync(file, originalRoutes);
      }
      assert.deepEqual((await call('workspaceSync')).routes, state.routes);
    });
    assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
    assert.doesNotMatch(JSON.stringify(oidc.requests), /test-only|proxyHost|proxyPort|jumpHost/);
    assert.deepEqual(oidc.browserErrors, []);
    assert.equal(errors, '');
  } finally {
    if (backend && !backend.stopped) {
      await request('authLogout').catch(() => {});
      await backend.close().catch(() => {});
      await until(() => backend.stopped, 5000).catch(() => backend.child.kill());
    }
    fixture.stdin.end('stop\n');
    await until(() => fixture.exitCode !== null || fixture.signalCode !== null, 5000).catch(() => fixture.kill());
    await oidc.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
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
