'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function element() {
  const children = new Map(), handlers = {};
  return {
    open: false, textContent:'', disabled:false, checked:true,
    setAttribute() {},
    showModal() { this.open = true; },
    close() { this.open = false; this.emit('close'); },
    remove() { this.removed = true; },
    addEventListener(name, fn) { handlers[name] = fn; },
    emit(name) { return handlers[name]?.(); },
    querySelector(selector) {
      if (!children.has(selector)) children.set(selector, element());
      return children.get(selector);
    }
  };
}

async function desktop() {
  const session = {generation:1, status:'connected', host:{username:'<tester>',address:'::1',port:22}};
  const calls = [], timers = new Map();
  const app = vm.createContext({
    crypto: {randomUUID}, window: {}, NodeFilter:{SHOW_TEXT:4},
    document:{
      body:{append() {}, dataset:{}}, documentElement:{}, querySelectorAll:()=>[],
      createTreeWalker:()=>({nextNode:()=>false}), createElement:element
    },
    fetch:async () => ({ok:true, json:async () => require('../TermLume.Windows/Web/locales/en.json')}),
    ready:true, authenticationState:{isAuthenticated:true}, authenticationGeneration:1,
    activeSession:'a', sessions:new Map([['a',session]]),
    setTimeout(callback, ms) { timers.set(callback, ms); return callback; },
    clearTimeout(key) { timers.delete(key); },
    request(op,payload) {
      assert.equal(op, 'monitor');
      return new Promise((resolve, reject) => {
        calls.push({payload:{...payload}, resolve, reject});
        if (payload.action === 'cancel') resolve(true);
      });
    }
  });
  for (const file of ['platform.js','i18n.js','app.js','routes.js','monitor.js']) {
    const code = fs.readFileSync(path.join(__dirname,'../TermLume.Windows/Web', file), 'utf8');
    vm.runInContext(file === 'app.js' ? code.split('const bridge =')[0] : code, app);
  }
  await vm.runInContext('localeReady',app);
  app.setUiLanguage('en');
  return {app,session,calls,timers,open() { return vm.runInContext('openServerMonitor(); serverMonitor',app); }};
}

const sample = {cpuPercent:25.5, memoryTotalKiB:4096, memoryUsedKiB:2048, diskTotalKiB:100, diskUsedKiB:25, receiveRate:4096, sendRate:512};

test('monitor requires an active, authenticated session and explicit consent', async () => {
  const {app,session,calls,open} = await desktop();
  for (const status of ['connecting','closed']) { session.status = status; assert.equal(open(),null); }
  session.status = 'connected';
  app.authenticationState.validationPending = true;
  assert.equal(open(), null);
  app.authenticationState.validationPending = false;
  const panel = open();
  assert.match(panel.dialog.innerHTML, /&lt;tester&gt;@\[::1\]:22/);
  assert.match(panel.dialog.innerHTML, /read-only/);
  assert.doesNotMatch(panel.dialog.innerHTML, /\p{Script=Han}/u);
  assert.equal(calls.length,0);
  app.closeServerMonitor();
  assert.equal(calls.length,0);
});

test('monitor renders four metrics, schedules one refresh and stops on error', async () => {
  const {calls,timers,open} = await desktop(), panel = open();
  const pending = panel.refresh.emit('click');
  panel.refresh.emit('click');
  assert.equal(calls.length,1);
  assert.deepEqual(Object.keys(calls[0].payload).sort(),['action','sampleId','sessionId']);
  calls[0].resolve(sample);
  await pending;
  assert.doesNotMatch(panel.content.innerHTML, /\p{Script=Han}/u);
  for (const value of ['25.5%','2 MiB / 4 MiB','25 KiB / 100 KiB','4 KiB/s','512 B/s'])
    assert.ok(panel.content.innerHTML.includes(value),value);
  assert.deepEqual([...timers.values()],[5000]);
  const retry = [...timers.keys()][0]();
  assert.equal(calls.length,2);
  calls[1].reject(new Error('服务器返回的监控数据无效或过长。'));
  await retry;
  assert.equal(panel.automatic.checked,false);
  assert.equal(timers.size,0);
  assert.match(panel.error.textContent, /invalid or oversized/);
});

test('closing cancels only the current sample and stale replies cannot restart monitoring', async () => {
  const {app, calls, timers, open} = await desktop();
  const old = open(), pending = old.refresh.emit('click');
  old.dialog.close();
  assert.deepEqual(calls[1].payload,{...calls[0].payload,action:'cancel'});
  const next = open();
  calls[0].resolve(sample);
  await pending;
  assert.equal(old.content.innerHTML,undefined);
  assert.equal(next.dialog.open,true);
  const current = next.refresh.emit('click');
  app.authenticationGeneration++;
  calls[2].resolve(sample);
  await current;
  assert.equal(next.dialog.open,false);
  assert.equal(timers.size,0);
});
