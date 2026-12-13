'use strict';

// Right-click integrations: File Explorer submenu, trexpanda:// links from the
// browser extension, and turning a right-clicked file into a new snippet.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sh = require('../src/shell-integration');
const ext = require('../browser-extension/background.js');

let n = 0;
function t(name, fn) { fn(); n++; console.log('  ok  ' + name); }

t('Explorer submenu: per-user keys, Trexpanda submenu with two items', () => {
  const cmds = sh.explorerMenuCommands('C:\\Program Files\\Trexpanda\\Trexpanda.exe');
  for (const c of cmds) {
    assert.strictEqual(c[0], 'add');
    assert(c[1].startsWith('HKCU\\Software\\Classes\\*\\shell\\Trexpanda'), 'only HKCU, no admin rights');
    assert.strictEqual(c[c.length - 1], '/f');
  }
  const flat = cmds.map((c) => c.join(' ')).join('\n');
  assert(flat.includes('/v MUIVerb /d Trexpanda'));
  assert(flat.includes('/v SubCommands /d '));
  assert(flat.includes('Create snippet from this file'));
  assert(flat.includes('Open Trexpanda'));
  const create = cmds.find((c) => c[1].endsWith('a_create\\command'));
  assert.strictEqual(create[create.length - 2], '"C:\\Program Files\\Trexpanda\\Trexpanda.exe" --new-snippet-from-file "%1"');
  assert.deepStrictEqual(sh.explorerMenuRemoveCommand(), ['delete', 'HKCU\\Software\\Classes\\*\\shell\\Trexpanda', '/f']);
});

t('Explorer item only for a single file (no app start per file)', () => {
  const cmds = sh.explorerMenuCommands('C:\\T\\Trexpanda.exe');
  assert(cmds.some((c) => c[1].endsWith('a_create') && c.includes('MultiSelectModel') && c.includes('Single')));
});

t('Windows 11 full menu: opt-in key on, whole key off; only on Windows 11', () => {
  assert.deepStrictEqual(sh.fullMenuCommands(true),
    [['add', 'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\\InprocServer32', '/ve', '/d', '', '/f']]);
  assert.deepStrictEqual(sh.fullMenuCommands(false),
    [['delete', 'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}', '/f']]);
  assert.strictEqual(sh.isWindows11('win32', '10.0.22631'), true);
  assert.strictEqual(sh.isWindows11('win32', '10.0.19045'), false);
  assert.strictEqual(sh.isWindows11('darwin', '23.1.0'), false);
  const store = require('fs').readFileSync(require('path').join(__dirname, '../src/store.js'), 'utf8');
  assert(/fullContextMenu: false/.test(store), 'never on by default');
});

t('launch arguments: file, link, open, nothing', () => {
  assert.deepStrictEqual(sh.parseLaunch(['Trexpanda.exe', '--new-snippet-from-file', 'C:\\a b\\note.txt']),
    { kind: 'file', path: 'C:\\a b\\note.txt' });
  assert.deepStrictEqual(sh.parseLaunch(['Trexpanda.exe', '--open']), { kind: 'open' });
  assert.deepStrictEqual(sh.parseLaunch(['Trexpanda.exe', 'trexpanda://new-snippet?text=Hi%0Athere']),
    { kind: 'link', text: 'Hi\nthere' });
  assert.deepStrictEqual(sh.parseLaunch(['Trexpanda.exe', 'trexpanda://new-snippet/?text=x']), { kind: 'link', text: 'x' });
  assert.strictEqual(sh.parseLaunch(['Trexpanda.exe', '--hidden']), null);
  assert.strictEqual(sh.parseLaunch(undefined), null);
});

t('links only ever open the editor (unknown actions just open the app)', () => {
  assert.deepStrictEqual(sh.parseLink('trexpanda://delete-everything?x=1'), { kind: 'open' });
  assert.deepStrictEqual(sh.parseLink('trexpanda://new-snippet?from=clipboard'), { kind: 'clipboard' });
  assert.deepStrictEqual(sh.parseLink('not a url'), { kind: 'open' });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tx-shell-'));
const file = (name, data) => { const p = path.join(tmp, name); fs.writeFileSync(p, data); return p; };

t('text file becomes the snippet text', () => {
  const r = sh.fileToPrefill(file('addr.txt', '\ufeff12 Main St\nPune'));
  assert.strictEqual(r.text, '12 Main St\nPune');
  assert.strictEqual(r.attachment, null);
});

t('Notepad "Unicode" (UTF-16) text file is read correctly', () => {
  const r = sh.fileToPrefill(file('u16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello', 'utf16le')])));
  assert.strictEqual(r.text, 'Hello');
});

t('html file becomes rich text', () => {
  assert.strictEqual(sh.fileToPrefill(file('sig.html', '<b>Harshil</b>')).html, '<b>Harshil</b>');
});

t('image becomes an image attachment', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0]);
  const r = sh.fileToPrefill(file('logo.png', png));
  assert.deepStrictEqual(r.attachment, { type: 'image', name: 'logo.png', mime: 'image/png', data: png.toString('base64') });
});

t('pdf / unknown binary becomes a file attachment', () => {
  assert.strictEqual(sh.fileToPrefill(file('menu.pdf', '%PDF-1.4\0\0')).attachment.type, 'file');
  assert.strictEqual(sh.fileToPrefill(file('blob.bin', Buffer.from([1, 0, 2, 0]))).attachment.mime, 'application/octet-stream');
});

t('too large, missing file and folder say why', () => {
  assert(/too large/.test(sh.fileToPrefill(file('big.txt', Buffer.alloc(sh.MAX_FILE_BYTES + 1, 97))).hint));
  assert(/Could not open/.test(sh.fileToPrefill(path.join(tmp, 'nope.txt')).hint));
  assert(/folder/.test(sh.fileToPrefill(tmp).hint));
});

t('browser extension: link round-trips through the app parser', () => {
  const text = 'Hi Priya,\nThanks & regards — Harshil ✓ 100%';
  assert.deepStrictEqual(sh.parseLaunch(['x', ext.buildLink(text)]), { kind: 'link', text });
  assert.strictEqual(ext.buildLink('a'.repeat(ext.MAX_LINK)), null, 'long text goes through the clipboard');
});

t('browser extension manifest: right-click only, no site access', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '../browser-extension/manifest.json'), 'utf8'));
  assert.strictEqual(m.manifest_version, 3);
  assert.deepStrictEqual(m.permissions.sort(), ['activeTab', 'contextMenus', 'scripting']);
  assert(!m.host_permissions && !m.content_scripts);
  for (const p of Object.values(m.icons)) assert(fs.existsSync(path.join(__dirname, '../browser-extension', p)));
});

t('installer removes the menu and link handler on uninstall, not on update', () => {
  const nsh = fs.readFileSync(path.join(__dirname, '../build/installer.nsh'), 'utf8');
  assert(/customUnInstall/.test(nsh) && /isUpdated/.test(nsh));
  assert(nsh.includes('Software\\Classes\\*\\shell\\Trexpanda') && nsh.includes('Software\\Classes\\trexpanda'));
  const pkg = require('../package.json');
  assert(!pkg.build.nsis.include, 'electron-builder picks up build/installer.nsh by itself');
  assert.deepStrictEqual(pkg.build.protocols[0].schemes, ['trexpanda']);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nshell-integration: ${n} passed`);
