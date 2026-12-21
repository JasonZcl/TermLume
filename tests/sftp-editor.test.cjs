'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function renderer() {
  const target = { name:'fixture', id:7 }, calls = [], prompts = [];
  const save = {disabled:false}, field = {value:'local draft'}, status = {}, alert = {};
  const dialog = {
    open:true,
    querySelector:selector => selector === '[data-editor-save]' ? save : selector === '.editor-state' ? status : alert,
    querySelectorAll:() => [],
    close() { this.open = false; },
    replaceChildren() {},
    remove() { this.removed = true; }
  };
  const panel = {dialog, field, dirty:true, initial:'original', target, sessionId:'A', generation:1,
    info:{ticket:'ticket'}, path:'/folder/file', directory:'/folder'};
  const app = vm.createContext({
    TextEncoder, panel, ready:true, authenticationGeneration:1, authenticationState:{isAuthenticated:true},
    sftpState:{sessionId:'A',target,remote:{}}, t:(value,...args) => value.replace(/\{(\d+)\}/g, (_,i) => args[i]),
    isProductionHost:() => true, routeEndpoint:() => 'fixture@localhost:22', toast() {},
    confirmAction:async (title, message) => { prompts.push({title,message}); return true; },
    request:async (op, data) => { calls.push({op,data}); return {cleanup:true}; }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../TermLume.Windows/Web/sftp-editor.js'),'utf8') + '\nsftpEditor = panel;', app);
  return {app, panel, calls, prompts, alert};
}

test('SFTP byte budget includes UTF-8 BOM, multibyte text and preserved CRLF', () => {
  const {app} = renderer();
  assert.equal(app.editorTextSize('你\n🙂\n',true,'CRLF'), Buffer.byteLength('\ufeff你\r\n🙂\r\n'));
  assert.equal(app.editorTextSize('你\n🙂\n',false,'CR'), Buffer.byteLength('你\r🙂\r'));
  assert.equal(app.editorTextSize('x'.repeat(256 * 1024),true,'LF'), 256 * 1024 + 3);
});

test('Unix mode digits and permission checkboxes round-trip all nine bits', () => {
  const {app} = renderer();
  for (let i = 0; i < 512; i++) {
    const value = i.toString(8).padStart(3,'0');
    assert.equal(app.editorMode(app.editorFlags(value)), value);
  }
  assert.equal(app.editorMode(app.editorFlags('4755')), '755');
});

test('production save requires confirmation, scopes the request to this session, and scrubs the draft', async () => {
  const {app, panel, calls, prompts} = renderer();
  await app.saveSftpEditor(panel);
  assert.match(prompts[0].title, /生产环境/);
  assert.match(prompts[0].message, /fixture@localhost:22\n\/folder\/file/);
  assert.doesNotMatch(prompts[0].message, /local draft/);
  assert.equal(calls[0].op, 'sftpEditor');
  assert.deepEqual({...calls[0].data}, {sessionId:'A',path:'/folder/file',confirmed:true,ticket:'ticket',action:'save',text:'local draft'});
  assert.ok(panel.dialog.removed);
  assert.equal(panel.initial + panel.field.value, '');
});

test('declined confirmation and late replies after a session or account switch never write', async () => {
  for (const change of [
    () => false,
    app => { app.authenticationGeneration++; return true; },
    app => { app.sftpState.sessionId = 'B'; return true; },
    app => { app.authenticationState.validationPending = true; return true; },
    app => { app.isProductionHost = () => false; return true; }
  ]) {
    const {app, panel, calls} = renderer();
    app.confirmAction = async () => change(app);
    await app.saveSftpEditor(panel);
    assert.equal(calls.length, 0);
  }
});

test('permission approval identifies the precise change and failed saves keep the draft available', async () => {
  const {app, panel, calls, prompts} = renderer();
  panel.permissions = true;
  panel.initial = '644';
  panel.field.value = '640';
  await app.saveSftpEditor(panel);
  assert.match(prompts[0].message, /644.*640/);
  assert.deepEqual({...calls[0].data}, {sessionId:'A',path:'/folder/file',confirmed:true,ticket:'ticket',action:'chmod',mode:'640'});

  const failed = renderer();
  failed.app.request = async () => { throw new Error('Unconfirmed'); };
  await failed.app.saveSftpEditor(failed.panel);
  assert.equal(failed.panel.field.value,'local draft');
  assert.ok(failed.panel.field.readOnly);
  assert.match(failed.alert.textContent, /\/folder\/\.termlume-edit-ticket/);
  await failed.app.saveSftpEditor(failed.panel);
  assert.equal(failed.prompts.length, 1);
});
