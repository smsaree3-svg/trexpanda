'use strict';

const UsageRange = require('./renderer/usage-range');

/**
 * Snippet storage and merge logic.
 *
 * There are two sources of snippets:
 *   - personal: created by this user on this machine, fully editable here.
 *   - team:     pulled from the shared team library (read-only locally; the
 *               team owner edits the source and everyone re-syncs).
 *
 * mergeSnippets() combines them into the flat list the Expander consumes.
 * The merge and validation helpers are pure so they can be unit-tested without
 * Electron or the filesystem. The Store class (bottom) adds persistence and is
 * only used inside the running app.
 */

/**
 * Strip active content and remote resource loads from HTML that arrives from an
 * UNTRUSTED source (a team/cloud library shared by another user). This runs in
 * the Node main process, which has no DOMParser, so it is a conservative
 * regex pass rather than a full parser. Personal snippets created on this
 * machine are already sanitized in the renderer (see sanitizeHtml there) and
 * are left untouched.
 *
 * It removes script/style/iframe-style elements, inline event handlers, style
 * attributes, javascript:/vbscript: URLs, and remote (http/https/protocol-
 * relative) resource loads so a shared snippet can't run code, phone home, or
 * carry a tracking beacon into the user's clipboard/paste target. Self-
 * contained data: images are kept.
 */
function sanitizeUntrustedHtml(html) {
  let s = String(html);
  // Dangerous elements, with their contents. svg/math/applet/template/noscript
  // are included because they can host script/handlers or mutation-XSS vectors.
  const BAD = 'script|style|iframe|object|embed|link|meta|base|form|svg|math|applet|template|noscript';
  s = s.replace(new RegExp('<\\s*(' + BAD + ')\\b[^>]*>[\\s\\S]*?<\\s*/\\s*\\1\\s*>', 'gi'), '');
  // Self-closing or unclosed forms of the same tags.
  s = s.replace(new RegExp('<\\s*(?:' + BAD + ')\\b[^>]*/?>', 'gi'), '');
  // Inline event handlers. HTML allows either whitespace OR "/" as the attribute
  // separator, so `<img/onerror=...>` must be caught too; match quoted AND
  // unquoted values. (The old regex required a leading \s and a quoted value, so
  // `<img/onerror=alert(1) src=x>` slipped through.)
  s = s.replace(/[\s/]on[a-z][a-z0-9_-]*\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ' ');
  // Inline styles (can carry url() loads / legacy expression()), quoted OR not.
  s = s.replace(/[\s/]style\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, ' ');
  // Dangerous URL schemes (javascript:/vbscript:) in any URL-bearing attribute.
  // Normalize the value first (decode HTML entities, strip whitespace/control
  // chars) so entity/tab/newline obfuscation like `jav&#9;ascript:` can't hide
  // the scheme. Quoted and unquoted values are both handled.
  s = s.replace(
    /([\s/])(href|src|srcset|xlink:href|action|formaction|background|poster)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
    (m, sep, attr, val) => {
      const raw = val.replace(/^["']|["']$/g, '');
      const decoded = raw
        .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&#(\d+);?/g, (_, d) => String.fromCharCode(parseInt(d, 10)))
        .replace(/&colon;/gi, ':');
      const norm = decoded.replace(/[\u0000- ]+/g, '').toLowerCase();
      if (/^(javascript|vbscript):/.test(norm)) return sep; // drop the whole attribute
      return m;
    }
  );
  // Remote resource loads on loader attributes (keep inline data: images),
  // quoted OR unquoted.
  s = s.replace(/[\s/](src|srcset|background|poster)\s*=\s*("\s*(?:https?:)?\/\/[^"]*"|'\s*(?:https?:)?\/\/[^']*'|(?:https?:)?\/\/[^\s>]+)/gi, ' ');
  return s;
}

/** Normalise/validate one snippet record; returns null if unusable. */
function normalizeSnippet(raw, origin) {
  if (!raw || typeof raw !== 'object') return null;
  const trigger = typeof raw.trigger === 'string' ? raw.trigger.trim() : '';
  if (!trigger) return null;
  const resolvedOrigin = origin || raw.origin || 'personal';
  const out = {
    trigger,
    replacement: typeof raw.replacement === 'string' ? raw.replacement : '',
    label: typeof raw.label === 'string' ? raw.label : trigger,
    enabled: raw.enabled !== false,
    origin: resolvedOrigin,
  };
  // Optional attachment: an image (pasted inline) or a file (copied to clipboard
  // so it can be pasted as an attachment). Stored as base64 so it syncs with the
  // team library JSON.
  const a = raw.attachment;
  if (a && typeof a === 'object' && (a.type === 'image' || a.type === 'file') &&
      typeof a.data === 'string' && a.data) {
    out.attachment = {
      type: a.type,
      name: safeFileName(typeof a.name === 'string' ? a.name : '', a.type === 'image' ? 'image.png' : 'file'),
      mime: typeof a.mime === 'string' ? a.mime : '',
      data: a.data, // base64, no data-URL prefix
    };
  }
  // Optional rich-text HTML variant of the replacement (bold/italic/lists/
  // links/inline images). Kept as a string so it syncs in the team library.
  if (typeof raw.html === 'string' && raw.html.trim()) {
    // Team/cloud snippets come from other people, so their HTML is untrusted
    // and must be sanitized before it can reach the clipboard. Personal HTML is
    // already sanitized in the renderer.
    out.html = resolvedOrigin === 'team' ? sanitizeUntrustedHtml(raw.html) : raw.html;
  }
  return out;
}

/**
 * Merge personal + team snippets into one list.
 * On a trigger collision, `personal` wins by default so a user can locally
 * override a team snippet. Set { teamWins: true } to make team updates
 * authoritative instead.
 *
 * @returns {Array} merged, de-duplicated snippet list
 */
function mergeSnippets(personal = [], team = [], opts = {}) {
  const teamWins = !!opts.teamWins;
  const byTrigger = new Map();

  const primary = teamWins ? team : personal;
  const secondary = teamWins ? personal : team;
  const primaryOrigin = teamWins ? 'team' : 'personal';
  const secondaryOrigin = teamWins ? 'personal' : 'team';

  for (const raw of secondary) {
    const s = normalizeSnippet(raw, secondaryOrigin);
    if (s) byTrigger.set(s.trigger, s);
  }
  for (const raw of primary) {
    const s = normalizeSnippet(raw, primaryOrigin);
    if (s) byTrigger.set(s.trigger, s); // primary overwrites on conflict
  }
  return Array.from(byTrigger.values());
}

/**
 * Combine several shared snippet lists (e.g. the file-based team library plus
 * one or more cloud libraries shared with you) into a single normalized,
 * de-duplicated list tagged as team-origin. Later lists win on a collision.
 */
function combineShared(lists = []) {
  const byTrigger = new Map();
  for (const list of lists) {
    for (const raw of list || []) {
      const s = normalizeSnippet(raw, 'team');
      if (s) byTrigger.set(s.trigger, s);
    }
  }
  return Array.from(byTrigger.values());
}

/** Parse a team-library JSON payload into a snippet array. */
function parseLibrary(payload) {
  let data = payload;
  if (typeof payload === 'string') {
    try {
      data = JSON.parse(payload);
    } catch (_) {
      // A non-JSON body (e.g. an HTML error page served at a "raw" URL, or a
      // truncated download) must not crash sync — surface a clear error instead.
      throw new Error('Team library is not valid JSON.');
    }
  }
  // Guard the shape: `null`, numbers, strings, etc. must not throw on .snippets.
  const list = Array.isArray(data)
    ? data
    : (data && typeof data === 'object' && Array.isArray(data.snippets)) ? data.snippets : [];
  return list.map((r) => normalizeSnippet(r, 'team')).filter(Boolean);
}

/**
 * Does saving `next` over `prev` ADD a snippet (as opposed to editing, renaming
 * or deleting existing ones)? Used to gate adding while the plan is locked.
 * An entry counts as existing when it carries the id of a previous snippet
 * (each id only once, so an id can't be reused to smuggle in a second snippet)
 * or reuses a previous trigger. Comparing triggers alone wrongly treated a
 * trigger RENAME as a new snippet and blocked editing on an expired plan.
 */
function addsNewSnippets(prev = [], next = []) {
  const prevIds = new Set((prev || []).map((s) => s && s.id).filter(Boolean));
  const prevTriggers = new Set((prev || []).map((s) => s && s.trigger));
  const used = new Set();
  return (next || []).some((s) => {
    if (!s || !s.trigger) return false;
    const known = !!s.id && prevIds.has(s.id) && !used.has(s.id);
    if (s.id) used.add(s.id);
    return !known && !prevTriggers.has(s.trigger);
  });
}

/**
 * UTC calendar day as YYYY-MM-DD. The free-tier counter is keyed to the UTC day
 * so it lines up with the server (Supabase records usage under its own UTC
 * date); a stored count from another day reads as 0.
 */
function utcDayKey(d = new Date()) {
  return d.getUTCFullYear() + '-' +
    String(d.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(d.getUTCDate()).padStart(2, '0');
}

// ---------------------------------------------------------------------------
// Per-user personal-snippet cloud sync (cross-device).
//
// Each personal snippet carries a STABLE `id` (so a trigger rename keeps its
// identity) and an `updatedAt` timestamp. Deletions leave a tombstone so they
// propagate to other devices instead of silently reappearing on the next pull.
// Sync is last-write-wins per snippet by timestamp — the right model for a
// single user across their own devices (desktop today, Android next).
// ---------------------------------------------------------------------------

/** Parse an ISO string / epoch-ms into epoch-ms (0 when absent/invalid). */
function tsMs(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? 0 : t;
}

function isoAt(ms) {
  return new Date(ms).toISOString();
}

/**
 * A safe bare file name for an attachment. Names come from other people's shared
 * libraries, so strip any directory part ("..\\..\\Startup\\x.bat") and any
 * character that could matter to a shell or a path.
 */
function safeFileName(name, fallback = 'attachment') {
  const base = String(name || '').split(/[\\/]/).pop();
  const clean = base.replace(/[^\w.\- ]+/g, '_').replace(/^[.\s]+/, '').slice(0, 120);
  return clean || fallback;
}

/** A stable UUID for a new snippet (crypto when available, else a fallback). */
function genSnippetId() {
  try {
    const c = (typeof globalThis !== 'undefined' && globalThis.crypto) || null;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  } catch (_) {}
  // RFC4122-ish fallback — good enough to be collision-free in practice.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Canonical content signature — changes iff the user-visible content changed. */
function snippetSignature(s) {
  return JSON.stringify({
    trigger: s.trigger || '',
    replacement: s.replacement || '',
    label: typeof s.label === 'string' ? s.label : (s.trigger || ''),
    enabled: s.enabled !== false,
    html: s.html || null,
    attachment: s.attachment || null,
  });
}

/** A usable attachment object, or null. Accepts the jsonb value as an object or a JSON string. */
function validAttachment(a) {
  let v = a;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { return null; } }
  if (!v || typeof v !== 'object' || !v.data || (v.type !== 'image' && v.type !== 'file')) return null;
  return v;
}

/**
 * Synced in the attachment column when an image/file was removed on purpose, so
 * other devices drop their copy instead of putting it back. Older app versions
 * read it as "no attachment".
 */
const ATTACHMENT_CLEARED = Object.freeze({ type: 'none', cleared: true });
function isClearedMarker(a) {
  let v = a;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { return false; } }
  return !!(v && typeof v === 'object' && v.cleared === true && !v.data);
}

/** The live-snippet shape kept locally, from a cloud row or a local record. */
function liveFromRow(id, r, ts) {
  const out = {
    id,
    trigger: r.trigger || '',
    replacement: typeof r.replacement === 'string' ? r.replacement : '',
    label: typeof r.label === 'string' ? r.label : (r.trigger || ''),
    enabled: r.enabled !== false,
    origin: 'personal',
    updatedAt: isoAt(ts),
  };
  if (r.html) out.html = r.html;
  const att = validAttachment(r.attachment);
  if (att) out.attachment = att;
  if (!att && (r.attachmentCleared || isClearedMarker(r.attachment))) out.attachmentCleared = true;
  return out;
}

/** A DB upsert row (snake_case) from a resolved winner. */
function rowFromWinner(id, w) {
  if (w.state === 'deleted') {
    return {
      id,
      trigger: (w.rec && w.rec.trigger) || '',
      replacement: '',
      label: null,
      html: null,
      attachment: null,
      enabled: true,
      updated_at: isoAt(w.ts),
      deleted_at: isoAt(w.ts),
    };
  }
  const s = w.rec;
  return {
    id,
    trigger: s.trigger || '',
    replacement: typeof s.replacement === 'string' ? s.replacement : '',
    label: typeof s.label === 'string' ? s.label : (s.trigger || ''),
    html: s.html || null,
    attachment: validAttachment(s.attachment) || (s.attachmentCleared || isClearedMarker(s.attachment) ? ATTACHMENT_CLEARED : null),
    enabled: s.enabled !== false,
    updated_at: isoAt(w.ts),
    deleted_at: null,
  };
}

// Tombstones older than this are pruned so the local store doesn't grow forever
// (any peer that's been offline longer than this would miss the deletion, which
// is an acceptable trade-off for a personal single-user tool).
const TOMBSTONE_TTL_MS = 120 * 24 * 60 * 60 * 1000; // 120 days

/**
 * Reconcile local personal snippets with the cloud (pure, so it's unit-tested).
 * @param {object} o
 * @param {Array}  o.live        local live snippets ({id, updatedAt, ...})
 * @param {Array}  o.tombstones  local deletions ({id, deletedAt, trigger?})
 * @param {Array}  o.remote      cloud rows ({id, ..., updated_at, deleted_at})
 * @param {number} o.now         current epoch ms
 * @returns {{live:Array, tombstones:Array, push:Array}}
 *   live/tombstones = the new local state; push = rows to upsert to the cloud.
 */
function mergeSnippetsForSync({ live = [], tombstones = [], remote = [], now = Date.now() } = {}) {
  const local = new Map(); // id -> { state, ts, rec }
  for (const s of live) {
    if (s && s.id) local.set(s.id, { state: 'live', ts: tsMs(s.updatedAt) || now, rec: s });
  }
  for (const t of tombstones) {
    if (t && t.id) local.set(t.id, { state: 'deleted', ts: tsMs(t.deletedAt) || now, rec: t });
  }
  const remoteById = new Map();
  for (const r of remote) if (r && r.id) remoteById.set(r.id, r);

  // Same trigger under two ids (e.g. ";addr" created separately on the PC and
  // the phone before they ever synced): treat them as ONE snippet under the
  // cloud's id, keeping whichever version is newer. Otherwise both copies live
  // on every device and editing one appears to do nothing.
  const remoteOnlyByTrigger = new Map();
  for (const r of remoteById.values()) {
    if (!r.deleted_at && r.trigger && !local.has(r.id)) remoteOnlyByTrigger.set(String(r.trigger).toLowerCase(), r);
  }
  for (const [id, l] of [...local.entries()]) {
    if (l.state !== 'live' || remoteById.has(id) || !l.rec || !l.rec.trigger) continue;
    const r = remoteOnlyByTrigger.get(String(l.rec.trigger).toLowerCase());
    if (!r) continue;
    remoteOnlyByTrigger.delete(String(l.rec.trigger).toLowerCase());
    local.delete(id);
    const rAtt = validAttachment(r.attachment);
    const lAtt = validAttachment(l.rec.attachment);
    const rCleared = isClearedMarker(r.attachment);
    if (l.ts > tsMs(r.updated_at)) {
      // Local newer: push under the cloud id, keeping the cloud's image/file if
      // this copy has none (two devices made the same trigger, one with a file).
      const rec = { ...l.rec, id: r.id };
      if (!lAtt && rAtt && !l.rec.attachmentCleared) rec.attachment = rAtt;
      local.set(r.id, { state: 'live', ts: l.ts, rec });
    } else if (lAtt && !rAtt && !rCleared) {
      // Cloud copy wins but has no attachment: adopt it plus this device's file, and push.
      const rts = tsMs(r.updated_at) + 1;
      local.set(r.id, { state: 'live', ts: rts, rec: { ...liveFromRow(r.id, r, rts), attachment: lAtt } });
    }
    // else: the cloud copy is adopted as-is.
  }

  const ids = new Set([...local.keys(), ...remoteById.keys()]);
  const newLive = [];
  const newTombs = [];
  const push = [];

  for (const id of ids) {
    const l = local.get(id);
    const r = remoteById.get(id);
    const rState = r ? (r.deleted_at ? 'deleted' : 'live') : null;
    const rTs = r ? (r.deleted_at ? tsMs(r.deleted_at) : tsMs(r.updated_at)) : -1;

    let win;
    if (!l) {
      win = { state: rState, ts: rTs, rec: r, push: false };
    } else if (!r) {
      win = { state: l.state, ts: l.ts, rec: l.rec, push: true };
    } else if (l.ts > rTs) {
      win = { state: l.state, ts: l.ts, rec: l.rec, push: true }; // local strictly newer
    } else {
      win = { state: rState, ts: rTs, rec: r, push: false }; // remote wins ties
    }

    // An image/file is only ever removed on purpose in the editor. If the newer
    // copy simply lacks it (older app version, a device that never had it, a
    // re-keyed id), keep the other copy's attachment and send it back up.
    if (win.state === 'live' && l && r && l.state === 'live' && rState === 'live') {
      const wAtt = validAttachment(win.rec && win.rec.attachment);
      const lAtt = validAttachment(l.rec && l.rec.attachment);
      const rAtt = validAttachment(r.attachment);
      if (!wAtt) {
        if (win.rec === l.rec && rAtt && !l.rec.attachmentCleared) {
          win = { ...win, rec: { ...l.rec, attachment: rAtt } };
        } else if (win.rec === r && lAtt && !isClearedMarker(r.attachment)) {
          win = { ...win, rec: { ...liveFromRow(id, r, rTs), attachment: lAtt }, push: true, ts: Math.max(rTs, l.ts) };
        }
      }
    }

    if (win.state === 'live') {
      // For a remote winner the rec is a DB row; for a local winner it's already
      // a live snippet. liveFromRow normalizes either shape.
      newLive.push(liveFromRow(id, win.rec, win.ts));
    } else {
      if (now - win.ts <= TOMBSTONE_TTL_MS) {
        newTombs.push({ id, trigger: (win.rec && win.rec.trigger) || '', deletedAt: isoAt(win.ts) });
      }
    }
    if (win.push) push.push(rowFromWinner(id, win));
  }

  return { live: newLive, tombstones: newTombs, push };
}

// ---------------------------------------------------------------------------
// Delta pulls for personal snippet sync.
//
// Pulling every snippet row on every sync re-downloads all images and files
// (up to ~1.4 MB each) from every device every 30 minutes, which is what used
// up the backend's monthly data-out allowance. Instead each sync first pulls a
// tiny index (id, updated_at, deleted_at), and only rows whose timestamps
// changed since the last successful sync are pulled in full and merged.
//
// The cache remembers, per id, the remote timestamps and this device's local
// timestamp as they stood after the last sync. An id is skipped only when BOTH
// sides are exactly as they were; anything else (new, edited on either side,
// unknown) goes through mergeSnippetsForSync exactly as before.
// ---------------------------------------------------------------------------

const SYNC_FULL_EVERY_MS = 24 * 60 * 60 * 1000; // one full pull a day as a safety net

function localTsById(live = [], tombstones = []) {
  const out = new Map();
  for (const t of tombstones) if (t && t.id) out.set(t.id, tsMs(t.deletedAt));
  for (const s of live) if (s && s.id) out.set(s.id, tsMs(s.updatedAt));
  return out;
}

/**
 * Decide which rows a sync must pull in full (pure).
 * @param {object} p
 * @param {Array<{id, updated_at, deleted_at}>} p.index  the remote index
 * @param {object|null} p.cache  value saved by buildSnippetSyncCache
 * @param {string} p.uid  signed-in user id
 * @param {Array} p.live  local live snippets
 * @param {Array} p.tombstones  local tombstones
 * @param {number} [p.now]
 * @returns {{full: boolean, fetchIds: string[], live: Array, tombstones: Array, keepLive: Array, keepTombs: Array}}
 *   `live`/`tombstones` go to mergeSnippetsForSync together with the fetched
 *   rows; `keepLive`/`keepTombs` are unchanged and are added back afterwards.
 */
function planSnippetPull({ index = [], cache = null, uid = '', live = [], tombstones = [], now = Date.now() } = {}) {
  const rows = cache && cache.uid && cache.uid === uid && cache.rows && typeof cache.rows === 'object' ? cache.rows : null;
  const fresh = rows && Number(cache.fullAt) > 0 && now - Number(cache.fullAt) < SYNC_FULL_EVERY_MS;
  const allIds = index.filter((r) => r && r.id).map((r) => r.id);
  if (!fresh) {
    return { full: true, fetchIds: allIds, live, tombstones, keepLive: [], keepTombs: [] };
  }
  const local = localTsById(live, tombstones);
  const same = new Set();
  for (const r of index) {
    if (!r || !r.id) continue;
    const c = rows[r.id];
    if (!Array.isArray(c) || c.length !== 3) continue;
    const lts = local.has(r.id) ? local.get(r.id) : 0;
    if (c[0] === tsMs(r.updated_at) && c[1] === tsMs(r.deleted_at) && c[2] === lts) same.add(r.id);
  }
  return {
    full: false,
    fetchIds: allIds.filter((id) => !same.has(id)),
    live: live.filter((s) => !(s && same.has(s.id))),
    tombstones: tombstones.filter((t) => !(t && same.has(t.id))),
    keepLive: live.filter((s) => s && same.has(s.id)),
    keepTombs: tombstones.filter((t) => t && same.has(t.id)),
  };
}

/**
 * Record what the remote and this device hold after a successful sync (pure).
 * @param {object} p
 * @param {string} p.uid
 * @param {Array<{id, updated_at, deleted_at}>} p.index  index pulled at the start of the sync
 * @param {Array} p.pushed  rows this sync upserted
 * @param {Array} p.live  final local live snippets
 * @param {Array} p.tombstones  final local tombstones
 * @param {number} p.fullAt  when the last full pull happened
 */
function buildSnippetSyncCache({ uid = '', index = [], pushed = [], live = [], tombstones = [], fullAt = 0 } = {}) {
  const remote = new Map();
  for (const r of index) if (r && r.id) remote.set(r.id, [tsMs(r.updated_at), tsMs(r.deleted_at)]);
  for (const r of pushed) if (r && r.id) remote.set(r.id, [tsMs(r.updated_at), tsMs(r.deleted_at)]);
  const local = localTsById(live, tombstones);
  const rows = {};
  for (const [id, [u, d]] of remote) rows[id] = [u, d, local.has(id) ? local.get(id) : 0];
  return { uid, fullAt: Number(fullAt) || 0, rows };
}

/**
 * Combine this device's usage with the other devices' cloud rows (pure).
 * Counts and characters add up; "last used" is the latest anywhere; "since" is
 * the earliest. This device's own cloud row is ignored in favour of `local`
 * (which is always at least as fresh).
 * @param {{byKey:object, totals:object}} local
 * @param {Array<{device_id:string, by_key:object, totals:object}>} rows
 * @param {string} deviceId
 */
function combineUsage(local, rows = [], deviceId = '') {
  const byKey = {};
  const totals = { expansions: 0, savedChars: 0, typedChars: 0, since: null, devices: 0 };
  const add = (bk, t) => {
    totals.devices += 1;
    for (const [k, v] of Object.entries(bk || {})) {
      if (!v || typeof v !== 'object') continue;
      const cur = byKey[k] || { count: 0, lastUsedAt: null };
      cur.count += Math.max(0, Number(v.count) || 0);
      if (v.lastUsedAt && (!cur.lastUsedAt || Date.parse(v.lastUsedAt) > Date.parse(cur.lastUsedAt))) cur.lastUsedAt = v.lastUsedAt;
      byKey[k] = cur;
    }
    const tt = t || {};
    totals.expansions += Math.max(0, Number(tt.expansions) || 0);
    totals.savedChars += Math.max(0, Number(tt.savedChars) || 0);
    totals.typedChars += Math.max(0, Number(tt.typedChars) || 0);
    if (tt.since && (!totals.since || Date.parse(tt.since) < Date.parse(totals.since))) totals.since = tt.since;
    UsageRange.mergeDated(totals, tt);
  };
  add(local && local.byKey, local && local.totals);
  for (const r of rows || []) {
    if (!r || r.device_id === deviceId) continue;
    add(r.by_key, r.totals);
  }
  return { byKey, totals };
}

// ---------------------------------------------------------------------------
// Persistent store (runtime only — requires electron-store).
// ---------------------------------------------------------------------------

class Store {
  constructor(backend) {
    // `backend` is an electron-store instance (or any get/set-compatible object).
    this.backend = backend;
  }

  getPersonal() {
    return this.backend.get('personalSnippets', []);
  }

  /**
   * Save the user's personal snippets (from the editor). Assigns a stable `id`
   * to any new snippet, stamps `updatedAt` only on snippets whose content
   * actually changed, and records a tombstone for any snippet that was removed
   * — so edits and deletions both propagate to the user's other devices.
   */
  setPersonal(list) {
    const incoming = Array.isArray(list) ? list : [];
    const prev = this.getPersonal();
    const prevById = new Map();
    const prevByTrigger = new Map();
    for (const s of prev) {
      if (!s) continue;
      if (s.id) prevById.set(s.id, s);
      if (s.trigger && !prevByTrigger.has(s.trigger)) prevByTrigger.set(s.trigger, s);
    }
    const now = Date.now();
    const iso = isoAt(now);
    const seen = new Set();
    // Ids the incoming list carries explicitly. A snippet WITHOUT an id may
    // inherit an existing snippet's id by trigger (CSV import of an existing
    // trigger), but never one that another entry already owns: a brand-new
    // snippet with a duplicate trigger used to receive the existing snippet's
    // id, so the two shared one id (editing one edited the other, and sync
    // collapsed them into one).
    const claimed = new Set(incoming.filter((r) => r && r.id).map((r) => r.id));
    const out = incoming.map((raw) => {
      const s = { ...raw, origin: 'personal' };
      let prior = (s.id && prevById.get(s.id)) || null;
      if (!prior && !s.id) {
        const byTrig = prevByTrigger.get(s.trigger) || null;
        if (byTrig && !(byTrig.id && (claimed.has(byTrig.id) || seen.has(byTrig.id)))) prior = byTrig;
      } else if (!prior) {
        prior = prevByTrigger.get(s.trigger) || null;
      }
      if (!s.id) s.id = (prior && prior.id) || genSnippetId();
      seen.add(s.id);
      if (s.attachment) delete s.attachmentCleared;
      else if (prior && prior.attachment) s.attachmentCleared = true; // removed on purpose here
      else if (prior && prior.attachmentCleared) s.attachmentCleared = true;
      const changed = !prior || snippetSignature(prior) !== snippetSignature(s);
      s.updatedAt = changed ? iso : (prior.updatedAt || iso);
      return s;
    });

    // Tombstone anything that existed before but is now gone.
    const tombs = this.getSnippetTombstones().slice();
    const tombById = new Map(tombs.map((t) => [t.id, t]));
    for (const s of prev) {
      if (s && s.id && !seen.has(s.id)) {
        const existing = tombById.get(s.id);
        if (existing) { existing.deletedAt = iso; existing.trigger = s.trigger; }
        else tombs.push({ id: s.id, trigger: s.trigger, deletedAt: iso });
      }
    }
    // A re-added id cancels its tombstone.
    const liveTombs = tombs.filter((t) => !seen.has(t.id));

    this.backend.set('personalSnippets', out);
    this.setSnippetTombstones(liveTombs);
  }

  /**
   * Give every personal snippet a UUID before syncing. Snippets created by
   * versions before cross-device sync have no `id` (or a non-UUID one); the sync
   * merge keys on id, so without this they were never uploaded — and could be
   * dropped from the local list by the merge. Returns how many were fixed.
   */
  ensurePersonalIds() {
    const list = this.getPersonal();
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const iso = isoAt(Date.now());
    const used = new Set();
    let fixed = 0;
    const idMap = {};
    const out = list.map((raw) => {
      if (!raw || typeof raw !== 'object') return raw;
      const s = { ...raw };
      if (!s.id || !UUID_RE.test(String(s.id)) || used.has(s.id)) {
        const nid = genSnippetId();
        if (s.id && !used.has(s.id)) idMap[s.id] = nid;
        s.id = nid;
        s.updatedAt = iso; // new to the cloud: make sure it wins and is pushed
        fixed++;
      } else if (!s.updatedAt) {
        s.updatedAt = iso;
        fixed++;
      }
      used.add(s.id);
      return s;
    });
    if (fixed) this.backend.set('personalSnippets', out);
    if (Object.keys(idMap).length) this.rekeyLocalMeta(idMap);
    // A deletion record with a non-uuid id would make the server reject every upload.
    const tombs = this.getSnippetTombstones();
    const goodTombs = tombs.filter((t) => t && UUID_RE.test(String(t.id)));
    if (goodTombs.length !== tombs.length) this.setSnippetTombstones(goodTombs);
    return fixed;
  }

  /**
   * Keep each account's snippets apart on a shared computer.
   *
   * The first account to sign in keeps the snippets already on this computer.
   * When a DIFFERENT account signs in, the previous account's snippets (and
   * their deletion records, use counts, created dates, library subscriptions and
   * cached plan) are put aside under that account's id, and the new account gets
   * its own saved set back, or an empty one. Its cloud copy then arrives with the
   * next sync. Nothing is copied between accounts, and nothing is lost: signing
   * back in as the first account brings its snippets back.
   *
   * Returns true if the account on this computer changed.
   */
  adoptForAccount(uid) {
    if (!uid) return false;
    const owner = this.backend.get('personalOwner', null);
    if (owner === uid) return false;
    if (!owner) { this.backend.set('personalOwner', uid); return false; }

    const stash = { ...(this.backend.get('accountStash', null) || {}) };
    const settings = this.getSettings();
    stash[owner] = {
      personalSnippets: this.backend.get('personalSnippets', []),
      snippetTombstones: this.getSnippetTombstones(),
      usageStats: this.backend.get('usageStats', null),
      snippetCreated: this.backend.get('snippetCreated', {}),
      cloudSubscriptions: settings.cloudSubscriptions || [],
      publishToCloud: !!settings.publishToCloud,
      planRaw: this.backend.get('planRaw', null),
      savedAt: isoAt(Date.now()),
    };
    const mine = stash[uid] || {};
    delete stash[uid];
    this.backend.set('personalSnippets', Array.isArray(mine.personalSnippets) ? mine.personalSnippets : []);
    this.setSnippetTombstones(Array.isArray(mine.snippetTombstones) ? mine.snippetTombstones : []);
    this.backend.set('usageStats', mine.usageStats || null);
    this.backend.set('snippetCreated', mine.snippetCreated || {});
    this.backend.set('planRaw', mine.planRaw || null);
    this.backend.set('cloudSnippets', []);
    this.setSettings({
      cloudSubscriptions: Array.isArray(mine.cloudSubscriptions) ? mine.cloudSubscriptions : [],
      publishToCloud: !!mine.publishToCloud,
    });
    this.backend.set('accountStash', stash);
    this.backend.set('personalOwner', uid);
    return true;
  }

  /** Overwrite personal snippets + tombstones with a merged sync result (raw). */
  applySyncedPersonal(live, tombstones) {
    this.backend.set('personalSnippets', Array.isArray(live) ? live : []);
    this.setSnippetTombstones(Array.isArray(tombstones) ? tombstones : []);
  }

  /** What the last personal sync saw (see planSnippetPull). Null when unknown. */
  getSnippetSyncCache() {
    const c = this.backend.get('snippetSyncCache', null);
    return c && typeof c === 'object' ? c : null;
  }

  setSnippetSyncCache(cache) {
    this.backend.set('snippetSyncCache', cache && typeof cache === 'object' ? cache : null);
  }

  // -- usage & time-saved stats (local to this device; never synced) ---------
  // Kept apart from the snippet records so sync, ids and conflict handling are
  // untouched. Keys are snippet ids (or "t:<trigger>" for shared snippets).

  /** Raw usage: { byKey: {key: {count, lastUsedAt}}, totals: {expansions, savedChars, since} } */
  getUsageStats() {
    const u = this.backend.get('usageStats', null) || {};
    return {
      byKey: u.byKey && typeof u.byKey === 'object' ? u.byKey : {},
      totals: { expansions: 0, savedChars: 0, typedChars: 0, since: null, ...(u.totals || {}) },
    };
  }

  /**
   * Record one expansion.
   * @param {string} key        snippet id, or "t:<trigger>"
   * @param {number} typedChars characters the user actually typed (the trigger)
   * @param {number} outChars   characters the snippet produced
   */
  recordUse(key, typedChars, outChars, now = Date.now()) {
    const u = this.getUsageStats();
    const k = String(key || '');
    if (k) {
      const prev = u.byKey[k] || { count: 0, lastUsedAt: null };
      u.byKey[k] = { count: (prev.count || 0) + 1, lastUsedAt: isoAt(now) };
    }
    const typed = Math.max(0, Number(typedChars) || 0);
    const out = Math.max(0, Number(outChars) || 0);
    u.totals.expansions += 1;
    u.totals.typedChars += typed;
    u.totals.savedChars += Math.max(0, out - typed);
    if (!u.totals.since) u.totals.since = isoAt(now);
    UsageRange.recordDated(u.totals, Math.max(0, out - typed), typed, now);
    this.backend.set('usageStats', u);
    return u;
  }

  /** A stable random id for this installation (one usage row per device). */
  getDeviceId() {
    let id = this.backend.get('deviceId', null);
    if (!id) { id = genSnippetId(); this.backend.set('deviceId', id); }
    return id;
  }

  /** Forget this device's usage (another account signed in here). */
  resetUsageStats() {
    this.backend.set('usageStats', { byKey: {}, totals: { expansions: 0, savedChars: 0, typedChars: 0, since: null } });
  }

  /** Creation times by snippet id (local). Backfilled from updatedAt for older snippets. */
  getSnippetCreated() {
    const m = this.backend.get('snippetCreated', null);
    return m && typeof m === 'object' ? m : {};
  }

  /** Make sure every live personal snippet has a creation time; returns the map. */
  ensureSnippetCreated(now = Date.now()) {
    const m = { ...this.getSnippetCreated() };
    let changed = false;
    const live = new Set();
    for (const sn of this.getPersonal()) {
      if (!sn || !sn.id) continue;
      live.add(sn.id);
      if (!m[sn.id]) { m[sn.id] = sn.createdAt || sn.updatedAt || isoAt(now); changed = true; }
    }
    for (const id of Object.keys(m)) if (!live.has(id)) { delete m[id]; changed = true; }
    if (changed) this.backend.set('snippetCreated', m);
    return m;
  }

  /** Carry creation times and usage across an id change (account switch). */
  rekeyLocalMeta(idMap) {
    const created = this.getSnippetCreated();
    const u = this.getUsageStats();
    const c2 = {}; const b2 = { ...u.byKey };
    for (const [oldId, val] of Object.entries(created)) c2[idMap[oldId] || oldId] = val;
    for (const [oldId, newId] of Object.entries(idMap)) {
      if (b2[oldId]) { b2[newId] = b2[oldId]; delete b2[oldId]; }
    }
    this.backend.set('snippetCreated', c2);
    this.backend.set('usageStats', { ...u, byKey: b2 });
  }

  getSnippetTombstones() {
    return this.backend.get('snippetTombstones', []);
  }
  setSnippetTombstones(list) {
    this.backend.set('snippetTombstones', Array.isArray(list) ? list : []);
  }

  getTeamCache() {
    return this.backend.get('teamSnippets', []);
  }
  setTeamCache(list) {
    this.backend.set('teamSnippets', list);
  }

  // Cloud cache: snippets pulled from libraries friends have shared with you
  // (kept separate from the file-based team library so the two can't clobber
  // each other's cache).
  getCloudCache() {
    return this.backend.get('cloudSnippets', []);
  }
  setCloudCache(list) {
    this.backend.set('cloudSnippets', list);
  }

  // Last-known RAW entitlement snapshot (account createdAt, subscription status,
  // grant, admin flag) from CloudService.getEntitlement(). We cache the RAW
  // inputs — never the derived access result — because the trial is time-based
  // and must be recomputed against the current clock (so a trial can lapse while
  // the app is offline). Lets a paying user keep access offline too.
  getPlanRaw() {
    return this.backend.get('planRaw', null);
  }
  setPlanRaw(raw) {
    this.backend.set('planRaw', raw || null);
  }

  // Free-tier daily expansion counter, account-linked with a local buffer.
  // We keep two numbers for the current UTC day: `local` (this device's
  // optimistic count, bumped instantly on every free expansion so gating works
  // offline) and `server` (the authoritative Supabase count, last fetched on
  // sync/sign-in). The effective count is the max of the two, so neither
  // clearing local data nor switching devices grants extra expansions. Offline
  // uses accumulate in `local` and are flushed to the server on the next sync
  // (see pendingFreeDelta / main.js resolveEntitlement).
  _getUsageRaw() {
    const today = utcDayKey();
    const raw = this.backend.get('dailyUsage', null);
    if (!raw || raw.date !== today) return { date: today, local: 0, server: 0 };
    return { date: today, local: Math.max(0, raw.local | 0), server: Math.max(0, raw.server | 0) };
  }
  /** Effective usage for today: { date, count } where count = max(local, server). */
  getDailyUsage() {
    const u = this._getUsageRaw();
    return { date: u.date, count: Math.max(u.local, u.server) };
  }
  /** Optimistically record one local expansion; returns the new effective usage. */
  bumpDailyUsage() {
    const u = this._getUsageRaw();
    u.local += 1;
    this.backend.set('dailyUsage', u);
    return { date: u.date, count: Math.max(u.local, u.server) };
  }
  /** Adopt the authoritative server count (never lower than what we have). */
  setServerUsage(n) {
    const u = this._getUsageRaw();
    u.server = Math.max(u.server, Math.max(0, n | 0));
    if (u.local < u.server) u.local = u.server; // server is ahead (other device / cleared data)
    this.backend.set('dailyUsage', u);
    return { date: u.date, count: Math.max(u.local, u.server) };
  }
  /** Local uses not yet acknowledged by the server (to flush on sync). */
  pendingFreeDelta() {
    const u = this._getUsageRaw();
    return Math.max(0, u.local - u.server);
  }

  getSettings() {
    return this.backend.get('settings', {
      teamSource: '', // URL or folder path to the shared library
      syncIntervalMin: 30, // how often to auto-sync
      teamWins: false, // conflict resolution
      enabled: true, // master on/off for expansion
      launchAtLogin: true, // a text expander only helps if it is always running
      showSuggestions: true, // live autocomplete popup while typing a trigger
      cloudSubscriptions: [], // library ids (shared with me) to pull on sync
      publishToCloud: false, // auto-publish personal snippets to my cloud library
      typingWpm: 35, // typing speed used for the time-saved estimate
      sendErrorReports: true, // send redacted automatic error reports (Settings → Behaviour)
      fullContextMenu: false, // Windows 11, opt-in: full right-click menu for the whole PC (no "Show more options")
      explorerMenu: true, // Windows: "Trexpanda" submenu when right-clicking a file in File Explorer
      createHotkey: 'CommandOrControl+Shift+Y', // "Create snippet from selected text" shortcut ('off' = none)
      autoUpdate: true, // download new versions in the background and install them when the computer is idle (Settings → Updates)
      theme: 'system', // appearance: 'system' | 'light' | 'dark' (Settings → Appearance)
    });
  }
  setSettings(next) {
    this.backend.set('settings', { ...this.getSettings(), ...next });
  }

  /** The flat list the Expander should use right now. */
  effectiveSnippets() {
    const s = this.getSettings();
    // Everything shared with this user — file-based team library plus any cloud
    // libraries friends have shared — is merged into one "team" pool first, then
    // the personal list is layered on top per the conflict setting.
    const shared = combineShared([this.getTeamCache(), this.getCloudCache()]);
    return mergeSnippets(this.getPersonal(), shared, { teamWins: s.teamWins });
  }
}

module.exports = {
  normalizeSnippet, sanitizeUntrustedHtml, mergeSnippets, combineShared, parseLibrary,
  mergeSnippetsForSync, planSnippetPull, buildSnippetSyncCache, SYNC_FULL_EVERY_MS, combineUsage, genSnippetId, safeFileName, addsNewSnippets, Store,
};
