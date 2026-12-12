// ===========================================================================
// admin-actions — the admin console's actions that need a server key:
// account actions (deactivate, password reset link, change email, turn off
// two-step, delete) and payments (list, receipt, refund, renewal, discount codes).
//
// Every call: the caller's JWT is checked by the auth server, the session must be
// two-step (aal2), the caller must be in public.admins, and rules.mjs decides
// (super admin only for delete; the super admin account is protected).
// Every action is written to public.admin_activity.
//
// Deploy WITH JWT verification (the default):
//   supabase functions deploy admin-actions
// Secrets: STRIPE_SECRET_KEY (already set for billing). Optional: ADMIN_RESET_REDIRECT
// Auto-provided: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
// ===========================================================================

import Stripe from 'https://esm.sh/stripe@16.12.0?target=deno';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

// One file on purpose (dashboard deploy). CORS: the console runs on trexpanda.com.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

// Access rules: generated from rules.mjs by scripts/inline-admin-rules.js (tested).
// BEGIN rules.mjs
// Which actions exist, and which need the super admin.
const ACTIONS: Record<string, { super: boolean; target?: boolean }> = {
  // accounts (Supabase Auth admin API)
  account_deactivate: { super: false, target: true },
  account_reactivate: { super: false, target: true },
  account_send_reset: { super: false, target: true },
  account_change_email: { super: false, target: true },
  account_reset_two_step: { super: false, target: true },
  account_delete: { super: true, target: true },
  // payments (Stripe)
  payments_list: { super: false },
  payment_receipt: { super: false },
  payment_refund: { super: false },
  renewal_cancel: { super: false },
  renewal_resume: { super: false },
  renewal_pause: { super: false },
  renewal_unpause: { super: false },
  discounts_list: { super: false },
  discount_create: { super: false },
  discount_toggle: { super: false },
};

/** Read the claims of a JWT whose signature the auth server already checked. */
function jwtClaims(token: any): any {
  try {
    const part = String(token || '').split('.')[1] || '';
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(pad));
  } catch (_) {
    return {};
  }
}

/**
 * May this caller run this action?
 * caller: { id, aal, role }  role = 'admin' | 'super' | null (not an admin)
 * target: { id, role } | null  for account actions: the account being changed
 * Returns null when allowed, or an error message.
 */
function deny(action: any, caller: any, target: any): any {
  const spec = ACTIONS[action];
  if (!spec) return 'Unknown action.';
  if (!caller || !caller.id || !caller.role) return 'Not authorized.';
  if (caller.aal !== 'aal2') return 'Two-step sign-in is required for admin tools.';
  if (spec.super && caller.role !== 'super') return 'Only the super admin can do this.';
  if (spec.target) {
    if (!target || !target.id) return 'Pick an account.';
    if (target.role === 'super' && ['account_deactivate', 'account_delete', 'account_change_email', 'account_reset_two_step'].includes(action)) {
      return 'The super admin account can\'t be changed here.';
    }
    if (target.id === caller.id && ['account_deactivate', 'account_delete', 'account_reset_two_step'].includes(action)) {
      return 'You can\'t do this to your own account.';
    }
  }
  return null;
}

/** Money in the smallest unit (cents) from a user-typed amount like "4.99". */
function toMinor(amount: any): any {
  if (amount === null || amount === undefined || amount === '') return null;
  const t = String(amount).trim().replace(/^\$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return NaN;
  const n = Number(t);
  if (!(n > 0)) return NaN;
  return Math.round(n * 100);
}

/** Validate a discount code form. Returns { ok, error, coupon, promo }. */
function discountParams(p: any): any {
  const code = String((p && p.code) || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,40}$/.test(code)) return { ok: false, error: 'Code: 3 to 40 letters, numbers, - or _.' };
  const coupon = Object.create(null);
  if (p.percent_off) {
    const pct = Number(p.percent_off);
    if (!(pct > 0 && pct <= 100)) return { ok: false, error: 'Percent off must be 1 to 100.' };
    coupon.percent_off = pct;
  } else {
    const minor = toMinor(p.amount_off);
    if (!minor || isNaN(minor)) return { ok: false, error: 'Enter a percent or an amount off.' };
    coupon.amount_off = minor;
    coupon.currency = 'usd';
  }
  const duration = ['once', 'repeating', 'forever'].includes(p.duration) ? p.duration : 'once';
  coupon.duration = duration;
  if (duration === 'repeating') {
    const m = parseInt(p.months, 10);
    if (!(m >= 1 && m <= 36)) return { ok: false, error: 'Months must be 1 to 36.' };
    coupon.duration_in_months = m;
  }
  coupon.name = code;
  const promo = Object.create(null);
  promo.code = code;
  if (p.max_redemptions) {
    const n = parseInt(p.max_redemptions, 10);
    if (!(n >= 1)) return { ok: false, error: 'Total uses must be 1 or more.' };
    promo.max_redemptions = n;
  }
  if (p.expires_at) {
    const t = Math.floor(new Date(p.expires_at).getTime() / 1000);
    if (!(t > Date.now() / 1000)) return { ok: false, error: 'Last day must be in the future.' };
    promo.expires_at = t;
  }
  if (p.first_time) promo.restrictions = { first_time_transaction: true };
  return { ok: true, coupon, promo };
}
// END rules.mjs

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', {
  apiVersion: '2024-06-20',
  httpClient: Stripe.createFetchHttpClient(),
});
const URL_ = Deno.env.get('SUPABASE_URL') ?? '';
const service = createClient(URL_, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
const FOREVER = '876000h'; // ~100 years

type Args = Record<string, unknown>;

async function roleOf(userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const { data } = await service.from('admins').select('role').eq('user_id', userId).maybeSingle();
  return (data?.role as string) ?? null;
}

async function log(actor: string, action: string, target: string | null, detail: Args) {
  await service.from('admin_activity').insert({ actor_id: actor, action, target_user: target, detail });
}

async function customerOf(userId: string): Promise<{ customer: string | null; subscription: string | null }> {
  const { data } = await service.from('subscriptions')
    .select('stripe_customer_id, stripe_subscription_id').eq('user_id', userId).maybeSingle();
  return { customer: data?.stripe_customer_id ?? null, subscription: data?.stripe_subscription_id ?? null };
}

function money(minor: number, currency: string) {
  return { minor, currency: currency.toUpperCase(), text: (minor / 100).toFixed(2) + ' ' + currency.toUpperCase() };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    const asUser = createClient(URL_, Deno.env.get('SUPABASE_ANON_KEY') ?? '', {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: userErr } = await asUser.auth.getUser();
    if (userErr || !user) return json({ error: 'Please sign in again.' }, 401);
    // The auth server just verified this token, so its claims can be read.
    const claims = jwtClaims(token);
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action ?? '');
    const a: Args = (body?.args && typeof body.args === 'object') ? body.args : {};

    const caller = { id: user.id, aal: claims.aal, role: await roleOf(user.id) };
    const targetId = typeof a.user_id === 'string' ? a.user_id : null;
    const target = targetId ? { id: targetId, role: await roleOf(targetId) } : null;
    const why = deny(action, caller, target);
    if (why) return json({ error: why }, 403);

    let result: unknown = { ok: true };
    switch (action) {
      // ---- accounts ------------------------------------------------------
      case 'account_deactivate': {
        const { error } = await service.auth.admin.updateUserById(targetId!, { ban_duration: FOREVER });
        if (error) throw error;
        break;
      }
      case 'account_reactivate': {
        const { error } = await service.auth.admin.updateUserById(targetId!, { ban_duration: 'none' });
        if (error) throw error;
        break;
      }
      case 'account_send_reset': {
        const { data: u } = await service.auth.admin.getUserById(targetId!);
        const email = u?.user?.email;
        if (!email) return json({ error: 'This account has no email.' }, 400);
        const redirectTo = Deno.env.get('ADMIN_RESET_REDIRECT') ?? 'https://trexpanda.com/reset-password/';
        const { error } = await asUser.auth.resetPasswordForEmail(email, { redirectTo });
        if (error) throw error;
        break;
      }
      case 'account_change_email': {
        const email = String(a.email ?? '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'Enter a valid email.' }, 400);
        const { error } = await service.auth.admin.updateUserById(targetId!, { email, email_confirm: true });
        if (error) throw error;
        result = { ok: true, email };
        break;
      }
      case 'account_reset_two_step': {
        const { data, error } = await service.auth.admin.mfa.listFactors({ userId: targetId! });
        if (error) throw error;
        for (const f of data?.factors ?? []) {
          await service.auth.admin.mfa.deleteFactor({ userId: targetId!, id: f.id });
        }
        result = { ok: true, removed: (data?.factors ?? []).length };
        break;
      }
      case 'account_delete': {
        const { customer, subscription } = await customerOf(targetId!);
        if (subscription) {
          try { await stripe.subscriptions.cancel(subscription); } catch (_) { /* already gone */ }
        }
        const { error } = await service.auth.admin.deleteUser(targetId!);
        if (error) throw error;
        result = { ok: true, had_customer: !!customer };
        break;
      }

      // ---- payments ------------------------------------------------------
      case 'payments_list': {
        let customer: string | undefined;
        if (targetId) customer = (await customerOf(targetId)).customer ?? undefined;
        const q = String(a.search ?? '').trim();
        if (!customer && q.includes('@')) {
          const found = await stripe.customers.list({ email: q, limit: 1 });
          customer = found.data[0]?.id;
          if (!customer) { result = []; break; }
        }
        const charges = await stripe.charges.list({ limit: 50, ...(customer ? { customer } : {}), expand: ['data.customer'] });
        const custIds = [...new Set(charges.data.map((c: Stripe.Charge) => (typeof c.customer === 'string' ? c.customer : c.customer?.id)).filter(Boolean))] as string[];
        const subs = custIds.length
          ? (await service.from('subscriptions').select('user_id, stripe_customer_id, status, cancel_at_period_end, current_period_end').in('stripe_customer_id', custIds)).data ?? []
          : [];
        result = charges.data.map((c: Stripe.Charge) => {
          const cust = typeof c.customer === 'object' && c.customer && !('deleted' in c.customer) ? c.customer as Stripe.Customer : null;
          const cid = typeof c.customer === 'string' ? c.customer : cust?.id;
          const s = subs.find((x: { stripe_customer_id: string | null }) => x.stripe_customer_id === cid);
          return {
            id: c.id, created: c.created, email: cust?.email ?? c.billing_details?.email ?? null,
            amount: money(c.amount, c.currency), refunded: money(c.amount_refunded, c.currency),
            status: c.refunded ? 'refunded' : c.amount_refunded > 0 ? 'partly refunded' : c.status,
            receipt_url: c.receipt_url, user_id: s?.user_id ?? null, plan_status: s?.status ?? null,
            cancel_at_period_end: s?.cancel_at_period_end ?? null, renews_at: s?.current_period_end ?? null,
          };
        });
        break;
      }
      case 'payment_receipt': {
        const c = await stripe.charges.retrieve(String(a.charge ?? ''));
        result = { receipt_url: c.receipt_url };
        break;
      }
      case 'payment_refund': {
        const charge = String(a.charge ?? '');
        if (!/^(ch|py)_[A-Za-z0-9]+$/.test(charge)) return json({ error: 'Pick a payment.' }, 400);
        const minor = toMinor(a.amount as string);
        if (Number.isNaN(minor)) return json({ error: 'Enter a valid amount, or leave it empty for a full refund.' }, 400);
        const r = await stripe.refunds.create({ charge, ...(minor ? { amount: minor } : {}), reason: 'requested_by_customer' });
        result = { ok: true, refund: r.id, amount: money(r.amount, r.currency) };
        break;
      }
      case 'renewal_cancel':
      case 'renewal_resume':
      case 'renewal_pause':
      case 'renewal_unpause': {
        if (!targetId) return json({ error: 'Pick an account.' }, 400);
        const { subscription } = await customerOf(targetId);
        if (!subscription) return json({ error: 'This account has no subscription.' }, 400);
        const patch: Stripe.SubscriptionUpdateParams =
          action === 'renewal_cancel' ? { cancel_at_period_end: true }
          : action === 'renewal_resume' ? { cancel_at_period_end: false }
          : action === 'renewal_pause' ? { pause_collection: { behavior: 'void' } }
          : { pause_collection: '' };
        const s = await stripe.subscriptions.update(subscription, patch);
        // The webhook also mirrors this; writing it now keeps the console in step.
        await service.from('subscriptions').update({ cancel_at_period_end: s.cancel_at_period_end, status: s.status, updated_at: new Date().toISOString() }).eq('user_id', targetId);
        result = { ok: true, status: s.status, cancel_at_period_end: s.cancel_at_period_end, paused: !!s.pause_collection };
        break;
      }
      case 'discounts_list': {
        const promos = await stripe.promotionCodes.list({ limit: 100, expand: ['data.coupon'] });
        result = promos.data.map((p: Stripe.PromotionCode) => ({
          id: p.id, code: p.code, active: p.active, times_redeemed: p.times_redeemed, max_redemptions: p.max_redemptions,
          expires_at: p.expires_at, first_time: !!p.restrictions?.first_time_transaction,
          percent_off: p.coupon.percent_off, amount_off: p.coupon.amount_off ? money(p.coupon.amount_off, p.coupon.currency ?? 'usd') : null,
          duration: p.coupon.duration, months: p.coupon.duration_in_months,
        }));
        break;
      }
      case 'discount_create': {
        const v = discountParams(a);
        if (!v.ok) return json({ error: v.error }, 400);
        const coupon = await stripe.coupons.create(v.coupon);
        const promo = await stripe.promotionCodes.create({ coupon: coupon.id, ...v.promo });
        result = { ok: true, id: promo.id, code: promo.code };
        break;
      }
      case 'discount_toggle': {
        const p = await stripe.promotionCodes.update(String(a.id ?? ''), { active: !!a.active });
        result = { ok: true, active: p.active };
        break;
      }
    }

    // Log without amounts typed as free text or any customer message.
    const detail: Args = {};
    for (const k of ['charge', 'amount', 'code', 'id', 'active']) if (a[k] !== undefined) detail[k] = a[k];
    if (!['payments_list', 'payment_receipt', 'discounts_list'].includes(action)) {
      await log(user.id, action, targetId, detail);
    }
    return json(result);
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 400);
  }
});
