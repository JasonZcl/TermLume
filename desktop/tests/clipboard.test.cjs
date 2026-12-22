'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { expiringClipboard } = require('../clipboard.cjs');

function simulate() {
  let text = '';
  const clipboard = {
    writeText(value) { text = value; },
    readText() { return text; },
    availableFormats() { return ['text/plain']; },
    clear() { text = ''; }
  };
  return { clipboard, timer: expiringClipboard(clipboard) };
}

test('clipboard expiry honors the chosen interval and cancels a superseded copy', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const { clipboard, timer } = simulate();
  timer.copy('first', 15);
  timer.copy('second', 30);
  t.mock.timers.tick(29999);
  assert.equal(clipboard.readText(), 'second');
  t.mock.timers.tick(1);
  assert.equal(clipboard.readText(), '');
  timer.copy('third', 15);
  timer.copy('keep', 0);
  t.mock.timers.tick(120000);
  assert.equal(clipboard.readText(), 'keep');
});

test('clipboard expiry leaves other content and rich formats alone', () => {
  const { clipboard, timer } = simulate();
  timer.copy('invite', 60);
  clipboard.writeText('external');
  timer.clear();
  assert.equal(clipboard.readText(), 'external');
  timer.copy('test', 120);
  clipboard.availableFormats = () => ['text/plain', 'text/html'];
  timer.clear();
  assert.equal(clipboard.readText(), 'test');
});
