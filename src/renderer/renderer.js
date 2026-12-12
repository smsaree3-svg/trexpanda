'use strict';

// Renderer logic. Talks to the main process only through window.api (preload).

let state = { personal: [], team: [], settings: {}, stats: {}, engine: {}, plan: { plan: 'free', isPro: false, limit: 20 } };
let editIndex = -1; // -1 = new snippet
let editId = null;  // id of the snippet being edited: a sync can reorder the list meanwhile

const $ = (id) => document.getElementById(id);

// ---- tabs -----------------------------------------------------------------
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    tab.classList.add('active');
    $('view-' + tab.dataset.view).classList.add('active');
    if (tab.dataset.view === 'friends') refreshCloud();
    if (tab.dataset.view === 'admin') loadAdmin();
  });
});

// ---- render ---------------------------------------------------------------
function render() {
  const v = document.getElementById('app-version');
  if (v && state.version) v.textContent = 'Trexpanda version ' + state.version;
  renderUpdateReady();
  renderStatus();
  renderSnippets();
  renderPlan();
  renderTeam();
  renderSettings();
}

// ---- plan / access (trial · Pro · expired) --------------------------------

function plan() { return state.plan || { state: 'signed_out' }; }
function planState() { return plan().state || 'signed_out'; }
function isPaid() { return !!plan().isPaid; }
function hasAccess() { return !!plan().hasAccess; }
function canAdd() { return !!plan().canAdd; }
function canExport() { return !!plan().canExport; }
function isAdmin() { return !!plan().isAdmin; }

/** Short label + pill class for the current access state. */
function planBadge() {
  const p = plan();
  switch (p.state) {
    case 'pro':      return { text: 'Pro · active', cls: 'ok' };
    case 'coupon':   return { text: p.unlockedUntil ? 'Unlocked' : 'Unlocked · lifetime', cls: 'ok' };
    // Red is only for errors. Plan reminders are blue (info) or amber (running out).
    case 'trialing': return { text: 'Trial · ' + p.trialDaysLeft + ' day' + (p.trialDaysLeft === 1 ? '' : 's') + ' left',
                              cls: p.trialDaysLeft <= 3 ? 'warn' : '' };
    case 'expired':  return { text: 'Free: ' + (p.dailyRemaining || 0) + ' of ' + (p.dailyLimit || 0) + ' today',
                              cls: (p.dailyRemaining || 0) > 0 ? '' : 'warn' };
    default:         return { text: 'Sign in to start trial', cls: 'info' };
  }
}

/** Update the toolbar badge, the top banner, the export button, and the billing card. */
function renderPlan() {
  const p = plan();
  const badge = planBadge();

  const pill = $('pill-plan');
  if (pill) { pill.style.display = 'block'; pill.className = 'plan-badge ' + badge.cls; pill.textContent = badge.text; }

  // Upgrade lives in the sidebar under the account, never next to the user's work.
  const upTop = $('btn-upgrade-top');
  if (upTop) upTop.style.display = (isPaid() || planState() === 'signed_out') ? 'none' : 'flex';

  // Banner across the snippets view for the states that need action.
  const banner = $('plan-banner');
  if (banner) {
    if (planState() === 'expired') {
      banner.style.display = 'block'; banner.className = 'banner warn';
      const rem = p.dailyRemaining || 0;
      const lim = p.dailyLimit || 0;
      banner.innerHTML = (rem > 0
          ? '⏳ Free plan: <b>' + rem + ' of ' + lim + '</b> expansions left today (resets tomorrow). '
          : '⛔ You\'ve used all <b>' + lim + '</b> free expansions today. They reset tomorrow. ') +
        '<a href="#" id="lnk-upgrade1">Subscribe</a> for unlimited, or ' +
        '<a href="#" id="lnk-redeem1">redeem a code</a>.';
    } else if (planState() === 'signed_out') {
      banner.style.display = 'block'; banner.className = 'banner info';
      banner.innerHTML = '👋 Sign in to start your <b>30-day free trial</b>. ' +
        '<a href="#" id="lnk-signin1">Go to Account</a>.';
    } else if (planState() === 'trialing' && p.trialDaysLeft <= 5) {
      banner.style.display = 'block'; banner.className = 'banner info';
      banner.innerHTML = '⏳ ' + p.trialDaysLeft + ' day' + (p.trialDaysLeft === 1 ? '' : 's') +
        ' left in your trial. <a href="#" id="lnk-upgrade1">Subscribe</a> to keep going (and unlock export).';
    } else {
      banner.style.display = 'none'; banner.innerHTML = '';
    }
    const lu = $('lnk-upgrade1'); if (lu) lu.onclick = (e) => { e.preventDefault(); goToAccountTab(); startUpgrade(); };
    const lr = $('lnk-redeem1');  if (lr) lr.onclick = (e) => { e.preventDefault(); goToAccountTab(); const el = $('redeem-code'); if (el) el.focus(); };
    const ls = $('lnk-signin1');  if (ls) ls.onclick = (e) => { e.preventDefault(); goToAccountTab(); };
  }

  // Export is paid-only (off during trial and after expiry).
  const exp = $('btn-export');
  if (exp) {
    exp.disabled = !canExport();
    exp.title = canExport() ? '' : 'Export is available on Pro — subscribe or redeem a code to enable it.';
  }

  // Account panel billing card.
  const bPlan = $('billing-plan'), bSub = $('billing-sub');
  const bUp = $('btn-upgrade'), bManage = $('btn-manage-billing');
  if (bPlan) bPlan.textContent = ({ pro: 'Pro', coupon: 'Pro (code)', trialing: 'Free trial', expired: 'Expired', signed_out: 'Signed out' })[planState()] || '—';
  if (bSub) {
    if (planState() === 'pro') {
      const cpe = p.subStatus && state.plan.currentPeriodEnd;
      bSub.textContent = 'Unlimited snippets, export, and cloud sync' + (cpe ? ' · renews ' + new Date(cpe).toLocaleDateString() : '');
    } else if (planState() === 'coupon') {
      bSub.textContent = p.unlockedUntil ? 'Unlocked until ' + new Date(p.unlockedUntil).toLocaleDateString() : 'Unlocked — lifetime';
    } else if (planState() === 'trialing') {
      bSub.textContent = p.trialDaysLeft + ' day' + (p.trialDaysLeft === 1 ? '' : 's') + ' left · export unlocks on Pro';
    } else if (planState() === 'expired') {
      bSub.textContent = 'Trial ended — subscribe or redeem a code to re-enable expansion';
    } else {
      bSub.textContent = 'Sign in to start your 30-day free trial';
    }
  }
  if (bUp) bUp.style.display = isPaid() ? 'none' : 'inline-block';
  // The Stripe portal only applies to a real subscription (not coupon unlocks).
  if (bManage) bManage.style.display = (planState() === 'pro') ? 'inline-block' : 'none';

  // Admin tab visibility.
  const adminTab = document.querySelector('.tab[data-view="admin"]');
  if (adminTab) adminTab.style.display = isAdmin() ? '' : 'none';
  const deskTab = document.querySelector('.tab[data-view="support-desk"]');
  if (deskTab) deskTab.style.display = isAdmin() ? '' : 'none';
}

/** Switch to the Account/Friends tab (where billing + redeem live). */
function goToAccountTab() {
  const tab = document.querySelector('.tab[data-view="friends"]');
  if (tab) tab.click();
}

/** Start Stripe Checkout. Requires being signed in (access is account-bound). */
async function startUpgrade() {
  if (!plan().signedIn) {
    goToAccountTab();
    billingStatus('Sign in (or create an account) first — your subscription is tied to your account.', 'bad');
    return;
  }
  billingStatus('Opening secure checkout in your browser…', 'ok');
  const res = await cc('startCheckout');
  if (!res.ok) { billingStatus(res.error || 'Could not start checkout.', 'bad'); return; }
  billingStatus('Complete payment in your browser, then return here — your plan updates automatically.', 'ok');
}

/** Open the Stripe Customer Portal to manage/cancel. */
async function manageBilling() {
  billingStatus('Opening the billing portal in your browser…', 'ok');
  const res = await cc('openBillingPortal');
  if (!res.ok) billingStatus(res.error || 'Could not open the billing portal.', 'bad');
}

/** Redeem a coupon code. */
async function doRedeem() {
  const el = $('redeem-code');
  const code = (el && el.value || '').trim();
  if (!code) { redeemStatus('Enter a code.', 'bad'); return; }
  if (!plan().signedIn) { redeemStatus('Sign in first, then redeem your code.', 'bad'); return; }
  redeemStatus('Redeeming…', '');
  const res = await cc('redeemCoupon', code);
  if (!res.ok) { redeemStatus(res.error || 'Could not redeem code.', 'bad'); return; }
  const data = res.data || {};
  if (data.ok === false) { redeemStatus(data.error || 'Invalid code.', 'bad'); return; }
  if (el) el.value = '';
  redeemStatus('Success — Pro unlocked!', 'ok');
  await cc('refreshEntitlement');
}

function billingStatus(msg, kind) { pill('billing-status', msg, kind); }
function redeemStatus(msg, kind) { pill('redeem-status', msg, kind); }
function pill(id, msg, kind) {
  const el = $(id);
  if (!el) return;
  if (!msg) { el.style.display = 'none'; return; }
  el.style.display = 'inline-block';
  el.className = 'pill ' + (kind || '');
  el.textContent = msg;
}

function renderStatus() {
  const e = state.engine || {};
  const s = state.settings || {};
  // One plain-words line. Technical detail only appears in the banner below,
  // and only when something needs the user's attention.
  const hookOk = e.hookAvailable && e.macAccessibility !== false;
  const working = hookOk && e.injectionAvailable && e.cloudConfigured !== false;
  const on = s.enabled !== false;
  const box = $('sb-status');
  box.className = 'sb-status' + (!on ? ' off' : (working ? '' : ' bad'));
  $('status-text').textContent = !on ? 'Trexpanda is paused' : (working ? 'Trexpanda is on' : 'Needs your attention');
  $('status-toggle').checked = on;

  const banner = $('engine-banner');
  const problems = [];
  if (e.macAccessibility === false) problems.push('Trexpanda needs Accessibility permission to expand snippets on this Mac. Open System Settings → Privacy &amp; Security → Accessibility and switch <b>Trexpanda</b> on (if it is already on, remove it with − and add it again). Expansion starts automatically once allowed. <button class="btn small" id="openAxBtn">Open Accessibility settings</button>');
  if (!e.hookAvailable) problems.push(`Global keyboard capture is unavailable${e.hookError ? ' (' + esc(e.hookError) + ')' : ''}. On macOS, grant Accessibility permission in System Settings → Privacy & Security → Accessibility, then reopen.`);
  if (!e.injectionAvailable) problems.push(`Keystroke injection is unavailable${e.injectionError ? ' (' + esc(e.injectionError) + ')' : ''}. Snippets can be managed but won't expand until this is resolved.`);
  if (e.cloudConfigured === false) problems.push('Trexpanda can\'t reach its online service, so sign-in, your free trial, and expansion are unavailable. Please download the latest version from trexpanda.com or contact hello@trexpanda.com.');
  if (problems.length) {
    banner.className = 'banner';
    banner.innerHTML = problems.map((p) => '<div>⚠️ ' + p + '</div>').join('');
    const ax = document.getElementById('openAxBtn');
    if (ax) ax.onclick = () => window.api.openAccessibilitySettings && window.api.openAccessibilitySettings();
  } else {
    banner.className = '';
    banner.innerHTML = '';
  }
}

async function setEnabled(on) {
  await window.api.saveSettings({ enabled: !!on });
  await refresh();
  toast(on ? 'Trexpanda is on' : 'Trexpanda is paused. Snippets won\'t expand until you turn it back on.', on ? 'ok' : '');
}

// ---- snippet list: sort, search, bulk select, usage ------------------------
const selected = new Set(); // snippet ids selected for bulk delete
const SORT_KEY = 'trex.snipSort';

function usageFor(s) {
  const by = (state.usage && state.usage.byKey) || {};
  return by[s.id] || by['t:' + s.trigger] || { count: 0, lastUsedAt: null };
}
function createdFor(s) {
  const m = state.created || {};
  return m[s.id] || s.createdAt || s.updatedAt || null;
}
function fmtShortDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
function fmtDuration(min) {
  if (!isFinite(min) || min <= 0) return '0 min';
  if (min < 1) return Math.max(1, Math.round(min * 60)) + ' sec';
  if (min < 60) return Math.round(min) + ' min';
  const h = Math.floor(min / 60); const m = Math.round(min - h * 60);
  if (h < 24) return h + 'h ' + m + 'm';
  const d = Math.floor(h / 24); return d + 'd ' + (h - d * 24) + 'h';
}

const RANGE_LABEL = { '7d': 'in the last 7 days', '30d': 'in the last 30 days', month: 'this month', '12m': 'in the last 12 months', all: '' };
function savingsRange() {
  let r = 'all';
  try { r = localStorage.getItem('svRange') || 'all'; } catch (_) {}
  return Object.prototype.hasOwnProperty.call(RANGE_LABEL, r) ? r : 'all';
}

function renderSavings() {
  const all = (state.usage && state.usage.totals) || {};
  const range = savingsRange();
  const sel = $('sv-range');
  if (sel && sel.value !== range) sel.value = range;
  const t = window.UsageRange ? window.UsageRange.usageInRange(all, range, Date.now()) : all;
  const wpm = Math.max(5, Number((state.settings || {}).typingWpm) || 35);
  const words = (t.savedChars || 0) / 5; // standard: 5 characters = 1 word
  $('sv-time').textContent = fmtDuration(words / wpm);
  $('sv-exp').textContent = (t.expansions || 0).toLocaleString();
  $('sv-words').textContent = Math.round(words).toLocaleString();
  const inp = $('sv-wpm');
  if (document.activeElement !== inp) inp.value = wpm;
  const since = range === 'all' && all.since ? ' since ' + fmtShortDate(all.since) : (RANGE_LABEL[range] ? ' ' + RANGE_LABEL[range] : '');
  const dev = all.devices > 1 ? ' across ' + all.devices + ' devices' : '';
  $('sv-time').parentElement.title = 'Characters saved ÷ 5 = words, ÷ your WPM = minutes' + since + dev + '.';
  $('sv-exp').nextElementSibling.textContent = 'Expansions' + dev;
  // Dates are only recorded from this version on; say so while that is recent.
  const note = $('sv-note');
  if (note) {
    if (window.UsageRange && window.UsageRange.rangeIncomplete(all, range, Date.now())) {
      note.textContent = all.df
        ? 'Counting by date started on ' + fmtShortDate(all.df + 'T12:00:00') + '. Earlier use only shows in Lifetime.'
        : 'Counting by date starts with this version. Earlier use only shows in Lifetime.';
      note.style.display = 'block';
    } else note.style.display = 'none';
  }
}

function sortedSnippets(list) {
  const mode = ($('snip-sort') && $('snip-sort').value) || 'trigger-asc';
  const [field, dir] = mode.split('-');
  const sign = dir === 'desc' ? -1 : 1;
  const str = (v) => String(v || '').toLowerCase();
  const val = {
    trigger: (s) => str(s.trigger),
    name: (s) => str(s.label || s.trigger),
    created: (s) => Date.parse(createdFor(s) || 0) || 0,
    uses: (s) => usageFor(s).count || 0,
    used: (s) => Date.parse(usageFor(s).lastUsedAt || 0) || 0,
  }[field] || ((s) => str(s.trigger));
  return list.slice().sort((a, b) => {
    const x = val(a.s), y = val(b.s);
    if (x < y) return -1 * sign;
    if (x > y) return 1 * sign;
    return str(a.s.trigger) < str(b.s.trigger) ? -1 : 1;
  });
}

function renderSnippets() {
  const rows = $('snip-rows');
  rows.innerHTML = '';
  const list = state.personal || [];
  const ids = new Set(list.map((s) => s.id));
  for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);
  const q = (($('snip-search') && $('snip-search').value) || '').trim().toLowerCase();
  const matchQ = (s) => !q || ((s.trigger || '').toLowerCase().includes(q) || (s.replacement || '').toLowerCase().includes(q) || (s.label || '').toLowerCase().includes(q));
  const shownItems = sortedSnippets(list.map((s, i) => ({ s, i })).filter((x) => matchQ(x.s)));
  for (const { s, i } of shownItems) {
    const tr = document.createElement('tr');
    const att = s.attachment ? '<span class="tag" title="' + esc(s.attachment.name) + '">📎 ' + esc(s.attachment.name) + '</span>' : '';
    const rich = s.html ? '<span class="tag" title="Keeps its formatting">formatted</span>' : '';
    const name = s.label && s.label !== s.trigger ? '<div class="snip-name">' + esc(s.label) + '</div>' : '';
    const u = usageFor(s);
    const usedTitle = u.lastUsedAt ? 'Last used ' + new Date(u.lastUsedAt).toLocaleString() : 'Not used yet';
    // The whole row opens the editor; delete appears on hover. Created date
    // and last use live in the tooltip instead of their own columns.
    tr.dataset.edit = i;
    if (selected.has(s.id)) tr.className = 'selected';
    tr.title = 'Click to edit · Created ' + fmtShortDate(createdFor(s)) + ' · ' + usedTitle;
    tr.innerHTML =
      '<td class="chk"><input type="checkbox" data-sel="' + esc(s.id) + '"' + (selected.has(s.id) ? ' checked' : '') + ' aria-label="Select ' + esc(s.trigger) + '" /></td>' +
      '<td><code>' + esc(s.trigger) + '</code>' + name + '</td>' +
      '<td class="repl">' + esc(oneLine(s.replacement)) + rich + att + '</td>' +
      '<td class="num" title="' + esc(usedTitle) + '">' + (u.count || 0).toLocaleString() + '</td>' +
      '<td class="row-actions">' +
      '<button class="icon-btn" data-del="' + i + '" title="Delete" aria-label="Delete ' + esc(s.trigger) + '">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg></button></td>';
    rows.appendChild(tr);
  }
  const shown = shownItems.length;
  const empty = $('snip-empty');
  if (!list.length) {
    empty.style.display = 'block'; empty.className = 'empty';
    $('snip-empty-title').textContent = 'No snippets yet';
  } else if (shown === 0) {
    empty.style.display = 'block'; empty.className = 'empty search';
    $('snip-empty-title').textContent = 'Nothing matches "' + q + '"';
    $('snip-empty-sub').textContent = 'Try fewer letters, or search for words in the text.';
  } else { empty.style.display = 'none'; }
  $('snip-table').style.display = shown ? '' : 'none';
  $('count').textContent = q ? (shown + ' of ' + list.length) : (list.length + ' snippet' + (list.length === 1 ? '' : 's'));
  rows.querySelectorAll('tr[data-edit]').forEach((tr) =>
    tr.addEventListener('click', (e) => { if (!e.target.closest('input, button')) openEditor(+tr.dataset.edit); }));
  rows.querySelectorAll('[data-del]').forEach((b) =>
    b.addEventListener('click', (e) => { e.stopPropagation(); deleteSnippet(+b.dataset.del); }));
  rows.querySelectorAll('[data-sel]').forEach((c) =>
    c.addEventListener('change', () => {
      if (c.checked) selected.add(c.dataset.sel); else selected.delete(c.dataset.sel);
      c.closest('tr').classList.toggle('selected', c.checked);
      updateBulkBar(shownItems);
    }));
  updateBulkBar(shownItems);
  renderSavings();
}

function updateBulkBar(shownItems) {
  const n = selected.size;
  $('bulkbar').className = 'bulkbar' + (n ? ' on' : '');
  $('bulk-count').textContent = n + ' selected';
  const all = $('snip-all');
  const shownIds = (shownItems || []).map((x) => x.s.id);
  const picked = shownIds.filter((id) => selected.has(id)).length;
  all.checked = shownIds.length > 0 && picked === shownIds.length;
  all.indeterminate = picked > 0 && picked < shownIds.length;
  all.onchange = () => {
    for (const id of shownIds) { if (all.checked) selected.add(id); else selected.delete(id); }
    renderSnippets();
  };
}

async function bulkDelete() {
  const n = selected.size;
  if (!n) return;
  const ok = await askConfirm({
    title: 'Delete ' + n + ' snippet' + (n === 1 ? '' : 's') + '?',
    body: 'This also removes ' + (n === 1 ? 'it' : 'them') + ' from your other devices.',
    ok: 'Delete', danger: true,
  });
  if (!ok) return;
  const list = (state.personal || []).filter((s) => !selected.has(s.id));
  selected.clear();
  await window.api.savePersonal(list);
  await refresh();
  toast('Deleted ' + n + ' snippet' + (n === 1 ? '' : 's'), 'ok');
}

function renderTeam() {
  const rows = $('team-rows');
  rows.innerHTML = '';
  const list = state.team || [];
  $('team-empty').style.display = list.length ? 'none' : 'block';
  $('team-table').style.display = list.length ? '' : 'none';
  list.forEach((s) => {
    const tr = document.createElement('tr');
    tr.innerHTML =
      '<td><code>' + esc(s.trigger) + '</code></td>' +
      '<td class="repl">' + esc(oneLine(s.replacement)) + '</td>' +
      '<td>' + esc(s.label || '') + '</td>';
    rows.appendChild(tr);
  });
  const st = state.stats || {};
  const status = $('sync-status');
  // No team source set: nothing to sync, so no status at all (just the empty state).
  if (!(state.settings && state.settings.teamSource)) { status.textContent = ''; status.className = 'pill'; }
  else if (st.lastSyncError) { status.textContent = 'sync error: ' + st.lastSyncError; status.className = 'pill bad'; }
  else if (st.lastSyncAt) { status.textContent = 'synced ' + new Date(st.lastSyncAt).toLocaleString(); status.className = 'pill ok'; }
  else { status.textContent = 'not synced yet'; status.className = 'pill'; }
}

function renderSettings() {
  const s = state.settings || {};
  $('set-source').value = s.teamSource || '';
  $('set-interval').value = s.syncIntervalMin || 30;
  $('set-teamwins').value = String(!!s.teamWins);
  $('set-enabled').checked = s.enabled !== false;
  $('set-launch').checked = !!s.launchAtLogin;
  $('set-suggest').checked = s.showSuggestions !== false;
  $('set-errors').checked = s.sendErrorReports !== false;
  renderTheme();
}

// ---- snippet editor -------------------------------------------------------
let editAttachment = null; // {type, name, mime, data} while editing

function openEditor(index) {
  // Gate creating a NEW snippet when the user has no access (trial expired or
  // signed out). Editing an existing one (index >= 0) is always allowed.
  if (index < 0 && !canAdd()) {
    goToAccountTab();
    if (planState() === 'signed_out') billingStatus('Sign in to start your free trial and add snippets.', 'bad');
    else billingStatus('Your trial has ended. Subscribe or redeem a code to add new snippets.', 'bad');
    return;
  }
  editIndex = index;
  const s = index >= 0 ? state.personal[index] : { trigger: '', replacement: '', enabled: true };
  editId = index >= 0 ? (s.id || null) : null;
  $('modal-title').textContent = index >= 0 ? 'Edit snippet' : 'New snippet';
  $('edit-trigger').value = s.trigger || '';
  // The "Expands to" field is now a rich-text editor. Load stored HTML if the
  // snippet has it, otherwise show the plain text (newlines preserved).
  $('edit-repl').innerHTML = s.html ? s.html : textToHtml(s.replacement || '');
  $('edit-enabled').checked = s.enabled !== false;
  editAttachment = s.attachment || null;
  renderAttachment();
  editMsg('');
  $('modal').classList.add('show');
  $('edit-trigger').focus();
}
function closeEditor() { $('modal').classList.remove('show'); }

function renderAttachment() {
  const preview = $('attach-preview');
  const thumb = $('attach-thumb');
  const name = $('attach-name');
  const btn = $('btn-attach');
  if (editAttachment) {
    preview.style.display = 'inline-flex';
    btn.textContent = '📎 Replace…';
    name.textContent = editAttachment.name + (editAttachment.type === 'image' ? ' (image)' : ' (file)');
    if (editAttachment.type === 'image') {
      thumb.style.display = 'inline-block';
      thumb.src = 'data:' + (editAttachment.mime || 'image/png') + ';base64,' + editAttachment.data;
    } else {
      thumb.style.display = 'none';
    }
  } else {
    preview.style.display = 'none';
    thumb.style.display = 'none';
    btn.textContent = '📎 Attach image or file…';
  }
}

// Attachments and inline images are stored base64 in the snippet and synced to
// the cloud/team library, so an oversized file bloats storage and can exceed
// Supabase's row/request limits. Cap them at 1 MB.
const MAX_ATTACH_BYTES = 1024 * 1024;

function editMsg(text, kind) {
  const el = $('edit-msg');
  if (!el) return;
  if (!text) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.textContent = text;
  el.style.color = kind === 'bad' ? 'var(--danger)' : 'var(--muted)';
}

function onAttachFile(file) {
  if (!file) return;
  if (file.size > MAX_ATTACH_BYTES) {
    editMsg('Attachment is too large (max 1 MB). Please use a smaller file.', 'bad');
    return;
  }
  editMsg('');
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result);
    const comma = dataUrl.indexOf(',');
    const data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    editAttachment = {
      type: (file.type || '').startsWith('image/') ? 'image' : 'file',
      name: file.name || 'attachment',
      mime: file.type || '',
      data,
    };
    renderAttachment();
  };
  reader.readAsDataURL(file);
}

async function saveSnippet() {
  const trigger = $('edit-trigger').value.trim();
  if (!trigger) { $('edit-trigger').focus(); return; }
  const editor = $('edit-repl');
  const html = sanitizeHtml(editor.innerHTML);
  const text = editor.innerText; // plain-text fallback (preserves line breaks)
  // Re-find the row by id: a background sync may have changed the list since the
  // editor opened, and the old position could now be a different snippet.
  if (editIndex >= 0 && editId) {
    const now = (state.personal || []).findIndex((p) => p && p.id === editId);
    editIndex = now; // -1 if it was deleted elsewhere: save as a new snippet
  }
  // Preserve any existing label (e.g. from a CSV import or team library) when
  // editing; the editor has no label field, so defaulting to the trigger here
  // would silently discard it. New snippets fall back to the trigger. A label
  // that merely mirrored the OLD trigger is not a real label: keeping it on a
  // rename showed the stale trigger as the snippet's name.
  const prior = editIndex >= 0 ? state.personal[editIndex] : null;
  const keepLabel = prior && prior.label && prior.label !== prior.trigger ? prior.label : null;
  const snippet = {
    trigger,
    replacement: text,
    label: keepLabel || trigger,
    enabled: $('edit-enabled').checked,
    origin: 'personal',
  };
  // Only keep the HTML variant when it actually carries formatting; a plain
  // paragraph of text expands fine (and syncs smaller) without it.
  if (isFormatted(html)) snippet.html = html;
  if (editAttachment) snippet.attachment = editAttachment;
  // Preserve the snippet's stable id when editing so a trigger rename keeps its
  // identity for cross-device sync (main stamps updatedAt on save).
  if (editIndex >= 0 && state.personal[editIndex] && state.personal[editIndex].id) {
    snippet.id = state.personal[editIndex].id;
  }
  const list = (state.personal || []).slice();
  if (editIndex >= 0) list[editIndex] = snippet; else list.push(snippet);
  const res = await window.api.savePersonal(list);
  if (res && res.ok === false && res.error === 'locked') {
    closeEditor();
    goToAccountTab();
    if (res.state === 'signed_out') billingStatus('Sign in to start your free trial and add snippets.', 'bad');
    else billingStatus('Your trial has ended. Subscribe or redeem a code to add new snippets.', 'bad');
    return;
  }
  closeEditor();
  await refresh();
  toast((editIndex >= 0 ? 'Saved ' : 'Created ') + trigger, 'ok');
}

async function deleteSnippet(index) {
  const s = (state.personal || [])[index];
  if (!s) return;
  const ok = await askConfirm({
    title: 'Delete ' + s.trigger + '?',
    body: 'This also removes it from your other devices.',
    ok: 'Delete', danger: true,
  });
  if (!ok) return;
  // Re-find by id: a sync may have reordered the list while the dialog was open.
  const list = (state.personal || []).slice();
  const at = s.id ? list.findIndex((x) => x && x.id === s.id) : index;
  if (at < 0) return;
  list.splice(at, 1);
  await window.api.savePersonal(list);
  await refresh();
  toast('Deleted ' + s.trigger, 'ok');
}

// ---- settings actions -----------------------------------------------------
async function saveSettings() {
  await window.api.saveSettings({
    teamSource: $('set-source').value.trim(),
    syncIntervalMin: Number($('set-interval').value) || 30,
    teamWins: $('set-teamwins').value === 'true',
    enabled: $('set-enabled').checked,
    launchAtLogin: $('set-launch').checked,
    showSuggestions: $('set-suggest').checked,
    sendErrorReports: $('set-errors').checked,
  });
  await refresh();
  toast('Settings saved', 'ok');
}

// Appearance applies straight away (no Save needed), like the OS setting it mirrors.
function renderTheme() {
  const t = (state.settings && state.settings.theme) || 'system';
  document.querySelectorAll('#set-theme [data-theme]').forEach((b) => {
    const on = b.dataset.theme === t;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}
document.querySelectorAll('#set-theme [data-theme]').forEach((b) => b.addEventListener('click', async () => {
  await window.api.saveSettings({ theme: b.dataset.theme });
  await refresh();
}));

async function syncNow() {
  const btn = $('btn-sync');
  btn.disabled = true; btn.textContent = 'Syncing…';
  await window.api.syncNow();
  btn.disabled = false; btn.textContent = '↻ Sync now';
  refresh();
}

async function choosePublishFolder() {
  const folder = await window.api.chooseFolder();
  if (folder) $('set-source').dataset.publishFolder = folder, ($('publish-status').textContent = folder, $('publish-status').className = 'pill');
}

async function publish() {
  const folder = $('set-source').dataset.publishFolder;
  if (!folder) { $('publish-status').textContent = 'choose a folder first'; $('publish-status').className = 'pill bad'; return; }
  const res = await window.api.publishLibrary(folder);
  const st = $('publish-status');
  if (res.ok) { st.textContent = 'published → ' + res.target; st.className = 'pill ok'; }
  else { st.textContent = 'error: ' + res.error; st.className = 'pill bad'; }
}

// ---- CSV import / export --------------------------------------------------
// Parse RFC-4180-style CSV: quoted fields, commas & newlines inside quotes,
// and "" as an escaped quote. Returns an array of string arrays (rows).
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  // Normalise line endings so \r\n and \r behave like \n.
  const s = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } // escaped quote
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field); field = '';
      rows.push(row); row = [];
    } else {
      field += c;
    }
  }
  // Flush trailing field/row (unless the input ended on a clean newline).
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length && r.some((v) => v.trim() !== ''));
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function setImportStatus(text, kind) {
  const el = $('import-status');
  el.style.display = 'inline-block';
  el.textContent = text;
  el.className = 'pill ' + (kind || '');
}

// Column headers we understand (case-insensitive). Anything else falls back to
// positional order: column 1 = trigger, column 2 = replacement, column 3 = label.
function importCSV(text) {
  const rows = parseCSV(text);
  if (!rows.length) { setImportStatus('empty file - nothing to import', 'bad'); return; }

  const norm = (h) => String(h || '').trim().toLowerCase();
  const header = rows[0].map(norm);
  const known = ['trigger', 'shortcut', 'abbreviation', 'replacement', 'expansion', 'expands to', 'text', 'value', 'label', 'name', 'description'];
  const hasHeader = header.some((h) => known.includes(h));

  let iTrig = 0, iRepl = 1, iLabel = 2;
  if (hasHeader) {
    const find = (names) => header.findIndex((h) => names.includes(h));
    iTrig = find(['trigger', 'shortcut', 'abbreviation']);
    iRepl = find(['replacement', 'expansion', 'expands to', 'text', 'value']);
    iLabel = find(['label', 'name', 'description']);
  }
  if (iTrig < 0) iTrig = 0;
  if (iRepl < 0) iRepl = 1;

  const dataRows = hasHeader ? rows.slice(1) : rows;
  const list = (state.personal || []).slice();
  const indexByTrigger = new Map();
  list.forEach((s, i) => indexByTrigger.set(s.trigger, i));

  let added = 0, updated = 0, skipped = 0;
  for (const r of dataRows) {
    const trigger = (r[iTrig] || '').trim();
    const replacement = iRepl >= 0 ? (r[iRepl] || '') : '';
    const label = (iLabel >= 0 && r[iLabel] != null && r[iLabel].trim()) ? r[iLabel].trim() : trigger;
    if (!trigger) { skipped++; continue; }
    const snippet = { trigger, replacement, label, enabled: true, origin: 'personal' };
    if (indexByTrigger.has(trigger)) {
      const existing = list[indexByTrigger.get(trigger)];
      if (existing.attachment) snippet.attachment = existing.attachment; // keep any attachment
      list[indexByTrigger.get(trigger)] = snippet;
      updated++;
    } else {
      indexByTrigger.set(trigger, list.length);
      list.push(snippet);
      added++;
    }
  }

  if (!added && !updated) { setImportStatus('no valid rows found (need a trigger column)', 'bad'); return; }

  window.api.savePersonal(list).then((res) => {
    if (res && res.ok === false && res.error === 'locked') {
      setImportStatus('import blocked: your trial has ended. Subscribe or redeem a code to add snippets.', 'bad');
      return;
    }
    const parts = [];
    if (added) parts.push(added + ' added');
    if (updated) parts.push(updated + ' updated');
    if (skipped) parts.push(skipped + ' skipped');
    setImportStatus('imported: ' + parts.join(', '), 'ok');
    refresh();
  });
}

function exportCSV() {
  // Export is a paid-only feature (off during the trial and after it ends).
  if (!canExport()) {
    goToAccountTab();
    billingStatus('Export is a Pro feature. Subscribe or redeem a code to enable it.', 'bad');
    return;
  }
  const list = state.personal || [];
  const lines = ['trigger,replacement,label'];
  list.forEach((s) => {
    lines.push([csvCell(s.trigger), csvCell(s.replacement), csvCell(s.label || s.trigger)].join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'trexpanda-macros.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---- updates ----------------------------------------------------------------
function renderUpdateReady() {
  const ready = state.pendingUpdate;
  $('btn-install-update').style.display = ready ? '' : 'none';
  $('btn-check-updates').style.display = ready ? 'none' : '';
  if (ready) $('update-status').textContent = 'Version ' + ready + ' is downloaded. Restart Trexpanda to finish (takes a few seconds).';
}
async function checkUpdates() {
  const b = $('btn-check-updates'); const st = $('update-status');
  b.disabled = true; b.textContent = 'Checking…';
  const r = (window.api.checkUpdates && await window.api.checkUpdates()) || { status: 'error' };
  b.disabled = false; b.textContent = 'Check for updates';
  const msg = {
    latest: "You're up to date (version " + r.current + ').',
    downloading: 'Version ' + r.version + ' is available and downloading. You\'ll be asked to restart when it\'s ready.',
    ready: 'Version ' + r.version + ' is downloaded. Restart Trexpanda to finish.',
  }[r.status] || r.message || 'Could not check for updates.';
  st.textContent = msg;
  if (r.status === 'ready') { state.pendingUpdate = r.version; renderUpdateReady(); }
  toast(msg, r.status === 'error' ? 'bad' : (r.status === 'latest' ? 'ok' : ''));
}
$('btn-check-updates').addEventListener('click', checkUpdates);
$('btn-install-update').addEventListener('click', () => window.api.installUpdate && window.api.installUpdate());

// Help menu / tray items arrive here.
if (window.api.onMenu) window.api.onMenu((action) => {
  if (action === 'check-updates') { showView('settings'); $('updates-card').scrollIntoView({ block: 'center' }); checkUpdates(); }
  else if (action === 'shortcuts') openShortcuts();
  else if (action === 'support') showView('support');
});

// ---- helpers --------------------------------------------------------------

/** Short result message in the corner ("Snippet saved"). kind: 'ok' | 'bad' | ''. */
let toastTimer = null;
function toast(msg, kind) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'toast show ' + (kind || '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast ' + (kind || ''); }, kind === 'bad' ? 6000 : 2600);
}

/**
 * In-app confirmation (instead of the browser's confirm pop-up).
 * Resolves true when the user presses the OK button, false otherwise.
 */
let confirmResolve = null;
function askConfirm({ title, body, ok, danger }) {
  if (confirmResolve) confirmResolve(false);
  $('confirm-title').textContent = title || 'Are you sure?';
  $('confirm-body').textContent = body || '';
  const okBtn = $('confirm-ok');
  okBtn.textContent = ok || 'OK';
  okBtn.className = danger ? 'primary danger-solid' : 'primary';
  $('confirm').classList.add('show');
  okBtn.focus();
  return new Promise((resolve) => { confirmResolve = resolve; });
}
function closeConfirm(result) {
  $('confirm').classList.remove('show');
  const r = confirmResolve; confirmResolve = null;
  if (r) r(result);
}
$('confirm-ok').addEventListener('click', () => closeConfirm(true));
$('confirm-cancel').addEventListener('click', () => closeConfirm(false));
$('confirm').addEventListener('click', (e) => { if (e.target.id === 'confirm') closeConfirm(false); });
window.askConfirm = askConfirm; // support.js uses it too
window.toast = toast;

// Drop-down menus (More ⋯, Insert ▾).
function closeMenus() {
  document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  document.querySelectorAll('[aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
}
function toggleMenu(id, btn) {
  const m = $(id);
  const open = !m.classList.contains('open');
  closeMenus();
  if (open) { m.classList.add('open'); if (btn) btn.setAttribute('aria-expanded', 'true'); }
}
document.addEventListener('click', (e) => { if (!e.target.closest('.menu-wrap')) closeMenus(); });

function openShortcuts() { $('shortcuts').classList.add('show'); $('shortcuts-close').focus(); }
function closeShortcuts() { $('shortcuts').classList.remove('show'); }

function showView(name) {
  const tab = document.querySelector('.tab[data-view="' + name + '"]');
  if (tab && !tab.classList.contains('active')) tab.click();
}

// Window keyboard shortcuts (F1 lists them). Ctrl on Windows, Cmd on Mac.
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const editorOpen = $('modal').classList.contains('show');
  if (e.key === 'Escape') {
    if (document.querySelector('.menu.open')) { closeMenus(); return; }
    if ($('confirm').classList.contains('show')) { closeConfirm(false); return; }
    if ($('shortcuts').classList.contains('show')) { closeShortcuts(); return; }
    if (editorOpen) { closeEditor(); return; }
    return;
  }
  if (editorOpen) {
    if (mod && (e.key === 'Enter' || e.key.toLowerCase() === 's')) { e.preventDefault(); saveSnippet(); }
    return;
  }
  if ($('confirm').classList.contains('show') || $('shortcuts').classList.contains('show')) return;
  if (e.key === 'F1') { e.preventDefault(); openShortcuts(); return; }
  if (!mod || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'n') { e.preventDefault(); showView('snippets'); openEditor(-1); }
  else if (k === 'f') { e.preventDefault(); showView('snippets'); $('snip-search').focus(); $('snip-search').select(); }
  else if (k === ',') { e.preventDefault(); showView('settings'); }
});
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function oneLine(s) { return String(s || '').replace(/\s+/g, ' ').slice(0, 90); }

// ---- rich-text editor helpers ---------------------------------------------
// Stored plain text -> safe HTML for the editor (newlines become <br>).
function textToHtml(text) { return esc(text).replace(/\n/g, '<br>'); }

// True when the HTML carries real formatting (not just a plain line of text),
// so we only store the heavier HTML variant when it's actually needed.
function isFormatted(html) {
  const stripped = String(html).replace(/<br\s*\/?>(?=)/gi, '').replace(/<div>|<\/div>/gi, '').trim();
  return /<(b|strong|i|em|u|s|ul|ol|li|a|img|h[1-6]|blockquote|code|pre|span)\b|style=/i.test(stripped);
}

// Strip anything unsafe before we store or inject the HTML: script/style/etc.,
// inline event handlers, and javascript: URLs.
function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  doc.querySelectorAll('script,style,meta,link,iframe,object,embed').forEach((n) => n.remove());
  doc.querySelectorAll('*').forEach((el) => {
    [...el.attributes].forEach((attr) => {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      else if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(attr.value)) el.removeAttribute(attr.name);
    });
  });
  return doc.body.innerHTML;
}

// Sanitize HTML AT PASTE TIME. sanitizeHtml otherwise only runs on save, so
// pasting attacker-crafted HTML (e.g. <img src=x onerror=...>) into the
// contenteditable would insert it live into the renderer DOM and fire handlers
// before any sanitization. Intercept the paste, clean the HTML (or fall back to
// plain text), and insert the safe version.
(function attachPasteSanitizer() {
  const el = document.getElementById('edit-repl');
  if (!el) return;
  el.addEventListener('paste', (e) => {
    const cb = e.clipboardData || window.clipboardData;
    if (!cb) return;
    const html = cb.getData('text/html');
    const text = cb.getData('text/plain');
    e.preventDefault();
    if (html) {
      document.execCommand('insertHTML', false, sanitizeHtml(html));
    } else if (text != null) {
      document.execCommand('insertText', false, text);
    }
  });
})();

// Save/restore the editor selection so toolbar actions (esp. the link input,
// which steals focus) apply to the text the user had selected.
let rtSavedRange = null;
function rtSaveSelection() {
  const sel = window.getSelection();
  if (sel && sel.rangeCount) rtSavedRange = sel.getRangeAt(0).cloneRange();
}
function rtRestoreSelection() {
  if (!rtSavedRange) return;
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(rtSavedRange);
}

async function refresh() { state = await window.api.getState(); render(); }

// ---- admin panel (visible only to admins) ---------------------------------
function fmtDate(v) { return v ? new Date(v).toLocaleDateString() : '—'; }

function userStateLabel(u) {
  const now = Date.now();
  const grantActive = u.has_grant && (u.grant_unlocked_until == null || Date.parse(u.grant_unlocked_until) > now);
  const subActive = ['active', 'trialing', 'past_due'].includes(u.sub_status);
  if (subActive) return { t: 'Pro', c: 'ok' };
  if (grantActive) return { t: u.grant_unlocked_until ? 'Unlocked' : 'Unlocked (life)', c: 'ok' };
  const trialEnds = u.created_at ? Date.parse(u.created_at) + 30 * 86400000 : 0;
  if (now < trialEnds) return { t: 'Trial (' + Math.ceil((trialEnds - now) / 86400000) + 'd)', c: '' };
  return { t: 'Expired', c: 'bad' };
}

async function loadAdmin() {
  if (!isAdmin()) return;
  adminMsg('Loading…', '');
  const [usersR, couponsR, trialR] = await Promise.all([
    cc('adminListUsers', 200, 0), cc('adminListCoupons', 500), cc('adminTrialEnding', 5),
  ]);
  if (usersR.ok) renderAdminUsers(usersR.data || []);
  if (couponsR.ok) renderAdminCoupons(couponsR.data || []);
  if (trialR.ok) renderTrialEnding(trialR.data || []);
  adminMsg(usersR.ok ? '' : (usersR.error || 'Failed to load (are you an admin?)'), usersR.ok ? '' : 'bad');
}

function renderAdminUsers(users) {
  const rows = users.map((u) => {
    const st = userStateLabel(u);
    return '<tr>' +
      '<td>' + esc(u.email || u.id) + (u.is_admin ? ' <span class="chip on">admin</span>' : '') + '</td>' +
      '<td><span class="pill ' + st.c + '">' + st.t + '</span></td>' +
      '<td>' + fmtDate(u.created_at) + '</td>' +
      '<td class="row-actions" style="text-align:right">' +
      '<button data-grant="' + u.id + '">Grant</button>' +
      '<button data-grant30="' + u.id + '">+30d</button>' +
      '<button class="danger" data-revoke="' + u.id + '">Revoke</button></td></tr>';
  }).join('');
  $('admin-users').innerHTML = rows || '<tr><td colspan="4" class="empty">No users.</td></tr>';
  $('admin-user-count').textContent = users.length + ' user' + (users.length === 1 ? '' : 's');
  const bind = (attr, fn) => $('admin-users').querySelectorAll('[' + attr + ']').forEach((b) =>
    b.addEventListener('click', () => fn(b.getAttribute(attr))));
  bind('data-grant', (id) => grantUser(id, null));   // lifetime comp
  bind('data-grant30', (id) => grantUser(id, 30));   // 30 days
  bind('data-revoke', (id) => revokeUser(id));
}

function renderAdminCoupons(coupons) {
  const rows = coupons.map((c) => {
    const cap = c.max_redemptions == null ? '∞' : c.max_redemptions;
    const grant = c.kind === 'lifetime' ? 'lifetime' : (c.days + 'd');
    return '<tr><td><code>' + esc(c.code) + '</code></td><td>' + grant + '</td>' +
      '<td>' + c.times_redeemed + ' / ' + cap + '</td>' +
      '<td>' + (c.expires_at ? fmtDate(c.expires_at) : 'no expiry') + '</td>' +
      '<td>' + esc(c.batch || '') + '</td></tr>';
  }).join('');
  $('admin-coupons').innerHTML = rows || '<tr><td colspan="5" class="empty">No codes yet.</td></tr>';
}

function renderTrialEnding(list) {
  $('admin-trial-ending').innerHTML = list.length
    ? list.map((u) => '<div class="list-row"><div class="who"><strong>' + esc(u.email || u.id) +
        '</strong><span class="uname">trial ends ' + fmtDate(u.trial_ends_at) + '</span></div></div>').join('')
    : '<div class="empty" style="padding:12px">No trials ending in the next 5 days.</div>';
}

async function createCoupon() {
  const kind = $('cp-kind').value;
  const days = kind === 'days' ? parseInt($('cp-days').value, 10) || 0 : null;
  const max = $('cp-max').value ? parseInt($('cp-max').value, 10) : null;
  const code = $('cp-code').value.trim() || null;
  const res = await cc('adminCreateCoupon', { code, kind, days, maxRedemptions: max });
  if (!res.ok || (res.data && res.data.ok === false)) { adminCouponMsg((res.data && res.data.error) || res.error || 'Failed.', 'bad'); return; }
  adminCouponMsg('Created code: ' + res.data.code, 'ok');
  $('cp-code').value = '';
  loadAdmin();
}

async function bulkCoupons() {
  const kind = $('cp-kind').value;
  const days = kind === 'days' ? parseInt($('cp-days').value, 10) || 0 : null;
  const count = parseInt($('cp-bulk-count').value, 10) || 0;
  const prefix = $('cp-prefix').value.trim();
  if (count < 1) { adminCouponMsg('Enter how many codes to generate.', 'bad'); return; }
  const res = await cc('adminCreateCouponsBulk', { count, prefix, kind, days, maxRedemptions: 1 });
  if (!res.ok || (res.data && res.data.ok === false)) { adminCouponMsg((res.data && res.data.error) || res.error || 'Failed.', 'bad'); return; }
  const codes = (res.data && res.data.codes) || [];
  adminCouponMsg('Generated ' + codes.length + ' codes (batch "' + (res.data.batch || 'bulk') + '").', 'ok');
  $('admin-bulk-output').style.display = 'block';
  $('admin-bulk-output').value = codes.join('\n');
  loadAdmin();
}

async function grantUser(id, days) {
  const res = await cc('adminGrantUser', id, days, null);
  if (!res.ok || (res.data && res.data.ok === false)) { adminMsg((res.data && res.data.error) || res.error || 'Failed.', 'bad'); return; }
  adminMsg(days ? 'Granted ' + days + ' days.' : 'Granted lifetime Pro.', 'ok');
  loadAdmin();
}

async function revokeUser(id) {
  const res = await cc('adminRevokeUser', id);
  if (!res.ok || (res.data && res.data.ok === false)) { adminMsg((res.data && res.data.error) || res.error || 'Failed.', 'bad'); return; }
  adminMsg('Revoked coupon/comp access (paid subscriptions are unaffected).', 'ok');
  loadAdmin();
}

function adminMsg(m, k) { pill('admin-status', m, k); }
function adminCouponMsg(m, k) { pill('admin-coupon-status', m, k); }

// ---- wire up --------------------------------------------------------------
$('btn-add').addEventListener('click', () => openEditor(-1));
$('snip-empty-add').addEventListener('click', () => openEditor(-1));
$('status-toggle').addEventListener('change', (e) => setEnabled(e.target.checked));
$('acct-chip').addEventListener('click', goToAccountTab);
$('btn-more').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('more-menu', $('btn-more')); });
$('btn-shortcuts').addEventListener('click', () => { closeMenus(); openShortcuts(); });
$('shortcuts-close').addEventListener('click', closeShortcuts);
$('shortcuts').addEventListener('click', (e) => { if (e.target.id === 'shortcuts') closeShortcuts(); });
$('btn-upgrade-top').addEventListener('click', () => { goToAccountTab(); startUpgrade(); });
$('btn-upgrade').addEventListener('click', startUpgrade);
$('btn-manage-billing').addEventListener('click', manageBilling);
$('btn-redeem').addEventListener('click', doRedeem);
$('btn-create-coupon').addEventListener('click', createCoupon);
$('btn-bulk-coupon').addEventListener('click', bulkCoupons);
$('btn-refresh-admin').addEventListener('click', loadAdmin);
$('btn-cancel').addEventListener('click', closeEditor);
$('btn-save-snippet').addEventListener('click', saveSnippet);
$('btn-save-settings').addEventListener('click', saveSettings);
$('btn-sync').addEventListener('click', syncNow);
$('btn-choose-folder').addEventListener('click', choosePublishFolder);
$('btn-publish').addEventListener('click', publish);
$('btn-import').addEventListener('click', () => { closeMenus(); $('import-input').click(); });
$('btn-export').addEventListener('click', () => { closeMenus(); exportCSV(); });
if ($('snip-search')) $('snip-search').addEventListener('input', renderSnippets);
(function initSnippetTools() {
  const sel = $('snip-sort');
  try { const v = localStorage.getItem(SORT_KEY); if (v && [...sel.options].some((o) => o.value === v)) sel.value = v; } catch (_) {}
  sel.addEventListener('change', () => { try { localStorage.setItem(SORT_KEY, sel.value); } catch (_) {} renderSnippets(); });
  $('bulk-delete').addEventListener('click', bulkDelete);
  $('bulk-clear').addEventListener('click', () => { selected.clear(); renderSnippets(); });
  const svRange = $('sv-range');
  if (svRange) svRange.addEventListener('change', () => {
    try { localStorage.setItem('svRange', svRange.value); } catch (_) {}
    renderSavings();
  });
  const wpm = $('sv-wpm');
  wpm.addEventListener('change', async () => {
    const v = Math.min(200, Math.max(5, Math.round(Number(wpm.value) || 35)));
    wpm.value = v;
    await window.api.saveSettings({ typingWpm: v });
    refresh();
  });
})();
$('import-input').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => importCSV(String(reader.result));
  reader.onerror = () => setImportStatus('could not read file', 'bad');
  reader.readAsText(file);
});
$('btn-attach').addEventListener('click', () => $('attach-input').click());
$('attach-input').addEventListener('change', (e) => { onAttachFile(e.target.files[0]); e.target.value = ''; });
$('btn-attach-remove').addEventListener('click', () => { editAttachment = null; renderAttachment(); });

// ---- rich-text toolbar ----------------------------------------------------
// Keep the editor's text selection when a toolbar button is pressed.
$('rt-toolbar').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
$('rt-toolbar').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'rt-image') { rtSaveSelection(); $('rt-image-input').click(); return; }
  if (btn.id === 'rt-insert') { toggleMenu('rt-insert-menu', btn); return; }
  if (btn.dataset.insert) {
    closeMenus();
    $('edit-repl').focus();
    document.execCommand('insertText', false, btn.dataset.insert);
    return;
  }
  if (btn.id === 'rt-insert-field') {
    closeMenus();
    rtSaveSelection();
    $('rt-field-row').style.display = 'flex';
    $('rt-field-name').value = '';
    $('rt-field-name').focus();
    return;
  }
  const cmd = btn.dataset.cmd;
  if (!cmd) return;
  if (cmd === 'createLink') {
    rtSaveSelection();
    const row = $('rt-link-row');
    row.style.display = 'flex';
    $('rt-link-url').value = '';
    $('rt-link-url').focus();
    return;
  }
  $('edit-repl').focus();
  document.execCommand(cmd, false, null);
});
$('rt-image-input').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !file.type.startsWith('image/')) return;
  if (file.size > MAX_ATTACH_BYTES) { editMsg('Image is too large (max 1 MB). Please use a smaller image.', 'bad'); return; }
  editMsg('');
  const reader = new FileReader();
  reader.onload = () => { $('edit-repl').focus(); rtRestoreSelection(); document.execCommand('insertImage', false, String(reader.result)); };
  reader.readAsDataURL(file);
});
$('rt-link-apply').addEventListener('click', () => {
  const url = $('rt-link-url').value.trim();
  $('rt-link-row').style.display = 'none';
  $('edit-repl').focus();
  rtRestoreSelection();
  if (url) document.execCommand('createLink', false, url);
});
$('rt-link-cancel').addEventListener('click', () => { $('rt-link-row').style.display = 'none'; $('edit-repl').focus(); });
// Fill-in field: the name becomes {{name}}; {}= are not allowed in a field name.
function insertField() {
  const name = $('rt-field-name').value.replace(/[{}=]/g, '').trim();
  $('rt-field-row').style.display = 'none';
  $('edit-repl').focus();
  rtRestoreSelection();
  if (name) document.execCommand('insertText', false, '{{' + name + '}}');
}
$('rt-field-apply').addEventListener('click', insertField);
$('rt-field-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); insertField(); } });
$('rt-field-cancel').addEventListener('click', () => { $('rt-field-row').style.display = 'none'; $('edit-repl').focus(); });
$('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeEditor(); });

// ===========================================================================
// Cloud: accounts, friends & library sharing
// ===========================================================================

let cloud = {
  status: { configured: false, signedIn: false, user: null },
  myLibId: null,
  sharedWith: new Set(), // friend userIds my library is shared with
  friends: { friends: [], incoming: [], outgoing: [] },
  shared: [], // libraries shared WITH me
  subs: new Set(), // library ids I've turned on
};

function cc(method, ...args) {
  return window.api.cloud.call(method, ...args).then((r) => r || { ok: false, error: 'no response' });
}
function initial(s) { return (String(s || '?').trim()[0] || '?').toUpperCase(); }

async function refreshCloud() {
  const st = await cc('status');
  cloud.status = st.ok ? st.data : { configured: false, signedIn: false, reason: st.error };
  renderCloud();
  if (!cloud.status.configured || !cloud.status.signedIn) return;

  const [lib, fr, sh, subs] = await Promise.all([
    cc('ensureDefaultLibrary'), cc('listFriends'), cc('sharedWithMe'), cc('getSubscriptions'),
  ]);
  cloud.myLibId = lib.ok ? lib.data.id : null;
  cloud.friends = fr.ok ? fr.data : { friends: [], incoming: [], outgoing: [] };
  cloud.shared = sh.ok ? sh.data : [];
  cloud.subs = new Set(subs.ok ? subs.data : []);
  cloud.sharedWith = new Set();
  if (cloud.myLibId) {
    const shares = await cc('listShares', cloud.myLibId);
    if (shares.ok) cloud.sharedWith = new Set(shares.data.map((x) => x.userId));
  }
  renderCloud();
}

function renderCloud() {
  const s = cloud.status || {};
  const pill = $('pill-account');
  const chip = $('acct-chip');
  if (s.signedIn && s.user) {
    pill.textContent = s.user.displayName || ('@' + (s.user.username || 'you'));
    $('acct-avatar').textContent = initial(s.user.displayName || s.user.username);
    chip.classList.remove('out');
  } else {
    pill.textContent = s.needsTwoStep ? 'Enter your code' : 'Not signed in';
    $('acct-avatar').textContent = '?';
    chip.classList.add('out');
  }

  const un = $('cloud-unavailable');
  const auth = $('auth-panel');
  const acct = $('account-panel');
  const ts = $('twostep-panel');
  ts.style.display = 'none';
  if (!s.configured) {
    un.style.display = 'block';
    un.textContent = "⚠️ Sign-in and sharing are unavailable in this copy of Trexpanda. Please download the latest version from trexpanda.com.";
    auth.style.display = 'none'; acct.style.display = 'none';
    return;
  }
  un.style.display = 'none';
  if (s.signedIn) { auth.style.display = 'none'; acct.style.display = 'block'; renderAccount(); }
  else if (s.needsTwoStep) {
    auth.style.display = 'none'; acct.style.display = 'none'; ts.style.display = 'block';
    $('ts-email').textContent = (s.user && s.user.email) || 'your account';
  }
  else { auth.style.display = 'block'; acct.style.display = 'none'; }
}

// ---- two-step sign-in (authenticator app) ---------------------------------
let tsFactorId = null; // setup in progress

function renderTwoStep() {
  const on = !!(cloud.status && cloud.status.twoStep);
  const state = $('ts-state');
  state.textContent = on ? 'On' : 'Off';
  state.className = 'chip' + (on ? ' on' : '');
  $('ts-desc').textContent = on
    ? 'Signing in on a new computer asks for a code from your authenticator app.'
    : 'Ask for a code from Google Authenticator when you sign in on a new computer.';
  const settingUp = !!tsFactorId;
  $('btn-ts-on').style.display = !on && !settingUp ? '' : 'none';
  $('btn-ts-off').style.display = on && $('ts-off-box').style.display === 'none' ? '' : 'none';
  $('ts-setup').style.display = settingUp ? 'block' : 'none';
}
function tsStatus(m, k) { pill('ts-status', m, k); }

async function twoStepStart() {
  tsStatus('');
  const b = $('btn-ts-on'); b.disabled = true;
  const r = await cc('twoStepStart');
  b.disabled = false;
  if (!r.ok) { tsStatus(r.error, 'bad'); return; }
  tsFactorId = r.data.factorId;
  $('ts-qr').src = r.data.qr;
  $('ts-secret').textContent = String(r.data.secret || '').replace(/(.{4})/g, '$1 ').trim();
  $('ts-setup-code').value = '';
  renderTwoStep();
  $('ts-setup-code').focus();
}
async function twoStepConfirm() {
  const b = $('btn-ts-confirm'); b.disabled = true;
  const r = await cc('twoStepConfirm', tsFactorId, $('ts-setup-code').value);
  b.disabled = false;
  if (!r.ok) { tsStatus(r.error, 'bad'); return; }
  tsFactorId = null;
  $('ts-qr').removeAttribute('src'); $('ts-secret').textContent = '';
  tsStatus('');
  await refreshCloud();
  toast('Two-step sign-in is on', 'ok');
}
async function twoStepSetupCancel() {
  const id = tsFactorId; tsFactorId = null;
  $('ts-qr').removeAttribute('src'); $('ts-secret').textContent = '';
  tsStatus('');
  renderTwoStep();
  if (id) await cc('twoStepCancel', id);
}
async function twoStepDisable() {
  const b = $('btn-ts-off-confirm'); b.disabled = true;
  const r = await cc('twoStepDisable', $('ts-off-code').value);
  b.disabled = false;
  if (!r.ok) { tsStatus(r.error, 'bad'); return; }
  $('ts-off-box').style.display = 'none'; $('ts-off-code').value = '';
  tsStatus('');
  await refreshCloud();
  toast('Two-step sign-in is off', 'ok');
}
async function twoStepVerify() {
  const err = $('ts-error'); err.style.display = 'none';
  const b = $('btn-ts-verify'); b.disabled = true; b.textContent = 'Checking…';
  const r = await cc('twoStepVerify', $('ts-code').value);
  b.disabled = false; b.textContent = 'Verify';
  if (!r.ok) { err.textContent = r.error; err.style.display = 'block'; $('ts-code').select(); return; }
  $('ts-code').value = '';
  await refreshCloud();
  window.api.syncNow();
}
$('btn-ts-on').addEventListener('click', twoStepStart);
$('btn-ts-confirm').addEventListener('click', twoStepConfirm);
$('btn-ts-setup-cancel').addEventListener('click', twoStepSetupCancel);
$('btn-ts-off').addEventListener('click', () => { $('ts-off-box').style.display = 'block'; renderTwoStep(); $('ts-off-code').focus(); });
$('btn-ts-off-cancel').addEventListener('click', () => { $('ts-off-box').style.display = 'none'; $('ts-off-code').value = ''; tsStatus(''); renderTwoStep(); });
$('btn-ts-off-confirm').addEventListener('click', twoStepDisable);
$('btn-ts-verify').addEventListener('click', twoStepVerify);
$('btn-ts-cancel').addEventListener('click', async () => { await cc('signOut'); await refreshCloud(); });
// Enter submits each code box.
[['ts-code', twoStepVerify], ['ts-setup-code', twoStepConfirm], ['ts-off-code', twoStepDisable]].forEach(([id, fn]) =>
  $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); fn(); } }));

function renderAccount() {
  const u = cloud.status.user || {};
  renderTwoStep();
  $('me-name').textContent = u.displayName || u.username || 'You';
  $('me-username').textContent = '@' + (u.username || '');
  $('me-avatar').textContent = initial(u.displayName || u.username);
  $('set-autopublish').checked = !!(state.settings && state.settings.publishToCloud);

  const inc = cloud.friends.incoming || [];
  $('incoming-wrap').style.display = inc.length ? 'block' : 'none';
  $('incoming-list').innerHTML = inc.map((x) => friendRow(x, 'incoming')).join('');

  const out = cloud.friends.outgoing || [];
  $('outgoing-wrap').style.display = out.length ? 'block' : 'none';
  $('outgoing-list').innerHTML = out.map((x) => friendRow(x, 'outgoing')).join('');

  const fr = cloud.friends.friends || [];
  $('friends-empty').style.display = fr.length ? 'none' : 'block';
  $('friends-list').innerHTML = fr.map((x) => friendRow(x, 'friend')).join('');

  const sh = cloud.shared || [];
  $('shared-empty').style.display = sh.length ? 'none' : 'block';
  $('shared-list').innerHTML = sh.map(sharedRow).join('');

  wireCloudRows();
}

function friendRow(x, kind) {
  const p = x.profile || {};
  const name = esc(p.display_name || p.username || 'Unknown user');
  const uname = esc('@' + (p.username || 'user'));
  let actions = '';
  if (kind === 'incoming') {
    actions = `<button class="primary" data-accept="${esc(x.friendshipId)}">Accept</button>` +
      `<button class="danger" data-decline="${esc(x.friendshipId)}">Decline</button>`;
  } else if (kind === 'outgoing') {
    actions = `<span class="chip">pending</span>` +
      `<button class="danger" data-cancel="${esc(x.friendshipId)}">Cancel</button>`;
  } else {
    const on = cloud.sharedWith.has(x.userId);
    actions = `<span class="chip ${on ? 'on' : ''}">${on ? 'shared' : 'not shared'}</span>` +
      `<button data-share="${esc(x.userId)}" data-on="${on ? 1 : 0}">${on ? 'Unshare' : 'Share'}</button>` +
      `<button class="danger" data-unfriend="${esc(x.friendshipId)}">Remove</button>`;
  }
  return `<div class="list-row"><div class="avatar">${esc(initial(p.display_name || p.username))}</div>` +
    `<div class="who"><strong>${name}</strong><span class="uname">${uname}</span></div>` +
    `<div class="grow"></div><div class="actions">${actions}</div></div>`;
}

function sharedRow(l) {
  const owner = l.owner || {};
  const on = cloud.subs.has(l.id);
  return `<div class="list-row"><div class="avatar">${esc(initial(owner.display_name || owner.username))}</div>` +
    `<div class="who"><strong>${esc(l.name || 'Library')}</strong>` +
    `<span class="uname">from @${esc(owner.username || 'user')}</span></div>` +
    `<div class="grow"></div><div class="actions">` +
    `<span class="chip ${on ? 'on' : ''}">${on ? 'on' : 'off'}</span>` +
    `<button data-sub="${esc(l.id)}" data-on="${on ? 1 : 0}">${on ? 'Turn off' : 'Use these'}</button>` +
    `</div></div>`;
}

function wireCloudRows() {
  const bind = (attr, fn) => document.querySelectorAll('[' + attr + ']').forEach((b) =>
    b.addEventListener('click', () => fn(b)));
  bind('data-accept', (b) => respond(b.dataset.accept, true));
  bind('data-decline', (b) => respond(b.dataset.decline, false));
  bind('data-cancel', (b) => removeFriend(b.dataset.cancel));
  bind('data-unfriend', (b) => removeFriend(b.dataset.unfriend));
  bind('data-share', (b) => toggleShare(b.dataset.share, b.dataset.on === '1'));
  bind('data-sub', (b) => toggleSub(b.dataset.sub, b.dataset.on === '1'));
}

// ---- cloud actions --------------------------------------------------------
function authError(msg) {
  const el = $('auth-error');
  if (!msg) { el.style.display = 'none'; return; }
  el.style.display = 'block'; el.textContent = msg;
}

async function doSignIn() {
  authError('');
  const email = $('si-email').value.trim();
  const password = $('si-password').value;
  if (!email || !password) { authError('Enter your email and password.'); return; }
  const btn = $('btn-signin'); btn.disabled = true; btn.textContent = 'Signing in…';
  const res = await cc('signIn', { email, password });
  btn.disabled = false; btn.textContent = 'Sign in';
  if (!res.ok) { authError(res.error); return; }
  $('si-password').value = '';
  await refreshCloud();
  if (res.data && res.data.needsTwoStep) { $('ts-code').focus(); return; }
  window.api.syncNow();
}

async function doSignUp() {
  authError('');
  const username = $('su-username').value.trim();
  const displayName = $('su-display').value.trim();
  const email = $('su-email').value.trim();
  const password = $('su-password').value;
  if (!username || !email || !password) { authError('Username, email and password are required.'); return; }
  const btn = $('btn-signup'); btn.disabled = true; btn.textContent = 'Creating…';
  const res = await cc('signUp', { email, password, username, displayName });
  btn.disabled = false; btn.textContent = 'Create account';
  if (!res.ok) { authError(res.error); return; }
  if (res.data && res.data.needsConfirmation) {
    // Switch tabs first: setAuthMode() clears the banner, so showing the
    // message before it would hide the instruction the user needs.
    setAuthMode('signin');
    $('si-email').value = email;
    authError('Account created. We sent a confirmation link to ' + email + '. Open it, then sign in here. No email? Check spam, or try again in a few minutes.');
    return;
  }
  await refreshCloud();
  window.api.syncNow();
}

async function doForgotPassword() {
  authError('');
  const email = $('si-email').value.trim();
  if (!email) { authError('Enter your email above, then choose "Forgot password?" again.'); return; }
  const btn = $('btn-forgot'); btn.disabled = true;
  const res = await cc('requestPasswordReset', { email });
  btn.disabled = false;
  // Same message whether or not the address has an account (and for rate limits,
  // which Supabase only applies to existing accounts), so this can't be used to
  // check who is registered. Only a malformed address gets its own message.
  if (!res.ok && /Enter the email/.test(res.error || '')) { authError(res.error); return; }
  authError('If an account exists for ' + email + ', a password-reset link is on its way. It opens a page where you choose a new password. Nothing after a few minutes? Check spam, then try again later.');
}

async function doGoogle() {
  authError('');
  const btn = $('btn-google');
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = 'Opening your browser… complete sign-in there';
  const res = await cc('signInWithGoogle');
  btn.disabled = false;
  btn.innerHTML = original;
  if (!res.ok) { authError(res.error || 'Google sign-in failed.'); return; }
  await refreshCloud();
  if (res.data && res.data.needsTwoStep) { $('ts-code').focus(); return; }
  window.api.syncNow();
}

async function doDeleteAccount() {
  const ok = await askConfirm({
    title: 'Delete your Trexpanda account?',
    body: 'This permanently deletes your account and everything stored in the cloud: ' +
      'synced snippets, shared libraries, friends and profile. It cannot be undone.\n\n' +
      'Snippets on this computer stay on this computer.',
    ok: 'Delete account', danger: true,
  });
  if (!ok) return;
  const btn = $('btn-delete-account'); btn.disabled = true;
  const res = await cc('deleteAccount');
  btn.disabled = false;
  if (!res.ok) { toast(res.error || 'Could not delete your account. Please try again.', 'bad'); return; }
  if (res.data && res.data.ok === false) { toast(res.data.message || 'Your account could not be deleted yet.', 'bad'); return; }
  await refreshCloud();
  toast('Your account has been deleted.', 'ok');
}

async function doSignOut() {
  await cc('signOut');
  await refreshCloud();
  window.api.syncNow();
}

async function addFriend() {
  const input = $('add-friend-input');
  const uname = input.value.trim();
  const status = $('add-friend-status');
  if (!uname) return;
  const res = await cc('sendFriendRequest', uname);
  status.style.display = 'inline-block';
  if (res.ok) { status.className = 'pill ok'; status.textContent = 'Request sent to @' + res.data.to; input.value = ''; }
  else { status.className = 'pill bad'; status.textContent = res.error; }
  refreshCloud();
}

async function respond(id, accept) { await cc('respondToRequest', id, accept); refreshCloud(); window.api.syncNow(); }
async function removeFriend(id) { await cc('removeFriend', id); refreshCloud(); }

async function toggleShare(userId, currentlyOn) {
  if (!cloud.myLibId) {
    const l = await cc('ensureDefaultLibrary');
    cloud.myLibId = l.ok ? l.data.id : null;
  }
  if (!cloud.myLibId) return;
  if (currentlyOn) await cc('unshareLibrary', cloud.myLibId, userId);
  else {
    await cc('shareLibrary', cloud.myLibId, userId);
    await cc('publishPersonal'); // make sure the friend gets current snippets
  }
  refreshCloud();
}

async function toggleSub(libId, currentlyOn) {
  const next = new Set(cloud.subs);
  if (currentlyOn) next.delete(libId); else next.add(libId);
  await cc('setSubscriptions', [...next]);
  await refreshCloud();
  refresh(); // main re-synced the cloud cache; refresh Team view
}

async function publishCloud() {
  const status = $('publish-cloud-status');
  const btn = $('btn-publish-cloud'); btn.disabled = true; btn.textContent = 'Publishing…';
  const res = await cc('publishPersonal');
  btn.disabled = false; btn.textContent = 'Publish my snippets';
  status.style.display = 'inline-block';
  if (res.ok) { status.className = 'pill ok'; status.textContent = 'Published ' + res.data.count + ' snippet' + (res.data.count === 1 ? '' : 's'); }
  else { status.className = 'pill bad'; status.textContent = res.error; }
}

async function setAutoPublish() {
  await cc('setPublishToCloud', $('set-autopublish').checked);
  refresh();
}

function setAuthMode(mode) {
  document.querySelectorAll('.authtab').forEach((t) => t.classList.toggle('active', t.dataset.auth === mode));
  $('auth-signin').style.display = mode === 'signin' ? 'block' : 'none';
  $('auth-signup').style.display = mode === 'signup' ? 'block' : 'none';
  authError('');
}

// ---- cloud wire-up --------------------------------------------------------
document.querySelectorAll('.authtab').forEach((t) =>
  t.addEventListener('click', () => setAuthMode(t.dataset.auth)));
$('btn-google').addEventListener('click', doGoogle);
$('btn-signin').addEventListener('click', doSignIn);
$('btn-forgot').addEventListener('click', doForgotPassword);
$('btn-signup').addEventListener('click', doSignUp);
$('btn-signout').addEventListener('click', doSignOut);
$('btn-delete-account').addEventListener('click', doDeleteAccount);
$('btn-add-friend').addEventListener('click', addFriend);
$('add-friend-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') addFriend(); });
$('btn-publish-cloud').addEventListener('click', publishCloud);
$('set-autopublish').addEventListener('change', setAutoPublish);

window.api.onState((s) => { state = s; render(); });
window.api.cloud.onChange(() => refreshCloud());

// Returning to the app (e.g. after paying in the browser) — re-check Pro status
// so the plan flips to Pro without a manual refresh.
window.addEventListener('focus', () => {
  if (cloud.status && cloud.status.signedIn) cc('refreshEntitlement');
});

refresh();
refreshCloud();
