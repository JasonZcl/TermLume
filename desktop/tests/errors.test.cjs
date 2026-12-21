'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Backend } = require('../backend.cjs');
const { pageUrl, failureReply } = require('../security.cjs');
const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const privateError = new Error('Synthetic private system path /home/private/key');

function mainProcess(preferences, startupFailure = false) {
  const handlers = {}, boxes = [], menus = [];
  const frame = { url: pageUrl };
  const sender = { mainFrame: frame, isDestroyed: () => false };
  const event = { sender, senderFrame: frame };
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, handler) => { handlers[channel] = handler; };
  const electron = {
    app: Object.assign(new EventEmitter(), {
      setPath() {}, getPath: () => 'synthetic', setName() {}, quit() {}, requestSingleInstanceLock: () => true,
      whenReady: () => startupFailure ? Promise.reject(privateError) : new Promise(() => {})
    }),
    ipcMain, protocol: { registerSchemesAsPrivileged() {} },
    Menu: { buildFromTemplate: items => items, setApplicationMenu: menu => menus.push(menu) },
    dialog: { showErrorBox: (_, message) => boxes.push(message), showMessageBox: async (_, box) => boxes.push(box.message) }
  };
  const fakeFs = { statSync: () => ({ size: 300, isFile: () => true }), readFileSync: () => preferences };
  const ctx = vm.createContext({
    process: Object.assign(new EventEmitter(), { platform: 'win32' }),
    require: name => name === 'electron' ? electron : name === 'node:fs' ? fakeFs :
      name.startsWith('./') ? require('../' + name.slice(2)) : require(name),
    syntheticWindow: { webContents: sender, isDestroyed: () => false },
    syntheticBackend: { request: async () => { throw privateError; }, child: { kill() {} } }
  });
  const run = script => vm.runInContext(script, ctx);
  run(source('main.cjs'));
  run('mainWindow = syntheticWindow; backend = syntheticBackend');
  return {
    run, boxes, menus, event,
    switchTo: (lang, from = event) => ipcMain.emit('termlume:language', from, lang),
    request: (op, payload = {}) => handlers['termlume:request'](event, { op, payload, id: 'test' })
  };
}

test('native startup errors follow device language and never include a system exception', async () => {
  for (const [prefs, label] of [['{"language":"en"}', /could not start/], ['{', /启动失败/], ['{}', /启动失败/]]) {
    const state = mainProcess(prefs, true);
    await flush();
    assert.equal(state.boxes.length, 1);
    assert.match(state.boxes[0], label);
    assert.doesNotMatch(state.boxes[0], /private/);
  }
});

test('only the trusted renderer can switch native notifications, including quit and fatal failures', async () => {
  const app = mainProcess('{}');
  app.switchTo('en', { ...app.event, senderFrame: { url: pageUrl } });
  app.switchTo('unknown');
  await app.run('requestClose()');
  assert.match(app.boxes.at(-1), /无法安全退出/);
  app.switchTo('en');
  await app.run('requestClose()');
  assert.match(app.boxes.at(-1), /quit safely/);
  assert.equal(app.menus.at(-1)[0].label, 'Edit');
  app.switchTo('zh-CN');
  app.run("process.emit('uncaughtException', new Error('private'))");
  assert.match(app.boxes.at(-1), /意外错误/);
  assert.doesNotMatch(app.boxes.at(-1), /private/);
});

test('desktop errors return fixed translation keys and preserve request correlation', async () => {
  const app = mainProcess('{}');
  const invalid = await app.request('shutdown');
  assert.equal(invalid.id, 'test');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, '桌面请求无效。');
  assert.equal((await app.request('workspace')).error, '原生操作失败或已取消。');
  app.run('closing = true');
  assert.equal((await app.request('workspace')).error, '应用正在退出。');
  const backend = Object.assign(Object.create(Backend.prototype), { ready: Promise.resolve(), stopped: true });
  await assert.rejects(backend.request({}), error => {
    assert.match(error.message, /SSH service stopped/);
    assert.equal(failureReply({ id: 'test' }, error).error, 'SSH 服务已停止，请重新打开 TermLume。');
    return true;
  });
});

test('preload relays actual page language and hides IPC and dropped-file exception details', async () => {
  let api, observe;
  const messages = [], sent = [], listeners = {};
  const document = {
    documentElement: { lang: 'zh-CN' },
    addEventListener(name, fn) { listeners[name] = fn; }
  };
  const electron = {
    contextBridge: { exposeInMainWorld: (_, value) => { api = value; } },
    ipcRenderer: { on() {}, send: (...args) => sent.push(args), invoke: async () => { throw privateError; } },
    webUtils: { getPathForFile() { throw privateError; } }
  };
  vm.runInNewContext(source('preload.cjs'), {
    document, require: () => electron, process,
    MutationObserver: class { constructor(fn) { observe = fn; } observe() {} }
  });
  listeners.DOMContentLoaded();
  document.documentElement.lang = 'en'; observe();
  document.documentElement.lang = 'zh-CN'; observe();
  assert.deepEqual(sent, [['termlume:language', 'en'], ['termlume:language', 'zh-CN']]);
  api.addEventListener('message', event => messages.push(event.data));
  api.postMessage({ id: 'request' });
  api.postMessageWithAdditionalObjects({ id: 'drop' }, [{}]);
  await flush();
  assert.equal(messages.find(item => item.id === 'request').error, '无法与桌面服务通信，请重新打开 TermLume。');
  assert.match(messages.find(item => item.id === 'drop').error, /无法读取拖入/);
  assert.doesNotMatch(JSON.stringify(messages), /private/);
});

test('credential submission errors stay localized, erase secrets and permit another try', async () => {
  for (const language of ['en', 'zh-CN']) {
    const nodes = {};
    const create = () => ({
      addEventListener(name, fn) { this[name] = fn; },
      append() {}, before() {}, setAttribute() {}, focus() {}
    });
    const document = {
      documentElement: {}, addEventListener() {}, createElement: create,
      getElementById: id => nodes[id] ??= create()
    };
    const credential = {
      initialize: async () => ({ mode: 'credential', language, title: 'SSH', endpoint: 'example.test' }),
      submit: async () => { throw privateError; }
    };
    await vm.runInNewContext(source('credential.js'), { document, window: { credential } });
    nodes.secret.value = 'synthetic';
    nodes.form.submit({ preventDefault() {} });
    await flush();
    assert.equal(nodes.secret.value, '');
    assert.equal(nodes.submit.disabled, false);
    assert.match(nodes['prompt-error'].textContent, language === 'en' ? /submit credentials/ : /无法提交凭据/);
    assert.doesNotMatch(nodes['prompt-error'].textContent, /private|synthetic/);
  }
});
