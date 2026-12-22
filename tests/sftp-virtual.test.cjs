'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/sftp.js'), 'utf8');

function setup(count = 0) {
  const target = { dataset:{side:'remote', rowHeight:'34'}, scrollTop:0, clientHeight:144,
    removeAttribute() {}, setAttribute() {} };
  const context = vm.createContext({
    document:{addEventListener() {}}, window:{addEventListener() {}}, $:()=>target,
    activeSession:null, currentView:'hosts', ready:true, isMacOS:false, uiLocale:()=> 'en',
    ui:String.raw, uiHtml:html=>html, icon:()=>'', workspace:{hosts:[]},
    escapeHtml:value=>String(value).replaceAll('<','&lt;').replaceAll('"','&quot;'),
    t:(text,...args)=>text.replace(/\{(\d+)\}/g, (_,i)=>args[i])
  });
  vm.runInContext(source, context);
  const state = vm.runInContext('sftpState', context), pane = state.remote;
  state.sessionId = 'session';
  pane.listing = {path:'/dir', entries:Array.from({length:count}, (_,i) =>
    ({name:'file'+i, path:'/dir/file'+i, size:count-i}))};
  return {context, state, pane, target};
}

test('SFTP row windows cover partial rows and bound the DOM at both row densities', () => {
  const {context} = setup();
  for (const rowHeight of [34,38]) {
    const count = 10000, height = 363;
    for (const top of [0, 1234.5, count*rowHeight-height]) {
      const {first, end, start, stop} = context.sftpRowRange(count, top, height, rowHeight);
      assert.equal(first, Math.floor(top/rowHeight));
      assert.equal(end, Math.ceil((top+height)/rowHeight));
      assert.ok(0 <= start && start <= first && end <= stop && stop <= count);
      assert.ok(stop-start <= Math.ceil(height/rowHeight)+9);
    }
  }
});

test('directory snapshots cache numeric ordering and invalidate on locale, sort, filter or reload', () => {
  const {context:c,pane} = setup(10000);
  pane.listing.entries.reverse();
  pane.listing.entries[40].directory = true;
  const view = c.sftpView(pane);
  assert.equal(view.entries.length, 10000);
  assert.equal(view.entries[0].directory, true);
  assert.equal(view.entries[3].name, 'file2');
  assert.equal(pane.listing.entries[0].name, 'file9999');
  assert.equal(c.sftpView(pane), view);
  c.uiLocale = ()=> 'zh-CN';
  assert.notEqual(c.sftpView(pane), view);
  pane.sort = 'size';
  assert.equal(c.sftpView(pane).entries[1].name, 'file9999');
  pane.query = 'FILE9999';
  assert.equal(c.sftpView(pane).entries.length, 1);
  pane.listing = {path:'/dir', entries:[]};
  assert.equal(c.sftpVisibleEntries(pane).length, 0);
});

test('keyboard ranges span unmounted rows, and filtering prunes only excluded paths', () => {
  const {context:c, pane, target} = setup(10000);
  pane.cursor = '/dir/file0';
  c.sftpMoveCursor(target, {key:'End', shiftKey:true});
  assert.equal(c.sftpSelected('remote').length, 10000);
  assert.equal(target.scrollTop, 340000-target.clientHeight);
  c.sftpMoveCursor(target, {key:'PageUp', ctrlKey:true});
  assert.equal(pane.cursor, '/dir/file9995');
  assert.equal(pane.selected.size, 10000);
  pane.query = 'file9999';
  c.renderSftpRows('remote');
  assert.deepEqual([...pane.selected], ['/dir/file9999']);
  assert.equal(c.sftpSelected('remote')[0].name, 'file9999');
  assert.equal(pane.anchor, null);
  pane.query = 'missing';
  c.renderSftpRows('remote');
  assert.equal(pane.selected.size, 0);
  assert.match(target.innerHTML, /sftpClearQuery/);
});

test('window rows escape remote filenames, keep selection and disable symlink dragging', () => {
  const {context:c, pane} = setup();
  const name = '"><img src=x>';
  pane.listing.entries = [{name, path:'/dir/'+name, link:true}];
  pane.selected.add('/dir/'+name);
  const html = c.sftpFileRow('remote', c.sftpView(pane), 0);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&quot;>&lt;img/);
  assert.match(html, /aria-posinset="1" aria-setsize="1" aria-selected="true"/);
  assert.match(html, /draggable="false"/);
});

test('loading, hidden-only, new host and reconnect states offer distinct actions', () => {
  const {context:c, pane, state} = setup();
  pane.listing.entries = [{name:'.config', path:'/dir/.config'}];
  assert.equal(c.sftpVisibleEntries(pane).length, 0);
  assert.match(c.sftpEmptyView('remote'), /sftpHidden/);
  pane.hidden = true;
  assert.equal(c.sftpVisibleEntries(pane).length, 1);
  pane.busy = true;
  assert.match(c.sftpEmptyView('remote'), /sftp-loading/);
  pane.busy = false;
  pane.listing = null;
  state.sessionId = null;
  assert.match(c.sftpEmptyView('remote'), /newHost/);
  state.hostId = 'host';
  c.workspace.hosts.push({id:'host'});
  pane.error = 'disconnected';
  assert.match(c.sftpEmptyView('remote'), /sftpConnection/);
});

test('failed loads preserve the current directory for retry and ignore late responses', async () => {
  const {context:c, pane} = setup(20);
  c.renderSftpPane = ()=>{};
  c.request = async ()=>{throw new Error('unavailable');};
  pane.offset = 4.5;
  await c.sftpLoad('remote','/new');
  assert.equal(pane.failedPath, '/new');
  assert.equal(pane.listing.path, '/dir');
  assert.equal(pane.offset, 4.5);
  c.request = async (name,{path})=>({path,entries:[]});
  await c.sftpLoad('remote', pane.failedPath);
  assert.equal(pane.listing.path, '/new');
  assert.equal(pane.offset, 0);
  assert.equal(pane.failedPath, null);
  const pending = c.sftpLoad('remote','/stale');
  pane.revision++;
  await pending;
  assert.equal(pane.listing.path, '/new');
});
