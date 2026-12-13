'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Minimal, explicit bridge — the renderer never gets raw Node/Electron access.
contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('get-state'),
  openAccessibilitySettings: () => ipcRenderer.invoke('open-accessibility-settings'),
  savePersonal: (list) => ipcRenderer.invoke('save-personal', list),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  syncNow: () => ipcRenderer.invoke('sync-now'),
  publishLibrary: (folder) => ipcRenderer.invoke('publish-library', folder),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  onState: (cb) => ipcRenderer.on('state', (_e, state) => cb(state)),
  // "Create snippet from selection": text to fill into a new snippet.
  onPrefillSnippet: (cb) => ipcRenderer.on('prefill-snippet', (_e, p) => cb(p)),
  checkUpdates: () => ipcRenderer.invoke('check-updates'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  onMenu: (cb) => ipcRenderer.on('menu-action', (_e, action) => cb(action)),

  // Cloud accounts / friends / sharing. Every call funnels through one channel
  // and returns { ok, data } | { ok:false, error } so the renderer has a single
  // error-handling shape.
  cloud: {
    call: (method, ...args) => ipcRenderer.invoke('cloud', { method, args }),
    onChange: (cb) => ipcRenderer.on('cloud-change', () => cb()),
  },
});

// Errors in this window go to the main process's error monitor (Help & support).
// Only the error itself is sent — never page content or what the user typed.
window.addEventListener('error', (e) => {
  try { ipcRenderer.send('support-error', { message: String(e.message || ''), stack: (e.error && e.error.stack) || ((e.filename || '') + ':' + (e.lineno || 0)), source: e.filename || '' }); } catch (_) {}
});
window.addEventListener('unhandledrejection', (e) => {
  try {
    const r = e.reason;
    ipcRenderer.send('support-error', { message: r && r.message ? (r.name ? r.name + ': ' : '') + r.message : String(r), stack: (r && r.stack) || '', source: 'promise' });
  } catch (_) {}
});
