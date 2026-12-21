'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../backend.cjs');
const { createOidcFixture } = require('../../tests/oidc-fixture.cjs');

const runtime = (process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux') + '-' + process.arch;
const executable = process.env.TERMLUME_TEST_BACKEND || path.resolve(__dirname, '../backend', runtime,
  process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');

async function until(predicate, label) {
  const end = Date.now() + 15000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await delay(25);
  }
}

test('SFTP folder transfers on an isolated loopback connection', { timeout: 120000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-folders-')));
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  fs.mkdirSync(local);
  const oidc = await createOidcFixture();
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python',
    [path.resolve(__dirname, '../../tests/TermLume.SecurityTests/ssh_fixture.py'), root, '--resume'],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let backend, errors = '';
  fixture.stderr.on('data', chunk => { errors += chunk.toString(); });
  fixture.on('error', error => { errors += error.message; });
  const events = [];
  const request = (op, payload = {}) => backend.request({ id: crypto.randomUUID(), op, payload });
  const call = async (op, payload) => {
    const reply = await request(op, payload);
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  };
  const finish = async job => {
    const terminal = () => events.find(item => item.id === job.id && ['completed', 'cancelled', 'failed', 'skipped'].includes(item.status));
    await until(terminal, 'folder transfer');
    const result = terminal();
    assert.equal(result.directory, true);
    assert.equal(result.resumable, false);
    assert.doesNotMatch(JSON.stringify(result), /localPath|remotePath|\.part/);
    return result;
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
      backend = new Backend(executable, path.join(root, 'workspace'), event => {
        if (event.type === 'sftpProgress') events.push(event.job);
      }, async (op, payload) => {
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
    await call('authLogin');
    await call('workspace');
    await call('sftpPickLocal');
    const profile = { address: '127.0.0.1', port: Number(fs.readFileSync(portFile, 'utf8')), username: 'sftp',
      name: 'Folders', group: 'Loopback', authType: 'password', note: '', privateKeyPath: '' };
    await call('saveGroup', { name: profile.group });
    const host = (await call('saveHost', profile)).hosts[0];
    const { sessionId } = await call('sftpConnect', { hostId: host.id, expectedTarget: host });
    const transfer = (direction, name) => ({ sessionId, direction, directory: true,
      path: direction === 'upload' ? '/' : '/' + name, localPath: direction === 'upload' ? path.join(local, name) : local });

    for (const direction of ['upload', 'download']) {
      const source = direction === 'upload' ? local : remote;
      const target = direction === 'upload' ? remote : local;
      const start = name => call('sftpTransfer', transfer(direction, name));

      await t.test(direction + ' preserves regular, hidden and empty files, empty directories and aggregate progress', async () => {
        const name = '项目-' + direction;
        const from = path.join(source, name), to = path.join(target, name);
        const contents = crypto.randomBytes(192 * 1024 + 37);
        fs.mkdirSync(path.join(from, '目录', 'empty'), { recursive: true });
        fs.writeFileSync(path.join(from, '目录', '测试.bin'), contents);
        fs.writeFileSync(path.join(from, '.hidden'), 'hello');
        fs.writeFileSync(path.join(from, 'zero'), '');
        const result = await finish(await start(name));
        assert.equal(result.status, 'completed', result.error);
        assert.equal(result.verified, true);
        assert.equal(result.filesTotal, 3);
        assert.equal(result.filesDone, 3);
        assert.equal(result.bytes, contents.length + 5);
        assert.equal(result.total, result.bytes);
        assert.ok(events.some(item => item.id === result.id && item.status === 'running' && item.filesTotal === 3));
        assert.deepEqual(fs.readdirSync(path.join(to, '目录', 'empty')), []);
        assert.ok(fs.readFileSync(path.join(to, '目录', '测试.bin')).equals(contents));
        assert.equal(fs.readFileSync(path.join(to, '.hidden'), 'utf8'), 'hello');
        assert.equal(fs.statSync(path.join(to, 'zero')).size, 0);
        fs.writeFileSync(path.join(to, '.hidden'), 'edited');
        fs.writeFileSync(path.join(from, 'new'), 'new');
        assert.equal((await finish(await start(name))).status, 'failed');
        assert.equal(fs.readFileSync(path.join(to, '.hidden'), 'utf8'), 'edited');
        assert.equal(fs.existsSync(path.join(to, 'new')), false, 'must not merge existing folders');
        const requestData = transfer(direction, name);
        const skipped = await finish(await call('sftpTransfer', { ...requestData, conflict: 'skip' }));
        assert.equal(skipped.status, 'skipped');
        assert.equal(skipped.verified, false);
        const renamed = await finish(await call('sftpTransfer', { ...requestData, conflict: 'rename' }));
        assert.equal(renamed.status, 'completed', renamed.error);
        assert.equal(renamed.verified, true);
        assert.equal(fs.readFileSync(path.join(to + ' (1)', 'new'), 'utf8'), 'new');
        assert.equal((await request('sftpTransfer',
          { ...requestData, conflict: 'overwrite', confirmOverwrite: true })).ok, false);
        assert.equal(fs.readFileSync(path.join(to, '.hidden'), 'utf8'), 'edited');
        assert.equal(fs.existsSync(path.join(to, 'new')), false);
      });

      await t.test(direction + ' detects corruption in a nested file before publishing it', async () => {
        const name = 'verify-' + direction;
        fs.mkdirSync(path.join(source, name, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(source, name, 'nested', 'data'), 'test payload');
        const marker = path.join(root, 'corrupt-' + direction);
        fs.writeFileSync(marker, '');
        try {
          const failed = await finish(await start(name));
          assert.equal(fs.existsSync(marker), false);
          assert.equal(failed.status, 'failed');
          assert.equal(failed.verified, false);
          assert.equal(failed.filesDone, 0);
          assert.equal(fs.existsSync(path.join(target, name, 'nested', 'data')), false);
        } finally { fs.rmSync(marker, { force: true }); }
      });

      await t.test(direction + ' refuses links and excessive depth before creating any destination', async () => {
        const name = 'linked-' + direction;
        fs.mkdirSync(path.join(source, name));
        fs.writeFileSync(path.join(source, name, 'file'), 'private');
        fs.symlinkSync(source, path.join(source, name, 'loop'), process.platform === 'win32' ? 'junction' : 'dir');
        assert.equal((await finish(await start(name))).status, 'failed');
        assert.equal(fs.existsSync(path.join(target, name)), false);
        const deep = 'depth-' + direction;
        fs.mkdirSync(path.join(source, deep, ...Array(32).fill('x')), { recursive: true });
        assert.equal((await finish(await start(deep))).status, 'failed');
        assert.equal(fs.existsSync(path.join(target, deep)), false);
      });

      await t.test(direction + ' cancels the active file without keeping checkpoints or publishing partial contents', async () => {
        const name = 'cancel-' + direction;
        const hold = path.join(root, 'hold-' + direction);
        fs.mkdirSync(path.join(source, name));
        fs.writeFileSync(path.join(source, name, 'big.bin'), crypto.randomBytes(1024 * 1024));
        fs.writeFileSync(hold, '');
        const job = await start(name);
        try {
          await until(() => fs.existsSync(path.join(root, 'waiting-' + direction)), 'active file');
          await call('sftpCancel', { id: job.id });
        } finally { fs.unlinkSync(hold); }
        const result = await finish(job);
        assert.equal(result.status, 'cancelled');
        assert.equal(result.filesDone, 0);
        assert.deepEqual(fs.readdirSync(path.join(target, name)), []);
        assert.equal((await request('sftpResume', { sessionId, id: job.id })).ok, false);
      });
    }
    if (process.platform !== 'win32') await t.test('upload rejects Unix FIFOs without opening them', async () => {
      fs.mkdirSync(path.join(local, 'pipes'));
      execFileSync('mkfifo', [path.join(local, 'pipes', 'pipe')]);
      const result = await finish(await call('sftpTransfer', transfer('upload', 'pipes')));
      assert.equal(result.status, 'failed');
      assert.equal(fs.existsSync(path.join(remote, 'pipes')), false);
    });
    await t.test('rejects folder flags of the wrong type, unauthorized source roots and parent path traversal', async () => {
      const upload = transfer('upload', '项目-upload');
      for (const payload of [{ ...upload, directory:'true' }, { ...upload, localPath:root }, { ...upload, overwrite:true }])
        assert.equal((await request('sftpTransfer', payload)).ok, false);
      const escaped = { ...transfer('download', 'unused'), path: '/folder/../cancel-download', localPath: path.join(local, '项目-upload') };
      assert.equal((await finish(await call('sftpTransfer', escaped))).status, 'failed');
      assert.equal(fs.existsSync(path.join(escaped.localPath, 'cancel-download')), false);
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
