'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/sftp.js'), 'utf8');

function interrupted() {
  const calls = [];
  const target = { id: 'server', username: 'user' };
  const payload = { direction: 'download', path: '/file', localPath: '/destination' };
  const job = { id: 'old', sessionId: 'first', status: 'failed', resumable: true, name: 'file', bytes: 64, total: 512 };
  const context = vm.createContext({
    document: { addEventListener() {}, querySelectorAll: () => [] }, window: { addEventListener() {} },
    currentView: 'hosts', activeSession: null, ready: true, authenticationGeneration: 1,
    sameConnectionTarget: (a, b) => a.id === b.id && a.username === b.username,
    ui: String.raw, icon: () => '', t: value => value, escapeHtml: String, $: () => null,
    requireConnectionValidation() {}, confirmAction: async () => true,
    request(op, args) {
      const reply = Promise.withResolvers();
      calls.push({ op, args, reply });
      return reply.promise;
    }
  });
  vm.runInContext(source, context);
  const state = vm.runInContext('sftpState', context);
  state.target = { ...target };
  state.sessionId = 'second';
  state.retryJobs.set(job.id, { target, payload });
  context.onSftpProgress(job);
  return { context, state, job, calls, payload };
}

test('only an explicit resume forwards the original job ID, never a path or client offset', async () => {
  const { context, state, job, calls } = interrupted();
  assert.equal(context.sftpCanClear(job), false);
  assert.match(context.sftpJobActions(job, false), /sftpResumeJob/);
  assert.match(context.sftpJobActions(job, false), /sftpRetryJob/);
  assert.match(context.sftpJobActions(job, false), /sftpDiscardJob/);
  assert.equal(calls.length, 0);
  const pending = context.retrySftpFile(job.id, 'resume');
  await context.retrySftpFile(job.id, 'resume');
  await context.retrySftpFile(job.id, 'restart');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'sftpResume');
  assert.deepEqual({ ...calls[0].args }, { id: job.id, sessionId: 'second' });
  calls[0].reply.resolve({ id: 'resumed', status: 'queued', bytes: job.bytes });
  await pending;
  assert.equal(state.jobs.has(job.id), false);
  assert.equal(state.jobs.get('resumed').bytes, job.bytes);
  assert.equal(state.retryJobs.has('resumed'), true);
});

test('changing the target hides actions and logout discards a late resume reply', async () => {
  const { context, state, job, calls } = interrupted();
  state.target.username = 'different';
  assert.equal(context.sftpJobActions(job, false), '');
  await context.retrySftpFile(job.id, 'resume');
  assert.equal(calls.length, 0);
  state.target.username = 'user';
  const pending = context.retrySftpFile(job.id, 'resume');
  context.authenticationGeneration++;
  state.jobs.clear();
  state.retryJobs.clear();
  calls[0].reply.resolve({ id: 'late', status: 'queued' });
  await pending;
  assert.equal(state.jobs.size + state.retryJobs.size, 0);
});

test('restart requires confirmation and discards the checkpoint before creating a new transfer', async () => {
  const { context, job, calls, payload } = interrupted();
  context.confirmAction = async () => false;
  await context.retrySftpFile(job.id);
  assert.equal(calls.length, 0);
  context.confirmAction = async () => true;
  const pending = context.retrySftpFile(job.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].op, 'sftpDiscard');
  assert.equal(calls.length, 1);
  calls[0].reply.resolve({ removed: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[1].op, 'sftpTransfer');
  assert.deepEqual({ ...calls[1].args }, { ...payload, sessionId: 'second' });
  calls[1].reply.resolve({ id: 'fresh', status: 'queued' });
  await pending;
  assert.equal(context.sftpCanClear(job), true);
});
