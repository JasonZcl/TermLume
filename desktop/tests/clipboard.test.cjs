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

test('clipboard expiry retries a busy clipboard and rechecks the contents before clearing', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const { clipboard, timer } = simulate();
  const clear = clipboard.clear;
  let busy = true;
  clipboard.clear = () => {
    if (busy) throw new Error('Unavailable');
    clear();
  };
  timer.copy('first', 15);
  t.mock.timers.tick(15000);
  assert.equal(clipboard.readText(), 'first');
  busy = false;
  t.mock.timers.tick(200);
  assert.equal(clipboard.readText(), '');

  busy = true;
  timer.copy('second', 30);
  t.mock.timers.tick(30000);
  clipboard.writeText('newer');
  busy = false;
  t.mock.timers.tick(200);
  assert.equal(clipboard.readText(), 'newer');
});

test('expiry retries cannot shorten a later timer or keep running after quit', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const { clipboard, timer } = simulate();
  let busy = true;
  clipboard.availableFormats = () => {
    if (busy) throw new Error('Unavailable');
    return ['text/plain'];
  };
  timer.copy('same', 15);
  t.mock.timers.tick(15000);
  timer.copy('same', 60);
  busy = false;
  t.mock.timers.tick(200);
  assert.equal(clipboard.readText(), 'same');
  busy = true;
  timer.clear();
  busy = false;
  t.mock.timers.tick(60000);
  assert.equal(clipboard.readText(), 'same');
});
