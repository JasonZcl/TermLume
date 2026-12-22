'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { validateRequest } = require('../security.cjs');

const source = fs.readFileSync(path.join(__dirname, '../../TermLume.Windows/Web/diagnostics.js'), 'utf8');

function panel(replies) {
  const requests = [], notices = [];
  let listener;
  const text = { focus() {} };
  const preview = { hidden: true, dataset: {}, querySelector: () => text };
  const card = { isConnected: true, querySelector: () => preview, querySelectorAll: () => buttons };
  const buttons = ['preview', 'export', 'feedback'].map(action => ({ dataset: { diagnostics: action }, closest: () => card }));
  const context = vm.createContext({
    ready: true, authenticationGeneration: 1, workspaceSyncState: { context: { id: 'demo' } },
    document: { addEventListener(type, callback) { assert.equal(type, 'click'); listener = callback; } },
    async request(op, payload) {
      requests.push(JSON.parse(JSON.stringify({ op, payload })));
      const value = replies.shift();
      if (value instanceof Error) throw value;
      return value;
    },
    toast: (...args) => notices.push(args)
  });
  vm.runInContext(source, context);
  return { context, requests, notices, preview, text, click: index => listener({ target: { closest: () => buttons[index] } }) };
}

test('the renderer cannot open arbitrary feedback URLs or request a native save dialog directly', () => {
  assert.equal(validateRequest({ id: 'a', op: 'diagnostics', payload: { action: 'feedback' } }).op, 'diagnostics');
  for (const op of ['exportDiagnostics', 'openFeedback']) {
    assert.throws(() => validateRequest({ id: 'a', op, payload: { url: 'https://example.invalid/' } }));
  }
});

test('review uses plain text, saving uses only a preview ID, and feedback has no attachment', async () => {
  const json = '{"text":"<img>"}';
  const page = panel([{ previewId: 'reviewed', json }, false, true, true]);
  await page.click(1);
  assert.equal(page.requests.length, 0);
  await page.click(0);
  assert.equal(page.preview.hidden, false);
  assert.equal(page.text.textContent, json);
  assert.equal(page.text.innerHTML, undefined);
  await page.click(1);
  assert.equal(page.notices.length, 0, 'no success message if save was cancelled');
  await page.click(1);
  await page.click(2);
  assert.deepEqual(page.notices, [['诊断报告已保存到本机。']]);
  assert.deepEqual(page.requests, [
    { op: 'diagnostics', payload: { action: 'preview' } },
    { op: 'diagnostics', payload: { action: 'export', previewId: 'reviewed' } },
    { op: 'diagnostics', payload: { action: 'export', previewId: 'reviewed' } },
    { op: 'diagnostics', payload: { action: 'feedback' } }
  ]);
});

test('switching accounts invalidates a busy diagnostic preview', async () => {
  const deferred = Promise.withResolvers();
  const page = panel([deferred.promise]);
  const review = page.click(0);
  await page.click(2);
  page.context.authenticationGeneration++;
  deferred.resolve({ previewId: 'stale', json: '{}' });
  await review;
  assert.equal(page.requests.length, 1);
  assert.equal(page.preview.hidden, true);
  assert.equal(page.text.textContent, undefined);
});
