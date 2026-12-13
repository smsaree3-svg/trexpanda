'use strict';

/* Help & support (every user) and the Support desk (admins).
   Loaded after renderer.js and reuses its helpers: $, esc, cc, pill, plan, isAdmin, goToAccountTab.
   Everything shown here is escaped; ticket text is never interpreted as HTML. */

const SUP = { tab: 'report', files: [], tickets: [], current: null, deskBucket: 'approval', deskSearch: '', deskTicket: null };

const SUP_KIND = { bug: 'Problem', feature: 'Feature request', question: 'Question', auto: 'Automatic' };
const DESK_BUCKETS = [
  ['approval', 'Fix approval center', 'Investigated or fixed, waiting for your decision'],
  ['queue', 'Claude investigation queue', 'Handed to Claude Code, waiting for a report or rework'],
  ['new', 'New', 'Not yet handed to Claude Code'],
  ['critical', 'Critical & high', 'Open tickets with high severity'],
  ['user_bugs', 'User-reported bugs', 'Open problem reports from users'],
  ['auto', 'Automatic error monitor', 'Errors the app detected by itself'],
  ['in_progress', 'Fixes in progress', 'Approved fixes being built, or authorized for release'],
  ['failed', 'Failed fixes', 'Fixes whose automated tests failed'],
  ['releases', 'Deployment history', 'Fixes merged and released'],
  ['monitoring', 'Monitoring', 'Released fixes being watched for recurrence'],
  ['resolved', 'Resolved incidents', 'Fixed and confirmed — searchable knowledge base'],
  ['reply', 'Waiting for your reply', 'The reporter wrote back'],
  ['closed', 'Rejected & closed', ''],
  ['all', 'All tickets', ''],
];
const ENG_LABEL = {
  new: 'New', queued: 'In Claude queue', investigated: 'Investigated — needs approval', changes_requested: 'Changes requested',
  approved: 'Approved — fix being built', fix_ready: 'Fix ready — authorize release', fix_failed: 'Fix failed tests',
  deploy_authorized: 'Release authorized', monitoring: 'Released — monitoring', resolved: 'Resolved', rejected: 'Rejected', closed: 'Closed',
};

function supFmt(v) { if (!v) return '—'; const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString(); }
function supSize(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
function supSignedIn() { return !!(plan().signedIn || (typeof cloud !== 'undefined' && cloud.status && cloud.status.signedIn)); }
function supMsg(m, k) { pill('sup-status', m, k); }

function showView(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  $('view-' + name).classList.add('active');
}

// ---- Help & support (users) -------------------------------------------------
function openSupport(tab) {
  showView('support');
  supTab(tab || (SUP.tab === 'detail' ? 'tickets' : SUP.tab));
}

function supTab(tab) {
  SUP.tab = tab;
  document.querySelectorAll('#sup-tabs .authtab').forEach((t) => t.classList.toggle('active', t.dataset.t === tab || (tab === 'detail' && t.dataset.t === 'tickets')));
  $('sup-report').style.display = tab === 'report' ? 'block' : 'none';
  $('sup-tickets').style.display = tab === 'tickets' ? 'block' : 'none';
  $('sup-detail').style.display = tab === 'detail' ? 'block' : 'none';
  $('sup-done').style.display = 'none';
  const signed = supSignedIn();
  $('sup-signin').style.display = signed ? 'none' : 'block';
  if (!signed) { $('sup-report').style.display = 'none'; $('sup-tickets').style.display = 'none'; $('sup-detail').style.display = 'none'; return; }
  if (tab === 'tickets') loadMyTickets();
}

function renderSupFiles() {
  $('sup-files').innerHTML = SUP.files.map((f, i) =>
    `<span class="chip on">${esc(f.name)} · ${supSize(f.size)} <a href="#" data-rm="${i}" aria-label="Remove ${esc(f.name)}">✕</a></span>`).join(' ');
  $('sup-files').querySelectorAll('[data-rm]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault(); SUP.files.splice(Number(a.dataset.rm), 1); renderSupFiles();
  }));
}

const SUP_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'application/json', 'text/csv'];
function addSupFile(file) {
  if (SUP.files.length >= 5) { supMsg('Up to 5 files per ticket.', 'bad'); return; }
  const mime = file.type || (/\.log$|\.txt$/i.test(file.name) ? 'text/plain' : '');
  if (!SUP_TYPES.includes(mime)) { supMsg(file.name + ': use an image, PDF, or text/log file.', 'bad'); return; }
  if (file.size > 10 * 1024 * 1024) { supMsg(file.name + ' is larger than 10 MB.', 'bad'); return; }
  const r = new FileReader();
  r.onload = () => {
    SUP.files.push({ name: file.name, mime, size: file.size, data: String(r.result).split(',')[1] || '' });
    renderSupFiles();
  };
  r.readAsDataURL(file);
}

async function attachScreenshot() {
  const r = await cc('supportScreenshot');
  if (!r.ok) { supMsg(r.error, 'bad'); return; }
  const size = Math.round(r.data.data.length * 0.75);
  SUP.files.push(Object.assign({ size }, r.data));
  renderSupFiles();
}

async function previewDiagnostics() {
  const box = $('sup-diag');
  if (box.style.display === 'block') { box.style.display = 'none'; return; }
  const r = await cc('supportDiagnostics');
  box.textContent = r.ok ? r.data : r.error;
  box.style.display = 'block';
}

async function submitTicket() {
  const title = $('sup-title').value.trim();
  const description = $('sup-desc').value.trim();
  // Only what the server needs: a title of 3+ characters and some description.
  // Missing input is a nudge (amber), not an error (red).
  if (title.length < 3) { supMsg('Add a title of at least 3 characters.', 'warn'); $('sup-title').focus(); return; }
  if (!description) { supMsg('Describe what happened (a few words is fine).', 'warn'); $('sup-desc').focus(); return; }
  const btn = $('sup-submit'); btn.disabled = true; btn.textContent = 'Sending…'; supMsg('');
  const r = await cc('supportSubmit', {
    kind: $('sup-kind').value, title, description, steps: $('sup-steps').value.trim(),
    severity: $('sup-sev').value, includeDiagnostics: $('sup-incl').checked,
  }, SUP.files);
  btn.disabled = false; btn.textContent = 'Send to support';
  if (!r.ok) { supMsg(r.error, 'bad'); return; }
  ['sup-title', 'sup-desc', 'sup-steps'].forEach((id) => { $(id).value = ''; });
  SUP.files = []; renderSupFiles(); $('sup-diag').style.display = 'none';
  $('sup-report').style.display = 'none';
  $('sup-done').style.display = 'block';
  $('sup-done-ref').textContent = r.data.ref;
  $('sup-done-note').textContent = r.data.failed && r.data.failed.length
    ? 'Some files could not be attached: ' + r.data.failed.join('; ') : '';
}

async function loadMyTickets() {
  $('sup-list').innerHTML = '<div class="empty">Loading…</div>';
  const r = await cc('supportMyTickets');
  if (!r.ok) { $('sup-list').innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
  SUP.tickets = r.data || [];
  $('sup-list').innerHTML = SUP.tickets.length ? SUP.tickets.map((t) => `
    <button class="list-row sup-row" data-ref="${esc(t.ref)}" type="button">
      <span class="who grow"><b>${esc(t.title)}</b><span class="uname">${esc(t.ref)} · ${esc(SUP_KIND[t.kind] || t.kind)} · updated ${esc(supFmt(t.updated_at))}</span></span>
      <span class="pill ${t.status === 'resolved' ? 'ok' : ''}">${esc(t.status_label)}</span>
    </button>`).join('') : '<div class="empty">No tickets yet. Use <b>Report a problem</b> when something isn\'t working.</div>';
  $('sup-list').querySelectorAll('[data-ref]').forEach((b) => b.addEventListener('click', () => openMyTicket(b.dataset.ref)));
}

// While a ticket is open, check for Support's replies every 15 seconds (keeps what you are typing).
function supSig(t) { return [t.updated_at, (t.comments || []).length, t.status_label].join('|'); }
function watchMyTicket(ref) {
  clearInterval(SUP.poll);
  SUP.poll = setInterval(async () => {
    if (document.hidden || SUP.tab !== 'detail' || !SUP.current || SUP.current.ref !== ref) return;
    const r = await cc('supportTicket', ref);
    if (r.ok && r.data && supSig(r.data) !== supSig(SUP.current)) openMyTicket(ref, { quiet: true });
  }, 15000);
}

async function openMyTicket(ref, opts) {
  const quiet = opts && opts.quiet;
  const draft = quiet && $('sup-reply') ? $('sup-reply').value : '';
  if (!quiet) supTab('detail');
  const box = $('sup-detail-body');
  if (!quiet) box.innerHTML = '<div class="empty">Loading…</div>';
  const r = await cc('supportTicket', ref);
  if (!r.ok) { if (!quiet) box.innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
  const t = SUP.current = r.data;
  watchMyTicket(ref);
  box.innerHTML = `
    <div class="toolbar"><div><h3 style="margin:0">${esc(t.title)}</h3>
      <div class="hint">${esc(t.ref)} · ${esc(SUP_KIND[t.kind] || t.kind)} · opened ${esc(supFmt(t.created_at))}</div></div>
      <span class="spacer"></span><span class="pill ${t.status === 'resolved' ? 'ok' : ''}">${esc(t.status_label)}</span></div>
    <div class="sectitle">What you told us</div>
    <div class="sup-text">${esc(t.description)}</div>
    ${t.steps ? `<div class="sectitle">Steps</div><div class="sup-text">${esc(t.steps)}</div>` : ''}
    ${(t.attachments || []).length ? `<div class="hint" style="margin-top:8px">Files: ${t.attachments.map((a) => esc(a.name)).join(', ')}</div>` : ''}
    <div class="sectitle">Conversation</div>
    <div class="sup-thread">${(t.comments || []).length ? t.comments.map(supMsgHtml).join('') : '<div class="hint">No replies yet. We\'ll answer here.</div>'}</div>
    <label for="sup-reply">Add a message</label>
    <textarea id="sup-reply" placeholder="Anything else we should know?" style="min-height:80px;font-family:inherit"></textarea>
    <div class="modal-actions" style="justify-content:flex-start"><button class="primary" id="sup-reply-send">Send</button></div>`;
  if (draft) $('sup-reply').value = draft;
  $('sup-reply-send').addEventListener('click', async () => {
    const body = $('sup-reply').value.trim(); if (!body) return;
    const s = await cc('supportComment', t.ref, body);
    if (!s.ok) { supMsg(s.error, 'bad'); return; }
    openMyTicket(t.ref);
  });
}

function supMsgHtml(c) {
  const who = c.role === 'user' ? 'You' : c.role === 'system' ? 'Trexpanda' : 'Support';
  return `<div class="sup-msg ${c.role}${c.internal ? ' internal' : ''}"><div class="hint">${esc(who)}${c.internal ? ' · internal note' : ''} · ${esc(supFmt(c.created_at))}</div><div class="sup-text">${esc(c.body)}</div></div>`;
}

// ---- Support desk (admins) ----------------------------------------------------
async function loadDesk() {
  if (!isAdmin()) return;
  const counts = await cc('supportAdminCounts');
  const c = counts.ok ? counts.data : {};
  $('desk-buckets').innerHTML = DESK_BUCKETS.map(([k, label, hint]) =>
    `<button type="button" class="desk-bucket${SUP.deskBucket === k ? ' active' : ''}" data-b="${k}" title="${esc(hint)}">
      <span>${esc(label)}</span><b>${c[k] == null ? '' : c[k]}</b></button>`).join('');
  $('desk-buckets').querySelectorAll('[data-b]').forEach((b) => b.addEventListener('click', () => {
    SUP.deskBucket = b.dataset.b; SUP.deskTicket = null; loadDesk();
  }));
  if (!counts.ok) { $('desk-main').innerHTML = `<div class="banner">${esc(counts.error)}</div>`; return; }
  if (SUP.deskTicket) return openDeskTicket(SUP.deskTicket);
  const r = await cc('supportAdminList', SUP.deskBucket, SUP.deskSearch);
  const rows = r.ok ? r.data : [];
  const b = DESK_BUCKETS.find((x) => x[0] === SUP.deskBucket) || DESK_BUCKETS[0];
  $('desk-main').innerHTML = `
    <div class="toolbar"><div><strong style="font-size:15px">${esc(b[1])}</strong><div class="hint">${esc(b[2])}</div></div></div>
    ${r.ok ? '' : `<div class="banner">${esc(r.error)}</div>`}
    <table><thead><tr><th>Ticket</th><th>Status</th><th>Severity</th><th>Source</th><th>Updated</th></tr></thead>
    <tbody>${rows.length ? rows.map((t) => `<tr class="desk-row" data-ref="${esc(t.ref)}" tabindex="0">
      <td><b>${esc(t.title)}</b><div class="hint">${esc(t.ref)}${t.needs_reply ? ' · <span class="desk-flag">reply needed</span>' : ''}${t.occurrences > 1 ? ' · ' + t.occurrences + '×' : ''}</div></td>
      <td><span class="pill desk-eng ${esc(t.eng_status)}">${esc(ENG_LABEL[t.eng_status] || t.eng_status)}</span></td>
      <td><span class="sev ${esc(t.severity)}">${esc(t.severity)}</span></td>
      <td class="when">${t.source === 'auto' ? 'Error monitor' : esc(SUP_KIND[t.kind] || t.kind)}${t.platform ? '<br>' + esc(t.platform) + ' ' + esc(t.app_version || '') : ''}</td>
      <td class="when">${esc(supFmt(t.updated_at))}</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty">Nothing here.</td></tr>'}</tbody></table>`;
  $('desk-main').querySelectorAll('.desk-row').forEach((tr) => {
    const open = () => { SUP.deskTicket = tr.dataset.ref; openDeskTicket(tr.dataset.ref); };
    tr.addEventListener('click', open);
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  });
}

// Minimal, safe Markdown: escape first, then headings, fences, inline code, bold, lists.
function supMarkdown(md) {
  const out = []; let inCode = false; let buf = [];
  for (const line of String(md || '').split('\n')) {
    if (/^```/.test(line)) {
      if (inCode) { out.push('<pre class="sup-pre">' + esc(buf.join('\n')) + '</pre>'); buf = []; }
      inCode = !inCode; continue;
    }
    if (inCode) { buf.push(line); continue; }
    let h = esc(line).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    if (/^#{1,6} /.test(line)) out.push('<div class="sectitle">' + h.replace(/^#+ /, '') + '</div>');
    else if (/^\s*[-*] /.test(line)) out.push('<div class="sup-li">• ' + h.replace(/^\s*[-*] /, '') + '</div>');
    else if (!line.trim()) out.push('<div style="height:6px"></div>');
    else out.push('<div>' + h + '</div>');
  }
  if (inCode) out.push('<pre class="sup-pre">' + esc(buf.join('\n')) + '</pre>');
  return out.join('');
}

function supDiff(diff) {
  return '<pre class="sup-pre sup-diff">' + String(diff || '').split('\n').map((l) => {
    const cls = /^(\+\+\+|---|diff |index )/.test(l) ? 'h' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l.startsWith('@@') ? 'hunk' : '';
    return '<span class="' + cls + '">' + esc(l) + '</span>';
  }).join('\n') + '</pre>';
}

function deskActions(t) {
  const a = [];
  const btn = (act, label, cls, title) => a.push(`<button type="button" class="${cls || ''}" data-act="${act}" title="${esc(title || '')}">${esc(label)}</button>`);
  if (t.eng_status === 'investigated') {
    btn('approve', 'Approve fix', 'primary', 'Approve the investigation and proposed fix. Claude Code may then implement it on a branch.');
    btn('request_changes', 'Request changes', '', 'Send back with your note');
    btn('investigate_more', 'Request further investigation', '');
    btn('reject', 'Reject', 'danger');
  } else if (t.eng_status === 'fix_ready') {
    btn('authorize_deploy', 'Authorize release of ' + String(t.head_sha || '').slice(0, 7), 'primary', 'Merge exactly this reviewed commit and release it to users');
    btn('request_changes', 'Request changes', '');
    btn('reject', 'Reject', 'danger');
  } else if (t.eng_status === 'deploy_authorized' && !t.merge_sha) {
    btn('revoke_deploy', 'Revoke authorization', 'danger');
  } else if (['approved', 'fix_failed'].includes(t.eng_status)) {
    btn('request_changes', 'Request changes', '');
    btn('reject', 'Reject', 'danger');
  } else if (['new', 'queued', 'changes_requested'].includes(t.eng_status)) {
    btn('resolve', 'Resolve (answered)', '', 'For questions you answered yourself');
    btn('reject', 'Reject', 'danger');
  }
  if (t.merge_sha && !t.rollback_requested) btn('request_rollback', 'Request rollback', 'danger', 'Claude Code support-sync opens a revert pull request for you to review');
  if (['resolved', 'closed', 'rejected'].includes(t.eng_status)) btn('reopen', 'Reopen', '');
  if (!['closed', 'rejected', 'resolved'].includes(t.eng_status)) btn('close', 'Close', 'ghost');
  return a.join(' ');
}

async function openDeskTicket(ref) {
  const box = $('desk-main');
  box.innerHTML = '<div class="empty">Loading…</div>';
  const r = await cc('supportAdminTicket', ref);
  if (!r.ok) { box.innerHTML = `<div class="banner">${esc(r.error)}</div>`; return; }
  const t = r.data;
  const step = (on, label) => `<span class="desk-step${on ? ' on' : ''}">${esc(label)}</span>`;
  const order = ['new', 'queued', 'investigated', 'approved', 'fix_ready', 'deploy_authorized', 'monitoring', 'resolved'];
  const at = Math.max(0, order.indexOf(t.eng_status === 'changes_requested' ? 'queued' : t.eng_status === 'fix_failed' ? 'approved' : t.eng_status));
  box.innerHTML = `
    <div class="toolbar"><button type="button" class="ghost" id="desk-back">← Back</button>
      <span class="spacer"></span>
      <button type="button" id="desk-prompt" title="Copies a prompt to paste into Claude Code">Copy Claude Code prompt</button>
      <button type="button" id="desk-save">Download ticket (.md)</button></div>
    <div class="card">
      <div class="toolbar" style="margin:0"><div><h3 style="margin:0">${esc(t.title)}</h3>
        <div class="hint">${esc(t.ref)} · ${t.source === 'auto' ? 'Automatic error monitor · ' + t.occurrences + ' occurrence' + (t.occurrences === 1 ? '' : 's') : esc(SUP_KIND[t.kind] || t.kind) + (t.reporter_email ? ' from ' + esc(t.reporter_email) : '')}
        · ${esc(t.platform || '')} ${esc(t.app_version || '')} · opened ${esc(supFmt(t.created_at))}</div></div>
        <span class="spacer"></span>
        <select id="desk-sev" aria-label="Severity">${['low', 'medium', 'high', 'critical'].map((s) => `<option ${s === t.severity ? 'selected' : ''}>${s}</option>`).join('')}</select>
      </div>
      <div class="desk-steps">${step(at >= 1, 'Queued')}${step(at >= 2, 'Investigated')}${step(at >= 3, 'Approved')}${step(at >= 4, 'Tests passed')}${step(at >= 5, 'Release authorized')}${step(at >= 6, 'Released')}${step(at >= 7, 'Resolved')}</div>
      <div class="hint">Now: <b>${esc(ENG_LABEL[t.eng_status] || t.eng_status)}</b> · reporter sees “${esc(t.status_label)}”</div>
      <label for="desk-note">Note (required for “Request changes”; saved as an internal note Claude Code also sees)</label>
      <textarea id="desk-note" style="min-height:60px;font-family:inherit"></textarea>
      <div class="desk-actions">${deskActions(t)}</div>
      <span id="desk-status" class="pill" style="display:none;margin-top:8px"></span>
    </div>

    <div class="card"><h3>Original report</h3>
      <div class="sup-text">${esc(t.description || '(none)')}</div>
      ${t.steps ? `<div class="sectitle">Steps to reproduce</div><div class="sup-text">${esc(t.steps)}</div>` : ''}
      ${(t.attachments || []).length ? `<div class="sectitle">Attachments</div>${t.attachments.map((a) => a.url
        ? `<button type="button" class="ghost" data-url="${esc(a.url)}">${esc(a.name)} (${supSize(a.size)})</button>` : esc(a.name)).join(' ')}` : ''}
      ${t.diagnostics ? `<details><summary class="sectitle" style="cursor:pointer">Diagnostics (redacted)</summary><pre class="sup-pre">${esc(t.diagnostics)}</pre></details>` : ''}
    </div>

    <div class="card"><h3>Claude Code investigation</h3>
      ${t.report_md ? `<div class="hint">Uploaded ${esc(supFmt(t.report_at))} · commit ${esc(String(t.report_ref || '').slice(0, 7))}${t.approved_at ? ' · approved ' + esc(supFmt(t.approved_at)) : ''}</div><div class="sup-report">${supMarkdown(t.report_md)}</div>`
        : `<p class="sub">No investigation yet. ${['new', 'queued'].includes(t.eng_status) ? 'This ticket is waiting in the Claude Code queue (support-queue branch). Use “Copy Claude Code prompt” to start it now.' : ''}</p>`}
    </div>

    <div class="card"><h3>Code changes, tests and release</h3>
      ${t.pr_url ? `<p class="sub">Pull request: <a href="#" data-url="${esc(t.pr_url)}">${esc(t.pr_url)}</a> · state ${esc(t.pr_state || '')} · head <code>${esc(String(t.head_sha || '').slice(0, 7))}</code></p>` : '<p class="sub">No code changes yet. Claude Code opens a pull request only after you approve the fix.</p>'}
      ${t.tests ? `<div class="sectitle">Automated tests</div><span class="pill ${t.tests === 'passed' ? 'ok' : t.tests === 'failed' ? 'bad' : ''}">${esc(t.tests)}</span>${t.tests_detail ? `<pre class="sup-pre">${esc(t.tests_detail)}</pre>` : ''}` : ''}
      ${t.pr_diff ? `<details open><summary class="sectitle" style="cursor:pointer">Git diff (before → after)</summary>${supDiff(t.pr_diff)}</details>` : ''}
      ${t.deploy_auth_at ? `<div class="sectitle">Release</div><div class="hint">Authorized ${esc(supFmt(t.deploy_auth_at))} for commit <code>${esc(String(t.deploy_auth_sha || '').slice(0, 7))}</code>${t.merge_sha ? ' · merged <code>' + esc(t.merge_sha.slice(0, 7)) + '</code>' : ''}${t.release_tag ? ' · building ' + esc(t.release_tag) : ''}${t.released_version ? ' · released in ' + esc(t.released_version) + ' on ' + esc(supFmt(t.released_at)) : ''}${t.monitor_until && t.eng_status === 'monitoring' ? ' · watching until ' + esc(supFmt(t.monitor_until)) : ''}</div>` : ''}
      ${t.rollback_requested ? `<div class="banner warn" style="margin-top:10px">Rollback requested${t.rollback_pr_url ? ': <a href="#" data-url="' + esc(t.rollback_pr_url) + '">revert pull request</a> (review and merge it to roll back)' : ' — the next sync opens a revert pull request.'}</div>` : ''}
      ${t.resolution ? `<div class="sectitle">Resolution</div><div class="sup-text">${esc(t.resolution)}</div>` : ''}
    </div>

    <div class="card"><h3>Conversation</h3>
      <div class="sup-thread">${(t.comments || []).length ? t.comments.map(supMsgHtml).join('') : '<div class="hint">No messages yet.</div>'}</div>
      ${t.source === 'user' ? `<label for="desk-reply">Reply to the reporter</label><textarea id="desk-reply" style="min-height:70px;font-family:inherit"></textarea>
      <div class="modal-actions" style="justify-content:flex-start"><button type="button" class="primary" id="desk-reply-send">Send reply</button>
      <button type="button" id="desk-note-send">Save as internal note</button></div>` : ''}
    </div>

    <div class="card"><h3>Activity history</h3>
      <table><tbody>${(t.audit || []).slice().reverse().map((a) => `<tr><td class="when">${esc(supFmt(a.created_at))}</td>
        <td>${esc(a.actor_kind === 'admin' ? (a.actor_email || 'admin') : a.actor_kind)}</td><td>${esc(a.action.replace(/_/g, ' '))}</td>
        <td class="hint">${esc(Object.entries(a.detail || {}).map(([k, v]) => k + ': ' + (typeof v === 'string' ? v : JSON.stringify(v))).join(' · '))}</td></tr>`).join('')}</tbody></table>
    </div>`;

  const status = (m, k) => pill('desk-status', m, k);
  $('desk-back').addEventListener('click', () => { SUP.deskTicket = null; loadDesk(); });
  $('desk-prompt').addEventListener('click', async () => { const x = await cc('supportPrompt', t.ref); status(x.ok ? 'Prompt copied — paste it into Claude Code.' : x.error, x.ok ? 'ok' : 'bad'); });
  $('desk-save').addEventListener('click', async () => { const x = await cc('supportSaveTicket', t.ref); if (!x.ok) status(x.error, 'bad'); });
  box.querySelectorAll('[data-url]').forEach((el) => el.addEventListener('click', async (e) => { e.preventDefault(); const x = await cc('supportOpenUrl', el.dataset.url); if (!x.ok) status(x.error, 'bad'); }));
  $('desk-sev').addEventListener('change', async () => { const x = await cc('supportAdminAction', t.ref, 'set_severity', $('desk-sev').value); status(x.ok ? 'Severity saved' : x.error, x.ok ? 'ok' : 'bad'); });
  box.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', async () => {
    const act = b.dataset.act; const note = $('desk-note').value.trim();
    if (act === 'request_changes' && !note) { status('Write what should change in the note first.', 'bad'); $('desk-note').focus(); return; }
    if (['reject', 'request_rollback', 'authorize_deploy'].includes(act) && !(await window.askConfirm({ title: b.textContent + '?', ok: b.textContent }))) return;
    b.disabled = true;
    const x = await cc('supportAdminAction', t.ref, act, note || null, act === 'authorize_deploy' ? t.head_sha : null);
    b.disabled = false;
    if (!x.ok) { status(x.error, 'bad'); return; }
    openDeskTicket(t.ref);
  }));
  const send = async (internal) => {
    const body = $('desk-reply').value.trim(); if (!body) return;
    const x = await cc('supportAdminComment', t.ref, body, internal);
    if (!x.ok) { status(x.error, 'bad'); return; }
    openDeskTicket(t.ref);
  };
  if ($('desk-reply-send')) { $('desk-reply-send').addEventListener('click', () => send(false)); $('desk-note-send').addEventListener('click', () => send(true)); }
}

// ---- wiring -------------------------------------------------------------------
(function wireSupport() {
  $('sup-fab').addEventListener('click', () => openSupport('report'));
  document.querySelectorAll('#sup-tabs .authtab').forEach((t) => t.addEventListener('click', () => supTab(t.dataset.t)));
  $('sup-pick').addEventListener('click', () => $('sup-file').click());
  $('sup-file').addEventListener('change', (e) => { [...e.target.files].forEach(addSupFile); e.target.value = ''; });
  $('sup-shot').addEventListener('click', attachScreenshot);
  $('sup-diag-btn').addEventListener('click', (e) => { e.preventDefault(); previewDiagnostics(); });
  $('sup-submit').addEventListener('click', submitTicket);
  $('sup-signin-btn').addEventListener('click', () => goToAccountTab());
  $('sup-done-tickets').addEventListener('click', () => supTab('tickets'));
  $('sup-back').addEventListener('click', () => supTab('tickets'));
  const deskTab = document.querySelector('.tab[data-view="support-desk"]');
  if (deskTab) deskTab.addEventListener('click', () => loadDesk());
  let t = null;
  $('desk-search').addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => { SUP.deskSearch = $('desk-search').value.trim(); SUP.deskTicket = null; if (SUP.deskSearch) SUP.deskBucket = 'all'; loadDesk(); }, 300);
  });
  $('desk-refresh').addEventListener('click', () => loadDesk());
})();
