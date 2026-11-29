'use strict';

// Bridge for the fill-in fields prompt. It receives the list of fields to ask
// for and returns the user's values (or a cancel) to the main process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fill', {
  onData: (cb) => ipcRenderer.on('fill-data', (_e, data) => cb(data)),
  submit: (values) => ipcRenderer.send('fill-submit', values),
  cancel: () => ipcRenderer.send('fill-cancel'),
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
