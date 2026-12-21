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

test('SFTP verifies content and resumes only on explicit request in the original workspace', { timeout: 240000 }, async t => {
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
  const request = (op, payload = {}, nativePaths) => backend.request({ id: crypto.randomUUID(), op, payload }, nativePaths);
  const call = async (op, payload, nativePaths) => {
    const reply = await request(op, payload, nativePaths);
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  };
  const terminalJob = async id => {
    const find = () => events.find(e => e.type === 'sftpProgress' && e.job.id === id &&
      ['completed', 'cancelled', 'failed', 'paused', 'skipped'].includes(e.job.status));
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
    const launch = () => {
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
    };
    const restart = async ({ closing = backend.close(), beforeLaunch } = {}) => {
      await closing;
      await until(() => backend.stopped, 'backend shutdown before restoring transfers');
      beforeLaunch?.();
      sessionId = null;
      events.length = 0;
      launch();
      assert.equal((await call('authStatus')).authentication.isAuthenticated, true);
      await call('workspace');
    };
    const login = async () => {
      await call('authLogin');
      await call('workspace');
      await call('sftpPickLocal');
    };
    launch();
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
    const verified = (job, bytes) => {
      assert.equal(job.status, 'completed', job.error);
      assert.equal(job.verified, true);
      assert.equal(job.verifiedHash.toLowerCase(), crypto.createHash('sha256').update(bytes).digest('hex'));
    };
    const transfer = (direction, name, data = contents) => {
      const upload = direction === 'upload';
      const source = path.join(upload ? local : remote, name);
      const directory = upload ? remote : local;
      fs.writeFileSync(source, data);
      return { source, directory, target: path.join(directory, name),
        payload: { sessionId, direction, localPath: upload ? source : local, path: upload ? '/' : '/' + name } };
    };
    const checkpointPath = async () => path.join((await call('workspaceSync')).dataDirectory, 'sftp-checkpoints.bin');
    const whileHeld = async (payload, action, direction = payload.direction) => {
      const hold = path.join(root, 'hold-' + direction);
      const waiting = path.join(root, 'waiting-' + direction);
      fs.rmSync(waiting, { force: true });
      fs.writeFileSync(hold, '');
      try {
        const job = await call('sftpTransfer', payload);
        await until(() => fs.existsSync(waiting), 'in-flight transfer');
        await action(job);
        return job;
      } finally { fs.rmSync(hold, { force: true }); }
    };
    const start = async (direction, marker) => {
      const { source, directory, target, payload } = transfer(direction, 'private-' + crypto.randomUUID() + '.bin');
      const before = new Set(partials(directory));
      if (marker === 'interrupt') fs.writeFileSync(path.join(root, marker + '-' + direction), '');
      const original = marker === 'interrupt' ? await call('sftpTransfer', payload)
        : await whileHeld(payload, job => call(marker === 'pause' ? 'sftpPause' : 'sftpCancel', { id: job.id }));
      const job = await terminalJob(original.id);
      assert.equal(fs.existsSync(target), false);
      const created = partials(directory).filter(item => !before.has(item));
      if (marker === 'hold') {
        assert.equal(job.status, 'cancelled');
        assert.equal(job.resumable, false);
        assert.deepEqual(created, []);
        return;
      }
      assert.equal(job.status, marker === 'pause' ? 'paused' : 'failed', JSON.stringify(job));
      assert.equal(job.resumable, true, JSON.stringify(job));
      assert.equal(job.persistent, true, JSON.stringify(job));
      assert.equal(job.hostId, host.id);
      assert.ok(job.bytes > 0 && job.bytes < job.total);
      assert.equal(created.length, 1);
      assert.doesNotMatch(JSON.stringify(job), /\.part|localPath|remotePath|digest/i);
      if (marker === 'interrupt')
        await until(() => events.some(e => e.type === 'sftpEnded' && e.sessionId === sessionId), 'disconnect');
      return { id: job.id, target, source, part: path.join(directory, created[0]) };
    };
    await connect();
    for (const direction of ['upload', 'download']) {
      await t.test(direction + ' uses an explicit conflict policy and verifies the published bytes', async () => {
        const stem = 'conflict-' + direction;
        const { target, directory, payload } = transfer(direction, stem + '.bin');
        const existing = path.join(directory, stem + ' (1).bin');
        fs.writeFileSync(target, 'original');
        fs.writeFileSync(existing, 'preserved');
        const run = async options => terminalJob((await call('sftpTransfer', { ...payload, ...options })).id);
        assert.equal((await run({})).status, 'failed');
        for (const extra of [
          { conflict: 'unknown' }, { conflict: 'overwrite' }, { conflict: 'overwrite', confirmOverwrite: false },
          { conflict: 'overwrite', confirmOverwrite: 'true' }, { conflict: 'rename', newName: '../unsafe' }
        ]) assert.equal((await request('sftpTransfer', { ...payload, ...extra })).ok, false);
        const skipped = await run({ conflict: 'skip' });
        assert.equal(skipped.status, 'skipped');
        assert.equal(skipped.verified, false);
        assert.equal(skipped.resumable, false);
        assert.equal(fs.readFileSync(target, 'utf8'), 'original');
        const renamed = await run({ conflict: 'rename' });
        verified(renamed, contents);
        assert.equal(fs.readFileSync(target, 'utf8'), 'original');
        assert.equal(fs.readFileSync(existing, 'utf8'), 'preserved');
        assert.ok(fs.readFileSync(path.join(directory, stem + ' (2).bin')).equals(contents));
        verified(await run({ conflict: 'overwrite', confirmOverwrite: true }), contents);
        assert.ok(fs.readFileSync(target).equals(contents));
        assert.deepEqual(fs.readdirSync(directory).filter(name => /^\.termlume-.*\.bak$/.test(name)), []);
        const empty = transfer(direction, 'empty-' + direction, Buffer.alloc(0));
        verified(await terminalJob((await call('sftpTransfer', empty.payload)).id), Buffer.alloc(0));
        assert.equal(fs.statSync(empty.target).size, 0);
      });
      await t.test(direction + ' fails closed on same-length corruption before replacing existing content', async () => {
        const { source, target, payload } = transfer(direction, 'mismatch-' + direction);
        fs.writeFileSync(target, 'preserve on failure');
        const marker = path.join(root, 'corrupt-' + direction);
        fs.writeFileSync(marker, '');
        try {
          const job = await call('sftpTransfer', { ...payload, conflict: 'overwrite', confirmOverwrite: true });
          const failed = await terminalJob(job.id);
          assert.equal(fs.existsSync(marker), false, 'the fixture corrupted the first block');
          assert.equal(failed.status, 'failed');
          assert.equal(failed.verified, false);
          assert.equal(failed.resumable, false);
          assert.ok(fs.readFileSync(source).equals(contents));
          assert.equal(fs.readFileSync(target, 'utf8'), 'preserve on failure');
        } finally { fs.rmSync(marker, { force: true }); }
      });
      await t.test(direction + ' rechecks an overwrite destination changed after confirmation', async () => {
        const { target, payload } = transfer(direction, 'concurrent-' + direction);
        fs.writeFileSync(target, 'old');
        const job = await whileHeld({ ...payload, conflict: 'overwrite', confirmOverwrite: true },
          () => fs.writeFileSync(target, 'edited elsewhere'));
        assert.equal((await terminalJob(job.id)).status, 'failed');
        assert.equal(fs.readFileSync(target, 'utf8'), 'edited elsewhere');
      });
      await t.test(direction + ' cannot overwrite a directory or follow a linked destination', async () => {
        const { target, payload } = transfer(direction, 'not-file-' + direction);
        const directory = path.join(path.dirname(target), 'keep-' + direction);
        fs.mkdirSync(directory);
        fs.writeFileSync(path.join(directory, 'sentinel'), 'keep');
        fs.symlinkSync(directory, target, process.platform === 'win32' ? 'junction' : 'dir');
        const job = await call('sftpTransfer', { ...payload, conflict: 'overwrite', confirmOverwrite: true });
        assert.equal((await terminalJob(job.id)).status, 'failed');
        assert.equal(fs.readFileSync(path.join(target, 'sentinel'), 'utf8'), 'keep');
        assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
      });
      await t.test(direction + ' pauses without disconnecting and restores only after fresh local and server selection', async () => {
        const { id, target, part } = await start(direction, 'pause');
        assert.equal((await request('sftpPause', { id })).ok, false);
        const size = fs.statSync(part).size;
        const stored = fs.readFileSync(await checkpointPath());
        for (const value of [id, host.id, path.basename(target), path.basename(part), local])
          assert.equal(stored.includes(Buffer.from(value)), false, 'no plaintext checkpoint metadata');
        await call('sftpList', { sessionId, path: '/' });
        await restart();
        const checkpoints = await call('sftpCheckpoints');
        assert.deepEqual(checkpoints.map(item => item.id), [id]);
        assert.equal(checkpoints[0].hostId, host.id);
        assert.equal(checkpoints[0].persistent, true);
        assert.doesNotMatch(JSON.stringify(checkpoints), /\.part|localPath|remotePath|digest|privateKeyPath|test-only/i);
        await connect();
        assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
        await call('sftpPickLocal');
        assert.equal(fs.existsSync(target), false);
        assert.equal(fs.statSync(part).size, size);
        const resumed = await call('sftpResume', { id, sessionId });
        verified(await terminalJob(resumed.id), contents);
        assert.ok(fs.readFileSync(target).equals(contents));
        assert.equal(fs.existsSync(part), false);
        assert.deepEqual(await call('sftpCheckpoints'), []);
      });
      await t.test(direction + ' checkpoints confirmed progress when the application closes mid-transfer', async () => {
        const { target, payload } = transfer(direction, 'close-' + direction);
        let closing;
        const { id } = await whileHeld(payload, async () => {
          // Wait until the backend is shutting down before releasing the blocked SFTP operation.
          closing = backend.close();
          assert.equal((await request('status')).ok, false);
        });
        await restart({ closing });
        const checkpoints = await call('sftpCheckpoints');
        assert.deepEqual(checkpoints.map(item => item.id), [id]);
        assert.ok(checkpoints[0].bytes > 0 && checkpoints[0].bytes < contents.length);
        assert.equal(fs.existsSync(target), false);
        await connect();
        await call('sftpPickLocal');
        const resumed = await call('sftpResume', { id, sessionId });
        verified(await terminalJob(resumed.id), contents);
        assert.ok(fs.readFileSync(target).equals(contents));
      });
      await t.test(direction + ' requires confirmation again to resume an overwrite', async () => {
        const { target, payload } = transfer(direction, 'overwrite-resume-' + direction);
        fs.writeFileSync(target, 'previous contents');
        const { id } = await whileHeld({ ...payload, conflict: 'overwrite', confirmOverwrite: true },
          job => call('sftpPause', { id: job.id }));
        const paused = await terminalJob(id);
        assert.equal(paused.status, 'paused', JSON.stringify(paused));
        assert.equal(paused.conflict, 'overwrite');
        assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
        assert.equal(fs.readFileSync(target, 'utf8'), 'previous contents');
        const resumed = await call('sftpResume', { sessionId, id, confirmOverwrite: true });
        verified(await terminalJob(resumed.id), contents);
        assert.ok(fs.readFileSync(target).equals(contents));
      });
      await t.test(direction + ' resumes at the verified offset and consumes the old checkpoint', async () => {
        const { id, target, part } = await start(direction, 'interrupt');
        const size = fs.statSync(part).size;
        await restart();
        await call('sftpPickLocal');
        assert.deepEqual((await call('sftpCheckpoints')).map(job => job.id), [id]);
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
        verified(result, contents);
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
    await t.test('pausing during remote readback still requires verification before publishing after restart', async () => {
      const { target, payload } = transfer('upload', 'verify-paused.bin');
      const { id } = await whileHeld(payload, async job => {
        await until(() => events.some(e => e.type === 'sftpProgress' && e.job.id === job.id && e.job.status === 'verifying'),
          'verification before pausing');
        await call('sftpPause', { id: job.id });
      }, 'download');
      const paused = await terminalJob(id);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.bytes, contents.length);
      assert.equal(paused.verified, false);
      assert.equal(paused.persistent, true);
      assert.equal(fs.existsSync(target), false);
      await restart();
      await connect();
      await call('sftpPickLocal');
      const resumed = await call('sftpResume', { sessionId, id });
      verified(await terminalJob(resumed.id), contents);
      assert.ok(fs.readFileSync(target).equals(contents));
    });
    await t.test('a failed remote overwrite commit restores the original file from its backup', async () => {
      const { target, payload } = transfer('upload', 'rollback.bin');
      fs.writeFileSync(target, 'keep the original');
      const marker = path.join(root, 'reject-replacement');
      fs.writeFileSync(marker, '');
      try {
        const job = await call('sftpTransfer', { ...payload, conflict: 'overwrite', confirmOverwrite: true });
        assert.equal((await terminalJob(job.id)).status, 'failed');
        assert.equal(fs.existsSync(marker), false);
        assert.equal(fs.readFileSync(target, 'utf8'), 'keep the original');
        assert.deepEqual(fs.readdirSync(remote).filter(name => /^\.termlume-.*\.bak$/.test(name)), []);
      } finally { fs.rmSync(marker, { force: true }); }
    });
    await t.test('native file drops use the selected conflict policy', async () => {
      const { source, target } = transfer('upload', 'dropped.bin');
      fs.writeFileSync(target, 'existing');
      const drop = { sessionId, path: '/' };
      assert.equal((await request('sftpDropUpload', { ...drop, conflict: 'overwrite' }, [source])).ok, false);
      const [skip] = await call('sftpDropUpload', { ...drop, conflict: 'skip' }, [source]);
      assert.equal((await terminalJob(skip.id)).status, 'skipped');
      assert.equal(fs.readFileSync(target, 'utf8'), 'existing');
      const [newFile] = await call('sftpDropUpload', { ...drop, conflict: 'rename' }, [source]);
      verified(await terminalJob(newFile.id), contents);
      assert.ok(fs.readFileSync(path.join(remote, 'dropped (1).bin')).equals(contents));
      assert.equal(fs.readFileSync(target, 'utf8'), 'existing');
      const [replace] = await call('sftpDropUpload', { ...drop, conflict: 'overwrite', confirmOverwrite: true }, [source]);
      verified(await terminalJob(replace.id), contents);
      assert.ok(fs.readFileSync(target).equals(contents));
    });
    await t.test('forgetting a paused transfer removes the checkpoint but leaves partial data untouched', async () => {
      const { id, part } = await start('download', 'pause');
      const unchanged = fs.readFileSync(part);
      assert.equal((await request('sftpForgetCheckpoint', { id, path: part })).ok, false);
      if (process.platform === 'win32') {
        const file = await checkpointPath();
        const before = fs.readFileSync(file);
        fs.chmodSync(file, 0o444);
        try {
          assert.equal((await request('sftpForgetCheckpoint', { id })).ok, false);
          assert.equal((await request('sftpResume', { id, sessionId })).ok, false);
          assert.deepEqual((await call('sftpCheckpoints')).map(item => item.id), [id]);
          assert.deepEqual(fs.readFileSync(file), before);
        } finally { fs.chmodSync(file, 0o600); }
      }
      await call('sftpForgetCheckpoint', { id });
      assert.deepEqual(await call('sftpCheckpoints'), []);
      assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
      assert.ok(fs.readFileSync(part).equals(unchanged));
    });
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
    const checkUnreadable = async (file, unreadable, id) => {
      const saved = fs.readFileSync(file);
      await restart({ beforeLaunch: () => fs.writeFileSync(file, unreadable) });
      try {
        assert.equal((await request('sftpCheckpoints')).ok, false);
        await connect();
        await call('sftpPickLocal');
        assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
        assert.equal((await request('sftpDiscard', { sessionId, id })).ok, false);
      } finally {
        await restart({ beforeLaunch: () => {
          const unchanged = fs.readFileSync(file).equals(unreadable);
          fs.writeFileSync(file, saved);
          assert.ok(unchanged, 'an unreadable checkpoint file must survive normal shutdown unchanged');
        } });
        await connect();
        await call('sftpPickLocal');
      }
    };
    await t.test('a damaged checkpoint store cannot resume or delete the partial file or block workspace access', async () => {
      const { id, target, part } = await start('download', 'pause');
      const file = await checkpointPath();
      const damaged = fs.readFileSync(file);
      damaged[damaged.length - 1] ^= 1;
      await checkUnreadable(file, damaged, id);
      assert.ok(fs.existsSync(part));
      assert.equal(fs.existsSync(target), false);
      const resumed = await call('sftpResume', { sessionId, id });
      verified(await terminalJob(resumed.id), contents);
      assert.ok(fs.readFileSync(target).equals(contents));
    });
    await t.test('removing server trust or switching accounts invalidates old checkpoints', async () => {
      const { id, part } = await start('download', 'interrupt');
      const oldPath = await checkpointPath();
      const oldData = fs.readFileSync(oldPath);
      const [{ endpoint }] = await call('knownHosts');
      await call('forgetKey', { endpoint });
      await connect();
      assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
      const { entries } = await call('logs');
      assert.doesNotMatch(JSON.stringify(entries), /private-|\.part|test-only|localPath|remotePath/);
      await call('authLogout');
      await until(() => !fs.existsSync(part), 'local partial cleanup after sign-out');
      assert.equal(fs.existsSync(oldPath), false);
      assert.equal((await request('sftpCheckpoints')).ok, false);
      oidc.setBehavior({ otherAccount: true });
      await login();
      assert.deepEqual(await call('sftpCheckpoints'), []);
      await connect();
      assert.equal((await request('sftpResume', { sessionId, id })).ok, false);
      assert.equal((await request('sftpDiscard', { sessionId, id })).ok, false);
      const currentPath = await checkpointPath();
      assert.notEqual(currentPath, oldPath);
      const current = await start('download', 'pause');
      await checkUnreadable(currentPath, oldData, id);
      assert.deepEqual((await call('sftpCheckpoints')).map(job => job.id), [current.id]);
      assert.equal((await call('sftpDiscard', { sessionId, id: current.id })).removed, true);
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
