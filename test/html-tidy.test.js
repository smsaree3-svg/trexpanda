'use strict';

// Text copied from chat/mail apps (Teams, Outlook...) carries layout: empty
// blocks, margins, heights. In the snippet editor that was a blank gap above the
// text that Backspace could not remove. src/renderer/html-tidy.js drops it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('../src/renderer/html-tidy');

// A tiny DOM: enough for tidyTree (childNodes, removeChild, textContent,
// attributes, querySelector(All)).
function el(tag, attrs, kids) {
  const n = { nodeType: 1, tagName: tag.toUpperCase(), childNodes: [], attrs: { ...(attrs || {}) } };
  n.removeChild = (c) => { n.childNodes.splice(n.childNodes.indexOf(c), 1); };
  Object.defineProperty(n, 'attributes', { get: () => Object.entries(n.attrs).map(([name, value]) => ({ name, value })) });
  n.setAttribute = (k, v) => { n.attrs[k] = v; };
  n.removeAttribute = (k) => { delete n.attrs[k]; };
  Object.defineProperty(n, 'textContent', { get: () => n.childNodes.map((c) => c.textContent).join('') });
  const all = () => n.childNodes.filter((c) => c.nodeType === 1).flatMap((c) => [c, ...c.querySelectorAll('*')]);
  n.querySelectorAll = () => all();
  n.querySelector = (sel) => all().find((c) => sel.split(',').map((s) => s.trim().toUpperCase()).includes(c.tagName)) || null;
  for (const k of kids || []) n.childNodes.push(k);
  return n;
}
const txt = (s) => ({ nodeType: 3, textContent: s });
const comment = (s) => ({ nodeType: 8, textContent: s });
function html(n) {
  if (n.nodeType === 3) return n.textContent;
  if (n.nodeType === 8) return '<!--' + n.textContent + '-->';
  const a = Object.entries(n.attrs).map(([k, v]) => ' ' + k + '="' + v + '"').join('');
  return '<' + n.tagName.toLowerCase() + a + '>' + n.childNodes.map(html).join('') + '</' + n.tagName.toLowerCase() + '>';
}
const inner = (n) => n.childNodes.map(html).join('');

let n = 0;
function t(name, fn) { fn(); n++; console.log('  ok  ' + name); }

t('Teams-style copy: blank blocks, margins and heights above the text are removed', () => {
  const body = el('body', {}, [
    comment('StartFragment'),
    el('div', { style: 'height:auto;margin-top:20px;padding:12px 0', class: 'ui-chat__message' }, [
      el('p', { style: 'margin:0 0 16px' }, [txt(' ')]),
      el('div', {}, [el('br')]),
      el('p', { style: 'font-family:Segoe UI;margin-top:24px' }, [txt('\n  He clearly asked me '), el('b', {}, [txt('cover')])]),
      el('div', {}, [el('br')]),
    ]),
    comment('EndFragment'),
  ]);
  T.tidyTree(body);
  assert.strictEqual(inner(body), '<div><p>He clearly asked me <b>cover</b></p></div>');
});

t('formatting people mean is kept (bold, colour, underline, links, images)', () => {
  assert.strictEqual(T.filterStyle('font-weight:700; margin:0; color:#c00; font-size:14px; text-decoration:underline'),
    'font-weight:700; color:#c00; text-decoration:underline');
  assert.strictEqual(T.filterStyle('font-weight:normal;font-style:normal;background-color:transparent;color:inherit'), '');
  const body = el('body', {}, [el('div', {}, [el('img', { src: 'data:image/png;base64,AA', width: '400' })]), el('a', { href: 'https://x.y', 'data-tid': '1' }, [txt('link')])]);
  T.tidyTree(body);
  assert.strictEqual(inner(body), '<div><img src="data:image/png;base64,AA"></img></div><a href="https://x.y">link</a>');
});

t('blank lines at the end are removed too, inner line breaks stay', () => {
  const body = el('body', {}, [el('p', {}, [txt('one')]), el('br'), el('p', {}, [txt('two')]), el('p', {}, [txt(' ')]), el('br'), txt('\n')]);
  T.tidyTree(body);
  assert.strictEqual(inner(body), '<p>one</p><br></br><p>two</p>');
});

t('plain text: blank lines at the start/end trimmed, inner lines kept', () => {
  assert.strictEqual(T.trimText('\r\n\r\n  \nHello\r\n\r\nWorld\n\n  '), 'Hello\n\nWorld');
  assert.strictEqual(T.trimText('  indented first line'), '  indented first line');
});

t('the window loads html-tidy.js before renderer.js and uses it for selection and paste', () => {
  const page = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  assert(page.indexOf('<script src="html-tidy.js"></script>') >= 0);
  assert(page.indexOf('html-tidy.js') < page.indexOf('<script src="renderer.js"></script>'));
  const r = fs.readFileSync(path.join(__dirname, '../src/renderer/renderer.js'), 'utf8');
  assert.strictEqual((r.match(/HtmlTidy\.tidyHtml\(sanitizeHtml\(/g) || []).length, 2, 'prefill + paste');
  assert(/HtmlTidy\.trimText\(/.test(r));
});

console.log(`\nhtml-tidy: ${n} passed`);
