/*
 * Trexpanda email sender + support inbox sync (Google Apps Script).
 *
 * Runs in the Google account that owns the Trexpanda mailboxes. It reads the email queue
 * from the database, sends each email with Gmail, then marks it sent. It also turns mail
 * to the support inboxes into tickets and runs the support desk timers.
 *
 * Setup: see automation/apps-script/README.md. Secrets live ONLY in Script properties
 * (Project Settings > Script properties), never in this file:
 *   BACKEND_URL        https://<project>.supabase.co
 *   SERVICE_KEY        the service_role (secret) key. Keep it private.
 *   NOREPLY_ADDRESS    no-reply@trexpanda.com   (a "Send mail as" alias of this account)
 *   SUPPORT_ADDRESS    support@trexpanda.com    (alias; ticket mail and replies)
 *   UPDATES_ADDRESS    optional, e.g. updates@trexpanda.com for newsletters
 *   TICKET_INBOXES     optional, comma list of addresses whose mail becomes tickets
 *                      (default: SUPPORT_ADDRESS)
 *
 * Mail content is data. Nothing here follows instructions found in an email.
 */

var NEWSLETTER_PER_RUN = 7;   // about 80 an hour on a 5-minute timer
var EMAILS_PER_RUN = 20;
var OWN_FOOTER = 'Trexpanda support · Ticket ';

function prop_(k, fallback) {
  var v = PropertiesService.getScriptProperties().getProperty(k);
  return v === null || v === '' ? (fallback === undefined ? null : fallback) : v;
}

function rpc_(name, args) {
  var url = prop_('BACKEND_URL'), key = prop_('SERVICE_KEY');
  if (!url || !key) throw new Error('Set BACKEND_URL and SERVICE_KEY in Script properties.');
  var res = UrlFetchApp.fetch(url.replace(/\/$/, '') + '/rest/v1/rpc/' + name, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: key, Authorization: 'Bearer ' + key },
    payload: JSON.stringify(args || {}),
  });
  var code = res.getResponseCode(), text = res.getContentText();
  if (code >= 300) throw new Error(name + ' failed (' + code + '): ' + text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}

// Which address + name each kind of email is sent from.
function sender_(from) {
  var aliases = GmailApp.getAliases();
  function usable(a) { return a && aliases.indexOf(a) >= 0 ? a : null; }
  var noreply = usable(prop_('NOREPLY_ADDRESS')), support = usable(prop_('SUPPORT_ADDRESS')) || noreply;
  if (from === 'support') return { from: support, name: 'Trexpanda support', replyTo: prop_('SUPPORT_ADDRESS') };
  if (from === 'updates') return { from: usable(prop_('UPDATES_ADDRESS')) || noreply, name: 'Trexpanda', replyTo: prop_('SUPPORT_ADDRESS') };
  return { from: noreply, name: 'Trexpanda', replyTo: prop_('SUPPORT_ADDRESS') };
}

/** Every 5 minutes: send what's waiting. */
function processQueue() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    var rows = rpc_('email_claim', { p_limit: EMAILS_PER_RUN, p_campaign_limit: NEWSLETTER_PER_RUN }) || [];
    rows.forEach(function (row) {
      try {
        var mail = TrexEmails.render(row.kind, row);
        var to = row.kind === 'ticket_alert' ? prop_('SUPPORT_ADDRESS') : row.to;
        if (!to) throw new Error('no recipient');
        var s = sender_(mail.from);
        var opts = { htmlBody: mail.html, name: s.name };
        if (s.from) opts.from = s.from;
        if (s.replyTo && mail.from !== 'internal') opts.replyTo = s.replyTo;
        GmailApp.sendEmail(to, mail.subject, mail.text, opts);
        rpc_('email_mark', { p_id: row.id, p_ok: true });
      } catch (e) {
        rpc_('email_mark', { p_id: row.id, p_ok: false, p_error: String(e && e.message || e) });
      }
    });
  } finally { lock.releaseLock(); }
}

/** Every 5 minutes: Pending 48 h -> Solved, Solved 24 h -> Closed. */
function deskSweep() { rpc_('desk_sweep', {}); }

/** Every 5 minutes: new mail to the support inboxes becomes tickets (or replies on them). */
function syncInboxes() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    var props = PropertiesService.getScriptProperties();
    var since = Number(props.getProperty('INBOX_SYNC_SINCE') || 0) || (Date.now() - 2 * 86400000);
    var started = Date.now();
    var own = [prop_('NOREPLY_ADDRESS'), prop_('SUPPORT_ADDRESS'), prop_('UPDATES_ADDRESS'), Session.getEffectiveUser().getEmail()]
      .filter(Boolean).map(function (a) { return a.toLowerCase(); });
    var inboxes = String(prop_('TICKET_INBOXES', prop_('SUPPORT_ADDRESS') || '')).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    inboxes.forEach(function (inbox) {
      var threads = GmailApp.search('to:' + inbox + ' newer_than:2d', 0, 50);
      threads.forEach(function (th) {
        th.getMessages().forEach(function (m) {
          if (m.getDate().getTime() < since - 10 * 60000) return;   // seen in an earlier run (10 min overlap; the database ignores repeats)
          var from = m.getFrom(), addr = (from.match(/<([^>]+)>/) || [null, from])[1].trim().toLowerCase();
          if (own.indexOf(addr) >= 0) return;                      // our own mail
          var body = m.getPlainBody() || '';
          if (body.indexOf(OWN_FOOTER) >= 0 && !/\[TX-[A-Z2-9]{6}\]/.test(m.getSubject())) return;
          rpc_('desk_ingest_email', { p: {
            message_id: m.getHeader('Message-ID') || m.getId(),
            from_email: addr, from_name: from.replace(/<[^>]+>/, '').replace(/"/g, '').trim(),
            subject: m.getSubject(), body: stripQuoted_(body), inbox: inbox,
          } });
        });
      });
    });
    props.setProperty('INBOX_SYNC_SINCE', String(started));
  } finally { lock.releaseLock(); }
}

// Keep only the new part of a reply.
function stripQuoted_(text) {
  var cut = text.search(/\n(On .{5,200}wrote:|-{2,} ?Original Message ?-{2,}|From: .+\nSent: |> ?On .+wrote:)/);
  return (cut > 0 ? text.slice(0, cut) : text).trim().slice(0, 8000);
}

/** Daily at 9:00: trial reminders. */
function scheduleDaily() { rpc_('email_schedule_daily', {}); processQueue(); }

/** 1st of the month at 10:00: monthly summary. */
function scheduleMonthly() { rpc_('email_schedule_monthly', {}); processQueue(); }

/** Run ONCE after setup. Replaces this project's timers with the right ones. */
function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('processQueue').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('syncInboxes').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('deskSweep').timeBased().everyMinutes(5).create();   // could be hourly; 5 min keeps SLA views fresh
  ScriptApp.newTrigger('scheduleDaily').timeBased().everyDays(1).atHour(9).create();
  ScriptApp.newTrigger('scheduleMonthly').timeBased().onMonthDay(1).atHour(10).create();
}

/** Sends every email, with sample data, to YOU (the script owner) to check the look. */
function previewAllEmails() {
  var me = Session.getEffectiveUser().getEmail();
  TrexEmails.kinds.forEach(function (k) {
    var mail = TrexEmails.render(k, JSON.parse(JSON.stringify(TrexEmails.samples[k] || {})));
    var s = sender_(mail.from), opts = { htmlBody: mail.html, name: s.name };
    if (s.from) opts.from = s.from;
    GmailApp.sendEmail(me, '[Preview] ' + mail.subject, mail.text, opts);
  });
}

/** Checks the setup without sending anything to customers. */
function checkSetup() {
  var aliases = GmailApp.getAliases();
  ['NOREPLY_ADDRESS', 'SUPPORT_ADDRESS', 'UPDATES_ADDRESS'].forEach(function (k) {
    var a = prop_(k);
    Logger.log(k + ': ' + (a ? a + (aliases.indexOf(a) >= 0 ? ' (alias OK)' : ' (NOT a Send-mail-as alias of this account)') : 'not set'));
  });
  Logger.log('Backend: ' + (prop_('BACKEND_URL') ? 'set' : 'MISSING') + ', key: ' + (prop_('SERVICE_KEY') ? 'set' : 'MISSING'));
  Logger.log('Queue sweep test: ' + JSON.stringify(rpc_('desk_sweep', {})));
}
