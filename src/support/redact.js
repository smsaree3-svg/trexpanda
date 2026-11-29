'use strict';

/**
 * Remove anything that could identify a person or unlock an account before a
 * diagnostic or error report leaves this computer. The database applies the same
 * rules again (public.support_redact in supabase/migrations/20261129_support_center.sql),
 * so a report is redacted twice. Keep the two in step.
 *
 * A text expander sees what people type, so error reports must never carry typed
 * text or snippet contents: long quoted strings are dropped as well.
 */
const RULES = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(\.[A-Za-z0-9_-]+)?/g, '[token]'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [token]'],
  [/((api[_-]?key|apikey|token|secret|password|passwd|pwd|access[_-]?key|authorization|signature|sig|code|otp)["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi, '$1[redacted]'],
  [/\b(sk|pk|rk|whsec)_(live|test)_[A-Za-z0-9]{6,}/g, '[key]'],
  [/\+\d{10,15}/g, '[phone]'],
  [/\(?\b\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/g, '[phone]'],
  [/([A-Za-z]:\\Users\\)[^\\\s"']+/g, '$1[user]'],
  [/\/(Users|home)\/[^/\s"']+/g, '/$1/[user]'],
  [/\b[A-Fa-f0-9]{32,}\b/g, '[hex]'],
  // Quoted runs of 40+ characters are usually user content (typed text, snippet bodies).
  [/(["'`])[^"'`\n]{40,}\1/g, '$1[text]$1'],
];

function redact(input, max = 20000) {
  let s = input == null ? '' : String(input);
  for (const [re, rep] of RULES) s = s.replace(re, rep);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

module.exports = { redact };
