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
    workspaceSyncState: { context: { id: 'workspace' } }, routeEndpoint: () => 'user@server',
    workspace: { hosts: [{id: 'server', name:'Primary'}] },
    sameConnectionTarget: (a, b) => a.id === b.id && a.username === b.username,
    ui: String.raw, icon: () => '', t: (value,...args) => value.replace(/\{(\d+)\}/g, (_,i)=>args[i]), escapeHtml: String, $: () => null,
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

async function restored() {
  const fixture = interrupted();
  const { state, context, calls } = fixture;
  state.jobs.clear();
  state.retryJobs.clear();
  state.sessionId = null;
  state.target = null;
  const load = context.loadSftpCheckpoints();
  const job = { ...fixture.job, status:'paused', persistent:true, hostId:'server', direction:'upload',
    conflict:'overwrite', targetPath:'/out/file' };
  assert.equal(calls[0].op,'sftpCheckpoints');
  calls[0].reply.resolve([job]);
  await load;
  assert.equal(calls.length,1);
  assert.equal(state.jobs.get(job.id),job);
  return { ...fixture, job };
}

test('reopening only lists checkpoints and a matching connection still needs explicit overwrite approval',async()=>{
  const {context, state, calls, job} = await restored();
  assert.match(context.sftpJobStatus(job),/Primary.*已暂停/);
  assert.match(context.sftpJobStatus({...job,persistent:false}),/仅本次会话可用/);
  assert.doesNotMatch(context.sftpJobActions(job,false),/sftpResumeJob|sftpDiscardJob/);
  state.sessionId = 'new';
  state.target = {id:'different'};
  await context.retrySftpFile(job.id,'resume');
  state.target.id = job.hostId;
  const actions = context.sftpJobActions(job,false);
  assert.match(actions,/sftpResumeJob/);
  assert.match(actions,/sftpDiscardJob/);
  assert.doesNotMatch(actions,/sftpRetryJob/);
  await context.retrySftpFile(job.id,'restart');
  let review;
  context.confirmAction = async (title,message)=>{review=message;return false;};
  await context.retrySftpFile(job.id,'resume');
  assert.match(review,/user@server[\s\S]*"\/out\/file"/);
  assert.equal(calls.length,1);
  context.confirmAction = async ()=>true;
  const pending = context.retrySftpFile(job.id,'resume');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls[1].op,'sftpResume');
  assert.deepEqual({...calls[1].args},{id:job.id,sessionId:'new',confirmOverwrite:true});
  calls[1].reply.resolve({id:'resumed',status:'queued'});
  await pending;
  assert.deepEqual({...state.retryJobs.get('resumed')},{restored:true,hostId:job.hostId});
});

test('forgetting a stale checkpoint is confirmed and never requests temporary file deletion',async()=>{
  const {context, state, calls, job} = await restored();
  assert.match(context.sftpJobActions(job,false),/sftpForgetCheckpoint/);
  context.confirmAction = async ()=>false;
  await context.forgetSftpCheckpoint(job.id);
  assert.equal(calls.length,1);
  context.confirmAction = async ()=>true;
  const pending = context.forgetSftpCheckpoint(job.id);
  await context.forgetSftpCheckpoint(job.id);
  assert.equal(calls.length,2);
  assert.equal(calls[1].op,'sftpForgetCheckpoint');
  assert.deepEqual({...calls[1].args},{id:job.id});
  calls[1].reply.resolve(true);
  await pending;
  assert.equal(state.jobs.size + state.retryJobs.size,0);
});

test('a checkpoint read failure is visible and replies from previous workspaces are ignored',async()=>{
  const {context, state, calls, job} = interrupted();
  const alerts = [];
  context.toast = (...args)=>alerts.push(args);
  const load = context.loadSftpCheckpoints();
  calls[0].reply.reject(new Error('read failure'));
  await load;
  assert.deepEqual(alerts,[['read failure',true]]);
  assert.equal(state.checkpointError,'read failure');
  const retry = context.loadSftpCheckpoints();
  context.workspaceSyncState.context.id = 'another';
  calls[1].reply.resolve([{...job,id:'late',hostId:'server'}]);
  await retry;
  assert.equal(state.jobs.has('late'),false);
  assert.equal(state.retryJobs.has('late'),false);
});
