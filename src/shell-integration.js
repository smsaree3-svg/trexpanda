'use strict';

/**
 * Right-click integrations that start a new snippet:
 *
 *  - File Explorer (Windows): right-click a file -> "Trexpanda" submenu with
 *    "Create snippet from this file" and "Open Trexpanda". Written per user
 *    under HKCU, so it needs no admin rights, and it is re-applied at every start
 *    (also after auto-updates). The uninstaller removes it (build/installer.nsh).
 *  - trexpanda:// links: the Chrome/Edge extension (browser-extension/) opens
 *    trexpanda://new-snippet?text=... when the user right-clicks selected text.
 *    A link only ever OPENS the New snippet editor with text filled in; nothing
 *    is saved until the user adds a trigger and presses Save.
 *
 * Pure helpers here are unit-tested; main.js does the wiring.
 */

const path = require('path');

const MENU_KEY = 'HKCU\\Software\\Classes\\*\\shell\\Trexpanda';
const FILE_FLAG = '--new-snippet-from-file';
const OPEN_FLAG = '--open';
const PROTOCOL = 'trexpanda';

/** reg.exe argument lists that create the Explorer submenu for this exe. */
function explorerMenuCommands(exePath) {
  const exe = '"' + exePath + '"';
  const create = MENU_KEY + '\\shell\\a_create';
  const open = MENU_KEY + '\\shell\\b_open';
  return [
    ['add', MENU_KEY, '/v', 'MUIVerb', '/d', 'Trexpanda', '/f'],
    ['add', MENU_KEY, '/v', 'Icon', '/d', exePath + ',0', '/f'],
    ['add', MENU_KEY, '/v', 'SubCommands', '/d', '', '/f'],
    ['add', create, '/v', 'MUIVerb', '/d', 'Create snippet from this file', '/f'],
    // One snippet comes from one file: only offer it when a single file is
    // selected, so a big selection never starts the app once per file.
    ['add', create, '/v', 'MultiSelectModel', '/d', 'Single', '/f'],
    ['add', create + '\\command', '/ve', '/d', exe + ' ' + FILE_FLAG + ' "%1"', '/f'],
    ['add', open, '/v', 'MUIVerb', '/d', 'Open Trexpanda', '/f'],
    ['add', open, '/v', 'Icon', '/d', exePath + ',0', '/f'],
    ['add', open + '\\command', '/ve', '/d', exe + ' ' + OPEN_FLAG, '/f'],
  ];
}

// Windows 11 only: this (empty) key makes Explorer show the full Windows 10-style
// right-click menu everywhere, so "Trexpanda" appears without "Show more
// options". It changes the menu for every app on the PC, so it is an opt-in
// setting, never switched on by itself. Explorer must restart to pick it up.
const FULL_MENU_KEY = 'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}';

function fullMenuCommands(on) {
  return on
    ? [['add', FULL_MENU_KEY + '\\InprocServer32', '/ve', '/d', '', '/f']]
    : [['delete', FULL_MENU_KEY, '/f']];
}

/** "10.0.22631" -> true (Windows 11 is build 22000 and later). */
function isWindows11(platform, release) {
  if (platform !== 'win32') return false;
  const build = parseInt(String(release || '').split('.')[2], 10);
  return build >= 22000;
}

function explorerMenuRemoveCommand() {
  return ['delete', MENU_KEY, '/f'];
}

/**
 * What a launch (first start or a second instance) asks for:
 *   { kind: 'file', path } | { kind: 'link', text, html } | { kind: 'open' } | null
 */
function parseLaunch(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const i = args.indexOf(FILE_FLAG);
  if (i >= 0 && args[i + 1]) return { kind: 'file', path: args[i + 1] };
  const link = args.find((a) => typeof a === 'string' && a.toLowerCase().startsWith(PROTOCOL + '://'));
  if (link) return parseLink(link);
  if (args.includes(OPEN_FLAG)) return { kind: 'open' };
  return null;
}

/** trexpanda://new-snippet?text=...  ->  { kind:'link', text } (or { kind:'open' }). */
function parseLink(url) {
  let u;
  try { u = new URL(url); } catch (_) { return { kind: 'open' }; }
  const action = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase().replace(/\/+$/, '');
  if (action !== 'new-snippet') return { kind: 'open' };
  if (u.searchParams.get('from') === 'clipboard') return { kind: 'clipboard' };
  const text = (u.searchParams.get('text') || '').slice(0, MAX_TEXT);
  return { kind: 'link', text };
}

// Same cap as attachments: snippets are stored and synced as one row.
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TEXT = 200000;

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yml', '.yaml', '.log',
  '.ini', '.cfg', '.conf', '.js', '.ts', '.py', '.sql', '.sh', '.bat', '.ps1', '.css', '.eml', '.vcf', '.text']);
const HTML_EXT = new Set(['.html', '.htm']);
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' };
const FILE_MIME = { '.pdf': 'application/pdf', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.zip': 'application/zip' };

function looksLikeText(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

/**
 * Turn a right-clicked file into New-snippet prefill:
 *   text files  -> the snippet text
 *   .html       -> rich text
 *   images/other files (<= 1 MB) -> an attachment the snippet inserts
 * Returns { text, html, attachment, hint }.
 */
function fileToPrefill(filePath, fsMod) {
  const fs = fsMod || require('fs');
  const name = path.basename(filePath);
  let st;
  try { st = fs.statSync(filePath); } catch (_) {
    return { text: '', html: '', attachment: null, hint: 'Could not open ' + name + '.' };
  }
  if (!st.isFile()) return { text: '', html: '', attachment: null, hint: name + ' is a folder, not a file. Right-click a file instead.' };
  if (st.size > MAX_FILE_BYTES) {
    return { text: '', html: '', attachment: null, hint: name + ' is too large for a snippet (max 1 MB).' };
  }
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(name).toLowerCase();
  if (HTML_EXT.has(ext)) return { text: '', html: stripBom(buf.toString('utf8')), attachment: null, hint: '' };
  if (TEXT_EXT.has(ext) || (!IMAGE_MIME[ext] && !FILE_MIME[ext] && looksLikeText(buf))) {
    return { text: stripBom(decodeText(buf)), html: '', attachment: null, hint: '' };
  }
  const mime = IMAGE_MIME[ext] || FILE_MIME[ext] || 'application/octet-stream';
  return {
    text: '', html: '',
    attachment: { type: IMAGE_MIME[ext] ? 'image' : 'file', name, mime, data: buf.toString('base64') },
    hint: '',
  };
}

function decodeText(buf) {
  // Notepad's "Unicode" is UTF-16 LE with a BOM.
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
  return buf.toString('utf8');
}
function stripBom(s) { return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s; }

module.exports = {
  MENU_KEY, FULL_MENU_KEY, fullMenuCommands, isWindows11, FILE_FLAG, OPEN_FLAG, PROTOCOL, MAX_FILE_BYTES,
  explorerMenuCommands, explorerMenuRemoveCommand, parseLaunch, parseLink, fileToPrefill,
};
