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
      // Local protection follows the desktop profile, including during synchronization.
      const protection = (client, action) => client('localSecurity', { action, confirmed: true });
      assert.equal((await protection(a, 'enable')).encrypted, true);
      assert.equal((await protection(b, 'status')).encrypted, false);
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

      const { dataDirectory: protectedPath, revision: before } = await a('workspaceSync');
      const files = ['workspace.json', 'pending-changes.json', 'connection-settings.json'];
      for (const file of files) {
        const data = fs.readFileSync(path.join(protectedPath, file));
        assert.equal(data.subarray(0, 5).toString(), 'TL16!');
        assert.ok(!data.includes('fixture.test'));
      }
      assert.equal((await protection(a, 'rotate')).encrypted, true);
      assert.equal((await a('workspace')).hosts[0].id, host.id);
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

      // Only older devices see the new login. Acknowledgment belongs to the observer and event.
      const denied = async (client, action, args = {}) => {
        const reply = await client.request({ id: crypto.randomUUID(), op: 'workspaceAdmin', payload: { action, arguments: args } });
        assert.equal(reply.ok, false, action + ' must fail');
      };
      const alerts = await admin('device.alerts');
      assert.equal(alerts.length, 1);
      const { id, eventId } = alerts[0];
      assert.equal(alerts[0].reauthorized, false);
      assert.deepEqual(await b('workspaceAdmin', { action: 'device.alerts' }), []);
      await denied(clients[0], 'device.review', { id, eventId: '0'.repeat(32) });
      await admin('device.review', { id, eventId });
      assert.deepEqual(await admin('device.alerts'), []);

      // Deletion is bound to a single desktop and only erases app-owned data.
      const { code } = await admin('account.prepareDelete');
      assert.match(code, /^DELETE [A-F0-9]{6}$/);
      await denied(clients[1], 'account.delete', { confirmation: code });
      await denied(clients[0], 'account.delete', { confirmation: 'wrong' });
      await denied(clients[0], 'account.delete', { confirmation: code, id });
      const local = (await a('workspaceSync')).dataDirectory;
      assert.ok(fs.existsSync(path.join(local, 'workspace.json')));
      fs.writeFileSync(path.join(local, 'untouched.txt'), 'user file', { flag: 'wx' });
      const receipt = await admin('account.delete', { confirmation: code });
      assert.equal(receipt.deleted, true);
      assert.equal(receipt.localCleared, true);
      assert.equal(fs.existsSync(path.join(local, 'workspace.json')), false);
      assert.equal(fs.readFileSync(path.join(local, 'untouched.txt'), 'utf8'), 'user file');
      // The other active grant cannot reopen the erased account. Fresh authorization starts empty.
      const previousDirectory = (await b('workspaceSync')).dataDirectory;
      await denied(clients[1], 'device.list');
      await b('authLogin');
      assert.equal((await b('workspace')).hosts.length, 0);
      const fresh = await b('workspaceSync');
      assert.notEqual(fresh.context.id, context.id);
      assert.equal(fresh.personalWorkspaceChanged, true);
      assert.notEqual(fresh.dataDirectory, previousDirectory);
      assert.ok(fs.existsSync(path.join(previousDirectory, 'workspace.json')));
      assert.equal(issuer.browserErrors.length, 0);
    } finally {
      for (const backend of clients) {
        // Also retire test keys if an assertion interrupted the normal deletion path.
        if (backend === clients[0] && backend.child.exitCode === null)
          await backend.request({ id: crypto.randomUUID(), op: 'localSecurity',
            payload: { action: 'disable', confirmed: true } }).catch(() => {});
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
