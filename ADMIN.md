# Trexpanda admin console and emails

The admin console is a sign-in-only web page at **trexpanda.com/console-07661f9816/** (`docs/console-07661f9816/`). It is not linked
from anywhere and not indexed. The page holds no secrets: the database functions and the `admin-actions`
Edge Function decide what each account can do, and every admin must use two-step sign-in.

| Part | Where |
|---|---|
| Console page | `docs/console-07661f9816/` (index.html, admin.js, admin.css, email-templates.js) |
| "Choose your emails" page (link in emails) | `docs/emails/` |
| Database (roles, two-step rule, desk, email queue, timers) | `supabase/migrations/20261212_admin_console.sql`, tests in `supabase/tests/admin_test.sql` |
| Server actions (refunds, renewals, discount codes, account actions) | `supabase/functions/admin-actions/` (rules in `rules.mjs`, inlined into `index.ts`) |
| Email look + every email | `docs/console-07661f9816/email-templates.js` (copied to `automation/apps-script/Templates.js`) |
| Sign-in code emails | `supabase/email-templates/` (generated: `node scripts/build-auth-templates.js`) |
| Sender + support inbox sync | `automation/apps-script/` (see its README) |
| Previews | `node scripts/preview-emails.js /tmp/previews`, or the Emails section of the console |

## Sections
Overview · Support (Zendesk-style desk: views, bulk edit, public reply / internal note, macros, submit as status,
customer card with notes) · Coupons (plan codes + discount codes) · Accounts (Manage: profile, plan, emails, notes,
devices, history, consent, danger zone) · Payments (receipt, refund, renewal) · Error reports · Emails (log + previews)
· Activity · Send an email* · Admins* (*super admin only).

Ticket status lifecycle: New → (reply) Pending → 48 h with no answer → Solved → 24 h → Closed. A customer reply moves
Pending/Solved/Closed back to Open. SLA: New 12 h, On-hold 48 h. Fix approvals (the Claude Code pipeline) stay in the
desktop app's Support desk.

## Turning it on (in this order; nothing reaches customers until step 6)
1. **Database**: in the SQL editor run `billing.sql` again (it gained coupon fields and the two-step check),
   `migrations/20261129_support_center.sql` (if not yet), `migrations/20261028_usage_stats.sql` (if not yet), then
   `migrations/20261212_admin_console.sql`. Then make the super admins (each must have signed up and confirmed their email):
   `insert into public.admins(user_id, role) select id, 'super' from auth.users where lower(email) in ('<email 1>', '<email 2>')
   and email_confirmed_at is not null on conflict (user_id) do update set role = 'super';`
   From now on admin tools need two-step sign-in, **including the desktop app's Admin tab and Support desk**,
   which will say "Not authorized" for a session without it. Use the web console.
   Forgot password on the console's sign-in page emails a 6-digit code: paste the new `reset-password` template
   from `supabase/email-templates/` into the dashboard so the email carries the code.
   For **Sign in with Google** on the console, add the console's address under Authentication → URL Configuration →
   Redirect URLs (the full `https://trexpanda.com/console-…/` address from the table above).
2. **Edge Function**: `supabase functions deploy admin-actions` (uses the existing `STRIPE_SECRET_KEY`).
3. **Auth**: Authentication → Multi-factor → TOTP must be enabled (it is by default). Paste the templates from
   `supabase/email-templates/` into Authentication → Emails → Templates.
4. **Open trexpanda.com/console-07661f9816/** (after the website is merged), sign in, set up two-step with an authenticator app.
5. **Sender**: follow `automation/apps-script/README.md` up to `previewAllEmails`.
6. When ready for real emails: cancel anything queued while testing if you want a clean start, then run `setupTriggers`.

Privacy: no snippet text, trigger names or typed text is ever shown in the console or put in an email.
Device usage shows counts only.
