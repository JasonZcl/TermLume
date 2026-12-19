'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../backend.cjs');
const { createOidcFixture } = require('../../tests/oidc-fixture.cjs');

const runtime = `${process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`;
const executable = path.resolve(__dirname, '../backend', runtime, process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');
const sshFixture = path.resolve(__dirname, '../../tests/TermLume.SecurityTests/ssh_fixture.py');

async function until(condition, timeout, message) {
  const deadline = performance.now() + timeout;
  while (!condition()) {
    if (performance.now() >= deadline) assert.fail(message);
    await delay(25);
  }
}

test('SSH input and an active SFTP download survive IAM delays while new connections and transfers are blocked', { timeout: 105000 }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-iam-outage-')));
  const oidc = await createOidcFixture();
  // 默认夹具会在一分钟的正常 IAM 校验间隔结束前断开连接。
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python', [sshFixture, root, '--long-lived'],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let fixtureError = '';
  fixture.on('error', error => { fixtureError = error.message; });
  fixture.stderr.on('data', chunk => { fixtureError += chunk; });
  let backend, signedOut = false;
  const request = (op, payload = {}) => backend.request({ id: randomUUID(), op, payload });
  const call = async (op, payload) => {
    const reply = await request(op, payload);
    assert.equal(reply.ok, true, `${op}: ${reply.error}`);
    return reply.result;
  };
  try {
    const portFile = path.join(root, 'port.txt');
    await until(() => {
      if (fixtureError || fixture.exitCode !== null) assert.fail(fixtureError || 'SSH fixture exited');
      return fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8')) > 0;
    }, 10000, 'SSH fixture failed to listen');
    const port = Number(fs.readFileSync(portFile, 'utf8'));
    const sessionId = randomUUID();
    const chunks = [];
    const accountEvents = [];
    const progress = new Map();
    const download = path.join(root, 'downloads');
    fs.mkdirSync(download);
    let browserCalls = 0, credentialCalls = 0;
    const env = {
      TERMLUME_IAM_ISSUER: oidc.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
      TERMLUME_IAM_REDIRECT_URI: await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL: oidc.issuer
    };
    // Backend 在构造时生成子进程，只有它需要这些回环地址。
    const original = Object.keys(env).map(key => [key, process.env[key]]);
    try {
      Object.assign(process.env, env);
      backend = new Backend(executable, path.join(root, 'workspace'), event => {
        if (event.type === 'output' && event.sessionId === sessionId) chunks.push(event.data);
        if (event.type === 'authenticationChanged') accountEvents.push(event.authentication);
        if (event.type === 'sftpProgress') progress.set(event.job.id, event.job);
      }, async (op, payload) => {
        if (op === 'openBrowser') {
          assert.equal(new URL(payload.url).origin, oidc.issuer);
          browserCalls++;
          await oidc.openBrowser(payload.url);
          return true;
        }
        if (op === 'trustHost') return true;
        if (op === 'credential') { credentialCalls++; return 'test-only'; }
        if (op === 'pickFolder') return download;
        throw new Error(`Unexpected prompt: ${op}`);
      }, () => {});
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }

    async function echo(data) {
      await call('input', { sessionId, data });
      let output = '';
      // 夹具可能把首字节与后续内容分开发送。每批输出都需确认才能收到下一批。
      while (output.length < data.length) {
        await until(() => chunks.length > 0, 4000, 'No echo on the original SSH channel');
        output += chunks.shift();
        await call('ack', { sessionId });
      }
      assert.equal(output, data);
    }
    async function waitForPending() {
      const deadline = performance.now() + 15000;
      for (;;) {
        const { authentication } = await call('authStatus');
        assert.equal(authentication.isAuthenticated, true);
        assert.equal(authentication.user.subject, 'synthetic-subject');
        assert.ok(performance.now() < deadline, 'IAM check did not enter the pending state');
        if (authentication.validationPending) return;
        await delay(2000);
      }
    }

    await call('authLogin');
    const downloadAt = performance.now() + 56000;
    await call('workspace');
    const profile = { address: '127.0.0.1', port, authType: 'password', group: 'Loopback', note: '', privateKeyPath: '' };
    await call('saveGroup', { name: profile.group });
    await call('saveHost', { ...profile, name: 'SSH echo', username: 'echo' });
    const { hosts } = await call('saveHost', { ...profile, name: 'SFTP', username: 'sftp' });
    const ssh = { hostId: hosts.find(host => host.username === 'echo').id, sessionId, columns: 80, rows: 24 };
    const files = { hostId: hosts.find(host => host.username === 'sftp').id };
    await call('connect', ssh);
    const sftp = await call('sftpConnect', files);
    await echo('before-outage\n');
    const connected = { ssh: 1, sftp: 1, transfers: 0 };
    assert.deepEqual(await call('status'), connected);

    // 在首次定时校验前约 4 秒启动下载，夹具在实际打开文件前等候放行。
    await call('sftpPickLocal');
    const content = randomUUID();
    fs.writeFileSync(path.join(root, 'remote', 'delayed-read.txt'), content);
    fs.writeFileSync(path.join(root, 'remote', 'blocked.txt'), 'must not download');
    const transfer = { sessionId: sftp.sessionId, direction: 'download', localPath: download };
    await delay(Math.max(0, downloadAt - performance.now()));
    const job = await call('sftpTransfer', { ...transfer, path: '/delayed-read.txt' });
    await until(() => fs.existsSync(path.join(root, 'read-started')), 4000, 'SFTP did not start the download');
    assert.deepEqual(await call('status'), { ...connected, transfers: 1 });

    const userInfoCount = () => oidc.requests.filter(request => request.path === '/oauth/userinfo').length;
    const beforeOutage = userInfoCount();
    accountEvents.length = 0;
    const checking = Promise.withResolvers();
    const respond = Promise.withResolvers();
    oidc.setBehavior({
      userInfoUnavailable: true,
      beforeUserInfoResponse() { checking.resolve(); return respond.promise; }
    });
    const pending = waitForPending();
    try {
      await Promise.race([checking.promise, pending.then(() => assert.fail('Missing UserInfo request'))]);
      // 必须在 IAM 尚未响应时完成输入、回显和确认，不能靠请求超时后再放行。
      await Promise.race([
        echo('while-checking\n'),
        delay(4000, null, { ref: false }).then(() => assert.fail('SSH input or ack waited for IAM'))
      ]);
    } finally { respond.resolve(); }
    await pending;
    assert.equal(accountEvents.at(-1)?.validationPending, true);
    assert.ok(userInfoCount() > beforeOutage, 'IAM must actually receive the failed check');
    await echo('during-outage\n');
    assert.deepEqual(await call('status'), { ...connected, transfers: 1 });
    fs.writeFileSync(path.join(root, 'release-read'), '');
    await until(() => progress.get(job.id)?.status === 'completed', 5000, 'Active SFTP transfer did not complete');
    assert.equal(fs.readFileSync(path.join(download, 'delayed-read.txt'), 'utf8'), content);
    assert.equal(accountEvents.at(-1)?.validationPending, true);
    for (const [op, payload] of [
      ['connect', { ...ssh, sessionId: randomUUID() }],
      ['sftpConnect', files],
      ['sftpTransfer', { ...transfer, path: '/blocked.txt' }]
    ]) {
      const denied = await request(op, payload);
      assert.equal(denied.ok, false, `${op} must not start during the IAM outage`);
      assert.notEqual(denied.errorCode, 'authentication_required');
      assert.match(denied.error, /重新验证登录/);
    }
    assert.equal(fs.existsSync(path.join(download, 'blocked.txt')), false);
    assert.equal(credentialCalls, 2, 'Blocked connections must not ask for credentials');
    assert.deepEqual(await call('status'), connected);

    const beforeRecovery = userInfoCount();
    oidc.setBehavior({});
    // 恢复期间不发 authStatus 或其他请求。只接受后台定时校验主动推送的恢复通知。
    await until(() => accountEvents.at(-1)?.validationPending === false, 20000, 'No automatic IAM recovery event');
    assert.ok(accountEvents.every(state => state.isAuthenticated && state.user.subject === 'synthetic-subject'));
    assert.ok(userInfoCount() > beforeRecovery, 'Recovery must revalidate with IAM');
    await echo('after-outage\n');
    // 连接后再放入文件，排除返回初次连接时的目录缓存。
    fs.writeFileSync(path.join(root, 'remote', 'after-recovery.txt'), 'loopback');
    const listing = await call('sftpList', { sessionId: sftp.sessionId, path: '/' });
    assert.ok(listing.entries.some(entry => entry.name === 'after-recovery.txt'));
    assert.equal(fs.statSync(path.join(root, 'password-checks.bin')).size, 2, 'Neither channel should reconnect');
    assert.equal(browserCalls, 1);
    assert.deepEqual(oidc.browserErrors, []);
    assert.equal((await call('authLogout')).revocationSucceeded, true);
    signedOut = true;
    assert.deepEqual(await call('status'), { ssh: 0, sftp: 0, transfers: 0 });
    assert.equal((await request('input', { sessionId, data: 'denied' })).errorCode, 'authentication_required');
  } finally {
    oidc.setBehavior({});
    if (fs.existsSync(path.join(root, 'read-started'))) fs.writeFileSync(path.join(root, 'release-read'), '');
    if (backend && !backend.stopped) {
      // 断言失败时也要移除本次隔离目录对应的系统凭据。
      if (!signedOut) await request('authLogout').catch(() => {});
      backend.child.stdin.end();
      await until(() => backend.stopped, 5000, 'Backend failed to stop').catch(() => backend.child.kill());
    }
    fixture.stdin.end('stop\n');
    await until(() => fixture.exitCode !== null || fixture.signalCode !== null, 5000, 'SSH fixture failed to stop').catch(() => fixture.kill());
    await oidc.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
