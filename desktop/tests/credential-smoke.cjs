'use strict';

// Run after building the desktop backend: electron tests/credential-smoke.cjs.
// The isolated application uses the real prompt IPC and sandbox, with no network or stored credentials.
const { app, dialog, ipcMain } = require('electron');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { credentialUrl } = require('../security.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-credential-test-'));
app.setPath('appData', root);
app.setPath('userData', path.join(root, 'browser'));
let hostRequest, notify;
require('../backend.cjs').Backend = class {
  constructor(_exe, _path, send, host) { hostRequest = host; notify = send; }
  child = { kill() {} };
  async request({ id, op }) {
    if (op === 'status') return { type: 'reply', id, ok: true, result: { ssh: 1, sftp: 0, transfers: 0 } };
    if (op === 'workspace') return { type: 'reply', id, ok: false, error: '请先登录 Aegis-IAM。' };
    assert.equal(op, 'authStatus');
    return { type: 'reply', id, ok: true, result: { language: 'zh-CN', authentication: { isAuthenticated: false, issuer: 'https://example.test' } } };
  }
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(contents, expression) {
  for (let i = 0; i < 100; i++) {
    if (await contents.executeJavaScript(expression)) return;
    await wait(30);
  }
  throw new Error('Timed out waiting for ' + expression);
}

async function prompt(details, name) {
  const created = once(app, 'browser-window-created');
  const reply = hostRequest('credential', {
    title: 'Shell', endpoint: 'demo@example.test:22', key: false, retry: false,
    secret: 'never-forward-this-field', ...details
  });
  const [, window] = await created;
  const contents = window.webContents;
  const evaluate = code => contents.executeJavaScript(code);
  await once(contents, 'did-finish-load');
  await waitFor(contents, "document.getElementById('cancel').textContent.length > 0");
  assert.equal(contents.getURL(), credentialUrl);
  assert.equal(await evaluate('typeof require + typeof window.termlume'), 'undefinedundefined');
  assert.ok(contents.getLastWebPreferences().sandbox);
  assert.equal(await evaluate("window.credential.initialize().then(data => Object.hasOwn(data, 'secret'))"), false);
  assert.equal(await evaluate("document.getElementById('description').textContent"), 'demo@example.test:22');
  await contents.capturePage();
  await wait(80);
  fs.writeFileSync(path.join(root, name + '.png'), (await contents.capturePage()).toPNG());
  async function finish(code = "document.getElementById('form').requestSubmit()") {
    try { await evaluate(code); }
    catch (error) { if (!window.isDestroyed() || !/Render frame was disposed/.test(error.message)) throw error; }
    return reply;
  }
  return { evaluate, finish, reply, window };
}

async function exerciseInvalidation(main) {
  const authentication = { issuer: 'https://example.test', isAuthenticated: true };
  const lost = { type: 'authenticationChanged', authentication: { ...authentication, isAuthenticated: false } };
  const view = await prompt({ authMode: 'challenge', prompt: 'Code:' }, 'credential-expiry');
  await view.evaluate("document.getElementById('secret').value = 'synthetic-unsent'");
  for (const validationPending of [true, false]) {
    notify({ type: 'authenticationChanged', authentication: { ...authentication, validationPending } });
    await wait(40);
    assert.equal(view.window.isDestroyed(), false, 'validation of the same account must not cancel a prompt');
  }

  // One prompt already queued, one more parsed by backend.cjs in the same chunk as sign-out.
  const ask = () => hostRequest('credential', { title: 'Shell', endpoint: 'demo@example.test:22', authMode: 'manual' });
  const queued = ask();
  const inFlight = Promise.resolve().then(ask);
  notify(lost);
  assert.deepEqual(await Promise.all([view.reply, queued, inFlight]), [null, null, null]);
  assert.equal(view.window.isDestroyed(), true);

  const next = await prompt({ authMode: 'manual', hasSaved: true }, 'workspace-expiry');
  notify({ type: 'workspaceAccessLost' });
  assert.equal(await next.reply, null);
  assert.equal(next.window.isDestroyed(), true);

  const created = once(app, 'browser-window-created');
  const closing = main.executeJavaScript("request('window', {action:'close'})");
  const [, exit] = await created;
  await once(exit.webContents, 'did-finish-load');
  await waitFor(exit.webContents, "!document.getElementById('stats').hidden");
  notify(lost);
  await wait(40);
  assert.equal(exit.isDestroyed(), false, 'sign-out must leave the quit confirmation open');
  const closed = once(exit, 'closed');
  exit.close();
  await Promise.all([closed, closing]);
}

async function exercise(main) {
  await waitFor(main, '!!authenticationState.issuer');
  assert.equal(await main.executeJavaScript('typeof window.credential'), 'undefined');
  const manual = { authMode: 'manual', canRemember: true };
  let view = await prompt(manual, 'manual');
  assert.equal(await view.evaluate('getComputedStyle(document.documentElement).colorScheme'), 'dark');
  assert.equal(await view.evaluate("document.getElementById('remember').checked"), false);
  assert.match(await view.evaluate('document.body.innerText'), /在本机记住凭据/);
  await view.evaluate("document.getElementById('remember').click(); document.getElementById('secret').value = 'synthetic'");
  assert.deepEqual(await view.finish(), { secret: 'synthetic', remember: true, useSaved: false });

  const changed = once(ipcMain, 'termlume:language');
  await main.executeJavaScript("localStorage.setItem('termlume.interfaceTheme', 'light'); document.documentElement.lang = 'en'");
  await changed;
  view = await prompt({ ...manual, hasSaved: true }, 'saved');
  assert.equal(await view.evaluate('getComputedStyle(document.documentElement).colorScheme'), 'light');
  assert.match(await view.evaluate('document.body.innerText'), /Use the credential saved/);
  assert.equal(await view.evaluate("document.getElementById('secret').disabled"), true);
  assert.deepEqual(await view.finish(), { secret: '', remember: false, useSaved: true });

  view = await prompt({ ...manual, hasSaved: true, key: true }, 'passphrase');
  await view.evaluate("document.getElementById('saved').click(); document.getElementById('secret').value = 'synthetic-key'");
  assert.equal(await view.evaluate("document.getElementById('secret').type"), 'password');
  assert.deepEqual(await view.finish(), { secret: 'synthetic-key', remember: false, useSaved: false });

  for (const authMode of ['agent', 'interactive']) {
    view = await prompt({ authMode, fingerprint: 'SHA256:ABCD', canRemember: true, hasSaved: true }, authMode);
    assert.equal(await view.evaluate("document.getElementById('secret').disabled"), true);
    assert.equal(await view.evaluate("[...document.querySelectorAll('input')].every(item => !item.getClientRects().length)"), true);
    if (authMode === 'agent') assert.match(await view.evaluate('document.body.innerText'), /SHA256:ABCD/);
    assert.deepEqual(await view.finish(), { secret: '', remember: false, useSaved: false });
  }

  view = await prompt({ authMode: 'challenge', prompt: 'Code:\u202e <b>test</b>', canRemember: true }, 'challenge');
  assert.equal(await view.evaluate("document.getElementById('detail-value').textContent"), 'Code:  <b>test</b>');
  assert.equal(await view.evaluate("document.getElementById('detail-value').children.length"), 0);
  assert.equal(await view.evaluate("document.getElementById('secret').type"), 'password');
  assert.equal(await view.evaluate("document.getElementById('reveal').hidden && document.getElementById('remember-row').hidden"), true);
  assert.equal(await view.evaluate("window.credential.submit({secret:'synthetic',remember:true,useSaved:false}).then(() => false, () => true)"), true);
  await view.evaluate("document.getElementById('secret').value = 'synthetic-otp'");
  assert.deepEqual(await view.finish(), { secret: 'synthetic-otp', remember: false, useSaved: false });

  view = await prompt({ ...manual, retry: true }, 'retry');
  assert.equal(await view.finish("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))"), null);
  assert.equal(await main.executeJavaScript("document.body.innerText.includes('synthetic-otp')"), false);
  await exerciseInvalidation(main);
}

function fail(error) { console.error(error); app.exit(1); }
setTimeout(() => fail('Credential smoke test timed out'), 30000);
dialog.showErrorBox = (_, message) => fail(message);
app.on('browser-window-created', (_, window) => {
  window.show = () => {};
  window.webContents.setBackgroundThrottling(false);
  if (window.getParentWindow()) return;
  window.webContents.once('did-finish-load', () => {
    exercise(window.webContents).then(() => {
      console.log('PASS: isolated native SSH credential dialogs (' + root + ')');
      app.exit(0);
    }, fail);
  });
});
require('../main.cjs');
