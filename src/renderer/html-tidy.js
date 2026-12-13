// Tidy HTML copied from other apps before it goes into the snippet editor
// (Create snippet from selection, and pasting).
//
// Chat and mail apps (Teams, Outlook, Slack...) put their own layout on the
// clipboard: empty wrapper blocks, fixed heights, margins and padding. In the
// editor that showed as a big blank gap above the text that Backspace could not
// remove (it is styling, not a character). We keep the formatting people mean
// (bold, italic, underline, colours, links, lists, images) and drop the layout.
//
// Shared by the app window (window.HtmlTidy) and the tests (require). Works on
// any DOM-like tree, so the tests can use a small fake one.
(function (root) {
  // Inline styles worth keeping; everything else (margin, padding, height,
  // width, position, line-height, font-family/size...) is app layout.
  const KEEP_STYLE = new Set(['font-weight', 'font-style', 'text-decoration', 'text-decoration-line', 'color', 'background-color']);
  // Attributes that carry layout or app internals.
  const DROP_ATTR = new Set(['class', 'id', 'width', 'height', 'align', 'valign', 'dir', 'lang', 'role', 'tabindex', 'contenteditable', 'draggable']);
  const BLOCK = new Set(['DIV', 'P', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'SPAN', 'FONT', 'BLOCKQUOTE', 'PRE', 'TABLE', 'TBODY', 'TR', 'TD', 'TH', 'CENTER']);
  const KEEP_EMPTY = new Set(['IMG', 'HR']);

  function filterStyle(style) {
    return String(style || '').split(';').map((d) => d.trim()).filter(Boolean).filter((d) => {
      const i = d.indexOf(':');
      if (i < 0) return false;
      const prop = d.slice(0, i).trim().toLowerCase();
      if (!KEEP_STYLE.has(prop)) return false;
      const val = d.slice(i + 1).trim().toLowerCase();
      // "normal" / "black" / transparent backgrounds are app defaults, not formatting.
      if (prop === 'font-weight' && (val === 'normal' || val === '400')) return false;
      if (prop === 'font-style' && val === 'normal') return false;
      if (prop.startsWith('text-decoration') && val.startsWith('none')) return false;
      if (prop === 'background-color' && /^(transparent|rgba\(\s*0,\s*0,\s*0,\s*0\s*\)|inherit|initial)$/.test(val)) return false;
      if (prop === 'color' && /^(inherit|initial|currentcolor)$/.test(val)) return false;
      return true;
    }).join('; ');
  }

  function hasImage(node) {
    if (node.nodeType !== 1) return false;
    if (KEEP_EMPTY.has(node.tagName)) return true;
    return !!(node.querySelector && node.querySelector('img,hr'));
  }

  /** Whitespace, <br>, comments, or blocks with nothing visible in them. */
  function isBlank(node) {
    if (node.nodeType === 8) return true; // comment (e.g. <!--StartFragment-->)
    if (node.nodeType === 3) return !String(node.textContent || '').replace(/ /g, ' ').trim();
    if (node.nodeType !== 1) return true;
    if (node.tagName === 'BR') return true;
    if (hasImage(node)) return false;
    return !String(node.textContent || '').replace(/ /g, ' ').replace(/​/g, '').trim();
  }

  /** Remove blank nodes at the start (first=true) or end of a tree, descending into wrappers. */
  function trimEdge(parent, first) {
    for (;;) {
      const kids = parent.childNodes;
      if (!kids || !kids.length) return;
      const n = first ? kids[0] : kids[kids.length - 1];
      if (isBlank(n)) { parent.removeChild(n); continue; }
      if (n.nodeType === 3) {
        n.textContent = first ? n.textContent.replace(/^[\s ]+/, '') : n.textContent.replace(/[\s ]+$/, '');
        return;
      }
      if (n.nodeType === 1 && BLOCK.has(n.tagName)) trimEdge(n, first);
      return;
    }
  }

  function cleanAttributes(root) {
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of all) {
      for (const attr of [...(el.attributes || [])]) {
        const name = attr.name.toLowerCase();
        if (name === 'style') {
          const kept = filterStyle(attr.value);
          if (kept) el.setAttribute('style', kept); else el.removeAttribute('style');
        } else if (DROP_ATTR.has(name) || name.startsWith('data-') || name.startsWith('aria-')) {
          el.removeAttribute(attr.name);
        }
      }
    }
  }

  /** Tidy a parsed document body (or any element) in place. */
  function tidyTree(body) {
    cleanAttributes(body);
    trimEdge(body, true);
    trimEdge(body, false);
    return body;
  }

  /** Browser: tidy an HTML string. Needs DOMParser. */
  function tidyHtml(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    tidyTree(doc.body);
    return doc.body.innerHTML;
  }

  /** Plain text: drop blank lines at the start and end, keep inner line breaks. */
  function trimText(text) {
    return String(text || '').replace(/\r\n/g, '\n').replace(/^(?:[ \t ]*\n)+/, '').replace(/[\s ]+$/, '');
  }

  const api = { filterStyle, isBlank, trimEdge, tidyTree, tidyHtml, trimText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HtmlTidy = api;
})(typeof window !== 'undefined' ? window : this);
