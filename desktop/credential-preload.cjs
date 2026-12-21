'use strict';

const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('credential', {
  language: process.argv.includes('--termlume-language=en') ? 'en' : 'zh-CN',
  initialize: () => ipcRenderer.invoke('termlume:promptInit'),
  submit: value => ipcRenderer.invoke('termlume:promptSubmit', value)
});
