'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { Terminal } = require('../TermLume.Windows/Web/vendor/xterm.js');

const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/terminal-search.js'), 'utf8');

function searchContext(values = {}) {
  const context = vm.createContext({ performance, setTimeout, clearTimeout, ...values });
  vm.runInContext(source, context);
  return context;
}

test('local worker supports literal metacharacters, case, regular expressions and logical lines', () => {
  let reply;
  const { self } = searchContext({ self: { postMessage(result) { reply = result; } } });
  const search = (query, regex = false, matchCase = false) => {
    self.onmessage({data: {lines: ['Aa.* [a]', 'aa 42'], query, regex, matchCase}});
    return Array.from(reply.offsets);
  };
  assert.deepEqual(search('.* [a]'), [2, 7]);
  assert.deepEqual(search('aa'), [0, 1, 9, 10]);
  assert.deepEqual(search('aa', false, true), [9, 10]);
  assert.deepEqual(search('^aa\\s+\\d+$', true), [9, 13]);
  assert.deepEqual(search('(?=a)', true), []); // A zero-width result must never loop forever.
  assert.deepEqual(search('\\]\\s+aa', true), []);
});

test('invalid regex, oversized patterns and repeated matches have bounded results', () => {
  const { findTerminalMatches } = searchContext();
  const find = query => findTerminalMatches({lines: ['a'.repeat(60000)], query, regex: true});
  assert.match(find('(').error, /正则/);
  assert.match(find('b'.repeat(257)).error, /256/);
  const many = find('a');
  assert.equal(many.limited, true);
  assert.equal(many.offsets.length / 2, 50000);
});

test('xterm physical rows map back to cells across soft wraps, CJK, combining marks and surrogate pairs', async () => {
  const { terminalSearchSnapshot, terminalSearchCell, findTerminalMatches } = searchContext();
  const terminal = new Terminal({ cols: 8, rows: 3, allowProposedApi: false });
  try {
    await new Promise(resolve => terminal.write('abc中文大字カ123\r\nCafe\u0301😀中\r\nfoo  bar  baz', resolve));
    const buffer = terminal.buffer.active;
    const { lines, starts } = await terminalSearchSnapshot(buffer, () => true);
    assert.deepEqual(Array.from(lines), ['abc中文大字カ123', 'Cafe\u0301😀中', 'foo  bar  baz']);
    const positions = query => {
      const { offsets } = findTerminalMatches({ lines, query });
      return offsets.map((offset, i) => {
        const { row, x } = terminalSearchCell(buffer, starts, offset, i % 2 === 1);
        return [row, x];
      });
    };
    assert.deepEqual(Array.from(positions('文大字')), [[0, 5], [1, 4]]);
    assert.deepEqual(Array.from(positions('カ12')), [[1, 4], [1, 8]]);
    assert.deepEqual(Array.from(positions('3')), [[2, 0], [2, 1]]);
    assert.deepEqual(Array.from(positions('\u0301')), [[3, 3], [3, 4]]);
    assert.deepEqual(Array.from(positions('😀中')), [[3, 4], [3, 7]]);
    assert.deepEqual(Array.from(positions('bar  b')), [[4, 5], [5, 3]]);
  } finally { terminal.dispose(); }
});

test('cancelled snapshots stop before exposing another session to queued work', async () => {
  let clock = 0;
  const { terminalSearchSnapshot } = searchContext({ performance: { now: () => clock += 10 } });
  const buffer = { length: 2000, getLine() { throw new Error('stale snapshot touched disposed terminal'); } };
  assert.equal(await terminalSearchSnapshot(buffer, () => false), null);
});

test('the renderer bounds the history snapshot before it is copied to a worker', async () => {
  const { terminalSearchSnapshot } = searchContext();
  const text = 'a'.repeat(1024 * 1024);
  const buffer = { length: 34, getLine: () => ({ translateToString: () => text }) };
  const result = await terminalSearchSnapshot(buffer, () => true);
  assert.match(result.error, /历史过大/);
  assert.equal(result.lines, undefined);
});

test('slow patterns run outside the renderer, are terminated on timeout, and can be retried or cancelled', async () => {
  const workers = [], timerQueue = new Map(), nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      handlers: {}, textContent: '', value: '', addEventListener(name, fn) { this.handlers[name] = fn; },
      getAttribute() { return 'true'; }, setAttribute() {}, focus() {}, select() {}, remove() {}
    });
    return nodes.get(id);
  };
  const bar = node('bar');
  bar.querySelector = node;
  const terminal = new Terminal({ cols: 100, rows: 3, allowProposedApi: false });
  await new Promise(resolve => terminal.write('a'.repeat(90) + 'X', resolve));
  let disposed = 0;
  const session = { terminal: {
    element: {isConnected: true}, buffer: terminal.buffer, getSelectionPosition() {},
    onWriteParsed() { return {dispose() { disposed++; }}; },
    onResize() { return {dispose() { disposed++; }}; }
  }};
  const context = searchContext({
    document: {createElement: () => bar}, ready: true, sessions: new Map([['session', session]]), activeSession: 'session',
    t: key => key, ui: () => '', icon: () => '', $: () => ({append() {}}),
    performance: {now: () => 0},
    setTimeout(fn, delay) { timerQueue.set(delay, fn); return delay; }, clearTimeout(key) { timerQueue.delete(key); },
    Worker: class {
      constructor(url) { this.url = url; workers.push(this); }
      postMessage(data) { this.data = data; }
      terminate() { this.stopped = true; }
    }
  });
  try {
    context.openTerminalSearch();
    const input = node('input');
    input.value = '(a+)+$';
    input.handlers.input({});
    await timerQueue.get(120)();
    assert.equal(workers[0].url, 'terminal-search.js');
    assert.equal(workers[0].data.query, input.value);
    assert.equal(workers[0].data.regex, true);
    timerQueue.get(1500)();
    assert.equal(workers[0].stopped, true);
    assert.match(node('.terminal-find-notice').textContent, /超时/);
    input.value = 'safe';
    input.handlers.input({});
    await timerQueue.get(120)();
    context.closeTerminalSearch();
    assert.equal(workers[1].stopped, true);
    assert.equal(timerQueue.size, 0);
    assert.equal(input.value, '');
    assert.equal(disposed, 2);
    workers[1].onmessage({data:{error:'stale response'}});
    assert.equal(node('.terminal-find-notice').textContent, '');
  } finally { terminal.dispose(); }
});
