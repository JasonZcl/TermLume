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

test('SSH forwarding templates validate the live host and never start a listener', { timeout: 60000 }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-forward-templates-')));
  const oidc = await createOidcFixture();
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python',
    [path.resolve(__dirname, '../../tests/TermLume.SecurityTests/ssh_fixture.py'), root, '--long-lived'],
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
      if (errors || fixture.exitCode !== null) throw new Error(errors || 'SSH fixture stopped');
      return fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8')) > 0;
    }, 'SSH fixture');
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
        throw new Error('Unexpected dialog ' + op);
      }, () => {});
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    await call('authLogin');
    await call('workspace');
    const profile = { address: '127.0.0.1', port: Number(fs.readFileSync(portFile, 'utf8')), username: 'quiet',
      name: 'Original', group: 'Loopback', authType: 'password', note: '', privateKeyPath: '' };
    await call('saveGroup', { name: profile.group });
    const host = (await call('saveHost', profile)).hosts[0];
    const alias = (await call('saveHost', { ...profile, name: 'Other profile' })).hosts.find(item => item.id !== host.id);
    const { context, dataDirectory } = await call('workspaceSync');
    const file = path.join(dataDirectory, 'forwarding-templates.json');
    const connect = async target => {
      sessionId = crypto.randomUUID();
      await call('connect', { hostId: target.id, expectedTarget: target, sessionId, columns: 80, rows: 24 });
    };
    const payload = extra => ({ workspaceId: context.id, sessionId, hostId: host.id, action: 'list', ...extra });
    const templates = async extra => (await call('forwardTemplates', payload(extra))).templates;
    const reject = async extra => assert.equal((await request('forwardTemplates', payload(extra))).ok, false);
    await connect(host);
    assert.deepEqual(await templates(), []);
    const save = { action: 'save', name: 'Database', localPort: 15432, remoteHost: '[::1]', remotePort: 5432 };
    const [item] = await templates(save);
    assert.match(item.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(item, { id: item.id, hostId: host.id, name: 'Database', localPort: 15432, remoteHost: '::1', remotePort: 5432 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [item]);
    for (const invalid of [{ name: 'database' }, { password: 'ignored' }, { autoStart: true }, { localPort: 80 },
      { name: 'x'.repeat(65) }, { name: 'a\u202eb' }, { remoteHost: 'http://invalid' }, { remotePort: 65536 },
      { hostId: alias.id }, { workspaceId: crypto.randomUUID() }, { sessionId: crypto.randomUUID() }]) {
      await reject({ ...save, name: 'Other', ...invalid });
    }
    assert.deepEqual(await templates(), [item]);
    assert.deepEqual(await call('forwarding', { sessionId, action: 'list' }), { forwards: [] });
    await call('disconnect', { sessionId });
    await reject();
    await connect(alias);
    assert.deepEqual(await templates({ hostId: alias.id }), []);
    await reject({ action: 'delete', hostId: alias.id, id: item.id });
    await call('disconnect', { sessionId });
    await connect(host);
    assert.deepEqual(await templates(), [item]);
    assert.deepEqual(await call('forwarding', { sessionId, action: 'list' }), { forwards: [] });
    fs.writeFileSync(file, JSON.stringify([{ ...item, password: 'unexpected' }]));
    await reject();
    fs.writeFileSync(file, JSON.stringify([item]));
    assert.deepEqual(await templates({ action: 'delete', id: item.id }), []);
    await call('disconnect', { sessionId });
    await call('authLogout');
    await reject();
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
