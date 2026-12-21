'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../backend.cjs');
const { createOidcFixture } = require('../../tests/oidc-fixture.cjs');

const runtime = (process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux') + '-' + process.arch;
const executable = process.env.TERMLUME_TEST_BACKEND || path.resolve(__dirname, '../backend', runtime,
  process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');

test('monitor samples use isolated SSH channels and never replay on the PTY', {timeout: 50000}, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-monitor-')));
  const file = name => path.join(root, name);
  const read = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '';
  const oidc = await createOidcFixture();
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python',
    ['-I', '-B', path.resolve(__dirname, '../../tests/monitor_fixture.py'), root],
    {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
  let errors = '', backend;
  const events = [];
  fixture.stderr.on('data', chunk => errors += chunk);
  fixture.on('error', error => errors += error.message);
  const until = async predicate => {
    const end = Date.now() + 10000;
    while (!predicate()) {
      if (errors || Date.now() > end) throw new Error(errors || 'Fixture timeout');
      await delay(20);
    }
  };
  const ask = (op, payload = {}) => backend.request({id: randomUUID(), op, payload});
  const call = async (op, payload) => {
    const reply = await ask(op, payload);
    assert.equal(reply.ok, true, op + ': ' + reply.error + ' ' + errors);
    return reply.result;
  };
  const sessionId = randomUUID();
  function sample(mode = 'regular', sampleId = randomUUID()) {
    fs.writeFileSync(file('mode'), mode);
    return ask('monitor', {action: 'sample', sampleId, sessionId});
  }
  try {
    const env = {
      TERMLUME_IAM_ISSUER: oidc.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
      TERMLUME_IAM_REDIRECT_URI: await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL: oidc.issuer
    };
    const original = Object.keys(env).map(key => [key, process.env[key]]);
    Object.assign(process.env, env);
    try {
      backend = new Backend(executable, file('workspace'), event => {
        events.push(event);
        if (event.type === 'output') void ask('ack', {sessionId});
      }, async (op, payload) => {
        if (op === 'openBrowser') {
          assert.equal(new URL(payload.url).origin, oidc.issuer);
          await oidc.openBrowser(payload.url);
          return true;
        }
        if (op === 'credential') return 'test-only';
        if (op === 'trustHost') return true;
        throw new Error('Unexpected prompt ' + op);
      }, () => {});
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    await call('authLogin');
    await call('workspace');
    await until(() => Number(read('port')) > 0);
    const group = 'Loopback';
    await call('saveGroup', {name:group});
    const host = (await call('saveHost', {name:'Monitor', address:'127.0.0.1', port:Number(read('port')),
      username:'tester', authType:'password', privateKeyPath:'', note:'', group})).hosts[0];
    await call('connect', {hostId:host.id, expectedTarget:host, sessionId, columns:80, rows:24});

    await t.test('only a fixed operation on an existing session is permitted', async () => {
      for (const fields of [{command:'unexpected'}, {args:[]}, {action:'exec'}, {sessionId:randomUUID()}, {sampleId:1}]) {
        const reply = await ask('monitor', {sessionId, sampleId:randomUUID(), action:'sample', ...fields});
        assert.equal(reply.ok, false);
      }
      assert.equal(read('probe'), '');
      const reply = await sample();
      assert.equal(reply.ok, true, reply.error);
      assert.deepEqual(reply.result, {cpuPercent:75, memoryUsedKiB:10000000, memoryTotalKiB:12345678,
        diskUsedKiB:2048, diskTotalKiB:65536, receiveRate:100, sendRate:300});
    });

    for (const mode of ['malformed', 'unsupported', 'oversized', 'stderr']) {
      await t.test(mode + ' output stays private', async () => {
        const reply = await sample(mode);
        assert.equal(reply.ok, false);
        assert.doesNotMatch(JSON.stringify(reply), /private-response|12345678|\/proc\/stat/);
      });
    }
    await t.test('overlap, stale cancellation and explicit cancellation', async () => {
      const sampleId = randomUUID(), pending = sample('hold', sampleId);
      await until(() => read('active') === 'hold');
      assert.equal((await sample()).ok, false);
      assert.equal(await call('monitor', {action:'cancel', sessionId, sampleId:randomUUID()}), false);
      assert.equal(await call('monitor', {action:'cancel', sessionId, sampleId}), true);
      assert.equal((await pending).ok, false);
      await delay(150);
      assert.equal((await sample()).ok, true);
    });
    await t.test('a hung sample times out and the shell still works', async () => {
      const reply = await sample('hold');
      assert.equal(reply.ok, false);
      assert.match(reply.error, /超时/);
      const data = 'test-terminal\n';
      await call('input', {sessionId, data});
      await until(() => events.filter(e => e.type === 'output').map(e => e.data).join('') === data);
      assert.doesNotMatch(JSON.stringify([events,oidc.requests,await call('logs')]), /private-response|12345678|\/proc\/stat/);
      await call('disconnect', {sessionId});
      assert.equal((await sample()).ok, false);
    });
    assert.equal(errors, '');
  } finally {
    if (backend && !backend.stopped) {
      await ask('authLogout').catch(() => {});
      await backend.close().catch(() => {});
      await until(() => backend.stopped).catch(() => backend.child.kill());
    }
    if (fixture.exitCode === null) fixture.kill();
    await oidc.close();
    await fs.promises.rm(root, {recursive:true, force:true, maxRetries:3});
  }
});
