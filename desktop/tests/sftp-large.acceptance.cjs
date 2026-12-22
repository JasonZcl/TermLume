'use strict';

// Explicit opt-in only. Pass a size in MiB, e.g. 10240 for 10 GiB + a non-aligned tail.
// Requires the published desktop backend and Paramiko (same setup as test:backend).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../backend.cjs');
const { createOidcFixture } = require('../../tests/oidc-fixture.cjs');

const MiB = 1024 * 1024;
const size = Number(process.argv[2]);
assert.ok(Number.isInteger(size) && size >= 8 && size <= 16384, 'Usage: node desktop/tests/sftp-large.acceptance.cjs <MiB: 8..16384>');
const length = size * MiB + 73;
const stopAt = (size > 8192 ? 4112 : Math.floor(size / 4)) * MiB;
const runtime = ({ win32: 'win', darwin: 'osx' }[process.platform] || 'linux') + '-' + process.arch;
const executable = process.env.TERMLUME_TEST_BACKEND || path.resolve(__dirname, '../backend', runtime,
  process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');
const started = Date.now();
const log = (...args) => console.log(Math.round((Date.now() - started) / 1000) + 's', ...args);

async function until(predicate, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timeout waiting for ' + label);
    await delay(100);
  }
}

async function sourceFile(file) {
  const digest = crypto.createHash('sha256');
  const buffer = crypto.randomBytes(MiB);
  const handle = await fs.promises.open(file, 'wx');
  try {
    for (let offset = 0; offset < length; offset += MiB) {
      // Distinct positions detect duplicated or truncated data across the 32-bit boundary.
      for (let i = 0; i < MiB; i += 16384) buffer.writeBigUInt64LE(BigInt(offset + i), i);
      const chunk = buffer.subarray(0, Math.min(MiB, length - offset));
      digest.update(chunk);
      await handle.writeFile(chunk);
    }
  } finally { await handle.close(); }
  return digest.digest('hex');
}

async function run() {
  assert.ok(fs.existsSync(executable), 'Build TermLume.DesktopBackend first.');
  const disk = fs.statfsSync(os.tmpdir());
  assert.ok(disk.bavail * disk.bsize > 2 * length + 1024 * MiB, 'Insufficient temporary disk space');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-sftp-large-')));
  const local = path.join(root, 'downloads'), target = path.join(local, 'large.bin');
  let fixture, backend, oidc, port, job, ended, last = 0, error = '';
  const call = async (op, payload = {}) => {
    const reply = await backend.request({ op, payload, id: crypto.randomUUID() });
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  };
  const launch = () => {
    backend = new Backend(executable, path.join(root, 'workspace'), event => {
      if (event.type === 'sftpEnded') ended = true;
      if (event.type !== 'sftpProgress') return;
      job = event.job;
      if (Date.now() - last > 15000 || job.status !== 'running') {
        log(job.status, job.bytes, '/', job.total);
        last = Date.now();
      }
    }, async (op, payload) => {
      if (op === 'openBrowser') {
        assert.equal(new URL(payload.url).origin, oidc.issuer);
        await oidc.openBrowser(payload.url);
        return true;
      }
      if (op === 'credential') return 'fixture-only';
      if (op === 'trustHost') return true;
      if (op === 'pickFolder') return local;
      throw new Error('Unexpected native operation ' + op);
    }, () => {});
  };
  const finished = id => until(() => {
    if (backend.stopped || fixture.exitCode !== null) throw new Error(error || 'Test process stopped');
    return job?.id === id && ['completed', 'failed', 'cancelled', 'paused'].includes(job.status);
  }, 'transfer completion', 3600000);
  try {
    fs.mkdirSync(local);
    log('Creating synthetic source', length, 'bytes');
    const expected = await sourceFile(path.join(root, 'large.bin'));
    log('SHA256', expected);
    fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python',
      [path.resolve(__dirname, '../../tests/sftp_large_fixture.py'), root, String(stopAt)], { windowsHide: true });
    fixture.stdout.on('data', chunk => { port = Number(String(chunk).trim()); });
    fixture.stderr.on('data', chunk => { error += chunk.toString(); });
    fixture.on('error', err => { error += err.message; });
    await until(() => {
      if (error || fixture.exitCode !== null) throw new Error(error || 'Could not start Paramiko');
      return port > 0;
    }, 'fixture startup');
    oidc = await createOidcFixture();
    Object.assign(process.env, {
      TERMLUME_IAM_ISSUER: oidc.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
      TERMLUME_IAM_REDIRECT_URI: await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL: oidc.issuer
    });
    launch();
    await call('authLogin');
    await call('workspace');
    await call('sftpPickLocal');
    await call('saveGroup', { name: 'Loopback' });
    const host = (await call('saveHost', { name: 'Large', group: 'Loopback', username: 'large-test', port,
      address: '127.0.0.1', authType: 'password', note: '', privateKeyPath: '' })).hosts[0];
    const connect = async () => (await call('sftpConnect', { hostId: host.id, expectedTarget: host })).sessionId;
    const sessionId = await connect();
    const { id } = await call('sftpTransfer', { sessionId, direction: 'download', path: '/large.bin', localPath: local });
    await finished(id);
    assert.equal(job.status, 'failed');
    assert.ok(job.resumable && job.persistent);
    assert.equal(job.total, length);
    // Some encrypted packets can still be in flight when the server closes the socket.
    // The checkpoint must describe the bytes the client actually committed, not bytes sent.
    const confirmed = job.bytes;
    assert.ok(confirmed > (size > 8192 ? 4096 * MiB : 0) && confirmed <= stopAt);
    await until(() => ended, 'lost connection');
    const parts = fs.readdirSync(local);
    assert.equal(parts.length, 1);
    assert.match(parts[0], /^\.termlume-.*\.part$/);
    assert.equal(fs.statSync(path.join(local, parts[0])).size, confirmed);
    await backend.close();
    await until(() => backend.stopped, 'backend shutdown');
    job = null;
    launch();
    assert.equal((await call('authStatus')).authentication.isAuthenticated, true);
    await call('workspace');
    await call('sftpPickLocal');
    const saved = await call('sftpCheckpoints');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, id);
    assert.equal(saved[0].bytes, confirmed);
    assert.equal(fs.existsSync(target), false);
    log('Authenticated after restart. Reconnecting and resuming at', confirmed);
    const resumed = await call('sftpResume', { sessionId: await connect(), id });
    await finished(resumed.id);
    assert.equal(job.status, 'completed', job.error);
    assert.equal(job.bytes, length);
    assert.equal(job.total, length);
    assert.equal(job.verified, true);
    assert.equal(job.verifiedHash.toLowerCase(), expected);
    assert.deepEqual(await call('sftpCheckpoints'), []);
    assert.deepEqual(fs.readdirSync(local), ['large.bin']);
    assert.equal(fs.statSync(target).size, length);
    const actual = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(target, { highWaterMark: MiB })) actual.update(chunk);
    assert.equal(actual.digest('hex'), expected);
    assert.deepEqual(oidc.browserErrors, []);
    log('PASS SHA256 and resumed download', length, 'bytes');
  } finally {
    if (backend && !backend.stopped) {
      await call('authLogout').catch(() => {});
      await backend.close().catch(() => {});
      await until(() => backend.stopped, 'shutdown').catch(() => backend.child.kill());
    }
    if (fixture) {
      fixture.stdin.end('stop\n');
      await until(() => !fixture.pid || fixture.exitCode !== null || fixture.signalCode !== null, 'fixture shutdown').catch(() => fixture.kill());
    }
    if (oidc) await oidc.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
    log('Removed isolated data');
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
