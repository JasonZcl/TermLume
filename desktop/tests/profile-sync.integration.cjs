'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Backend } = require('../backend.cjs');
const { createOidcFixture, createPersonalSettingsFixture } = require('../../tests/oidc-fixture.cjs');

const runtime = (process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux') + '-' + process.arch;
const executable = process.env.TERMLUME_TEST_BACKEND || path.resolve(__dirname, '../backend', runtime,
  process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');

test('personal settings require a fresh scoped preview, explicit consent and an unchanged cloud revision', {timeout: 45000}, async () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-personal-')));
  const oidc = await createOidcFixture();
  const cloud = createPersonalSettingsFixture();
  const env = { TERMLUME_IAM_ISSUER: oidc.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
    TERMLUME_IAM_REDIRECT_URI: await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL: oidc.issuer };
  const original = Object.keys(env).map(key => [key, process.env[key]]);
  const legacy = {keepAliveSeconds: 61, connectTimeoutSeconds: 30, sftpTimeoutSeconds: 31, autoReconnect: true};
  const legacyFile = path.join(directory, 'connection-settings.json');
  fs.writeFileSync(legacyFile, JSON.stringify(legacy));
  let backend;
  const dialogs = [];
  const request = (op, payload = {}) => backend.request({id: crypto.randomUUID(), op, payload});
  async function call(op, payload) {
    const reply = await request(op, payload);
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  }
  try {
    Object.assign(process.env, env);
    backend = new Backend(executable, directory, () => {}, async (op, payload) => {
      if (op !== 'openBrowser') { dialogs.push(op); return false; }
      assert.equal(new URL(payload.url).origin, oidc.issuer);
      await oidc.openBrowser(payload.url);
      return true;
    }, () => {});
    await call('authLogin');
    await call('workspace');
    const { context, dataDirectory } = await call('workspaceSync');
    const base = {workspaceId: context.id, category: 'connection'};
    const preview = (category = 'connection') => call('profileSync', {...base, category, action: 'preview'});
    const commit = (action, category, ticket, additional) =>
      call('profileSync', {...base, action, category, ticket, confirmed: true, ...additional});
    const reject = async (ticket, additional) => assert.equal((await request('profileSync',
      {...base, action: 'upload', confirmed: true, ticket, ...additional})).ok, false);
    assert.deepEqual(await call('connectionSettings'), legacy);
    await reject(undefined, {action: 'preview'}); // 旧 API 不具备此能力
    oidc.setBehavior(cloud);
    for (const action of ['personal.save', 'personal.read'])
      assert.equal((await request('workspaceAdmin', {action})).ok, false);
    assert.equal(cloud.calls.length, 0);
    await reject(undefined);
    await reject((await preview()).ticket, {confirmed: false});
    await reject((await preview()).ticket, {workspaceId: crypto.randomUUID()});
    await reject((await preview()).ticket, {category: 'routes'});
    const stale = await preview();
    const custom = {...legacy, keepAliveSeconds: 42};
    await call('connectionSettings', {settings: custom});
    await reject(stale.ticket);
    assert.equal(cloud.settings, null);
    const upload = await preview();
    assert.equal(upload.cloud, null);
    await commit('upload', 'connection', upload.ticket, {settings: {password: 'must-not-be-sent'}});
    assert.deepEqual(cloud.settings, {connection: {keepAliveSeconds: 42, connectTimeoutSeconds: 30, sftpTimeoutSeconds: 31}});
    await reject(upload.ticket);
    const changed = await preview();
    cloud.settings.connection.keepAliveSeconds = 66;
    await reject(changed.ticket, {action: 'apply'});
    const differentRevision = await preview();
    cloud.revision++;
    await reject(differentRevision.ticket, {action: 'apply'});
    cloud.failNextSave = true;
    await reject((await preview()).ticket);
    assert.equal(cloud.settings.connection.keepAliveSeconds, 66);
    const apply = await preview();
    assert.deepEqual(await call('connectionSettings'), custom);
    await commit('apply', 'connection', apply.ticket);
    assert.deepEqual(await call('connectionSettings'), {...custom, keepAliveSeconds: 66});
    assert.deepEqual(JSON.parse(fs.readFileSync(legacyFile)), legacy);

    const host = {address: '127.0.0.1', port: 3001, username: 'synthetic', authType: 'password',
      name: 'Target', group: 'Loopback', note: '', privateKeyPath: ''};
    await call('saveGroup', { name: host.group });
    const target = (await call('saveHost', host)).hosts[0];
    const jump = (await call('saveHost', {...host, name: 'Jump', port: 3002})).hosts.find(h => h.id !== target.id);
    const route = (h, route) => call('connectionRoute', {hostId: h.id, expectedTarget: h, route});
    await route(target, {type: 'jump', jumpHost: jump, authentication: 'interactive'});
    await commit('upload', 'routes', (await preview('routes')).ticket);
    assert.equal(cloud.settings.connection.keepAliveSeconds, 66);
    assert.equal(cloud.settings.routes[0].jumpHostId, jump.id);
    assert.doesNotMatch(JSON.stringify(cloud.calls), /must-not-be-sent|autoReconnect|privateKeyPath|agentFingerprint|127\.0\.0\.1|synthetic/);
    await route(target, {type: 'direct'});
    const originalRoute = cloud.settings.routes[0];
    cloud.settings.routes = [{...originalRoute, jumpEndpoint: 'F'.repeat(64)}];
    await reject((await preview('routes')).ticket, {action: 'apply', category: 'routes'});
    assert.deepEqual((await call('workspaceSync')).routes, {});
    cloud.settings.routes = [{...originalRoute, authentication: 'agentInteractive'}];
    await commit('apply', 'routes', (await preview('routes')).ticket);
    const saved = (await call('workspaceSync')).routes[target.id];
    assert.equal(saved.jumpHost.id, jump.id);
    assert.equal(saved.selectAgent, true);
    assert.equal(saved.agentFingerprint, null);
    await route(target, {type: 'socks5', proxyHost: '127.0.0.1', proxyPort: 3128});
    await commit('upload', 'routes', (await preview('routes')).ticket);
    assert.equal(cloud.settings.routes[0].proxyPort, 3128);
    assert.equal(cloud.settings.routes[0].jumpHostId, undefined);

    const templateFile = path.join(dataDirectory, 'forwarding-templates.json');
    const template = {id: crypto.randomUUID().replaceAll('-', ''), hostId: target.id,
      name: 'Loopback', localPort: 18181, remoteHost: 'localhost', remotePort: 8080};
    cloud.settings.forwards = [template];
    const templates = await preview('forwards');
    assert.equal(fs.existsSync(templateFile), false);
    await commit('apply', 'forwards', templates.ticket);
    assert.deepEqual(JSON.parse(fs.readFileSync(templateFile)), [template]);
    for (const category of ['forwards', 'routes', 'connection']) {
      await commit('remove', category, (await preview(category)).ticket);
      assert.equal(cloud.settings?.[category], undefined);
    }
    assert.equal(cloud.settings, null);
    assert.deepEqual(JSON.parse(fs.readFileSync(templateFile)), [template]);
    cloud.settings = {connection: {...legacy, privateKeyPath: 'invalid'}};
    await reject(undefined, {action: 'preview'});
    cloud.settings = null;
    const beforeLogout = await preview();
    await call('authLogout');
    oidc.setBehavior({...cloud, otherAccount: true});
    await call('authLogin');
    await call('workspace');
    await reject(beforeLogout.ticket);
    assert.deepEqual(await call('connectionSettings'), legacy);
    assert.deepEqual((await call('workspaceSync')).routes, {});
    assert.deepEqual(dialogs, []);
    assert.deepEqual(oidc.browserErrors, []);
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (backend && !backend.stopped) {
      await request('authLogout').catch(() => {});
      await backend.close().catch(() => {});
    }
    await oidc.close();
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 4 });
  }
});
