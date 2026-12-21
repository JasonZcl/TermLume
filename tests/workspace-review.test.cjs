'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/workspace-review.js'), 'utf8');
const review = vm.createContext({ t: key => key, escapeHtml: text => text.replaceAll('<', '&lt;') });
vm.runInContext(source, review);
const workspace = () => ({
  groups: ['Servers'], hosts: [{ id: 'h', name: 'Local', group: 'Servers', privateKeyPath: 'private-test', favorite: false }],
  snippets: [{ id: 's', name: 'Info', command: 'pwd' }], preferences: { language: 'en' }
});

test('history compares only restorable fields with changes oriented from current to target', () => {
  const current = workspace(), historical = workspace();
  historical.hosts[0].favorite = true;
  historical.hosts[0].privateKeyPath = 'another-file';
  historical.preferences.language = 'zh-CN';
  historical.snippets[0].group = '';
  assert.equal(review.historyDifferences(current, historical).length, 0);
  historical.groups.push('New');
  historical.hosts = [];
  historical.snippets[0].command = '<img onerror=alert(1)>';
  const rows = review.historyDifferences(current, historical);
  assert.deepEqual(Array.from(rows, row => row.status).sort(), ['新增', '移除', '修改'].sort());
  assert.doesNotMatch(JSON.stringify(rows), /private-test/);
  const html = review.reviewTable(rows.find(row => row.status === '修改'), ['Before', 'After']);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img/);
});

test('review preserves nonoverlapping drafts and defaults concurrent changes to remote', () => {
  const baseline = workspace(), local = workspace(), remote = workspace();
  local.hosts[0].name = 'This device';
  remote.hosts[0].name = 'Other device';
  local.snippets[0].group = 'Ops';
  local.preferences.language = 'zh-CN';
  const targets = ['host/h', 'snippet/s', 'preferences'].map(key => ({ key, allowed: true }));
  const rows = () => review.conflictRows({ baseline, local, remote, targets });
  assert.deepEqual(Array.from(rows(), row => row.keep), [false, true, true]);
  assert.equal(rows()[0].blocked, false);
  remote.hosts = [];
  targets[1].allowed = false;
  assert.deepEqual(Array.from(rows(), row => row.blocked), [true, true, false]);
});
