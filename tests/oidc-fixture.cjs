'use strict';

// 隔离测试专用的 Aegis-IAM 协议夹具，不读取真实账号、数据库或签名密钥。
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

async function callbackUri() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return `http://127.0.0.1:${port}/callback/`;
}

async function createOidcFixture() {
  const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKey = { ...key.publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' };
  const codes = new Map(); const refreshTokens = new Set(); const accessTokens = new Set();
  const requests = [];
  const browserErrors = [];
  const personalId = crypto.randomUUID().replaceAll("-", "");
  let workspaceRevision = 0;
  let workspace = { groups: [], hosts: [], snippets: [], knownHosts: {}, knownHostDetails: {}, preferences: {} };
  let behavior = {};
  let issuer;
  const profile = { sub: 'synthetic-subject', name: 'Synthetic <account>', preferred_username: 'synthetic', email: 'synthetic@example.test', email_verified: false };
  const otherProfile = { sub: 'other-subject', name: 'Other account', preferred_username: 'other', email: 'other@example.test', email_verified: false };
  const currentProfile = () => behavior.otherAccount ? otherProfile : profile;
  function identityToken(nonce, access) {
    const now = Math.floor(Date.now() / 1000);
    const payload = { ...currentProfile(), iss: issuer, aud: 'termlume-desktop', azp: 'termlume-desktop', iat: now, exp: now + 600,
      auth_time: now, amr: ['pwd'], at_hash: crypto.createHash('sha256').update(access).digest().subarray(0, 16).toString('base64url'), ...(nonce ? { nonce } : {}) };
    if (behavior.bad === 'issuer') payload.iss = 'https://invalid.example.test';
    if (behavior.bad === 'audience') payload.aud = 'another-client';
    if (behavior.bad === 'nonce') payload.nonce = 'invalid-nonce';
    if (behavior.bad === 'subject') payload.sub = 'another-subject';
    if (behavior.bad === 'expired') { payload.exp = now - 600; payload.iat = now - 1200; }
    if (behavior.bad === 'hash') payload.at_hash = 'invalid-hash';
    const parts = [Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture-key', typ: 'JWT' })).toString('base64url'), Buffer.from(JSON.stringify(payload)).toString('base64url')].join('.');
    return parts + '.' + crypto.sign('sha256', Buffer.from(parts), behavior.bad === 'signature' ? other.privateKey : key.privateKey).toString('base64url');
  }
  // Optional loopback API test. The issuer, test identity and signing key exist only in this fixture.
  function workspaceToken() {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: issuer, sub: currentProfile().sub, aud: ['termlume-desktop'], client_id: 'termlume-desktop',
      token_use: 'oauth_access', sid: crypto.randomUUID(), gid: crypto.randomUUID(), scope: 'openid profile email offline_access', iat: now, exp: now + 600 };
    const data = [{ alg: 'RS256', kid: 'fixture-key', typ: 'at+jwt' }, payload]
      .map(item => Buffer.from(JSON.stringify(item)).toString('base64url')).join('.');
    return data + '.' + crypto.sign('sha256', Buffer.from(data), key.privateKey).toString('base64url');
  }
  function tokens(nonce, refresh = false) {
    const access = behavior.workspaceJwt ? workspaceToken() : crypto.randomBytes(32).toString('hex');
    const rotated = crypto.randomBytes(32).toString('hex');
    accessTokens.add(access); refreshTokens.add(rotated);
    return { access_token: access, refresh_token: rotated, token_type: 'Bearer', scope: 'openid profile email offline_access',
      expires_in: !refresh && behavior.shortExpiry ? 30 : 600,
      ...(behavior.bad === 'missing_id_token' ? {} : { id_token: identityToken(nonce, access) }) };
  }
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part;
    const url = new URL(req.url, issuer);
    const parameters = new URLSearchParams(body);
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
    requests.push({ path: url.pathname, method: req.method, body: Object.fromEntries(parameters), authorization: req.headers.authorization });
    // 仅用于桌面桥接测试的内存业务服务；真实数据库与签名校验由 workspace-api.integration.cjs 覆盖。
    if (url.pathname.startsWith('/v1/workspace')) {
      if (req.method === 'GET' && behavior.workspaceUnavailableOnce) {
        behavior.workspaceUnavailableOnce = false;
        send(503, { error: 'temporarily_unavailable' }); return;
      }
      if (behavior.revoke || !accessTokens.has((req.headers.authorization || '').replace(/^Bearer /, ''))) { send(401, {}); return; }
      const context = { id: personalId, name: '个人工作区', kind: 'personal', role: 'owner', revision: workspaceRevision, canWrite: true, canManage: true };
      if (url.pathname === '/v1/workspace/actions') {
        const { action } = JSON.parse(body);
        if (typeof behavior.personalSettings === 'function' && ['capabilities', 'personal.read', 'personal.save'].includes(action)) {
          await behavior.personalSettings(action, JSON.parse(body).payload, send);
        } else if (action === 'workspace.list') send(200, [context]);
        else if (action === 'workspace.members') send(200, [{ id: personalId, name: currentProfile().name, role: 'owner', current: true, joinedAt: new Date().toISOString() }]);
        else if (action === 'device.list') send(200, [{ id: req.headers['x-termlume-device'], name: 'Synthetic laptop', platform: 'windows', version: '0.8.0', active: true, current: true, lastSeen: new Date().toISOString() }]);
        else if (['workspace.invites', 'workspace.history', 'hostTrash.list', 'trust.list'].includes(action)) send(200, []);
        else if (['activity.list', 'audit.list'].includes(action)) send(200, { entries: [], hasMore: false, offset: 0 });
        else if (action === 'activity.upload') send(200, { accepted: JSON.parse(body).payload.entries.length });
        else if (action === 'capabilities') send(200, { version: '0.8.0' });
        else send(400, { error: 'Unsupported fixture operation' });
        return;
      }
      if (req.method === 'POST') {
        const change = JSON.parse(body);
        if (change.expectedRevision !== workspaceRevision) { send(409, {}); return; }
        const p = change.payload;
        switch (change.operation) {
          case 'saveGroup': workspace.groups.push(p.name); break;
          case 'saveHost': {
            const host = { color: 'mint', note: '', favorite: false, lastConnectedAt: null, ...p, id: p.id || change.newId || crypto.randomUUID().replaceAll('-', '') };
            const previous = workspace.hosts.findIndex(item => item.id === host.id);
            if (previous >= 0) workspace.hosts[previous] = host; else workspace.hosts.push(host);
            if (!workspace.groups.includes(host.group)) workspace.groups.push(host.group);
            break;
          }
          case 'deleteHost': workspace.hosts = workspace.hosts.filter(item => item.id !== p.id); break;
          case 'favorite': { const host = workspace.hosts.find(item => item.id === p.id); host.favorite = typeof p.favorite === 'boolean' ? p.favorite : !host.favorite; break; }
          case 'connected': workspace.hosts.find(item => item.id === p.id).lastConnectedAt = p.at || new Date().toISOString(); break;
          case 'preferences': workspace.preferences = p; break;
          case 'saveSnippet': {
            const snippet = { ...p, id: p.id || change.newId || crypto.randomUUID().replaceAll('-', '') };
            workspace.snippets = workspace.snippets.filter(item => item.id !== snippet.id).concat(snippet); break;
          }
          case 'deleteSnippet': workspace.snippets = workspace.snippets.filter(item => item.id !== p.id); break;
          default: send(400, {}); return;
        }
        workspaceRevision++;
      }
      send(200, { revision: workspaceRevision, workspace, context: { ...context, revision: workspaceRevision } }); return;
    }
    if (url.pathname === '/test/behavior') { behavior = JSON.parse(body || '{}'); send(200, {}); return; }
    if (url.pathname === '/test/stats') { send(200, { requests }); return; }
    if (url.pathname === '/.well-known/openid-configuration') {
      if (behavior.discoveryUnavailableOnce) {
        behavior.discoveryUnavailableOnce = false;
        send(503, { error: 'temporarily_unavailable' }); return;
      }
      if (behavior.discoveryFailure) { send(503, { error: 'temporarily_unavailable' }); return; }
      send(200, { issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token', userinfo_endpoint: issuer + '/oauth/userinfo',
        jwks_uri: issuer + '/.well-known/jwks.json', revocation_endpoint: issuer + '/oauth/revoke', response_types_supported: ['code'],
        subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] }); return;
    }
    if (url.pathname === '/.well-known/jwks.json') {
      // 在发现文档和公钥已经读取、客户端还没有发送刷新表单时模拟断网。
      if (behavior.stopAfterKeys) { res.setHeader('Connection', 'close'); server.close(); }
      send(200, { keys: [publicKey] }); return;
    }
    if (url.pathname === '/oauth/authorize') {
      assert.equal(url.searchParams.get('response_type'), 'code'); assert.equal(url.searchParams.get('client_id'), 'termlume-desktop');
      assert.equal(url.searchParams.get('scope'), 'openid profile email offline_access');
      assert.deepEqual(url.searchParams.getAll('prompt'), behavior.expectLoginPrompt ? ['login'] : []);
      assert.equal(url.searchParams.has('max_age'), false);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256'); assert.ok(url.searchParams.get('nonce').length >= 32);
      const redirect = new URL(url.searchParams.get('redirect_uri'));
      redirect.searchParams.set('state', url.searchParams.get('state')); redirect.searchParams.set('iss', issuer);
      if (behavior.deny) redirect.searchParams.set('error', 'access_denied');
      else {
        const code = crypto.randomBytes(32).toString('hex');
        codes.set(code, { challenge: url.searchParams.get('code_challenge'), nonce: url.searchParams.get('nonce'), redirectUri: url.searchParams.get('redirect_uri') });
        redirect.searchParams.set('code', code);
      }
      res.writeHead(302, { Location: redirect.href }); res.end(); return;
    }
    if (url.pathname === '/oauth/token') {
      assert.equal(parameters.get('client_id'), 'termlume-desktop'); assert.equal(parameters.has('client_secret'), false);
      if (behavior.tokenUnavailable) { send(503, { error: 'temporarily_unavailable' }); return; }
      if (parameters.get('grant_type') === 'authorization_code') {
        const code = codes.get(parameters.get('code'));
        if (!code) { send(400, { error: 'invalid_grant' }); return; }
        assert.equal(parameters.get('redirect_uri'), code.redirectUri);
        assert.equal(crypto.createHash('sha256').update(parameters.get('code_verifier')).digest('base64url'), code.challenge);
        codes.delete(parameters.get('code')); send(200, tokens(code.nonce)); return;
      }
      const token = parameters.get('refresh_token');
      if (!refreshTokens.delete(token) || behavior.revoke) { send(400, { error: 'invalid_grant' }); return; }
      const rotated = tokens(null, true);
      // 仅供本地进程测试在旧凭据已消费、新凭据尚未返回时发起关窗。
      if (typeof behavior.beforeRefreshResponse === 'function') await behavior.beforeRefreshResponse();
      send(200, rotated); return;
    }
    if (url.pathname === '/oauth/userinfo') {
      // 桥接测试可先挂起响应，确认终端输入无需等待 IAM。
      if (typeof behavior.beforeUserInfoResponse === 'function') await behavior.beforeUserInfoResponse();
      if (behavior.userInfoUnavailable) { send(503, { error: 'temporarily_unavailable' }); return; }
      if (behavior.revoke || !accessTokens.has((req.headers.authorization || '').replace(/^Bearer /, ''))) { send(401, { error: 'invalid_token' }); return; }
      send(200, { ...currentProfile(), ...(behavior.bad === 'userinfo' ? { sub: 'another-subject' } : {}) }); return;
    }
    if (url.pathname === '/oauth/revoke') {
      assert.equal(parameters.get('client_id'), 'termlume-desktop');
      refreshTokens.clear(); accessTokens.clear(); send(behavior.revokeFailure ? 503 : 200, {}); return;
    }
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${server.address().port}`;
  return { issuer, requests, browserErrors, setBehavior: value => { behavior = value; }, callbackUri,
    async resume() {
      await new Promise(resolve => server.listen(Number(new URL(issuer).port), '127.0.0.1', resolve));
    },
    async openBrowser(raw) {
      const result = await fetch(raw, { redirect: 'manual' }); assert.equal(result.status, 302);
      // 启动浏览器后立即返回，让后端开始读取回环请求。
      void fetch(result.headers.get('location')).then(callback => assert.equal(callback.status, 200)).catch(error => browserErrors.push(error));
    },
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}

function createPersonalSettingsFixture() {
  const cloud = { revision: 0, settings: null, calls: [], failNextSave: false };
  cloud.personalSettings = (action, payload, send) => {
    cloud.calls.push({ action, payload });
    if (action === 'capabilities') return send(200, { personalSettings: true });
    if (action === 'personal.save') {
      if (cloud.failNextSave || cloud.revision !== payload.expectedRevision) {
        cloud.failNextSave = false;
        return send(409, {});
      }
      cloud.revision++;
      cloud.settings = payload.settings;
    }
    send(200, { revision: cloud.revision, settings: cloud.settings });
  };
  return cloud;
}

module.exports = { createOidcFixture, callbackUri, createPersonalSettingsFixture };
if (require.main === module) {
  createOidcFixture().then(fixture => {
    console.log(fixture.issuer);
    process.stdin.resume(); process.stdin.on('end', async () => { await fixture.close(); });
  });
}
