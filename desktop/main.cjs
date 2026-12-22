'use strict';

const { app, BrowserWindow, Menu, ipcMain, dialog, clipboard, protocol, net, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { Backend } = require('./backend.cjs');
const timedClipboard = require('./clipboard.cjs').expiringClipboard(clipboard);
const { pageUrl, credentialUrl, trustedFrame, validateRequest, resourcePath, authorizationUrl, releaseUrl, DesktopError, failureReply } = require('./security.cjs');

protocol.registerSchemesAsPrivileged([{ scheme: 'termlume', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
const dataDirectory = path.join(app.getPath('appData'), 'TermLume');
app.setPath('userData', path.join(dataDirectory, 'Desktop'));
app.setName('TermLume');
let mainWindow;
let backend;
let closing = false;
let closed = false;
let language = startupLanguage();
let editingText = false;
let promptQueue = Promise.resolve();
let credentialGeneration = 0;
const prompts = new Map();
const text = (chinese, english) => language === 'en' ? english : chinese;

// 后端、页面或语言包未就绪时，沿用登录页保存的本机语言。
function startupLanguage() {
  try {
    const file = path.join(dataDirectory, 'device-preferences.json');
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024 && JSON.parse(fs.readFileSync(file, 'utf8')).language === 'en') return 'en';
  } catch { /* 首次启动或配置不可读时使用默认语言。 */ }
  return 'zh-CN';
}

function fatalError(message) {
  if (closed) return;
  closed = true;
  for (const prompt of prompts.values()) prompt.window.destroy();
  backend?.child.kill();
  dialog.showErrorBox('TermLume', message);
  app.quit();
}

function requireMain(event) {
  if (!trustedFrame(event, mainWindow?.webContents)) throw new Error('Untrusted desktop frame');
}

ipcMain.on('termlume:textInput', (event, editable) => {
  if (trustedFrame(event, mainWindow?.webContents) && typeof editable === 'boolean') editingText = editable;
});

ipcMain.on('termlume:language', (event, value) => {
  if (!trustedFrame(event, mainWindow?.webContents) || !['en', 'zh-CN'].includes(value) || language === value) return;
  language = value;
  refreshMenu();
});

function secureWindow(window) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
}

function enqueuePrompt(callback) {
  const result = promptQueue.then(() => {
    if (closed || !mainWindow || mainWindow.isDestroyed()) return null;
    return callback();
  });
  promptQueue = result.catch(() => {});
  return result;
}

function invalidateCredentials() {
  credentialGeneration++;
  for (const [id, prompt] of prompts) {
    if (prompt.payload.mode !== 'credential') continue;
    prompts.delete(id);
    prompt.resolve(null);
    if (!prompt.window.isDestroyed()) prompt.window.destroy();
  }
}

// 向隔离凭据窗口只传展示字段。已保存的密码和私钥口令始终留在后端。
function credentialPrompt(payload) {
  const { title, endpoint, authMode, key, retry, canRemember, hasSaved, prompt, fingerprint } = payload;
  if (typeof title !== 'string' || typeof endpoint !== 'string' || !endpoint.trim() ||
      ![undefined, 'manual', 'agent', 'interactive', 'challenge'].includes(authMode)) throw new Error('Invalid credential prompt');
  const result = { mode: 'credential', title, endpoint, authMode, key: key === true, retry: retry === true };
  if (authMode === 'manual') {
    result.canRemember = canRemember === true;
    result.hasSaved = hasSaved === true;
  } else if (authMode === 'agent') {
    if (typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{1,100}={0,2}$/.test(fingerprint)) throw new Error('Invalid SSH agent fingerprint');
    result.fingerprint = fingerprint;
  } else if (authMode === 'challenge') {
    const question = typeof prompt === 'string' ? prompt.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim() : '';
    if (!question || question.length > 2048) throw new Error('Invalid challenge prompt');
    result.prompt = question;
  }
  return result;
}

function validPromptReply(payload, value) {
  if (value === null) return true;
  if (payload.mode === 'exit') return value === 'confirm';
  if (!payload.authMode) return typeof value === 'string' && value.length <= 65536;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const { secret, remember, useSaved } = value;
  if (typeof secret !== 'string' || secret.length > 65536 || typeof remember !== 'boolean' || typeof useSaved !== 'boolean') return false;
  if (payload.authMode === 'manual') {
    if (useSaved) return payload.hasSaved && !remember && !secret;
    return !remember || (payload.canRemember && secret.length > 0);
  }
  return !remember && !useSaved && (payload.authMode === 'challenge' || !secret);
}

function styledPrompt(payload) {
  const generation = credentialGeneration;
  return enqueuePrompt(() => new Promise((resolve, reject) => {
    const exit = payload.mode === 'exit';
    if (!exit && generation !== credentialGeneration) return resolve(null);
    const height = exit ? 400 : payload.authMode === 'interactive' ? 325 : payload.authMode === 'agent' ? 390 :
      payload.authMode === 'challenge' ? 490 : payload.hasSaved ? 450 : 420;
    const window = new BrowserWindow({
      width: 460, height, useContentSize: !exit, resizable: false, minimizable: false, maximizable: false,
      parent: mainWindow, modal: true, show: false, title: payload.title || 'TermLume', backgroundColor: '#1e2030',
      webPreferences: { preload: path.join(__dirname, 'credential-preload.cjs'), additionalArguments: ['--termlume-language=' + language], contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false, webviewTag: false, spellcheck: false }
    });
    secureWindow(window);
    const contentsId = window.webContents.id;
    prompts.set(contentsId, { window, payload: { ...payload, language }, resolve });
    window.once('closed', () => { prompts.delete(contentsId); resolve(null); });
    window.once('ready-to-show', () => { if (!window.isDestroyed()) window.show(); });
    window.loadURL(credentialUrl).catch(() => {
      reject(new DesktopError('原生操作失败或已取消。'));
      if (!window.isDestroyed()) window.close();
    });
  }));
}

ipcMain.handle('termlume:promptInit', event => {
  const prompt = prompts.get(event.sender.id);
  if (!prompt || !trustedFrame(event, prompt.window.webContents, credentialUrl)) throw new Error('Untrusted prompt');
  return prompt.payload;
});
ipcMain.handle('termlume:promptSubmit', (event, value) => {
  const prompt = prompts.get(event.sender.id);
  if (!prompt || !trustedFrame(event, prompt.window.webContents, credentialUrl)) throw new Error('Untrusted prompt');
  if (!validPromptReply(prompt.payload, value)) throw new Error('Invalid credential');
  prompts.delete(event.sender.id);
  prompt.resolve(value);
  prompt.window.close();
});

function refreshMenu() {
  const mac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ label: 'TermLume', submenu: [
      { label: text('关于 TermLume', 'About TermLume'), click: () => dialog.showMessageBox(mainWindow, { title: 'TermLume', message: `TermLume ${app.getVersion()}`, detail: 'SSH / SFTP', buttons: [text('关闭', 'Close')] }) },
      { type: 'separator' }, { role: 'hide', label: text('隐藏 TermLume', 'Hide TermLume') }, { role: 'hideOthers', label: text('隐藏其他应用', 'Hide Others') }, { role: 'unhide', label: text('显示全部', 'Show All') },
      { type: 'separator' }, { label: text('退出 TermLume', 'Quit TermLume'), accelerator: 'Command+Q', click: () => app.quit() }
    ] }] : []),
    { label: text('编辑', 'Edit'), submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: text('窗口', 'Window'), submenu: [{ role: 'minimize' }, { role: 'togglefullscreen' }] }
  ]));
}

async function hostRequest(operation, payload = {}) {
  if (closed || !mainWindow || mainWindow.isDestroyed()) return null;
  switch (operation) {
    case 'openBrowser': await shell.openExternal(authorizationUrl(payload.url)); return true;
    case 'openRelease': await shell.openExternal(releaseUrl(payload.tag)); return true;
    case 'openFeedback': await shell.openExternal('https://github.com/JasonZcl/TermLume/issues/new'); return true;
    case 'copy': return timedClipboard.copy(payload.text, payload.clearAfter);
    case 'paste': return clipboard.readText();
    case 'pickKey': return enqueuePrompt(async () => {
      const selected = await dialog.showOpenDialog(mainWindow, { title: text('选择 SSH 私钥', 'Select an SSH private key'), properties: ['openFile', 'showHiddenFiles'] });
      return selected.canceled ? null : selected.filePaths[0];
    });
    case 'credential': return styledPrompt(credentialPrompt(payload));
    case 'pickFolder': return enqueuePrompt(async () => {
      const result = await dialog.showOpenDialog(mainWindow, { title: payload.title, properties: ['openDirectory'] });
      return result.canceled ? null : result.filePaths[0];
    });
    case 'importWorkspace': return enqueuePrompt(async () => {
      const result = await dialog.showOpenDialog(mainWindow, { title: payload.title, properties: ['openFile'], filters: [{ name: 'TermLume JSON', extensions: ['json'] }] });
      return result.canceled ? null : result.filePaths[0];
    });
    case 'exportWorkspace': case 'exportLogs': case 'exportDiagnostics': return enqueuePrompt(async () => {
      const result = await dialog.showSaveDialog(mainWindow, { title: payload.title, defaultPath: payload.name, filters: [{ name: 'JSON', extensions: ['json'] }] });
      return result.canceled ? null : result.filePath;
    });
    case 'trustHost': case 'securityNotice': return enqueuePrompt(async () => {
      const trust = operation === 'trustHost';
      const result = await dialog.showMessageBox(mainWindow, { type: trust ? 'warning' : 'error', title: payload.title, message: payload.title, detail: payload.message, buttons: trust ? [text('取消连接', 'Cancel connection'), text('信任并连接', 'Trust and connect')] : [text('关闭', 'Close')], defaultId: 0, cancelId: 0, noLink: true });
      return trust && result.response === 1;
    });
    default: throw new Error('Unknown native operation');
  }
}

function desktopHandler(handle) {
  return async (event, message, ...args) => {
    requireMain(event);
    try {
      if (closing || closed) throw new DesktopError('应用正在退出。');
      return await handle(message, ...args);
    } catch (error) { return failureReply(message, error); }
  };
}

ipcMain.handle('termlume:request', desktopHandler(async message => {
  const request = validateRequest(message);
  let result;
  switch (request.op) {
    case 'window':
      switch (request.payload.action) {
        case 'minimize': mainWindow.minimize(); break;
        case 'maximize': mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); break;
        case 'close': void requestClose(); break;
        case 'state': break;
        default: throw new DesktopError('桌面请求无效。');
      }
      result = { maximized: mainWindow.isMaximized() }; break;
    default: return backend.request(request);
  }
  return { type: 'reply', id: request.id, ok: true, result };
}));

ipcMain.handle('termlume:drop', desktopHandler(async (message, paths) => {
  const request = validateRequest(message, true);
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 100 || paths.some(value => typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0'))) throw new DesktopError('无法读取拖入的本地文件，请从资源管理器拖入普通文件。');
  return backend.request(request, paths);
}));

async function requestClose() {
  if (closing || closed) return;
  closing = true;
  try {
    const status = await backend.request({ id: 'exit-status', op: 'status', payload: {} });
    if (!status.ok) throw new Error(status.error);
    if (status.result.ssh || status.result.sftp || status.result.transfers) {
      const confirmed = await styledPrompt({ mode: 'exit', title: text('退出 TermLume？', 'Quit TermLume?'), status: status.result });
      if (confirmed !== 'confirm') return;
    }
    // Allow the backend's bounded 15-second token rotation to finish saving before termination.
    const timeout = setTimeout(() => backend.child.kill(), 20000);
    try { await backend.close(); } finally { clearTimeout(timeout); }
    closed = true;
    mainWindow.destroy();
    app.quit();
  } catch {
    if (!backend.stopped) {
      await dialog.showMessageBox(mainWindow, { type: 'error', message: text('无法安全退出，请稍后重试。', 'Unable to quit safely. Please try again.'), buttons: [text('关闭', 'Close')] });
      return;
    }
    closed = true;
    mainWindow.destroy();
    app.quit();
  } finally { if (!closed) closing = false; }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  process.once('uncaughtException', () => fatalError(text('TermLume 遇到意外错误，请重新打开应用。', 'TermLume encountered an unexpected error. Please restart the app.')));
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
  app.on('activate', () => { if (mainWindow && !mainWindow.isDestroyed()) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
  app.on('will-quit', timedClipboard.clear);
  app.on('before-quit', event => { if (!closed && mainWindow) { event.preventDefault(); void requestClose(); } });
  app.on('window-all-closed', () => { if (closed) app.quit(); });
  app.whenReady().then(async () => {
    const webRoot = app.isPackaged ? path.join(process.resourcesPath, 'Web') : path.resolve(__dirname, '../TermLume.Windows/Web');
    protocol.handle('termlume', async request => {
      try { return await net.fetch(pathToFileURL(resourcePath(request.url, webRoot, __dirname)).toString()); }
      catch { return new Response(text('未找到资源。', 'Resource not found.'), { status: 404 }); }
    });
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.on('will-download', event => event.preventDefault());
    mainWindow = new BrowserWindow({
      width: 1280, height: 820, minWidth: 880, minHeight: 600, title: 'TermLume', backgroundColor: '#1c1d2b', show: false,
      ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 17 } } : { frame: false }),
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false, webviewTag: false, spellcheck: false, navigateOnDragDrop: false }
    });
    secureWindow(mainWindow);
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      const system = input.meta && ['q', 'h', 'm'].includes(input.key.toLowerCase());
      mainWindow.webContents.setIgnoreMenuShortcuts(!system && !editingText && (input.meta || input.control));
    });
    mainWindow.on('close', event => { if (!closed) { event.preventDefault(); void requestClose(); } });
    for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) mainWindow.on(event, () => {
      mainWindow.webContents.send('termlume:event', { type: 'windowState', maximized: mainWindow.isMaximized(), fullscreen: mainWindow.isFullScreen() });
    });
    mainWindow.webContents.on('render-process-gone', () => fatalError(text('工作区窗口意外关闭，请重新打开 TermLume。', 'The workspace window closed unexpectedly. Restart TermLume.')));
    const runtime = `${process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`;
    const executable = path.join(app.isPackaged ? path.join(process.resourcesPath, 'backend') : path.join(__dirname, 'backend', runtime), process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');
    if (!fs.existsSync(executable)) return fatalError(text('未找到 SSH 服务，请重新安装 TermLume。', 'The SSH service is missing. Reinstall TermLume.'));
    backend = new Backend(executable, dataDirectory, message => {
      if (message.type === 'workspaceAccessLost' ||
          (message.type === 'authenticationChanged' && message.authentication?.isAuthenticated === false)) {
        // backend.cjs 在微任务中派发 hostRequest。同一批到达的凭据请求也必须按原顺序失效。
        queueMicrotask(invalidateCredentials);
      }
      if (!closed && !mainWindow.isDestroyed()) mainWindow.webContents.send('termlume:event', message);
    }, hostRequest, () => {
      if (!closing) fatalError(text('SSH 服务意外退出，请重新打开 TermLume。', 'The SSH service stopped unexpectedly. Restart TermLume.'));
    });
    await backend.ready;
    refreshMenu();
    mainWindow.once('ready-to-show', () => mainWindow.show());
    await mainWindow.loadURL(pageUrl);
  }).catch(() => fatalError(text('TermLume 启动失败。请重新打开应用，若仍失败请检查安装文件。', 'TermLume could not start. Restart the app. If the problem persists, check the installation.')));
}
