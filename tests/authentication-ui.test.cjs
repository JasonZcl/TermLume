'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/authentication.js'), 'utf8');

function loginPage(statusResults = []) {
  const gate = {};
  const footer = {
    textContent: '1 个活跃 SSH 连接',
    parentElement: { classList: { toggle(name, enabled) { if (name === 'validation-pending') footer.pending = enabled; } } },
    before(element) { assert.equal(footer.notice, undefined); footer.notice = element; }
  };
  const calls = [];
  let handleClick;
  const context = vm.createContext({
    document: {
      addEventListener(type, handler) { if (type === 'click') handleClick = handler; },
      createElement() { return { setAttribute(name, value) { this[name] = value; }, remove() { delete footer.notice; } }; }
    },
    $: selector => ({ '#authentication-gate': gate, '#footer-status': footer, '#validation-notice': footer.notice })[selector],
    ui: String.raw, icon: () => '', escapeHtml: value => value.replaceAll('<', '&lt;'), t: value => value,
    ready: false, loads: 0, localeReady: Promise.resolve(), localeLoadError: null, setUiLanguage() {},
    async confirmAction() { return true; },
    async request(...args) {
      calls.push(JSON.parse(JSON.stringify(args)));
      if (args[0] === 'authStatus') {
        const result = statusResults.shift();
        if (result instanceof Error) throw result;
        return { authentication: result };
      }
      if (args[0] === 'authLogout') return { authentication: { isAuthenticated: false }, revocationSucceeded: true };
      throw new Error('Login cancelled');
    }
  });
  vm.runInContext(source, context);
  vm.runInContext('lockWorkspace = () => { ready = false; }; unlockWorkspace = async () => { loads++; ready = true; }', context);
  return {
    gate, calls, footer,
    initialize() { return vm.runInContext('initializeAuthentication()', context); },
    ready() { return context.ready; },
    loads() { return context.loads; },
    receive(state) { context.receiveAuthentication(state); },
    checkConnection() { context.requireConnectionValidation(); },
    show(state) { context.state = state; vm.runInContext('authenticationState = state; renderAuthentication()', context); },
    click(action) { return handleClick({ target: { closest: () => ({ dataset: { action } }) } }); }
  };
}

test('sign-in shows a collapsed, translated privacy notice without requiring extra consent or requests', async () => {
  const page = loginPage([{ issuer: 'https://iam.test', isAuthenticated: false }]);
  await page.initialize();
  const disclosure = page.gate.innerHTML.match(/<details class="authentication-privacy">([\s\S]*?)<\/details>/)?.[1];
  assert.ok(disclosure);
  assert.match(disclosure, /共享工作区的成员/);
  assert.match(disclosure, /SSH 密码和私钥口令默认不保存.*本机系统凭据库/);
  assert.match(disclosure, /活动日志默认同步.*7 天.*设置 → 账号/);
  const english = require('../TermLume.Windows/Web/locales/en.json');
  for (const [, text] of disclosure.matchAll(/<(?:summary|p)>([^<]+)</g)) assert.ok(english[text], text);
  assert.match(page.gate.innerHTML, /data-action="accountLogin"\s*>/);
  assert.deepEqual(page.calls, [['authStatus']]);
});

test('pending verification keeps the current workspace and restores live connection status without reloading', async () => {
  const signedIn = { issuer: 'https://iam.test', isAuthenticated: true, user: { subject: 'alpha' } };
  const page = loginPage([signedIn]);
  await page.initialize();
  assert.equal(page.footer.notice, undefined);
  page.receive({ ...signedIn, validationPending: true });
  assert.equal(page.ready(), true);
  assert.equal(page.footer.pending, true);
  const notice = page.footer.notice;
  assert.equal(notice.role, 'status');
  assert.match(notice.textContent, /重试登录验证.*保留现有连接.*暂停新连接/);
  assert.throws(() => page.checkConnection(), /正在重新验证登录/);
  page.footer.textContent = 'SFTP 已连接';
  page.receive({ ...signedIn, validationPending: true });
  assert.equal(page.footer.notice, notice);
  page.receive({ ...signedIn, validationPending: false });
  assert.equal(page.footer.pending, false);
  assert.equal(page.footer.notice, undefined);
  assert.equal(page.footer.textContent, 'SFTP 已连接');
  assert.doesNotThrow(() => page.checkConnection());
  assert.equal(page.ready(), true);
  assert.equal(page.loads(), 1);
  assert.deepEqual(page.calls, [['authStatus']]);
});

test('sign-out and expiry clear the pending verification notice and lock the workspace', async () => {
  const signedIn = { issuer: 'https://iam.test', isAuthenticated: true, user: { subject: 'alpha' } };
  for (const signOut of [true, false]) {
    const page = loginPage([signedIn]);
    await page.initialize();
    page.receive({ ...signedIn, validationPending: true });
    assert.equal(page.footer.pending, true);
    if (signOut) await page.click('accountLogout');
    else page.receive({ isAuthenticated: false, signInMessage: 'Expired' });
    assert.equal(page.ready(), false);
    assert.equal(page.footer.pending, false);
    assert.equal(page.footer.notice, undefined);
    assert.match(page.gate.innerHTML, signOut ? /使用浏览器登录/ : /Expired/);
    assert.deepEqual(page.calls, signOut ? [['authStatus'], ['authLogout']] : [['authStatus']]);
  }
});

test('a pending account cannot open a locked workspace before verification succeeds', async () => {
  const account = { issuer: 'https://iam.test', isAuthenticated: true, user: { subject: 'alpha' } };
  const page = loginPage([{ ...account, validationPending: true }]);
  await page.initialize();
  assert.equal(page.ready(), false);
  assert.equal(page.loads(), 0);
  assert.equal(page.footer.notice, undefined);
  page.receive({ ...account, validationPending: false });
  assert.equal(page.ready(), true);
  assert.equal(page.loads(), 1);
});

test('startup and retries restore a saved session without opening the browser or allowing a second request', async () => {
  const issuer = 'https://iam.test';
  const page = loginPage([
    { issuer, isAuthenticated: false, canRetrySession: true, signInMessage: 'Try again <later>' },
    { issuer, isAuthenticated: true, user: { subject: 'restored' } }
  ]);
  const startup = page.initialize();
  assert.match(page.gate.innerHTML, /正在恢复登录…/);
  assert.doesNotMatch(page.gate.innerHTML, /使用浏览器登录|accountCancel|accountLoginOther/);
  await startup;
  assert.match(page.gate.innerHTML, /重试恢复登录/);
  assert.match(page.gate.innerHTML, /Try again &lt;later>/);
  assert.match(page.gate.innerHTML, /accountLoginOther/);
  assert.equal(page.ready(), false);
  const retry = page.click('accountLogin');
  assert.match(page.gate.innerHTML, /正在恢复登录…/);
  assert.match(page.gate.innerHTML, /data-action="accountLogin" disabled/);
  assert.doesNotMatch(page.gate.innerHTML, /accountCancel|accountLoginOther/);
  await Promise.all([retry, page.click('accountLogin'), page.click('accountLoginOther')]);
  assert.deepEqual(page.calls, [['authStatus'], ['authStatus']]);
  assert.equal(page.ready(), true);
});

test('a startup timeout permits a status retry and an expired grant returns to normal login', async () => {
  const page = loginPage([new Error('Timeout'), { issuer: 'https://iam.test', isAuthenticated: false, signInMessage: 'Expired' }]);
  await page.initialize();
  assert.match(page.gate.innerHTML, /Timeout/);
  assert.doesNotMatch(page.gate.innerHTML, /disabled/);
  await page.click('accountLogin');
  assert.match(page.gate.innerHTML, /Expired/);
  assert.match(page.gate.innerHTML, /使用浏览器登录/);
  assert.doesNotMatch(page.gate.innerHTML, /重试恢复登录|Timeout/);
  await page.click('accountLogin');
  assert.deepEqual(page.calls, [['authStatus'], ['authStatus'], ['authLogin']]);
});

test('a suspended session still allows an explicit account switch', async () => {
  const page = loginPage([{ issuer: 'https://iam.test', isAuthenticated: false, canRetrySession: true }]);
  await page.initialize();
  await page.click('accountLoginOther');
  assert.deepEqual(page.calls, [['authStatus'], ['authLogin', { useOtherAccount: true }]]);
  assert.match(page.gate.innerHTML, /Login cancelled/);
});

test('only the alternate account button requests reauthentication, and cancellation resets the choice', async () => {
  const page = loginPage();
  page.show({ issuer: 'https://iam.test', isAuthenticated: false });
  assert.match(page.gate.innerHTML, /data-action="accountLoginOther">使用其他账号登录/);
  const switching = page.click('accountLoginOther');
  assert.match(page.gate.innerHTML, /data-action="accountLogin" disabled/);
  assert.match(page.gate.innerHTML, /data-action="accountCancel"/);
  assert.doesNotMatch(page.gate.innerHTML, /accountLoginOther/);
  const duplicate = page.click('accountLogin');
  await Promise.all([switching, duplicate]);
  assert.deepEqual(page.calls, [['authLogin', { useOtherAccount: true }]]);
  assert.match(page.gate.innerHTML, /data-action="accountLoginOther"/);
  await page.click('accountLogin');
  assert.deepEqual(page.calls[1], ['authLogin']);
});

test('switching accounts is unavailable during startup, browser sign-in or a workspace retry', async () => {
  const page = loginPage();
  for (const state of [{}, { issuer: 'https://iam.test', isLoggingIn: true }, { issuer: 'https://iam.test', isAuthenticated: true }]) {
    page.show(state);
    assert.doesNotMatch(page.gate.innerHTML, /accountLoginOther/);
    await page.click('accountLoginOther');
  }
  assert.deepEqual(page.calls, []);
  assert.match(page.gate.innerHTML, /重新打开工作区/);
  await page.click('accountLogin');
  assert.deepEqual(page.calls, [['authLogin']]);
});

function fixture() {
  const context = vm.createContext({ document: { addEventListener() {} }, t: value => value, ready: false });
  vm.runInContext(source, context);
  vm.runInContext(`
    let locks = 0;
    const loads = [];
    renderAuthentication = () => {};
    lockWorkspace = () => { locks++; authenticationGeneration++; ready = false; };
    unlockWorkspace = () => new Promise((resolve, reject) => loads.push({ resolve, reject, wasReady: ready }));
  `, context);
  return expression => vm.runInContext(expression, context);
}
const account = subject => JSON.stringify({ isAuthenticated: true, issuer: 'https://iam.test', clientId: 'termlume-desktop', user: { subject } });
const settle = () => new Promise(resolve => setImmediate(resolve));

test('a running session locks and keeps the specific authentication error from the backend', () => {
  const run = fixture();
  run(`authenticationState = ${account('alpha')}; ready = true;
    receiveAuthentication({ isAuthenticated: false, user: null, canRetrySession: true, signInMessage: 'Temporarily unavailable' });`);
  assert.equal(run('ready'), false);
  assert.equal(run('authenticationError'), 'Temporarily unavailable');
});

test('an earlier account load failure cannot lock a newly opened account', async () => {
  const run = fixture();
  run(`receiveAuthentication(${account('alpha')}); receiveAuthentication({ isAuthenticated: false, user: null }); receiveAuthentication(${account('beta')}); ready = true; loads[0].reject(new Error('Old account denied'));`);
  await settle();
  assert.equal(run('ready'), true);
  assert.equal(run('locks'), 1);
  assert.equal(run('authenticationError'), '');
  assert.equal(run('authenticationState.user.subject'), 'beta');
});

test('a current account load failure still locks the workspace', async () => {
  const run = fixture();
  run(`receiveAuthentication(${account('alpha')}); loads[0].reject(new Error('Current account denied'));`);
  await settle();
  assert.equal(run('locks'), 1);
  assert.equal(run('ready'), false);
  assert.equal(run('authenticationError'), 'Current account denied');
});

test('replacing the authenticated subject clears the previous workspace before loading', () => {
  const run = fixture();
  run(`authenticationState = ${account('alpha')}; ready = true; receiveAuthentication(${account('beta')});`);
  assert.equal(run('locks'), 1);
  assert.equal(run('loads[0].wasReady'), false);
});
