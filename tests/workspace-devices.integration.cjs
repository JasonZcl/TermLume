'use strict';

// Run via Test-WorkspaceUpgrade.ps1 with a fresh, disposable database and two isolated desktop profiles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../desktop/backend.cjs');
const { createOidcFixture } = require('./oidc-fixture.cjs');

test('two desktop profiles share an actual API and PostgreSQL through migration, merge, recovery and private settings',
  { timeout: 60000 }, async () => {
    const env = process.env;
    assert.match(env.TERMLUME_TEST_POSTGRES_CONTAINER || '', /^termlume-api-test-[0-9a-f]{32}$/);
    const directory = path.dirname(env.TERMLUME_TEST_API_SETTINGS);
    assert.equal(path.basename(directory), env.TERMLUME_TEST_POSTGRES_CONTAINER);
    const settings = JSON.parse(fs.readFileSync(env.TERMLUME_TEST_API_SETTINGS, 'utf8'));
    const issuer = await createOidcFixture();
    issuer.setBehavior({ workspaceJwt: true });
    const clients = [];
    let api;
    try {
      const apiUrl = new URL(await issuer.callbackUri()).origin;
      const config = path.join(directory, 'local-devices.json');
      fs.writeFileSync(config, JSON.stringify({ ...settings, Urls: apiUrl,
        Aegis: { Issuer: issuer.issuer, ClientId: 'termlume-desktop' } }), { flag: 'wx', mode: 0o600 });
      api = spawn(env.TERMLUME_TEST_API_EXECUTABLE, ['--settings', config],
        { cwd: path.dirname(env.TERMLUME_TEST_API_EXECUTABLE), windowsHide: true, stdio: 'ignore' });
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await fetch(apiUrl + '/healthz').catch(() => null))?.ok) break;
        assert.ok(api.exitCode === null && attempt < 99, 'local API failed to start');
        await delay(100);
      }
      async function desktop(id) {
        Object.assign(env, { TERMLUME_IAM_ISSUER: issuer.issuer, TERMLUME_IAM_CLIENT_ID: 'termlume-desktop',
          TERMLUME_IAM_REDIRECT_URI: await issuer.callbackUri(), TERMLUME_WORKSPACE_API_URL: apiUrl });
        const backend = new Backend(path.resolve('desktop/backend/win-x64/TermLume.DesktopBackend.exe'),
          path.join(directory, id), () => {}, async (op, payload) => {
            assert.equal(op, 'openBrowser');
            assert.equal(new URL(payload.url).origin, issuer.issuer);
            await issuer.openBrowser(payload.url);
            return true;
          }, () => {});
        clients.push(backend);
        async function call(op, payload = {}) {
          const reply = await backend.request({ id: crypto.randomUUID(), op, payload });
          assert.equal(reply.ok, true, id + ' ' + op + ': ' + reply.error);
          return reply.result;
        }
        await call('authLogin');
        await call('workspace');
        return call;
      }
      const a = await desktop('first'), b = await desktop('second');
      const { context } = await a('workspaceSync');
      const admin = (action, args = {}) => a('workspaceAdmin', { action, arguments: args });
      const base = { workspaceId: context.id, category: 'connection' };
      const settingsAction = (call, action, ticket) => call('profileSync', { ...base, action, ticket, confirmed: true });
      await a('connectionSettings', { settings: { keepAliveSeconds: 51, connectTimeoutSeconds: 25, sftpTimeoutSeconds: 40, autoReconnect: true } });
      await settingsAction(a, 'upload', (await settingsAction(a, 'preview')).ticket);
      const profile = await settingsAction(b, 'preview');
      assert.equal(profile.cloud.connection.keepAliveSeconds, 51);
      assert.notEqual(profile.local.connection.keepAliveSeconds, 51);
      await settingsAction(b, 'apply', profile.ticket);
      const applied = (await b('workspaceSync')).connectionSettings;
      assert.equal(applied.keepAliveSeconds, 51);
      assert.equal(applied.autoReconnect, false);

      // Device B edits the revision read before A's write, then rebases its own change.
      const host = (await a('saveHost', { name: 'Disposable', address: 'fixture.test', group: 'QA' })).hosts[0];
      await b('saveSnippet', { name: 'Disk', group: 'Checks', command: 'df {{var:path}}' });
      const review = await b('workspaceConflicts', { action: 'preview' });
      assert.equal(review.remote.hosts[0].id, host.id);
      const merged = await b('workspaceConflicts', { action: 'apply', ticket: review.ticket, keep: [review.targets[0].key] });
      assert.equal(merged.hosts.length, 1);
      assert.equal((await a('workspace')).snippets[0].group, 'Checks');

      const before = (await a('workspaceSync')).revision;
      await a('deleteHost', { id: host.id });
      const history = await admin('workspace.historyItem', { revision: before });
      assert.equal(history.hosts[0].name, host.name);
      const deleted = await admin('hostTrash.list', { offset: 0, limit: 51 });
      assert.equal(deleted[0].id, host.id);
      await admin('hostTrash.restore', { id: host.id, expectedRevision: (await a('workspaceSync')).revision });
      assert.equal((await admin('hostTrash.list')).length, 0);
      const recovered = (await b('workspace')).hosts[0];
      assert.equal(recovered.name, host.name);
      assert.notEqual(recovered.id, host.id);
      assert.equal(issuer.browserErrors.length, 0);
    } finally {
      for (const backend of clients) {
        await backend.request({ id: crypto.randomUUID(), op: 'authLogout', payload: {} }).catch(() => {});
        const exited = backend.child.exitCode === null ? once(backend.child, 'exit') : null;
        await backend.close().catch(() => backend.child.kill());
        await exited;
      }
      if (api && api.exitCode === null) {
        const exited = once(api, 'exit');
        api.kill();
        await exited;
      }
      await issuer.close();
    }
  });
