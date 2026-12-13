/*
 * Trexpanda email templates: one shared "card" look for every email.
 *
 * The SAME file runs in three places (test/emails.test.js keeps the copies identical):
 *   docs/console-07661f9816/email-templates.js           previews in the admin console
 *   automation/apps-script/Templates.js     the sender (Google Apps Script)
 *   Node (tests, scripts/preview-emails.js and scripts/build-auth-templates.js)
 *
 * Privacy: these emails never contain snippet text or anything a person typed in
 * other apps. Only names, codes, dates, counts and the support team's own words.
 * Every value is HTML-escaped. Every email also has a plain-text version.
 */
var TrexEmails = (function () {
  'use strict';

  var SITE = 'https://trexpanda.com';
  var LOGO = SITE + '/icon.png';
  var BLUE = '#2F6BFF';
  var FONT = "'Segoe UI',Helvetica,Arial,sans-serif";
  var WPM = 35;   // same default as the app's "time saved"

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtDate(v) {
    var d = new Date(v);
    if (isNaN(d)) return '';
    var m = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    return d.getUTCDate() + ' ' + m[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
  }
  function fmtWhen(v) {
    var d = new Date(v);
    if (isNaN(d)) return '';
    return fmtDate(v) + ', ' + ('0' + d.getUTCHours()).slice(-2) + ':' + ('0' + d.getUTCMinutes()).slice(-2) + ' UTC';
  }
  function num(n) { return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function minutesSaved(chars) { return (Number(chars) || 0) / 5 / WPM; }
  function duration(mins) {
    mins = Math.round(mins);
    if (mins < 1) return 'under a minute';
    if (mins < 60) return mins + (mins === 1 ? ' minute' : ' minutes');
    var h = Math.floor(mins / 60), m = mins % 60;
    var hs = h + (h === 1 ? ' hour' : ' hours');
    return m ? hs + ' ' + m + ' min' : hs;
  }
  function prefsUrl(token) { return token ? SITE + '/emails/?t=' + encodeURIComponent(token) : SITE + '/emails/'; }
  function hi(name) { return name ? 'Hi ' + name + ',' : 'Hi,'; }

  // --- building blocks ------------------------------------------------------
  // A block is one of: {p}, {button,url,dark}, {code}, {box,tone}, {list:[...]}, {small}
  function blockHtml(b) {
    if (b.p != null) return '<p style="margin:0 0 14px;font-size:15px;line-height:1.5;color:#2B2F36">' + b.p + '</p>';
    if (b.small != null) return '<p style="margin:0 0 12px;font-size:13px;line-height:1.5;color:#6B7280">' + b.small + '</p>';
    if (b.button != null) {
      var bg = b.dark ? '#16181D' : BLUE;
      return '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px"><tr><td style="border-radius:10px;background:' + bg + '">' +
        '<a href="' + esc(b.url) + '" style="display:inline-block;padding:12px 22px;font-family:' + FONT + ';font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:10px">' +
        esc(b.button) + '</a></td></tr></table>';
    }
    if (b.code != null) {
      return '<div style="margin:6px 0 18px;padding:16px;border-radius:12px;background:#F2F5FF;border:1px solid #D9E3FF;text-align:center;' +
        'font-family:Consolas,Menlo,monospace;font-size:24px;font-weight:700;letter-spacing:3px;color:#16181D">' + esc(b.code) + '</div>';
    }
    // Sign-in codes (FilesBolt layout): large, spaced digits in a bordered, tinted box.
    if (b.bigcode != null) {
      return '<div style="margin:6px 0 18px;padding:18px 12px;border-radius:10px;background:#EAF0FF;border:2px solid #16181D;text-align:center;' +
        'font-family:' + FONT + ';font-size:32px;font-weight:700;letter-spacing:10px;color:#16181D">' + esc(b.bigcode) + '</div>';
    }
    // "Didn't ask for this?" panel: soft amber with a left accent bar (red is only for errors).
    if (b.warn != null) {
      return '<div style="margin:4px 0 20px;padding:14px 16px;border-radius:8px;background:#FFF7E6;border-left:4px solid #F59E0B;' +
        'font-size:14px;line-height:1.55;color:#2B2F36">' + b.warn + '</div>';
    }
    if (b.box != null) {
      var tone = b.tone === 'green' ? ['#E8F7EF', '#BFE8D2', '#14532D'] : ['#F7F8FA', '#E3E6EB', '#2B2F36'];
      return '<div style="margin:0 0 16px;padding:12px 14px;border-radius:10px;background:' + tone[0] + ';border:1px solid ' + tone[1] +
        ';font-size:14px;line-height:1.5;color:' + tone[2] + '">' + b.box + '</div>';
    }
    if (b.list) {
      return '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;width:100%">' + b.list.map(function (li, i) {
        return '<tr><td style="vertical-align:top;width:26px;padding:4px 0"><div style="width:20px;height:20px;border-radius:10px;background:' + BLUE +
          ';color:#fff;font-size:12px;font-weight:700;line-height:20px;text-align:center">' + (i + 1) + '</div></td>' +
          '<td style="padding:4px 0;font-size:15px;line-height:1.5;color:#2B2F36">' + li + '</td></tr>';
      }).join('') + '</table>';
    }
    if (b.stats) {
      return '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;width:100%"><tr>' + b.stats.map(function (s) {
        return '<td style="width:' + Math.floor(100 / b.stats.length) + '%;padding:10px;background:#F7F8FA;border:1px solid #E3E6EB;border-radius:10px;text-align:center">' +
          '<div style="font-size:20px;font-weight:700;color:#16181D">' + esc(s[0]) + '</div><div style="font-size:12px;color:#6B7280">' + esc(s[1]) + '</div></td>';
      }).join('<td style="width:8px"></td>') + '</tr></table>';
    }
    return '';
  }

  function strip(html) {
    return String(html).replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }
  function blockText(b) {
    if (b.p != null) return strip(b.p);
    if (b.small != null) return strip(b.small);
    if (b.button != null) return b.button + ': ' + b.url;
    if (b.code != null) return '    ' + b.code;
    if (b.bigcode != null) return '    ' + b.bigcode;
    if (b.warn != null) return strip(b.warn.replace(/<br\s*\/?>\s*<br\s*\/?>/g, '\n\n'));
    if (b.box != null) return strip(b.box);
    if (b.list) return b.list.map(function (l, i) { return (i + 1) + '. ' + strip(l); }).join('\n');
    if (b.stats) return b.stats.map(function (s) { return s[1] + ': ' + s[0]; }).join('\n');
    return '';
  }

  /** The shared card. opts: {title, blocks, prefs, footerNote, preheader} */
  function card(opts) {
    var foot = opts.footerNote ? esc(opts.footerNote) + '<br>' : '';
    var links = 'Trexpanda · <a href="' + SITE + '" style="color:#6B7280">trexpanda.com</a>' +
      (opts.help ? ' · Need help? <a href="' + SITE + '/support/" style="color:#6B7280">Contact us</a>' : '') +
      (opts.prefs ? ' · <a href="' + esc(opts.prefs) + '" style="color:#6B7280">Choose your emails or unsubscribe</a>' : '');
    var html = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta name="color-scheme" content="light"><title>' + esc(opts.title) + '</title></head>' +
      '<body style="margin:0;padding:0;background:#F2F3F5;font-family:' + FONT + '">' +
      (opts.preheader ? '<div style="display:none;max-height:0;overflow:hidden;opacity:0">' + esc(opts.preheader) + '</div>' : '') +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F2F3F5"><tr><td align="center" style="padding:32px 12px">' +
      '<table role="presentation" width="440" cellpadding="0" cellspacing="0" style="width:100%;max-width:440px;background:#FFFFFF;border-radius:14px;border:1px solid #E6E8EC">' +
      '<tr><td style="padding:28px 28px 12px;font-family:' + FONT + '">' +
      '<img src="' + LOGO + '" width="44" height="44" alt="Trexpanda" style="display:block;border-radius:10px;margin:0 0 18px">' +
      '<h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:#16181D;font-weight:700">' + esc(opts.title) + '</h1>' +
      opts.blocks.map(blockHtml).join('') +
      (opts.help ? '' : '<p style="margin:8px 0 16px;font-size:13px;line-height:1.5;color:#6B7280">Questions? Contact us at <a href="' + SITE + '/support/" style="color:' + BLUE + '">trexpanda.com/support</a>.</p>') +
      '</td></tr></table>' +
      '<p style="margin:14px 0 0;font-family:' + FONT + ';font-size:12px;line-height:1.6;color:#8A92A0">' + foot + links + '</p>' +
      '</td></tr></table></body></html>';
    var text = opts.title + '\n\n' + opts.blocks.map(blockText).filter(Boolean).join('\n\n') +
      (opts.help ? '\n\n' : '\n\nQuestions? Contact us at ' + SITE + '/support/\n\n') + (opts.footerNote ? opts.footerNote + '\n' : '') +
      'Trexpanda · ' + SITE + (opts.help ? ' · Need help? Contact us: ' + SITE + '/support/' : '') + (opts.prefs ? '\nChoose your emails or unsubscribe: ' + opts.prefs : '') + '\n';
    return { html: html, text: text };
  }

  function paragraphs(t) {
    return String(t || '').split(/\n{2,}/).map(function (para) { return { p: esc(para.trim()).replace(/\n/g, '<br>') }; })
      .filter(function (b) { return b.p; });
  }
  function fill(t, d) {
    return String(t || '').replace(/\{first_name\}/g, d.first_name || 'there');
  }

  // --- every email --------------------------------------------------------
  // Each returns {subject, title, blocks, from, prefs?, footerNote?, preheader?}.
  // from: 'noreply' (no-reply@, name Trexpanda), 'support' (support@, name Trexpanda support),
  //       'updates' (updates@ if it exists, else no-reply@), 'internal' (to the support inbox)
  var K = {};

  K.welcome = function (d) {
    return {
      subject: 'Welcome to Trexpanda - you\'re all set', from: 'noreply', preheader: 'Type less. Do more. Here\'s how to start.',
      title: 'Welcome to Trexpanda',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'Your account is ready. On Windows and Mac you get <b>30 days of Trexpanda Pro</b> to try everything. The phone apps are free during launch.' },
        { box: '<b>The fast way:</b> make a snippet with a short trigger, like <b>;addr</b> for your address. Then type <b>;addr</b> in any app and Trexpanda types the whole thing for you.' },
        { p: '<b>Three tips</b>' },
        { list: [
          'Start triggers with a symbol such as <b>;</b> so they never fire by accident.',
          'Sign in on your other computers and your phone. Your snippets follow you.',
          'Working with a team? Share a library so everyone uses the same wording.',
        ] },
        { button: 'Get Trexpanda for your devices', url: SITE + '/download/' },
      ],
    };
  };

  function trial(d, last) {
    var ends = fmtDate(d.payload.ends_at);
    return {
      subject: last ? 'Your Trexpanda Pro trial ends tomorrow' : 'Your Trexpanda Pro trial ends in 5 days',
      from: 'noreply', prefs: prefsUrl(d.prefs_token),
      title: last ? 'Your trial ends tomorrow' : 'Your trial ends in 5 days',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'Your Trexpanda Pro trial ends on <b>' + esc(ends) + '</b>.' },
        { p: 'After that you keep all your snippets and Trexpanda keeps working, with a limited number of expansions each day. Pro gives you unlimited expansions and everything else.' },
        { button: 'See plans', url: SITE + '/#pricing' },
        { small: 'Don\'t want trial reminders? <a href="' + esc(prefsUrl(d.prefs_token)) + '" style="color:#6B7280">Stop trial emails</a>.' },
      ],
    };
  }
  K.trial_5_days = function (d) { return trial(d, false); };
  K.trial_last_day = function (d) { return trial(d, true); };

  K.monthly_summary = function (d) {
    var p = d.payload, mins = minutesSaved(p.saved_chars), total = minutesSaved(p.total_saved_chars);
    var words = (Number(p.saved_chars) || 0) / 5;
    return {
      subject: 'Your Trexpanda ' + (p.month || 'month') + ': about ' + duration(mins) + ' saved',
      from: 'noreply', prefs: prefsUrl(d.prefs_token),
      title: 'Your ' + (p.month || 'month') + ' with Trexpanda',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'Here is what your snippets did for you last month.' },
        { stats: [[duration(mins), 'time saved'], [num(p.expansions), 'expansions'], [num(words), 'words typed for you']] },
        { p: 'Since you started: about <b>' + esc(duration(total)) + '</b> saved over ' + esc(num(p.total_expansions)) + ' expansions' +
             (Number(p.devices) > 1 ? ' on ' + esc(num(p.devices)) + ' devices' : '') + '.' },
        { small: 'Time saved assumes ' + WPM + ' words a minute. You can set your own speed in the app.' },
        { p: 'Know someone who types the same things all day? Tell them about Trexpanda.' },
      ],
    };
  };

  K.coupon_active = function (d) {
    var p = d.payload;
    var until = p.lifetime || !p.until ? 'for life' : 'until <b>' + esc(fmtDate(p.until)) + '</b>';
    return {
      subject: 'Your Trexpanda code is active', from: 'noreply', title: 'Your code is active',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'You redeemed <b>' + esc(p.code) + '</b>. You now have Trexpanda Pro ' + until + '.' },
        { p: 'There is nothing else to do. Pro is already on in the app.' },
      ],
    };
  };

  K.launch_gift = function (d) {
    var p = d.payload;
    return {
      subject: 'Your Trexpanda gift: Pro free until ' + fmtDate(p.until), from: 'noreply', title: 'A gift for you',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'Thank you for trying Trexpanda early. Here is Trexpanda Pro, free until <b>' + esc(fmtDate(p.until)) + '</b>.' },
        { code: p.code },
        { p: 'In the Trexpanda app, open <b>Account</b> and paste it into <b>Have a code?</b> under your plan.' },
        { box: 'No card needed.', tone: 'green' },
      ],
    };
  };

  K.friend_request = function (d) {
    var p = d.payload || {};
    var who = p.from_name || 'Someone';
    var handle = p.from_username ? ' (@' + p.from_username + ')' : '';
    return {
      subject: who + ' wants to add you on Trexpanda', from: 'noreply', title: 'New friend request',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: '<b>' + esc(who) + '</b>' + esc(handle) + ' sent you a friend request on Trexpanda. Friends can share snippet libraries with each other.' },
        { p: 'To answer, open Trexpanda on your computer and go to <b>Friends</b>. You can accept or decline there.' },
        { button: 'Get Trexpanda', url: SITE + '/#download', dark: true },
        { p: 'Don\'t know this person? Just decline the request, or ignore this email.' },
      ],
    };
  };

  K.password_changed = function (d) {
    return {
      subject: 'Your Trexpanda password was changed', from: 'noreply', title: 'Your password was changed',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'The password for your Trexpanda account was changed on ' + esc(fmtWhen(d.payload.at)) + '.' },
        { p: 'If this wasn\'t you, reset your password now and reply to this email so we can help.' },
        { button: 'Reset password', url: SITE + '/reset-password/', dark: true },
      ],
    };
  };

  K.email_changed_old = function (d) {
    return {
      subject: 'The email on your Trexpanda account was changed', from: 'noreply', title: 'Your account email was changed',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'The email on your Trexpanda account was changed from <b>' + esc(d.payload.old_email) + '</b> to <b>' + esc(d.payload.new_email) + '</b> on ' + esc(fmtWhen(d.payload.at)) + '.' },
        { p: 'If this wasn\'t you, reply to this email right away and we\'ll secure your account.' },
      ],
    };
  };

  K.email_changed_new = function (d) {
    return {
      subject: 'Your Trexpanda account now uses this email', from: 'noreply', title: 'This is your new account email',
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'Your Trexpanda account now signs in with <b>' + esc(d.payload.new_email) + '</b>.' },
        { p: 'Your snippets, libraries and plan are unchanged.' },
      ],
    };
  };

  K.ticket_received = function (d) {
    var p = d.payload;
    return {
      subject: 'Trexpanda support [' + p.ref + ']: ' + p.title, from: 'support', title: 'We got your message',
      footerNote: 'Trexpanda support · Ticket ' + p.ref,
      blocks: [
        { p: esc(hi(d.first_name)) },
        { p: 'Thanks for writing to us. Your ticket number is <b>' + esc(p.ref) + '</b>.' },
        { box: esc(p.title) },
        { p: 'We usually reply within a day. You can reply to this email to add anything.' },
        { button: 'See your tickets', url: SITE + '/support/?tab=tickets' },
      ],
    };
  };

  K.ticket_reply = function (d) {
    var p = d.payload;
    return {
      subject: 'Re: Trexpanda support [' + p.ref + ']: ' + p.title, from: 'support', title: 'Reply to ticket ' + p.ref,
      footerNote: 'Trexpanda support · Ticket ' + p.ref,
      blocks: [{ p: esc(hi(d.first_name)) }].concat(paragraphs(p.body)).concat([
        { small: 'Reply to this email to answer. Your ticket: <a href="' + SITE + '/support/?tab=tickets" style="color:#6B7280">trexpanda.com/support</a>' },
      ]),
    };
  };

  K.ticket_alert = function (d) {
    var p = d.payload;
    return {
      subject: '[Trexpanda] New ticket ' + p.ref + ': ' + p.title, from: 'internal', title: 'New ticket ' + p.ref,
      blocks: [
        { box: esc(p.title) },
        { p: 'Came in by: <b>' + esc(p.channel || 'app') + '</b>' + (p.platform ? ' · ' + esc(p.platform) : '') + (p.app_version ? ' · version ' + esc(p.app_version) : '') },
        { button: 'Open in the admin console', url: SITE + '/console-07661f9816/#support/' + encodeURIComponent(p.ref) },
      ],
    };
  };

  K.newsletter = function (d) {
    var test = d.payload && d.payload.test;
    return {
      subject: (test ? '[Test] ' : '') + fill(d.campaign_subject, d), from: 'updates', prefs: prefsUrl(d.prefs_token),
      title: fill(d.campaign_subject, d),
      blocks: paragraphs(fill(d.campaign_body, d)),
    };
  };

  /** Render one queued email. d: {kind, payload, first_name, prefs_token, campaign_subject, campaign_body} */
  function render(kind, d) {
    var fn = K[kind];
    if (!fn) throw new Error('Unknown email kind: ' + kind);
    d = d || {};
    d.payload = d.payload || {};
    var e = fn(d);
    var out = card({ title: e.title, blocks: e.blocks, prefs: e.prefs, footerNote: e.footerNote, preheader: e.preheader });
    return { subject: e.subject, from: e.from, html: out.html, text: out.text, unsubscribe: e.prefs || null };
  }

  // --- the sign-in code emails (pasted into the auth settings, Email templates) ---
  // {{ .Token }} etc. are filled in by the auth server; build with scripts/build-auth-templates.js.
  function authTemplates() {
    // Same layout as FilesBolt's code emails: logo, heading, one line, big code,
    // "15 minutes, once", a "Didn't ask for this?" panel, short footer.
    function t(title, blocks) { return card({ title: title, blocks: blocks, help: true }).html; }
    var once = { small: 'This code works for 15 minutes and can only be used once.' };
    var contact = '<a href="' + SITE + '/support/" style="color:#B45309">contact us</a>';
    function warn(didnt) {
      return { warn: '<b style="color:#92400E">Didn\'t ask for this?</b> ' + didnt + ' If you keep getting these emails, ' + contact + '.' +
        '<br><br><b style="color:#92400E">Never share this code.</b> Trexpanda will never ask you for it by email, phone or chat.' };
    }
    return {
      'confirm-signup': { subject: 'Your Trexpanda sign-up code: {{ .Token }}', html: t('Confirm your email', [
        { p: 'Enter this code in Trexpanda to finish creating your account.' }, { bigcode: '{{ .Token }}' }, once,
        warn('If you didn\'t sign up for Trexpanda, ignore this email. No account is created without the code.')]) },
      'reset-password': { subject: 'Your Trexpanda password reset code: {{ .Token }}', html: t('Reset your password', [
        { p: 'Enter this code in Trexpanda to choose a new password.' }, { bigcode: '{{ .Token }}' }, once,
        warn('If you didn\'t ask to reset your password, ignore this email. Your password won\'t change.'),
        { small: 'Using an older version of Trexpanda? <a href="{{ .SiteURL }}/reset-password/?token_hash={{ .TokenHash }}&amp;type=recovery" style="color:#2F6BFF">Choose a new password on the website</a> instead.' }]) },
      'change-email': { subject: 'Confirm your new Trexpanda email', html: t('Confirm your email change', [
        { p: 'Confirm that you want to change your Trexpanda account email from <b>{{ .Email }}</b> to <b>{{ .NewEmail }}</b>.' },
        { button: 'Confirm the change', url: '{{ .ConfirmationURL }}' },
        { warn: '<b style="color:#92400E">Didn\'t ask for this?</b> Don\'t press the button, and ' + contact + ' right away.' +
          '<br><br><b style="color:#92400E">Never share this link.</b> Trexpanda will never ask you for it by email, phone or chat.' }]) },
      'reauthentication': { subject: 'Your Trexpanda confirmation code: {{ .Token }}', html: t('Confirm it\'s you', [
        { p: 'Enter this code in Trexpanda to continue.' }, { bigcode: '{{ .Token }}' }, once,
        warn('If you didn\'t ask for this code, change your password now.')]) },
      // Sent when the app asks for a code to confirm a big step (delete account).
      'magic-link': { subject: 'Your Trexpanda confirmation code: {{ .Token }}', html: t('Confirm it\'s you', [
        { p: 'Enter this code in Trexpanda to continue.' }, { bigcode: '{{ .Token }}' }, once,
        warn('If you didn\'t ask for this code, change your password now. Nothing happens to your account without the code.')]) },
    };
  }

  // Sample data for previews (fake people only).
  var SAMPLES = {
    welcome: { first_name: 'Sam' },
    trial_5_days: { first_name: 'Sam', payload: { ends_at: '2027-01-15T10:00:00Z' }, prefs_token: 'sample' },
    trial_last_day: { first_name: 'Sam', payload: { ends_at: '2027-01-11T10:00:00Z' }, prefs_token: 'sample' },
    monthly_summary: { first_name: 'Sam', prefs_token: 'sample', payload: { month: 'November 2026', expansions: 412, saved_chars: 61800, total_expansions: 1530, total_saved_chars: 230400, devices: 2 } },
    coupon_active: { first_name: 'Sam', payload: { code: 'GIFT-7KQ2-MX9A', until: '2027-03-12T00:00:00Z' } },
    launch_gift: { first_name: 'Sam', payload: { code: 'EARLY-5HT8', until: '2027-06-01T00:00:00Z' } },
    friend_request: { first_name: 'Harshil', payload: { from_name: 'Sam Lee', from_username: 'sam' } },
    password_changed: { first_name: 'Sam', payload: { at: '2026-12-12T18:04:00Z' } },
    email_changed_old: { first_name: 'Sam', payload: { old_email: 'sam@example.com', new_email: 'sam.lee@example.com', at: '2026-12-12T18:04:00Z' } },
    email_changed_new: { first_name: 'Sam', payload: { old_email: 'sam@example.com', new_email: 'sam.lee@example.com', at: '2026-12-12T18:04:00Z' } },
    ticket_received: { first_name: 'Sam', payload: { ref: 'TX-7KQ2MX', title: 'Snippets don\'t expand in one app' } },
    ticket_reply: { first_name: 'Sam', payload: { ref: 'TX-7KQ2MX', title: 'Snippets don\'t expand in one app',
      body: 'Thanks for the details.\n\nThis is fixed in version 0.3.27. Trexpanda updates itself; restart it once and it will expand there again.' } },
    ticket_alert: { payload: { ref: 'TX-7KQ2MX', title: 'Snippets don\'t expand in one app', channel: 'app', platform: 'windows', app_version: '0.3.26' } },
    newsletter: { first_name: 'Sam', prefs_token: 'sample', campaign_subject: 'New in Trexpanda: pick snippets with the arrow keys',
      campaign_body: 'Hi {first_name},\n\nYou can now type ; and pick a snippet from a list with the arrow keys.\n\nHappy typing!' },
  };

  return { render: render, authTemplates: authTemplates, kinds: Object.keys(K), samples: SAMPLES, esc: esc, duration: duration };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = TrexEmails;
