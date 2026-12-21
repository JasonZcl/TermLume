'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/sftp.js'), 'utf8');

function setup() {
  const calls = [], prompts = [], listeners = {};
  const context = vm.createContext({
    document:{addEventListener(key,callback) { listeners[key] = callback; }, querySelectorAll:()=>[]},window:{addEventListener() {}},
    activeSession:null,currentView:'hosts',ready:true,authenticationGeneration:10,
    isMacOS:false,uiLocale:()=>'en',routeEndpoint:()=> 'user@synthetic',
    ui:String.raw,icon:()=>'',escapeHtml:value=>String(value).replaceAll('<','&lt;'),performance,
    clearTimeout(){},setTimeout(){},
    sameConnectionTarget:(a,b)=>a.id === b.id,
    t:(text,...args)=>text.replace(/\{(\d+)\}/g, (_,i)=>args[i]),
    request:async (op,data)=>{ calls.push({op, data}); return {id:String(calls.length),status:'queued'}; },
    confirmAction:async (title,text)=>{prompts.push({title,text});return true;},
    requireConnectionValidation(){},isProductionHost:()=>false
  });
  vm.runInContext(source,context);
  const state = vm.runInContext('sftpState',context);
  Object.assign(state,{sessionId:'A',target:{id:'server'}});
  return {state,context,calls,prompts,listeners};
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

test('overwrite needs fresh approval and sends it only for the reviewed regular files', async()=>{
  const {state,context,calls,prompts} = setup();
  const existing = {name:'one.txt',path:'/in/one.txt'}, added = {name:'two.txt',path:'/in/two.txt'};
  state.remote.listing = {path:'/out',entries:[existing]};
  context.chooseSftpConflict = async plan => {
    assert.equal(plan.overwrite,true);
    assert.deepEqual(Array.from(plan.entries, item => item.name),[existing.name]);
    return 'overwrite';
  };
  await context.sftpQueueEntries('local',[added,existing],'/out','A');
  assert.equal(prompts.length,1);
  assert.match(prompts[0].text,/user@synthetic[\s\S]*"\/out"[\s\S]*"one\.txt"/);
  assert.doesNotMatch(prompts[0].text,/two\.txt/);
  assert.equal(Object.hasOwn(calls[0].data,'conflict'),false);
  assert.equal(Object.hasOwn(calls[0].data,'confirmOverwrite'),false);
  assert.equal(calls[1].data.conflict,'overwrite');
  assert.equal(calls[1].data.confirmOverwrite,true);
  assert.equal(Object.hasOwn(state.retryJobs.get('2').payload,'confirmOverwrite'),false);
  context.onSftpProgress({id:'2',name:existing.name,status:'failed',conflict:'overwrite'});
  context.confirmAction = async()=>false;
  await context.retrySftpFile('2');
  assert.equal(calls.length,2);
  context.confirmAction = async()=>true;
  await context.retrySftpFile('2');
  assert.equal(calls[2].data.confirmOverwrite,true);
});

test('folders, links, unseen destinations and stale decisions cannot enable overwrite', async()=>{
  const {state,context,calls} = setup();
  const file = {name:'a',path:'/in/a'};
  state.local.listing = {path:'/out',entries:[{name:'A',directory:true}]};
  context.chooseSftpConflict = async plan => {
    assert.equal(plan.overwrite,false);
    return 'overwrite';
  };
  await context.sftpQueueEntries('remote',[file],'/out','A');
  state.local.listing.entries[0] = {name:'a',link:true};
  await context.sftpQueueEntries('remote',[file],'/out','A');
  await context.sftpQueueEntries('remote',[file],'/out/child','A');
  state.local.listing.entries[0] = {name:'a'};
  context.chooseSftpConflict = async ()=>'overwrite';
  context.confirmAction = async()=>{state.sessionId='B';return true;};
  await context.sftpQueueEntries('remote',[file],'/out','A');
  assert.equal(calls.length,0);
});

test('skip and rename apply to both files and folders, including a hidden destination', async()=>{
  const {state,context,calls} = setup();
  const entries = [{name:'.config',path:'/in/.config',directory:true},{name:'new',path:'/in/new'}];
  state.remote.listing = {path:'/out',entries};
  context.chooseSftpConflict = async plan => {
    assert.equal(plan.overwrite,false);
    assert.equal(plan.entries.length,2);
    return 'rename';
  };
  await context.sftpQueueEntries('local',entries,'/out','A');
  state.conflict = 'skip';
  await context.sftpQueueEntries('local',entries,'/out','A');
  assert.deepEqual(calls.map(c=>c.data.conflict),['rename','rename','skip','skip']);
  assert.equal(calls.some(c=>Object.hasOwn(c.data,'confirmOverwrite')),false);
});

test('external drop keeps files without conflicts out of the confirmed overwrite request',async()=>{
  const {state,context,calls,listeners} = setup();
  const files = [{name:'a'},{name:'b'}];
  state.remote.listing = {path:'/out',entries:[{name:'a',path:'/out/a'}]};
  context.currentView = 'sftp';
  context.renderSftpQueue = ()=>{};
  context.chooseSftpConflict = async ()=>'overwrite';
  context.request = async (op,data,selected) => {calls.push({op,data,selected});return [];};
  await listeners.drop({
    preventDefault(){},target:{closest:key=>key==='.sftp-files'?{dataset:{side:'remote'}}:null},
    dataTransfer:{files,items:[],types:['Files']}
  });
  assert.deepEqual(calls.map(c=>[c.op,c.selected.length,c.selected[0].name,c.data.confirmOverwrite]),[
    ['sftpDropUpload',1,'b',undefined],['sftpDropUpload',1,'a',true]
  ]);
});

test('pause stays pending through verification and a verified result must come from the native job',async()=>{
  const {state,context,calls} = setup();
  const job = {id:'a',status:'running',name:'one',bytes:2,total:3,pausable:true};
  for (const change of [{directory:true},{status:'queued'},{pausable:false},{bytes:0}]) {
    assert.doesNotMatch(context.sftpJobActions({...job,...change},true),/sftpPause/);
  }
  context.onSftpProgress(job);
  await context.pauseSftpFile(job.id);
  const verifying = {...job,status:'verifying',bytes:3};
  context.onSftpProgress(verifying);
  assert.equal(context.sftpActiveJobs().length,1);
  assert.match(context.sftpJobActions(verifying,true),/sftpPause.*disabled/);
  await context.pauseSftpFile(job.id);
  assert.deepEqual(calls.map(c=>[c.op,{...c.data}]),[['sftpPause',{id:job.id}]]);
  assert.match(context.sftpJobStatus(verifying),/正在校验/);
  const completed = {...verifying,status:'completed',renamed:true};
  context.onSftpProgress(completed);
  assert.equal(state.pausing.size,0);
  assert.doesNotMatch(context.sftpJobStatus(completed),/校验通过/);
  const hash = 'a'.repeat(64);
  assert.match(context.sftpJobStatus({...completed,verified:true,verifiedHash:hash}),/已自动重命名.*SHA-256 校验通过.*a{64}/);
  assert.match(context.sftpJobStatus({...job,status:'skipped'}),/同名已跳过/);
  assert.match(context.sftpJobStatus({...job,status:'failed',error:'<b>校验失败'}),/&lt;b>校验失败/);
});
