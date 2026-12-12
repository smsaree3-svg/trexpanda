// Pure access rules for the admin-actions Edge Function. No imports, so the
// Node tests (test/admin-actions.test.js) check exactly what the function runs.

// Which actions exist, and which need the super admin.
export const ACTIONS = {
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
export function jwtClaims(token) {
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
export function deny(action, caller, target) {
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
export function toMinor(amount) {
  if (amount === null || amount === undefined || amount === '') return null;
  const t = String(amount).trim().replace(/^\$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return NaN;
  const n = Number(t);
  if (!(n > 0)) return NaN;
  return Math.round(n * 100);
}

/** Validate a discount code form. Returns { ok, error, coupon, promo }. */
export function discountParams(p) {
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
