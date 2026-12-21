'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const listeners = new Set();
const emit = message => { for (const listener of listeners) listener({ data: message }); };
const failure = (request, key) => emit({ type: 'reply', id: request?.id, ok: false, error: key });
async function invoke(channel, request, ...args) {
  let reply;
  try { reply = await ipcRenderer.invoke(channel, request, ...args); }
  catch { return failure(request, '无法与桌面服务通信，请重新打开 TermLume。'); }
  emit(reply);
}
ipcRenderer.on('termlume:event', (_event, message) => emit(message));
// 以页面实际应用的语言为准，覆盖同步切换、退出登录及语言包加载失败时的回退。
document.addEventListener('DOMContentLoaded', () => {
  const notify = () => ipcRenderer.send('termlume:language', document.documentElement.lang);
  new MutationObserver(notify).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  if (document.documentElement.lang === 'en') notify();
});
const notifyFocus = () => ipcRenderer.send('termlume:textInput', Boolean(document.activeElement?.matches('input, select, [contenteditable="true"], textarea:not(.xterm-helper-textarea)')));
document.addEventListener('focusin', notifyFocus);
document.addEventListener('focusout', () => queueMicrotask(notifyFocus));

contextBridge.exposeInMainWorld('termlume', {
  platform: process.platform,
  postMessage(request) {
    void invoke('termlume:request', request);
  },
  postMessageWithAdditionalObjects(request, objects) {
    try {
      if (!Array.isArray(objects) || !objects.length || objects.length > 100) return failure(request, '请拖入普通文件，队列最多 100 个活动任务。');
      const paths = objects.map(file => webUtils.getPathForFile(file));
      if (paths.some(value => !value)) return failure(request, '无法读取拖入的本地文件，请从资源管理器拖入普通文件。');
      void invoke('termlume:drop', request, paths);
    } catch { failure(request, '无法读取拖入的本地文件，请从资源管理器拖入普通文件。'); }
  },
  addEventListener(type, listener) { if (type === 'message' && typeof listener === 'function') listeners.add(listener); },
  removeEventListener(type, listener) { if (type === 'message') listeners.delete(listener); }
});
