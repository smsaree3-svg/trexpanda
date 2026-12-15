'use strict';

// Minimal bridge for the suggestion popup. It receives the list of matches and
// the highlighted row (moved with the arrow keys in the main process), and tells
// the main process which row was hovered or clicked.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('suggest', {
  onData: (cb) => ipcRenderer.on('suggest-data', (_e, data) => cb(data)),
  onActive: (cb) => ipcRenderer.on('suggest-active', (_e, index, extra) => cb(index, extra || {})),
  hover: (index) => ipcRenderer.send('suggest-hover', index),
  pick: (trigger) => ipcRenderer.send('suggest-pick', trigger),
  dismiss: () => ipcRenderer.send('suggest-dismiss'),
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
