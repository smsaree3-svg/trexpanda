# Trexpanda email sender (Google Apps Script)

Sends every Trexpanda email except the sign-in codes, and turns mail to support@ into tickets.

| Sender | Used for |
|---|---|
| Auth settings (Email templates, SMTP) | Sign-in codes and links: confirm sign-up, reset password, change email, confirm it's you. HTML in `supabase/email-templates/`. |
| This script (Gmail) | Welcome, trial reminders, monthly summary, code active, password/email changed, ticket received/reply, new-ticket alert, newsletters. |
| Stripe | Payment receipts (Stripe's own emails). |

Addresses: from **no-reply@trexpanda.com** (name "Trexpanda"), replies go to **support@trexpanda.com**.
Ticket emails come from support@ (name "Trexpanda support"). Newsletters use updates@ if that alias exists,
otherwise no-reply@, so blocking newsletters never blocks account mail.

## Timers (created by `setupTriggers`)
| How often | What runs |
|---|---|
| Every 5 min | `processQueue` (up to 20 account/ticket emails + 7 newsletter emails, about 80 newsletters an hour), `syncInboxes`, `deskSweep` |
| Daily at 9:00 UTC | `scheduleDaily`: trial reminders (5 days before, last day) |
| 1st of the month, 10:00 UTC | `scheduleMonthly`: monthly "time saved" summary |

## Setup (once)
1. Sign in to the Google account that owns no-reply@ and support@ (both must be **Send mail as** aliases in its Gmail settings).
2. Create a new Apps Script project at script.google.com. Add three files and paste:
   `Code.js` → `Code.gs`, `Templates.js` → `Templates.gs`, and `appsscript.json` (Project Settings → show the manifest).
3. Project Settings → **Script properties**: `BACKEND_URL`, `SERVICE_KEY` (the secret service_role key, from the backend
   dashboard → Project Settings → API keys), `NOREPLY_ADDRESS`, `SUPPORT_ADDRESS`, optional `UPDATES_ADDRESS`, `TICKET_INBOXES`.
   **Never paste the key into the code or the repo.**
4. Run `checkSetup` (approve the permissions), then `previewAllEmails` to see every email in your own inbox.
5. Only when you are ready for real people to get emails: run `setupTriggers`.

Before step 5 nothing is sent. Emails the database queued in the meantime are sent on the first run; to start clean,
mark old ones cancelled in the SQL editor: `update email_queue set status='cancelled' where status='queued';`

`Templates.js` must stay identical to `docs/console-07661f9816/email-templates.js` (the test suite checks this).
