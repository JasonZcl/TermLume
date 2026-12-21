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

const runtime = (process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux') + '-' + process.arch;
const executable = process.env.TERMLUME_TEST_BACKEND || path.resolve(__dirname, '../backend', runtime, process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');

async function until(predicate, label) {
  const end = Date.now() + 12000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await delay(25);
  }
}

test('SFTP resumes verified partial files only on explicit request in the original workspace', { timeout: 120000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-sftp-resume-')));
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  fs.mkdirSync(local);
  const oidc = await createOidcFixture();
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python',
    [path.resolve(__dirname, '../../tests/TermLume.SecurityTests/ssh_fixture.py'), root, '--resume'],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let backend, sessionId, errors = '';
  fixture.stderr.on('data', chunk => { errors += chunk.toString(); });
  fixture.on('error', error => { errors += error.message; });
  const events = [];
  const request = (op, payload = {}) => backend.request({ id: crypto.randomUUID(), op, payload });
  const call = async (op, payload) => {
    const reply = await request(op, payload);
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  };
  const terminalJob = async id => {
    const find = () => events.find(e => e.type === 'sftpProgress' && e.job.id === id &&
      ['completed', 'cancelled', 'failed'].includes(e.job.status));
    await until(find, 'transfer completion');
    return find().job;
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
      backend = new Backend(executable, path.join(root, 'workspace'), event => events.push(event), async (op, payload) => {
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
    const partials = directory => fs.readdirSync(directory).filter(name => /^\.termlume-.*\.part$/.test(name));
    const contents = crypto.randomBytes(1024 * 1024 + 37);
    const start = async (direction, marker) => {
      const upload = direction === 'upload';
      const name = 'private-' + crypto.randomUUID() + '.bin';
      const source = path.join(upload ? local : remote, name);
      const directory = upload ? remote : local;
      const target = path.join(directory, name);
      const before = new Set(partials(directory));
      fs.writeFileSync(source, contents);
      fs.writeFileSync(path.join(root, marker + '-' + direction), '');
      const original = await call('sftpTransfer', { sessionId, direction, localPath: upload ? source : local, path: upload ? '/' : '/' + name });
      if (marker === 'hold') {
        await until(() => fs.existsSync(path.join(root, 'waiting-' + direction)), 'in-flight transfer');
        await call('sftpCancel', { id: original.id });
        fs.unlinkSync(path.join(root, 'hold-' + direction));
      }
      const job = await terminalJob(original.id);
      assert.equal(fs.existsSync(target), false);
      const created = partials(directory).filter(item => !before.has(item));
      if (marker === 'hold') {
        assert.equal(job.status, 'cancelled');
        assert.equal(job.resumable, false);
        assert.deepEqual(created, []);
        return;
      }
      assert.equal(job.status, 'failed');
      assert.equal(job.resumable, true, JSON.stringify(job));
      assert.ok(job.bytes > 0 && job.bytes < job.total);
      assert.equal(created.length, 1);
      assert.doesNotMatch(JSON.stringify(job), /\.part|localPath|remotePath|digest/i);
      await until(() => events.some(e => e.type === 'sftpEnded' && e.sessionId === sessionId), 'disconnect');
      return { id: job.id, target, source, part: path.join(directory, created[0]) };
    };
    await connect();
    for (const direction of ['upload', 'download']) {
      await t.test(direction + ' resumes at the verified offset and consumes the old checkpoint', async () => {
        const { id, target, part } = await start(direction, 'interrupt');
        const size = fs.statSync(part).size;
        await connect(alias);
        assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
        await call('sftpDisconnect', { sessionId });
        await connect();
        assert.equal(fs.existsSync(target), false);
        assert.equal(fs.statSync(part).size, size);
        for (const extra of [{ offset: 0 }, { path: '/other' }, { localPath: local }, { temporary: part }])
          assert.equal((await request('sftpResume', { id, sessionId, ...extra })).ok, false);
        const writes = path.join(root, 'upload-offsets');
        if (direction === 'upload') fs.writeFileSync(writes, '');
        const resumed = await call('sftpResume', { id, sessionId });
        assert.equal((await request('sftpResume', { id, sessionId })).ok, false);
        const result = await terminalJob(resumed.id);
        assert.equal(result.status, 'completed', result.error);
        assert.equal(result.bytes, contents.length);
        assert.ok(fs.readFileSync(target).equals(contents));
        assert.equal(fs.existsSync(part), false);
        if (direction === 'upload') assert.equal(Number(fs.readFileSync(writes, 'utf8').split('\n')[0]), size);
      });
      await t.test(direction + ' removes the partial file on explicit cancellation or discard', async () => {
        await start(direction, 'hold');
        const { id, part } = await start(direction, 'interrupt');
        await connect();
        assert.equal((await call('sftpDiscard', { sessionId, id })).removed, true);
        assert.equal(fs.existsSync(part), false);
        assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
      });
    }
    for (const change of ['source', 'part', 'target']) {
      await t.test('resume refuses a changed ' + change + ' without overwriting it', async () => {
        const item = await start(change === 'part' ? 'upload' : 'download', 'interrupt');
        await connect();
        const modified = change === 'target' ? Buffer.from('existing file') : fs.readFileSync(item[change]);
        modified[0] ^= 0xff;
        fs.writeFileSync(item[change], modified);
        const next = await call('sftpResume', { sessionId, id: item.id });
        const failed = await terminalJob(next.id);
        assert.equal(failed.status, 'failed');
        assert.ok(fs.readFileSync(item[change]).equals(modified));
        if (change !== 'target') assert.equal(fs.existsSync(item.target), false);
        const discarded = await call('sftpDiscard', { sessionId, id: next.id });
        assert.equal(discarded.removed, change !== 'part');
        if (change === 'part') assert.ok(fs.readFileSync(item.part).equals(modified));
      });
    }
    await t.test('matching edits to both prefixes with unchanged size and mtime still fail verification', async () => {
      const { id, source, part, target } = await start('download', 'interrupt');
      await connect();
      for (const file of [source, part]) {
        const { atime, mtime } = fs.statSync(file);
        const changed = fs.readFileSync(file);
        changed[0] ^= 0xff;
        fs.writeFileSync(file, changed);
        fs.utimesSync(file, atime, mtime);
      }
      const next = await call('sftpResume', { sessionId, id });
      assert.equal((await terminalJob(next.id)).status, 'failed');
      assert.equal(fs.existsSync(target), false);
      assert.equal((await call('sftpDiscard', { sessionId, id: next.id })).removed, false);
      assert.ok(fs.existsSync(part));
    });
    await t.test('another disconnect during resume retains the last confirmed offset', async () => {
      const { id, target } = await start('upload', 'interrupt');
      await connect();
      fs.writeFileSync(path.join(root, 'interrupt-upload'), '');
      const next = await call('sftpResume', { sessionId, id });
      const interrupted = await terminalJob(next.id);
      assert.equal(interrupted.resumable, true);
      await until(() => events.some(e => e.type === 'sftpEnded' && e.sessionId === sessionId), 'second disconnect');
      await connect();
      const result = await call('sftpResume', { sessionId, id: interrupted.id });
      assert.equal((await terminalJob(result.id)).status, 'completed');
      assert.ok(fs.readFileSync(target).equals(contents));
    });
    await t.test('removing server trust or switching accounts invalidates old checkpoints', async () => {
      const { id, part } = await start('download', 'interrupt');
      const [{ endpoint }] = await call('knownHosts');
      await call('forgetKey', { endpoint });
      await connect();
      assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
      const { entries } = await call('logs');
      assert.doesNotMatch(JSON.stringify(entries), /private-|\.part|test-only|localPath|remotePath/);
      await call('authLogout');
      await until(() => !fs.existsSync(part), 'local partial cleanup after sign-out');
      oidc.setBehavior({ otherAccount: true });
      await login();
      await connect();
      assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
      assert.equal((await request('sftpDiscard', { sessionId, id })).ok, false);
    });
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
