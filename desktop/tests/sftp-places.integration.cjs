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
const { createOidcFixture, createPersonalSettingsFixture } = require('../../tests/oidc-fixture.cjs');

const runtime = (process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux') + '-' + process.arch;
const executable = process.env.TERMLUME_TEST_BACKEND || path.resolve(__dirname, '../backend', runtime, process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');

async function until(predicate, label) {
  const end = Date.now() + 12000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await delay(25);
  }
}

test('SFTP places are isolated by host, session, workspace and account', { timeout: 60000 }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-sftp-places-')));
  const local = path.join(root, 'local');
  fs.mkdirSync(local);
  const oidc = await createOidcFixture();
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python',
    [path.resolve(__dirname, '../../tests/TermLume.SecurityTests/ssh_fixture.py'), root, '--resume'],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let backend, sessionId, errors = '';
  fixture.stderr.on('data', chunk => { errors += chunk.toString(); });
  fixture.on('error', error => { errors += error.message; });
  const request = (op, payload = {}) => backend.request({ id: crypto.randomUUID(), op, payload });
  const call = async (op, payload) => {
    const reply = await request(op, payload);
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  };
  try {
    const portFile = path.join(root, 'port.txt');
    await until(() => {
      if (errors || fixture.exitCode !== null) throw new Error(errors || 'SFTP fixture stopped');
      return fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8')) > 0;
    }, 'SFTP fixture');
    const env = {
      TERMLUME_IAM_ISSUER: oidc.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
      TERMLUME_IAM_REDIRECT_URI: await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL: oidc.issuer
    };
    const original = Object.keys(env).map(key => [key, process.env[key]]);
    Object.assign(process.env, env);
    try {
      backend = new Backend(executable, path.join(root, 'workspace'), () => {}, async (op, payload) => {
        if (op === 'openBrowser') {
          assert.equal(new URL(payload.url).origin, oidc.issuer);
          await oidc.openBrowser(payload.url);
          return true;
        }
        if (op === 'credential') return 'test-only';
        if (op === 'trustHost') return true;
        if (op === 'pickFolder') return local;
        throw new Error('Unexpected dialog ' + op);
      }, () => {});
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    const login = async () => {
      await call('authLogin');
      await call('workspace');
      await call('sftpPickLocal');
    };
    await login();
    const profile = { address: '127.0.0.1', port: Number(fs.readFileSync(portFile, 'utf8')), username: 'sftp',
      name: 'Original', group: 'Loopback', authType: 'password', note: '', privateKeyPath: '' };
    await call('saveGroup', { name: profile.group });
    const host = (await call('saveHost', profile)).hosts[0];
    const alias = (await call('saveHost', { ...profile, name: 'Other profile' })).hosts.find(item => item.id !== host.id);
    const connect = async (target = host) => {
      sessionId = (await call('sftpConnect', { hostId: target.id, expectedTarget: target })).sessionId;
    };

    const { context, dataDirectory } = await call('workspaceSync');
    const workspaceId = context.id;
    const file = path.join(dataDirectory, 'sftp-places.json');
    const baseline = { favorites: [], recent: [], remember: true };
    const localCall = (action, path) => call('sftpPlaces', { side: 'local', workspaceId, action, path });
    const remoteCall = (action, path) => call('sftpPlaces', { side: 'remote', workspaceId, sessionId, action, path });
    const reject = async payload => assert.equal((await request('sftpPlaces', { workspaceId, action: 'read', ...payload })).ok, false);
    assert.deepEqual(await localCall('read'), baseline);
    await reject({ side: 'remote', sessionId: 'none' });
    await reject({ side: 'local', workspaceId: crypto.randomUUID() });
    const localPath = path.join(local, 'missing');
    assert.deepEqual((await localCall('pin', localPath)).favorites, [localPath]);
    assert.deepEqual((await localCall('visit', localPath)).recent, [localPath]);
    assert.equal(fs.existsSync(localPath), false);

    await connect();
    assert.deepEqual(await remoteCall('read'), baseline);
    for (const invalid of ['relative', '/tmp/../x', '/tmp\nmore', '/tmp\u202e', '/' + 'z'.repeat(4096)]) {
      await reject({ side: 'remote', sessionId, action: 'pin', path: invalid });
    }
    for (let i = 0; i < 13; i++) await remoteCall('visit', '/missing' + i);
    const recents = (await remoteCall('visit', '/missing4')).recent;
    assert.equal(recents.length, 10);
    assert.equal(recents[0], '/missing4');
    assert.equal(recents[1], '/missing12');
    assert.equal(new Set(recents).size, 10);
    assert.deepEqual(await remoteCall('pause'), { ...baseline, remember: false });
    assert.deepEqual(await remoteCall('visit', '/paused'), { ...baseline, remember: false });
    assert.deepEqual(await remoteCall('resume'), baseline);
    await remoteCall('visit', '/recent');
    for (let i = 0; i < 20; i++) await remoteCall('pin', '/favorites' + i);
    assert.equal((await remoteCall('pin', '/favorites0')).favorites.length, 20);
    await reject({ side: 'remote', sessionId, action: 'pin', path: '/favorites20' });
    assert.equal((await remoteCall('unpin', '/favorites0')).favorites.length, 19);
    const saved = await remoteCall('clear');
    assert.deepEqual(saved.recent, []);
    assert.equal(saved.favorites.length, 19);

    // 同步仅针对当前已验证的远端和账号。计划与实际写入之间再次校验会话。
    const cloud = createPersonalSettingsFixture();
    oidc.setBehavior(cloud);
    const sync = (action, ticket) => call('profileSync', { action, workspaceId, sessionId, category: 'sftp', ticket, confirmed: true });
    const preview = await sync('preview');
    assert.equal(preview.cloud, null);
    assert.deepEqual(preview.local.sftp[0].paths, saved.favorites);
    assert.equal(cloud.settings, null);
    await sync('upload', preview.ticket);
    assert.deepEqual(cloud.settings, preview.local);
    assert.doesNotMatch(JSON.stringify(cloud.settings), /recent|missing|remember|test-only|127\.0\.0\.1/);
    await remoteCall('visit', '/recent');
    await remoteCall('unpin', '/favorites1');
    const restore = await sync('preview');
    assert.equal((await remoteCall('read')).favorites.length, 18);
    await sync('apply', restore.ticket);
    assert.deepEqual(await remoteCall('read'), { ...saved, recent: ['/recent'] });
    assert.deepEqual((await localCall('read')).favorites, [localPath]);
    await remoteCall('clear');
    const stale = await sync('preview');
    await call('sftpDisconnect', { sessionId });
    assert.equal((await request('profileSync', { action: 'apply', workspaceId, sessionId, category: 'sftp',
      ticket: stale.ticket, confirmed: true })).ok, false);
    await reject({ side: 'remote', sessionId });
    await connect(alias);
    assert.equal((await sync('preview')).cloud, null);
    assert.deepEqual(await remoteCall('read'), baseline);
    await call('sftpDisconnect', { sessionId });
    await connect();
    assert.deepEqual(await remoteCall('read'), saved);
    assert.deepEqual((await localCall('read')).favorites, [localPath]);
    const serialized = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(serialized, /127\.0\.0\.1|test-only|favorites20|paused|hostId|privateKeyPath/);
    fs.writeFileSync(file, 'broken');
    await reject({ side: 'local', action: 'pin', path: localPath });
    assert.equal(fs.readFileSync(file, 'utf8'), 'broken');
    fs.writeFileSync(file, serialized);

    await call('authLogout');
    oidc.setBehavior({ otherAccount: true });
    await login();
    const nextId = (await call('workspaceSync')).context.id;
    assert.deepEqual(await call('sftpPlaces', { side: 'local', workspaceId: nextId, action: 'read' }), baseline);
    await connect();
    assert.deepEqual(await call('sftpPlaces', { side: 'remote', sessionId, workspaceId: nextId, action: 'read' }), baseline);
    assert.deepEqual(oidc.browserErrors, []);
  } finally {
    if (backend && !backend.stopped) {
      await request('authLogout').catch(() => {});
      await backend.close().catch(() => {});
      await until(() => backend.stopped, 'backend shutdown').catch(() => backend.child.kill());
    }
    fixture.stdin.end('stop\n');
    await until(() => fixture.exitCode !== null || fixture.signalCode !== null, 'fixture shutdown').catch(() => fixture.kill());
    await oidc.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
