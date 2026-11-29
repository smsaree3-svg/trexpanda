'use strict';

const crypto = require('crypto');
const { redact } = require('./redact');

/**
 * A stable identity for "the same bug": the error kind, the message with its
 * variable parts (numbers, quoted values, ids, paths) removed, and the top stack
 * frame's file and function — without line numbers, so the same bug in the next
 * version still matches (that is how a recurrence after a fix is recognised).
 */
function normalizeMessage(msg) {
  return redact(String(msg || ''))
    .split('\n')[0]
    .replace(/(["'`]).*?\1/g, '?')
    .replace(/\b0x[0-9a-f]+\b/gi, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function topFrame(stack) {
  const lines = String(stack || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('at '));
  for (const l of lines) {
    if (/node:internal|internal\/|node_modules[\\/]electron[\\/]/.test(l)) continue;
    const fn = (l.match(/^at (?:async )?([^\s(]+) \(/) || [])[1] || '<anonymous>';
    const file = (l.match(/([^\\/():]+\.(?:js|ts|mjs|cjs|html))(?:\?[^:)]*)?:\d+/) || [])[1] || '';
    return fn + '@' + file;
  }
  return '';
}

function fingerprint(kind, message, stack) {
  const basis = [String(kind || ''), normalizeMessage(message), topFrame(stack)].join('|');
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

module.exports = { fingerprint, normalizeMessage, topFrame };
