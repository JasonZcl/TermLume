'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { validateRequest, releaseUrl } = require('../security.cjs');
const source = fs.readFileSync(path.join(__dirname, '../../TermLume.Windows/Web/updates.js'), 'utf8');

test('only the backend can request a browser visit to a fixed TermLume release page', () => {
  for (const op of ['updates', 'connectionSettings']) {
    assert.equal(validateRequest({ id: '1', op, payload: {} }).op, op);
  }
  assert.throws(() => validateRequest({ id: '1', op: 'openRelease', payload: { tag: 'v1.0.0' } }));
  assert.equal(releaseUrl('v0.10.0'), 'https://github.com/JasonZcl/TermLume/releases/tag/v0.10.0');
  assert.equal(releaseUrl('1.0.0'), 'https://github.com/JasonZcl/TermLume/releases/tag/1.0.0');
  for (const tag of ['v1.0.0-rc.1', '0.17.0-beta.123456789'])
    assert.equal(releaseUrl(tag), 'https://github.com/JasonZcl/TermLume/releases/tag/' + tag);
  for (const tag of ['v1.0.0-rc.0', 'v1.0.0-beta.01', '0.17.0-beta.1234567890', 'v1.0.0-rc.1?x', '1.2.3-alpha.2',
    'v1.0.0\n', '01.0.0', '//evil.invalid', '1.2.3?x', '1.2.3/..', '1.2.3%2f', null, ['v1.0.0']])
    assert.throws(() => releaseUrl(tag));
});

const available = { version: '0.11.0', asset: 'TermLume-0.11.0-win-x64-Setup.exe', notes: '<img src=x onerror="bad()">' };
const response = { status: 'available', available, checked: true, automatic: true, retryAfterSeconds: 3600 };

function updatesPage(replies) {
  const elements = new Map(), listeners = {}, requests = [], errors = [];
  let timer;
  const context = vm.createContext({
    document: {
      addEventListener(name, callback) { listeners[name] = callback; },
      createElement() { return { setAttribute() {}, remove() { elements.delete('#' + this.id); } }; },
      body: { append(element) { elements.set('#' + element.id, element); } }
    },
    activeSession: null, ready: true, settingsSection: 'account', ui: String.raw,
    $: selector => elements.get(selector),
    escapeHtml: text => String(text).replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    t: (text, version) => text.replace('{0}', version),
    setTimeout(callback, ms) { timer = { callback, ms }; return timer; },
    clearTimeout() { timer = null; },
    toast(text) { errors.push(text); },
    showView(view) { assert.equal(view, 'settings'); },
    async request(operation, payload) {
      requests.push([operation, JSON.parse(JSON.stringify(payload))]);
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next;
    }
  });
  vm.runInContext(source, context);
  context.initializeUpdates();
  return {
    context, requests, errors,
    get timer() { return timer; },
    get notice() { return elements.get('#desktop-update-notice'); },
    click(action) { listeners.click({ target: { closest: () => ({ dataset: { update: action } }) } }); }
  };
}

test('background check never blocks login or installs anything, release notes render as text', async () => {
  const page = updatesPage([response, response]);
  assert.deepEqual(page.requests, []);
  await page.timer.callback();
  assert.equal(page.timer.ms, 3600000);
  assert.match(page.notice.innerHTML, /0\.11\.0/);
  page.click('details');
  assert.equal(page.context.settingsSection, 'about');
  assert.equal(page.notice, undefined);
  const card = page.context.desktopUpdateSettings();
  assert.match(card, /&lt;img/);
  assert.doesNotMatch(card, /<img|https:\/\//);
  page.click('open');
  assert.deepEqual(page.requests, [
    ['updates', { action: 'automatic' }],
    ['updates', { action: 'open', version: '0.11.0' }]
  ]);
});

test('remind later dismisses the notice, skip persists only the selected version, turning off removes the timer', async () => {
  const skipped = { ...response, skippedVersion: available.version };
  const page = updatesPage([response, skipped, skipped, { ...skipped, automatic: false }]);
  await page.timer.callback();
  page.click('later');
  assert.equal(page.notice, undefined);
  assert.equal(page.requests.length, 1);
  page.click('skip');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(page.requests[1], ['updates', { action: 'skip', version: '0.11.0' }]);
  await page.timer.callback();
  assert.equal(page.notice, undefined);
  assert.match(page.context.desktopUpdateSettings(), /已跳过/);
  await page.context.runUpdateAction('configure', { enabled: false });
  assert.equal(page.timer, null);
});

test('offline startup is silent and a late response cannot notify a signed-out user', async () => {
  const offline = updatesPage([new Error('offline')]);
  await offline.timer.callback();
  assert.deepEqual(offline.errors, []);
  assert.equal(offline.notice, undefined);
  const pending = Promise.withResolvers();
  const page = updatesPage([pending.promise]);
  const loading = page.timer.callback();
  page.context.resetUpdates();
  pending.resolve(response);
  await loading;
  assert.equal(page.notice, undefined);
  assert.equal(page.timer, null);
});
