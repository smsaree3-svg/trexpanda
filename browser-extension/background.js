'use strict';

// Right-click selected text -> "Trexpanda: Create snippet".
// Hands the text to the Trexpanda desktop app through a trexpanda:// link. The
// app opens its New snippet window with the text filled in; the user types the
// trigger and saves. The text never leaves this computer.

const MENU_ID = 'trexpanda-create-snippet';
// Links longer than this are unreliable (Windows caps a command line at 32,767
// characters). Longer selections go through the clipboard instead.
const MAX_LINK = 24000;

function buildLink(text) {
  const link = 'trexpanda://new-snippet?text=' + encodeURIComponent(text);
  return link.length <= MAX_LINK ? link : null;
}

if (typeof chrome !== 'undefined' && chrome.contextMenus) {
  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({ id: MENU_ID, title: 'Trexpanda: Create snippet', contexts: ['selection'] });
    });
  });

  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== MENU_ID || !tab || tab.id === undefined) return;
    // info.selectionText loses line breaks, so read the selection from the page
    // when we can (not possible on browser pages such as the PDF viewer).
    let text = info.selectionText || '';
    const target = { tabId: tab.id, frameIds: [info.frameId || 0] };
    try {
      const [res] = await chrome.scripting.executeScript({ target, func: () => String(window.getSelection() || '') });
      if (res && typeof res.result === 'string' && res.result.trim()) text = res.result;
    } catch (_) {}
    if (!text.trim()) return;

    let link = buildLink(text);
    if (!link) {
      // Too long for a link: copy the selection and let the app read the clipboard.
      try {
        await chrome.scripting.executeScript({ target, func: () => document.execCommand('copy') });
        link = 'trexpanda://new-snippet?from=clipboard';
      } catch (_) {
        link = buildLink(text.slice(0, 7000));
      }
    }
    // Opening an app link from the current tab shows the browser's "Open
    // Trexpanda?" prompt and leaves the page where it is.
    chrome.tabs.update(tab.id, { url: link });
  });
}

if (typeof module !== 'undefined') module.exports = { buildLink, MAX_LINK };
