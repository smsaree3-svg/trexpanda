'use strict';

/**
 * Entitlements — the single source of truth for what a user is allowed to do.
 *
 * Pure and dependency-free so it can be unit-tested in plain Node and reused by
 * both the main process (enforcement) and the renderer (UI).
 *
 * Business model (no card upfront):
 *   - New account => 30-day FREE TRIAL. Full features EXCEPT export.
 *   - Paid (Pro): an active Stripe subscription. Full features incl. export.
 *   - Unlocked (coupon/comp): a grant that unlocks Pro, optionally time-limited.
 *     Same powers as Pro.
 *   - Expired: trial is over and there's no subscription or grant. Instead of
 *     going read-only, the app drops to a metered FREE TIER: a limited number of
 *     expansions per day that tightens over time (25/day for the first 15 days
 *     past the trial, then 10/day, then 5/day from 30 days on). Adding new
 *     snippets still requires Pro. Once the daily allowance is spent, expansion
 *     pauses until the next local day or an upgrade.
 *   - Signed out: nothing is unlocked; you must sign in to start/continue a trial.
 *
 * The trial clock is anchored to the account's creation time (from Supabase
 * auth: user.created_at), which is server-side and per-account, so it can't be
 * reset by reinstalling or clearing local data.
 *
 * `computeAccess()` takes a normalized snapshot and the current time and returns
 * a JSON-safe descriptor. Because the trial is time-based, callers should keep
 * the RAW snapshot and recompute with a fresh `now` rather than caching the
 * derived result (a trial can lapse while the app is offline).
 */

/** Length of the free trial, in days. Change this one constant to retune it. */
const TRIAL_DAYS = 30;

/**
 * Stripe subscription statuses that count as paid/active.
 *
 * `past_due` is intentional grace: when a renewal payment fails, Stripe keeps
 * retrying (Smart Retries can run for up to a couple of weeks) before it moves
 * the subscription to `canceled`/`unpaid`. We keep the user on Pro during that
 * window rather than cutting them off on the first failed charge. `trialing`
 * covers any future Stripe-side trial; we currently run our own no-card trial
 * (anchored to account creation), so no live subscription reaches here as
 * `trialing` today.
 */
const ACTIVE_STATUSES = ['active', 'trialing', 'past_due'];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Graduated free-tier daily expansion cap after the trial ends. It tightens over
 * time to nudge conversion, keyed off how many days have passed since the trial
 * ended: 25/day for the first 15 days, 10/day for the next 15, then 5/day.
 * @param {number} daysSinceTrialEnd whole days since trialEndsAt (>= 0)
 */
function freeDailyLimit(daysSinceTrialEnd) {
  const d = Number.isFinite(daysSinceTrialEnd) ? daysSinceTrialEnd : 9999;
  if (d < 15) return 25;
  if (d < 30) return 10;
  return 5;
}

/** Parse an ISO string or epoch-ms into epoch-ms, or null. */
function toMs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? null : t;
}

/**
 * @param {object} s snapshot
 * @param {boolean} s.signedIn
 * @param {string|number|null} s.createdAt  account creation (ISO or ms)
 * @param {string|null} s.subStatus         Stripe subscription status
 * @param {boolean} s.hasGrant              a coupon/comp grant row exists
 * @param {string|number|null} s.grantUnlockedUntil  grant expiry (null => lifetime)
 * @param {boolean} s.isAdmin
 * @param {number} s.freeUsesToday          expansions already used today (free tier)
 * @param {number} s.now                    current time (epoch ms)
 * @returns {object} JSON-safe access descriptor
 */
function computeAccess(s) {
  s = s || {};
  const signedIn = !!s.signedIn;
  const isAdmin = !!s.isAdmin;

  // Resolve the clock. If we have no trustworthy `now`, FAIL CLOSED (no access)
  // rather than defaulting to epoch 0, which would make `now < trialEndsAt` true
  // for everyone and silently grant a full trial to expired/long-dead accounts.
  const now = typeof s.now === 'number' && Number.isFinite(s.now) ? s.now : toMs(s.now);
  if (!Number.isFinite(now)) {
    return { ...unknown(), signedIn, isAdmin };
  }

  const createdAt = toMs(s.createdAt);
  const trialEndsAt = createdAt != null ? createdAt + TRIAL_DAYS * DAY_MS : null;

  const subActive = ACTIVE_STATUSES.includes(s.subStatus);

  // Grant is active only when it is a lifetime grant (no expiry at all) OR it has
  // an expiry that BOTH parses AND is still in the future. A present-but-garbage
  // `grantUnlockedUntil` (toMs -> null) must NOT be promoted to a lifetime unlock.
  const grantUntil = toMs(s.grantUnlockedUntil);
  const grantActive = !!s.hasGrant && (
    s.grantUnlockedUntil == null
      ? true
      : (grantUntil != null && grantUntil > now)
  );

  const isPaid = signedIn && (subActive || grantActive);
  const trialing = signedIn && !isPaid && trialEndsAt != null && now < trialEndsAt;

  // Expired = signed in, not paid, trial elapsed. Such users drop to the metered
  // free tier: a graduated number of expansions per day (see freeDailyLimit).
  const expired = signedIn && !isPaid && !trialing;
  const freeUsesToday = Math.max(0, Number.isFinite(s.freeUsesToday) ? s.freeUsesToday : 0);
  // Count whole UTC calendar days between the trial end and now, matching how the
  // daily counter resets (at UTC midnight). Keying this to rolling-from-signup
  // 24h windows instead would drop the tier (25->10->5) mid-UTC-day and lock a
  // user out before their counter resets.
  const daysSinceTrialEnd = expired && trialEndsAt != null
    ? Math.max(0, Math.floor(now / DAY_MS) - Math.floor(trialEndsAt / DAY_MS))
    : null;
  const dailyLimit = expired ? freeDailyLimit(daysSinceTrialEnd) : null;
  const dailyRemaining = expired ? Math.max(0, dailyLimit - freeUsesToday) : null;
  const freeTierActive = expired && freeUsesToday < dailyLimit;

  const hasAccess = isPaid || trialing || freeTierActive;

  let state;
  if (!signedIn) state = 'signed_out';
  else if (subActive) state = 'pro';
  else if (grantActive) state = 'coupon';
  else if (trialing) state = 'trialing';
  else state = 'expired';

  const trialDaysLeft = trialing
    ? Math.max(0, Math.ceil((trialEndsAt - now) / DAY_MS))
    : 0;

  return {
    state,                                  // signed_out | trialing | pro | coupon | expired
    signedIn,
    isAdmin,
    isPaid,                                 // Pro powers (subscription OR grant)
    hasAccess,                              // may use the expander right now
    canAdd: isPaid || trialing,             // creating NEW snippets stays Pro/trial-only
    canExport: true,                        // everyone can take their own snippets out
    trialEndsAt,                            // epoch ms | null
    trialDaysLeft,
    // Metered free tier (expired users only; null/0 otherwise).
    dailyLimit,                             // expansions allowed today
    dailyUsed: expired ? freeUsesToday : 0,
    dailyRemaining,                         // expansions left today
    unlockedUntil: grantActive ? (grantUntil || null) : null,
    subStatus: s.subStatus || null,
    currentPeriodEnd: subActive ? (s.currentPeriodEnd || null) : null, // renewal date (Pro)
  };
}

/** Convenience: does this descriptor allow using the expander right now? */
function hasAccess(desc) {
  return !!(desc && desc.hasAccess);
}

/** A safe default descriptor (used before the first cloud resolve). */
function unknown() {
  return {
    state: 'signed_out', signedIn: false, isAdmin: false,
    isPaid: false, hasAccess: false, canAdd: false, canExport: true,
    trialEndsAt: null, trialDaysLeft: 0,
    dailyLimit: null, dailyUsed: 0, dailyRemaining: null,
    unlockedUntil: null, subStatus: null, currentPeriodEnd: null,
  };
}

module.exports = {
  TRIAL_DAYS,
  ACTIVE_STATUSES,
  freeDailyLimit,
  computeAccess,
  hasAccess,
  unknown,
};
