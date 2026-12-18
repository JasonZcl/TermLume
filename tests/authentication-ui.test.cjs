'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/authentication.js'), 'utf8');

function loginPage() {
  const gate = {};
  const calls = [];
  let handleClick;
  const context = vm.createContext({
    document: { addEventListener(type, handler) { if (type === 'click') handleClick = handler; } },
    $: selector => selector === '#authentication-gate' ? gate : null,
    ui: String.raw, icon: () => '', escapeHtml: value => value, t: value => value,
    async request(...args) {
      calls.push(JSON.parse(JSON.stringify(args)));
      throw new Error('Login cancelled');
    }
  });
  vm.runInContext(source, context);
  return {
    gate, calls,
    show(state) { context.state = state; vm.runInContext('authenticationState = state; renderAuthentication()', context); },
    click(action) { return handleClick({ target: { closest: () => ({ dataset: { action } }) } }); }
  };
}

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
