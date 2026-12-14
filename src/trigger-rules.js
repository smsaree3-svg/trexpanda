'use strict';

/**
 * Rules that keep ordinary writing from opening the suggestion popup or picking
 * a snippet (pure, no Electron, shared by main.js and the snippet editor).
 *
 * The bug this fixes: typing "Dear Joey," then Enter inserted the ",,," snippet.
 * A comma, full stop or question mark ends words in normal writing, so it must
 * never count as the start of a trigger on its own, and Enter (which people
 * press to start a new line) must only insert a snippet the user clearly meant.
 */

// Punctuation that follows a word in normal writing. A token led by one of these
// opens the popup only once a second character is typed (",," still shows ",,,",
// a lone "," never does). Deliberate prefixes such as ; / # : @ are not here.
const WRITING_PUNCTUATION = ',.!?\'")]}…';

function startsWithWritingPunctuation(text) {
  const s = String(text || '');
  return s.length > 0 && WRITING_PUNCTUATION.includes(s[0]);
}

/**
 * Should the popup open for the token the user is typing?
 *  - plain words (letters/digits first): from 2 characters, to avoid noise
 *  - writing punctuation (, . ! ? ...): from 2 characters, never for a lone mark
 *  - other symbols (; / # : @ ...): from the first character
 */
function shouldSuggest(token) {
  const t = String(token || '');
  if (!t || /\s/.test(t[0])) return false;
  if (startsWithWritingPunctuation(t)) return t.length >= 2;
  const startsWithSymbol = /^[^\p{L}\p{N}\s]/u.test(t);
  return t.length >= (startsWithSymbol ? 1 : 2);
}

/**
 * Should Enter insert the highlighted snippet? Only when the pick is deliberate:
 * the user typed at least two characters of the trigger, or moved the highlight
 * with the arrow keys. Otherwise Enter keeps its normal meaning (a new line) and
 * the popup closes. Tab and a click always insert.
 */
function enterPicks(token, moved) {
  return !!moved || String(token || '').length >= 2;
}

/**
 * Snippet editor check. New triggers may not start with writing punctuation;
 * an existing trigger that already does keeps working and can still be saved
 * unchanged (renaming it is the user's choice). Returns an error message or ''.
 */
function triggerProblem(trigger, previousTrigger) {
  const t = String(trigger || '').trim();
  if (!t) return '';
  if (startsWithWritingPunctuation(t) && t !== String(previousTrigger || '').trim()) {
    const rest = t.replace(/^[^\p{L}\p{N}]+/u, '');
    return 'A trigger can\'t start with ' + t[0] + ' because it is part of normal writing. Start it with ; or / instead, like ;' + (rest || 'addr') + '.';
  }
  return '';
}

module.exports = { WRITING_PUNCTUATION, startsWithWritingPunctuation, shouldSuggest, enterPicks, triggerProblem };
