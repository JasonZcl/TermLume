'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/sftp.js'), 'utf8');

function setup() {
  const calls = [], prompts = [];
  const context = vm.createContext({
    document:{addEventListener() {}, querySelectorAll:()=>[]},window:{addEventListener() {}},
    activeSession:null,currentView:'hosts',ready:true,authenticationGeneration:10,
    isMacOS:false,uiLocale:()=>'en',routeEndpoint:()=> 'user@synthetic',
    t:(text,...args)=>text.replace(/\{(\d+)\}/g, (_,i)=>args[i]),
    request:async (op,data)=>{ calls.push({op, data}); return {id:String(calls.length),status:'queued'}; },
    confirmAction:async (title,text)=>{prompts.push({title,text});return true;},
    requireConnectionValidation(){},isProductionHost:()=>false
  });
  vm.runInContext(source,context);
  const state = vm.runInContext('sftpState',context);
  Object.assign(state,{sessionId:'A',target:{id:'server'}});
  return {state,context,calls,prompts};
}

test('folder transfers require approval, include directory flag and cannot be retried blindly',async()=>{
  const {state,context,calls,prompts} = setup();
  const folder = {path:'/a/projects',name:'projects',directory:true};
  const file = {path:'/a/todo',name:'todo'};
  await context.sftpQueueEntries('remote',[folder,file],'/downloads','A');
  assert.equal(prompts.length,1);
  assert.match(prompts[0].text,/\/downloads[\s\S]*隐藏文件/);
  assert.deepEqual({...calls[0].data},{sessionId:'A',directory:true,direction:'download',path:folder.path,localPath:'/downloads'});
  assert.equal(Object.hasOwn(calls[1].data,'directory'),false);
  assert.equal(state.retryJobs.has('1'),false);
  assert.equal(state.retryJobs.has('2'),true);
  assert.equal(context.sftpTransferable({drive:true,directory:true}),false);
  assert.equal(context.sftpTransferable({directory:true,link:true}),false);
  assert.equal(context.sftpTransferable(folder),true);
});

test('declined production upload and stale folder approval never send files',async()=>{
  const {state,context,calls} = setup();
  let title;
  context.isProductionHost = ()=>true;
  context.confirmAction = async label => {title=label;return false;};
  await context.sftpQueueEntries('local',[{name:'A',path:'/tmp/A'}],'/out','A');
  assert.match(title,/生产/);
  context.confirmAction = async () => {state.sessionId='B';return true;};
  await context.sftpQueueEntries('local',[{name:'folder',path:'/in/folder',directory:true}],'/out','A');
  assert.equal(calls.length,0);
});

test('cancel all keeps new jobs and ignores jobs completed during confirmation',async()=>{
  const {state,context,calls} = setup();
  const put = (id,status)=>state.jobs.set(id,{id,status});
  put('a','running');put('b','queued');
  context.confirmAction = async () => {put('a','completed');put('c','queued');return true;};
  await context.sftpCancelAll();
  assert.deepEqual(calls.map(c=>[c.op,c.data.id]),[['sftpCancel','b']]);
  context.confirmAction = async () => {context.authenticationGeneration++;return true;};
  await context.sftpCancelAll();
  assert.equal(calls.length,1);
});

test('transfer speed excludes resumed prefix and expires when no more data arrives',()=>{
  const {context} = setup();
  const job = {bytes:1048576,total:2097152,status:'running'};
  context.trackSftpRate(null,job,0);
  const next = {status:'running',bytes:job.bytes+1024,total:job.total};
  context.trackSftpRate(job,next,1000);
  assert.equal(next.sample.speed,1024);
  assert.match(context.sftpRateLabel(next,1005),/1.0 KB\/秒/);
  assert.match(context.sftpRateLabel(next,10000),/等待数据/);
  assert.equal(context.sftpRateLabel({...next,status:'completed'},1005),'');
});

test('range selection uses visible sorted rows, leaves hidden files out and keeps folders first',()=>{
  const {state,context} = setup();
  const pane = state.remote;
  const entries = ['a10','a2','.hidden','docs'].map((name,i)=>({name,path:'/'+name,size:i,directory:i===3}));
  Object.assign(pane,{listing:{entries},sort:'name',descending:false});
  assert.deepEqual(Array.from(context.sftpVisibleEntries(pane),x=>x.name),['docs','a2','a10']);
  context.sftpSelectEntry(pane,'/docs',false,false);
  context.sftpSelectEntry(pane,'/a10',true,false);
  assert.deepEqual([...pane.selected],['/docs','/a2','/a10']);
  pane.sort='size';pane.descending=true;pane.hidden=true;
  assert.deepEqual(Array.from(context.sftpVisibleEntries(pane),x=>x.name),['docs','.hidden','a2','a10']);
  pane.query='a1';
  assert.deepEqual(Array.from(context.sftpVisibleEntries(pane),x=>x.name),['a10']);
});
