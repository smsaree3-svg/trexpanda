#!/usr/bin/env node
'use strict';
// Renders every email with sample data into a folder (default: ./email-previews) so you
// can open them in a browser. Usage: node scripts/preview-emails.js [folder]
const fs = require('fs');
const path = require('path');
const T = require('../docs/console-07661f9816/email-templates.js');
const out = path.resolve(process.argv[2] || 'email-previews');
fs.mkdirSync(out, { recursive: true });
let index = '<!DOCTYPE html><meta charset="utf-8"><title>Trexpanda emails</title><body style="font-family:Segoe UI,Arial;padding:20px"><h1>Trexpanda emails</h1><ol>';
for (const k of T.kinds) {
  const r = T.render(k, JSON.parse(JSON.stringify(T.samples[k] || {})));
  fs.writeFileSync(path.join(out, k + '.html'), r.html);
  fs.writeFileSync(path.join(out, k + '.txt'), 'Subject: ' + r.subject + '\n\n' + r.text);
  index += '<li><a href="' + k + '.html">' + T.esc(r.subject) + '</a> <small>(' + k + ', from ' + r.from + ', <a href="' + k + '.txt">text</a>)</small></li>';
}
const auth = T.authTemplates();
for (const k of Object.keys(auth)) {
  fs.writeFileSync(path.join(out, 'auth-' + k + '.html'), auth[k].html);
  index += '<li><a href="auth-' + k + '.html">' + T.esc(auth[k].subject) + '</a> <small>(sign-in email)</small></li>';
}
fs.writeFileSync(path.join(out, 'index.html'), index + '</ol></body>');
console.log('Open ' + path.join(out, 'index.html'));
