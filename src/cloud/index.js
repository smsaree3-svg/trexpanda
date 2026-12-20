'use strict';

/**
 * CloudService — the single object the Electron main process talks to for all
 * account / friends / sharing features. It wraps the Supabase client and hides
 * every query behind small, intention-revealing methods.
 *
 * Design rules:
 *  - Runs in the MAIN process only. The renderer reaches these methods through
 *    the preload bridge + a single 'cloud' IPC channel (see main.js/preload.js).
 *  - Never throws for "cloud isn't set up" — callers get a clear status object
 *    and the rest of the app keeps working (same spirit as the native-module
 *    fallbacks elsewhere in the codebase).
 *  - Snippets travel as plain JSON, reusing the exact library shape the
 *    file-based team sync already uses.
 */

const { getClient, makeEphemeralClient, getLoadError, sdkAvailable } = require('./client');
const config = require('./config');
const { classifyFriendships, combineLibrarySnippets, isValidUsername, deriveUsername } = require('./helpers');

const DEFAULT_LIBRARY_NAME = 'My Snippets';

// Support attachments: what the private 'support-files' bucket accepts.
const SUPPORT_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'application/json', 'text/csv']);
const SUPPORT_MAX_BYTES = 10 * 1024 * 1024;

// Friend search needs at least this many characters. The server-side RPC
// (search_profiles) enforces the same floor so the profile list can't be swept.
const MIN_SEARCH_CHARS = 3;

// Where password-reset emails send people. The page verifies the emailed
// token_hash and lets the user choose a new password (docs/reset-password/).
// It must be listed under Supabase → Authentication → URL Configuration.
const PASSWORD_RESET_URL = 'https://trexpanda.com/reset-password/';

// Terms: accounts are for people 18 or older. Bump TERMS_VERSION when the
// Terms change in a way everyone must accept again.
const TERMS_VERSION = '2026-12-13';
const TERMS_URL = 'https://trexpanda.com/terms.html';
const AGE_REQUIRED_MESSAGE = 'Tick the box to confirm you\'re 18 or older and accept the Terms. Accounts are for people 18 or older.';

/** True when PostgREST says an RPC doesn't exist yet (migration not applied). */
function isMissingRpc(error) {
  if (!error) return false;
  return error.code === 'PGRST202' || /could not find the function/i.test(String(error.message || ''));
}

class CloudService {
  constructor(backend) {
    this.backend = backend;
    this.client = getClient(backend);
  }

  // -- capability / status ---------------------------------------------------

  configured() {
    return config.isConfigured() && sdkAvailable && !!this.client;
  }

  /** Why the cloud features can't run, or null if they can. */
  unavailableReason() {
    if (!sdkAvailable) return 'The @supabase/supabase-js package is not installed.';
    if (!config.isConfigured()) return 'No Supabase project configured (set SUPABASE_URL / SUPABASE_ANON_KEY or fill in src/cloud/cloud-config.json).';
    return null;
  }

  async status() {
    const base = {
      configured: this.configured(),
      reason: this.unavailableReason(),
      sdkError: getLoadError(),
      signedIn: false,
      user: null,
    };
    if (!this.configured()) return base;
    const { data, error } = await this.client.auth.getSession();
    const session = data && data.session;
    if (!session && error) {
      // Could not refresh (usually offline). That is NOT "signed out": callers
      // keep their cached state instead of locking the user out.
      const e = new Error('Cloud unreachable: ' + (error.message || 'offline'));
      e.offline = true;
      throw e;
    }
    if (!session) return base;
    const user = session.user;
    // Two-step sign-in: a password/Google sign-in only reaches assurance level
    // aal1. If the account has an authenticator app, it isn't signed in until
    // the 6-digit code is entered (aal2). Until then report "not signed in".
    const level = await this._assurance();
    if (level.needsCode) {
      return { ...base, needsTwoStep: true, user: { id: user.id, email: user.email } };
    }
    let profile = null;
    try {
      const { data: prof } = await this.client
        .from('profiles')
        .select('id, username, display_name')
        .eq('id', user.id)
        .maybeSingle();
      profile = prof || null;
    } catch (_) {}
    return {
      ...base,
      signedIn: true,
      twoStep: level.enabled,
      user: {
        id: user.id,
        email: user.email,
        username: profile ? profile.username : (user.user_metadata || {}).username || null,
        displayName: profile ? profile.display_name : (user.user_metadata || {}).display_name || null,
      },
      // false = signed in but hasn't accepted the current Terms (older account,
      // or the Terms changed): the app shows "Please accept our Terms" once.
      termsAccepted: CloudService.termsAcceptedBy(user),
    };
  }

  // -- terms (18+) -------------------------------------------------------------
  // The accepted Terms version is kept on the account (user metadata). Bump
  // TERMS_VERSION when docs/terms.html changes in a way users must accept again.

  static termsAcceptedBy(user) {
    const meta = (user && user.user_metadata) || {};
    return meta.terms_version === TERMS_VERSION;
  }

  static _termsRecord() {
    const now = new Date().toISOString();
    return { terms_version: TERMS_VERSION, terms_accepted_at: now, age_confirmed_at: now, terms_accepted: TERMS_URL };
  }

  /** Record that the signed-in user is 18+ and accepts the current Terms. */
  async acceptTerms({ ageConfirmed } = {}) {
    if (!ageConfirmed) throw new Error(AGE_REQUIRED_MESSAGE);
    const client = this._requireClient();
    const { error } = await client.auth.updateUser({ data: CloudService._termsRecord() });
    if (error) throw error;
    return { ok: true, version: TERMS_VERSION };
  }

  // -- two-step sign-in (authenticator app, TOTP) ----------------------------
  // Uses the project's standard auth factors, the same ones the admin console
  // uses; an admin "reset two-step" removes them and the user can set up again.

  /** { enabled, needsCode } for the current session. Never throws. */
  async _assurance() {
    try {
      const mfa = this.client && this.client.auth && this.client.auth.mfa;
      if (!mfa || typeof mfa.getAuthenticatorAssuranceLevel !== 'function') return { enabled: false, needsCode: false };
      const { data, error } = await mfa.getAuthenticatorAssuranceLevel();
      if (error || !data) return { enabled: false, needsCode: false };
      return { enabled: data.nextLevel === 'aal2', needsCode: data.currentLevel === 'aal1' && data.nextLevel === 'aal2' };
    } catch (_) {
      return { enabled: false, needsCode: false };
    }
  }

  async _verifiedTotp() {
    const client = this._requireClient();
    const { data, error } = await client.auth.mfa.listFactors();
    if (error) throw error;
    return ((data && data.totp) || []).find((f) => f.status === 'verified') || null;
  }

  static _cleanCode(code) {
    const c = String(code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(c)) throw new Error('Enter the 6-digit code from your authenticator app.');
    return c;
  }

  static _friendlyCodeError(error) {
    const msg = String((error && error.message) || error || '');
    if (/invalid|expired|code/i.test(msg)) return new Error('That code didn\'t work. Check the time on your phone is set automatically and try the newest code.');
    return error instanceof Error ? error : new Error(msg || 'Could not check the code.');
  }

  /**
   * Start setting up two-step sign-in. Returns a QR code (SVG data URL) to scan
   * with Google Authenticator (or any authenticator app), and the secret for
   * typing in by hand. Nothing is switched on until twoStepConfirm() succeeds.
   */
  async twoStepStart() {
    const client = this._requireClient();
    const { data: list, error: listErr } = await client.auth.mfa.listFactors();
    if (listErr) throw listErr;
    if (((list && list.totp) || []).some((f) => f.status === 'verified')) throw new Error('Two-step sign-in is already on.');
    // A setup that was started but never finished leaves an unverified factor
    // behind; remove it so the new one can be created.
    for (const f of ((list && list.all) || []).filter((x) => x.factor_type === 'totp' && x.status !== 'verified')) {
      await client.auth.mfa.unenroll({ factorId: f.id }).catch(() => {});
    }
    const { data, error } = await client.auth.mfa.enroll({
      factorType: 'totp', issuer: 'Trexpanda', friendlyName: 'Trexpanda ' + new Date().toISOString().slice(0, 16),
    });
    if (error) throw error;
    return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
  }

  /** Finish setup with the first 6-digit code from the app. Turns two-step on. */
  async twoStepConfirm(factorId, code) {
    const client = this._requireClient();
    const c = CloudService._cleanCode(code);
    const { error } = await client.auth.mfa.challengeAndVerify({ factorId, code: c });
    if (error) throw CloudService._friendlyCodeError(error);
    return { ok: true };
  }

  /** Abandon a setup that wasn't confirmed (the user pressed Cancel). */
  async twoStepCancel(factorId) {
    const client = this._requireClient();
    if (factorId) await client.auth.mfa.unenroll({ factorId }).catch(() => {});
    return { ok: true };
  }

  /** Enter the 6-digit code after signing in, when two-step is on. */
  async twoStepVerify(code) {
    const client = this._requireClient();
    const c = CloudService._cleanCode(code);
    const f = await this._verifiedTotp();
    if (!f) return { ok: true }; // two-step was turned off (e.g. reset by support): nothing to check
    const { error } = await client.auth.mfa.challengeAndVerify({ factorId: f.id, code: c });
    if (error) throw CloudService._friendlyCodeError(error);
    return { ok: true };
  }

  /** Turn two-step off. Asks for a current code so a borrowed laptop can't do it. */
  async twoStepDisable(code) {
    const client = this._requireClient();
    const c = CloudService._cleanCode(code);
    const f = await this._verifiedTotp();
    if (!f) return { ok: true };
    const v = await client.auth.mfa.challengeAndVerify({ factorId: f.id, code: c });
    if (v.error) throw CloudService._friendlyCodeError(v.error);
    const { error } = await client.auth.mfa.unenroll({ factorId: f.id });
    if (error) throw error;
    // Drop back to a normal (aal1) session so status() stays consistent.
    await client.auth.refreshSession().catch(() => {});
    return { ok: true };
  }

  // -- billing / subscription ------------------------------------------------

  /**
   * Read the caller's RAW entitlement snapshot: account creation time (the
   * trial anchor), Stripe subscription status, any coupon/comp grant, and admin
   * flag. The caller (main process) turns this into an access descriptor via
   * src/entitlements.js computeAccess() using the current time — the trial is
   * time-based, so the derived result must be recomputed with a fresh clock,
   * not cached. All three rows are readable only for the caller (RLS).
   */
  async getEntitlement() {
    const client = this._requireClient();
    const { data: { user } } = await client.auth.getUser();
    if (!user) throw new Error('Not signed in.');
    const me = user.id;

    const [subRes, grantRes, adminRes] = await Promise.all([
      client.from('subscriptions').select('status, current_period_end, cancel_at_period_end').eq('user_id', me).maybeSingle(),
      client.from('grants').select('unlocked_until, source').eq('user_id', me).maybeSingle(),
      client.from('admins').select('user_id').eq('user_id', me).maybeSingle(),
    ]);
    // A FAILED read (network blip, RLS hiccup, duplicate row) returns
    // { data: null, error }. Treating that like "no subscription / no grant" would
    // silently DOWNGRADE a paying user to the free tier. Throw instead so the
    // caller falls back to the last-known-good cached snapshot.
    if (subRes.error) throw new Error(subRes.error.message || 'Could not read subscription.');
    if (grantRes.error) throw new Error(grantRes.error.message || 'Could not read grant.');
    const sub = subRes.data || null;
    const grant = grantRes.data || null;
    // Admin is a privilege, so fail CLOSED (non-admin) on an admin read error
    // rather than throwing the whole entitlement resolve.
    const isAdmin = !adminRes.error && !!adminRes.data;

    return {
      signedIn: true,
      createdAt: user.created_at || null,
      subStatus: sub ? sub.status : null,
      currentPeriodEnd: (sub && sub.current_period_end) || null,
      cancelAtPeriodEnd: !!(sub && sub.cancel_at_period_end),
      hasGrant: !!grant,
      grantUnlockedUntil: grant ? grant.unlocked_until : null,
      grantSource: grant ? grant.source : null,
      isAdmin,
    };
  }

  /**
   * Account-linked free-tier daily counter. get reads today's (UTC) server
   * count; bump adds `n` uses (flushing the offline buffer) and returns the new
   * total. Both are enforced server-side (SECURITY DEFINER), keyed to auth.uid.
   */
  async getFreeUsage() {
    const client = this._requireClient();
    const { data, error } = await client.rpc('get_free_usage');
    if (error) throw new Error(error.message || 'Could not read usage.');
    return typeof data === 'number' ? data : 0;
  }
  async bumpFreeUsage(n = 1) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('bump_free_usage', { p_n: n });
    if (error) throw new Error(error.message || 'Could not record usage.');
    return typeof data === 'number' ? data : 0;
  }

  // -- personal snippet sync (cross-device) ----------------------------------
  // The `snippets` table holds the caller's OWN personal snippets, one row each,
  // keyed by a stable id with an updated_at and a soft-delete (deleted_at).
  // RLS restricts every row to its owner, so these run as the signed-in user.

  /** Pull ALL of the caller's snippet rows (live + tombstones) from the cloud. */
  async pullSnippets() {
    const client = this._requireClient();
    const me = await this._uid();
    const { data, error } = await client
      .from('snippets')
      .select('id, trigger, replacement, label, html, attachment, enabled, updated_at, deleted_at')
      .eq('user_id', me);
    if (error) throw new Error(error.message || 'Could not pull snippets.');
    return data || [];
  }

  /**
   * Pull only the caller's snippet ids and timestamps (a few bytes per row), so a
   * sync can tell which rows changed without downloading images and files again.
   */
  async pullSnippetIndex() {
    const client = this._requireClient();
    const me = await this._uid();
    const { data, error } = await client
      .from('snippets')
      .select('id, updated_at, deleted_at')
      .eq('user_id', me);
    if (error) throw new Error(error.message || 'Could not pull snippets.');
    return data || [];
  }

  /** Pull the full rows for the given ids only (in small batches). */
  async pullSnippetsByIds(ids) {
    const list = Array.from(new Set((Array.isArray(ids) ? ids : []).filter(Boolean)));
    if (!list.length) return [];
    const client = this._requireClient();
    const me = await this._uid();
    const out = [];
    const BATCH = 50; // keeps the request URL short
    for (let i = 0; i < list.length; i += BATCH) {
      const { data, error } = await client
        .from('snippets')
        .select('id, trigger, replacement, label, html, attachment, enabled, updated_at, deleted_at')
        .eq('user_id', me)
        .in('id', list.slice(i, i + BATCH));
      if (error) throw new Error(error.message || 'Could not pull snippets.');
      if (data) out.push(...data);
    }
    return out;
  }

  /** Upsert changed snippet rows to the cloud (keyed by id). */
  async pushSnippets(rows) {
    const client = this._requireClient();
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return { ok: true, count: 0 };
    const me = await this._uid();
    const payload = list.map((r) => ({ ...r, user_id: me }));
    // Rows carrying images/files can be ~1.4 MB each: send in small batches so a
    // library full of attachments never exceeds the server's request size limit
    // (which used to fail the whole push, leaving attachments on one PC only).
    const LIMIT = 2 * 1024 * 1024;
    let batch = []; let size = 0;
    const flush = async () => {
      if (!batch.length) return;
      const { error } = await client.from('snippets').upsert(batch, { onConflict: 'id' });
      if (error) throw new Error(error.message || 'Could not push snippets.');
      batch = []; size = 0;
    };
    for (const row of payload) {
      const n = JSON.stringify(row).length;
      if (batch.length && size + n > LIMIT) await flush();
      batch.push(row); size += n;
    }
    await flush();
    return { ok: true, count: payload.length };
  }

  // -- usage stats (one row per device; readers sum them) --------------------

  async pullUsage() {
    const client = this._requireClient();
    const me = await this._uid();
    const { data, error } = await client
      .from('usage_stats')
      .select('device_id, platform, by_key, totals, updated_at')
      .eq('user_id', me);
    if (error) throw new Error(error.message || 'Could not read usage.');
    return data || [];
  }

  async pushUsage({ deviceId, platform, byKey, totals }) {
    const client = this._requireClient();
    const me = await this._uid();
    const { error } = await client.from('usage_stats').upsert({
      user_id: me, device_id: deviceId, platform: platform || null,
      by_key: byKey || {}, totals: totals || {}, updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,device_id' });
    if (error) throw new Error(error.message || 'Could not save usage.');
    return { ok: true };
  }

  /** Redeem a coupon code (server validates + records + grants). */
  async redeemCoupon(code) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('redeem_coupon', { p_code: String(code || '') });
    if (error) throw new Error(error.message || 'Could not redeem code.');
    return data; // { ok, ... } | { ok:false, error }
  }

  // -- admin (all server-enforced; non-admins get "Not authorized") ----------

  async adminListUsers(limit = 200, offset = 0) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('admin_list_users', { p_limit: limit, p_offset: offset });
    if (error) throw new Error(error.message || 'Failed to list users.');
    return data || [];
  }

  async adminListCoupons(limit = 500) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('admin_list_coupons', { p_limit: limit });
    if (error) throw new Error(error.message || 'Failed to list coupons.');
    return data || [];
  }

  async adminTrialEnding(days = 5) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('admin_trial_ending', { p_days: days });
    if (error) throw new Error(error.message || 'Failed to load trial list.');
    return data || [];
  }

  async adminCreateCoupon({ code = null, kind = 'lifetime', days = null, maxRedemptions = null, expiresAt = null, batch = null } = {}) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('admin_create_coupon', {
      p_code: code, p_kind: kind, p_days: days,
      p_max_redemptions: maxRedemptions, p_expires_at: expiresAt, p_batch: batch,
    });
    if (error) throw new Error(error.message || 'Failed to create coupon.');
    return data;
  }

  async adminCreateCouponsBulk({ count, prefix = '', kind = 'lifetime', days = null, maxRedemptions = 1, expiresAt = null, batch = null } = {}) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('admin_create_coupons_bulk', {
      p_count: count, p_prefix: prefix, p_kind: kind, p_days: days,
      p_max_redemptions: maxRedemptions, p_expires_at: expiresAt, p_batch: batch,
    });
    if (error) throw new Error(error.message || 'Failed to create coupons.');
    return data;
  }

  async adminGrantUser(userId, days = null, note = null) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('admin_grant_user', { p_user: userId, p_days: days, p_note: note });
    if (error) throw new Error(error.message || 'Failed to grant access.');
    return data;
  }

  async adminRevokeUser(userId) {
    const client = this._requireClient();
    const { data, error } = await client.rpc('admin_revoke_user', { p_user: userId });
    if (error) throw new Error(error.message || 'Failed to revoke access.');
    return data;
  }

  /**
   * Ask the create-checkout-session Edge Function for a Stripe Checkout URL.
   * The main process opens the returned URL in the user's browser.
   */
  /**
   * Turn a payment server error into words a person can act on. Never shows
   * the raw technical message (it names the provider and means nothing to users).
   */
  static async _paymentError(error, fallback) {
    let status = 0; let body = null;
    try {
      const res = error && error.context;
      status = (res && res.status) || 0;
      if (res && typeof res.json === 'function') body = await res.json();
    } catch (_) {}
    if (status === 401) return new Error('Please sign in again, then try once more.');
    // 409 carries a message written for people ("You already have Trexpanda Pro...").
    if (status === 409 && body && typeof body.error === 'string') return new Error(body.error);
    return new Error(fallback);
  }

  async startCheckout() {
    const client = this._requireClient();
    const { data, error } = await client.functions.invoke('create-checkout-session', { body: {} });
    if (error) throw await CloudService._paymentError(error, 'Upgrading isn\'t available right now. Please try again later, or contact support.');
    if (!data || !data.url) throw new Error('Upgrading isn\'t available right now. Please try again later, or contact support.');
    return data; // { url }
  }

  /** Ask the create-portal-session Edge Function for a Stripe Billing Portal URL. */
  async openBillingPortal() {
    const client = this._requireClient();
    const { data, error } = await client.functions.invoke('create-portal-session', { body: {} });
    if (error) throw await CloudService._paymentError(error, 'Billing can\'t be opened right now. Please try again later, or contact support.');
    if (!data || !data.url) throw new Error('Billing can\'t be opened right now. Please try again later, or contact support.');
    return data; // { url }
  }

  // -- auth ------------------------------------------------------------------

  _requireClient() {
    if (!this.configured()) throw new Error(this.unavailableReason() || 'Cloud not available.');
    return this.client;
  }

  async signUp({ email, password, username, displayName, ageConfirmed }) {
    if (!ageConfirmed) throw new Error(AGE_REQUIRED_MESSAGE);
    const client = this._requireClient();
    // The sign-up form no longer asks for a username: make one from the email
    // (taken names get a short suffix in _ensureProfile). It can be changed later.
    const uname = String(username || '').trim() || deriveUsername({}, { email });
    if (!isValidUsername(uname)) {
      throw new Error('Username must be 3-24 characters: letters, numbers, dot, dash or underscore.');
    }
    CloudService._checkNewPassword(password);
    const { data, error } = await client.auth.signUp({
      email,
      password,
      // Keep a record of the age and terms confirmation with the account.
      options: { data: { username: uname, display_name: displayName || uname, ...CloudService._termsRecord() } },
    });
    if (error) throw error;
    // If email confirmation is disabled, we get a session immediately and can
    // create the profile row now. Otherwise the profile is created on first
    // successful sign-in via ensureProfile().
    if (data.session) {
      await this._ensureProfile(uname, displayName || uname);
    }
    return { needsConfirmation: !data.session, email };
  }

  // -- email codes (6 digits, 15 minutes, once) ------------------------------
  // Sign-up, forgot password and delete account all use a code that is typed
  // into the app, never a link. Supabase sends it with the templates in
  // supabase/email-templates/ ({{ .Token }}).

  static _cleanEmailCode(code) {
    const c = String(code || '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(c)) throw new Error('Enter the 6-digit code from the email.');
    return c;
  }

  static _emailCodeError(error) {
    const msg = String((error && error.message) || error || '');
    if (/expired|invalid|otp|token/i.test(msg)) return new Error('That code didn\'t work. It may have expired: codes work for 15 minutes, once. Send a new code and try again.');
    if (/rate|too many|seconds/i.test(msg)) return new Error('Please wait a minute before asking for another code.');
    return error instanceof Error ? error : new Error(msg || 'Could not check the code.');
  }

  /** Finish creating the account with the 6-digit code from the sign-up email. */
  async verifySignupCode({ email, code } = {}) {
    const client = this._requireClient();
    const addr = String(email || '').trim();
    const token = CloudService._cleanEmailCode(code);
    const { data, error } = await client.auth.verifyOtp({ email: addr, token, type: 'signup' });
    if (error) throw CloudService._emailCodeError(error);
    const meta = (data && data.user && data.user.user_metadata) || {};
    await this._ensureProfile(meta.username, meta.display_name);
    return { ok: true };
  }

  /** Send the sign-up code again. */
  async resendSignupCode({ email } = {}) {
    const client = this._requireClient();
    const addr = String(email || '').trim();
    if (!addr.includes('@')) throw new Error('Enter your email address.');
    const { error } = await client.auth.resend({ type: 'signup', email: addr });
    if (error) throw CloudService._emailCodeError(error);
    return { sent: true };
  }

  /**
   * Forgot password, step 2: check the emailed code. This signs the app in
   * (a recovery session) so the new password can be saved. With two-step on,
   * the authenticator code is needed next (twoStepVerify) before saving.
   */
  async verifyResetCode({ email, code } = {}) {
    const client = this._requireClient();
    const addr = String(email || '').trim();
    const token = CloudService._cleanEmailCode(code);
    const { error } = await client.auth.verifyOtp({ email: addr, token, type: 'recovery' });
    if (error) throw CloudService._emailCodeError(error);
    return { ok: true, needsTwoStep: (await this._assurance()).needsCode };
  }

  /** Forgot password, step 3: save the new password (after verifyResetCode). */
  async setNewPassword({ password } = {}) {
    const client = this._requireClient();
    CloudService._checkNewPassword(password);
    const { error } = await client.auth.updateUser({ password });
    if (error) throw CloudService._passwordError(error);
    const { data: { user } } = await client.auth.getUser();
    const meta = (user && user.user_metadata) || {};
    await this._ensureProfile(meta.username, meta.display_name).catch(() => {});
    return { ok: true };
  }

  static _checkNewPassword(password) {
    const p = String(password || '');
    if (p.length < 8) throw new Error('Use at least 8 characters for your password.');
    if (p.length > 72) throw new Error('Use at most 72 characters.');
  }

  static _passwordError(error) {
    const msg = String((error && error.message) || error || '');
    if (/same.*password|different from the old/i.test(msg)) return new Error('Choose a password you haven\'t used for this account before.');
    if (/weak|pwned|known|leaked/i.test(msg)) return new Error('That password is too easy to guess. Try a longer one.');
    if (/aal2|assurance/i.test(msg)) return new Error('Enter the code from your authenticator app first.');
    return error instanceof Error ? error : new Error(msg || 'Could not save the password.');
  }

  /** How the signed-in user can sign in: { email, hasPassword, providers }. */
  async signInMethods() {
    const client = this._requireClient();
    const { data: { user } } = await client.auth.getUser();
    if (!user) return { email: null, hasPassword: false, providers: [] };
    const providers = (user.app_metadata && user.app_metadata.providers) ||
      (user.identities || []).map((i) => i.provider);
    return { email: user.email, hasPassword: providers.includes('email'), providers };
  }

  /** A throwaway client for checks that must not touch the saved session. */
  _checkClient() {
    if (this._ephemeralFactory) return this._ephemeralFactory();
    const c = makeEphemeralClient();
    if (!c) throw new Error('Cloud not available.');
    return c;
  }

  /**
   * Change the password while signed in. Checks the current password first
   * (on a separate client, so this device stays signed in). If the server asks
   * to confirm it's you, a code is emailed: call again with that code.
   * Accounts that only use Google have no current password and skip that check.
   */
  async changePassword({ current, next, code } = {}) {
    const client = this._requireClient();
    CloudService._checkNewPassword(next);
    const how = await this.signInMethods();
    if (how.hasPassword) {
      if (!current) throw new Error('Enter your current password.');
      const check = this._checkClient();
      const { error } = await check.auth.signInWithPassword({ email: how.email, password: current });
      await check.auth.signOut({ scope: 'local' }).catch(() => {});
      if (error) {
        if (/invalid login|invalid credentials/i.test(String(error.message || ''))) throw new Error('Your current password isn\'t right.');
        throw error;
      }
    }
    const attrs = { password: next };
    if (code) attrs.nonce = CloudService._cleanEmailCode(code);
    const { error } = await client.auth.updateUser(attrs);
    if (error) {
      const msg = String(error.message || '');
      if (!code && (error.code === 'reauthentication_needed' || /reauthenticat/i.test(msg))) {
        const r = await client.auth.reauthenticate();
        if (r && r.error) throw CloudService._emailCodeError(r.error);
        return { ok: false, needsCode: true, email: how.email };
      }
      if (code && /nonce|reauthenticat|expired|invalid/i.test(msg)) throw CloudService._emailCodeError(error);
      throw CloudService._passwordError(error);
    }
    return { ok: true };
  }

  /** Change the display name and/or username. Email changes go through support. */
  async updateProfile({ displayName, username } = {}) {
    const client = this._requireClient();
    const { data: { user } } = await client.auth.getUser();
    if (!user) throw new Error('Sign in first.');
    const patch = {};
    if (displayName !== undefined) {
      const d = String(displayName || '').trim().replace(/\s+/g, ' ');
      if (!d) throw new Error('Enter your name.');
      if (d.length > 60) throw new Error('Use at most 60 characters for your name.');
      patch.display_name = d;
    }
    if (username !== undefined) {
      const u = String(username || '').trim();
      if (!isValidUsername(u)) throw new Error('Username must be 3-24 characters: letters, numbers, dot, dash or underscore.');
      patch.username = u;
    }
    if (!Object.keys(patch).length) return { ok: true };
    const { data, error } = await client.from('profiles').update(patch).eq('id', user.id).select('id');
    if (error) {
      if (error.code === '23505') throw new Error('That username is taken. Try another one.');
      throw error;
    }
    if (!data || !data.length) {
      // No profile row yet (older account): create it with these values.
      await this._ensureProfile(patch.username, patch.display_name);
    }
    // Keep the account's own copy in step (emails greet people by this name).
    await client.auth.updateUser({ data: { ...(patch.username ? { username: patch.username } : {}),
      ...(patch.display_name ? { display_name: patch.display_name } : {}) } }).catch(() => {});
    return { ok: true };
  }

  /** Which optional emails this person gets: { news, monthly, trial }, or null before the emails migration. */
  async emailPrefs() {
    const client = this._requireClient();
    const { data, error } = await client.rpc('my_email_prefs');
    if (error) { if (isMissingRpc(error)) return null; throw error; }
    return data;
  }

  async setEmailPrefs(prefs = {}) {
    const client = this._requireClient();
    const p = {};
    for (const k of ['news', 'monthly', 'trial']) if (typeof prefs[k] === 'boolean') p[k] = prefs[k];
    const { data, error } = await client.rpc('set_my_email_prefs', { p, p_source: 'app' });
    if (error) {
      if (isMissingRpc(error)) throw new Error('Email choices aren\'t available yet. Please try again later.');
      throw error;
    }
    return data;
  }

  // -- refer a friend ----------------------------------------------------------

  /** { code, joined, months_earned, used_a_code, can_use_code }, or null before the migration. */
  async myReferral() {
    const client = this._requireClient();
    const { data, error } = await client.rpc('my_referral');
    if (error) { if (isMissingRpc(error)) return null; throw error; }
    return data;
  }

  async useReferralCode(code, deviceId = null) {
    const client = this._requireClient();
    const c = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!c) throw new Error('Enter an invite code.');
    const { data, error } = await client.rpc('use_referral_code', { p_code: c, p_device: deviceId || null });
    if (error) {
      if (isMissingRpc(error)) throw new Error('Invite codes aren\'t available yet. Please try again later.');
      throw error;
    }
    if (!data || !data.ok) throw new Error((data && data.error) || 'That invite code can\'t be used.');
    return { ok: true };
  }

  // -- your data and account -----------------------------------------------

  /** Everything the server keeps about this account, as one object. */
  async exportMyData() {
    const client = this._requireClient();
    const { data, error } = await client.rpc('my_account_export');
    if (!error) return data;
    if (!isMissingRpc(error)) throw error;
    // Before the migration: build the same picture from the normal calls.
    const { data: { user } } = await client.auth.getUser();
    const out = { exported_at: new Date().toISOString(),
      account: user ? { id: user.id, email: user.email, created_at: user.created_at, last_sign_in_at: user.last_sign_in_at,
        sign_in_methods: (user.app_metadata && user.app_metadata.providers) || [] } : null };
    const tries = [
      ['profile', () => client.from('profiles').select('username, display_name').eq('id', user && user.id).maybeSingle().then((r) => r.data)],
      ['friends', () => this.listFriends()],
      ['libraries', () => this.myLibraries()],
      ['synced_snippets', () => this.pullSnippets()],
      ['usage', () => this.pullUsage()],
      ['support_requests', () => this.supportMyTickets()],
    ];
    for (const [k, fn] of tries) { try { out[k] = await fn(); } catch (_) { out[k] = null; } }
    return out;
  }

  /**
   * Delete account, step 1: the person typed their email; check it matches and
   * email them a code (on a separate client, so nothing changes yet).
   */
  async deleteAccountStart({ email } = {}) {
    this._requireClient();
    const how = await this.signInMethods();
    const typed = String(email || '').trim().toLowerCase();
    if (!how.email || typed !== String(how.email).toLowerCase()) throw new Error('That isn\'t the email you\'re signed in with.');
    const check = this._checkClient();
    const { error } = await check.auth.signInWithOtp({ email: how.email, options: { shouldCreateUser: false } });
    if (error) throw CloudService._emailCodeError(error);
    this._deleteCheck = { client: check, email: how.email, at: Date.now() };
    return { sent: true, email: how.email };
  }

  /**
   * Delete account, step 2: the emailed code (and the authenticator code when
   * two-step is on). The database checks both before deleting.
   */
  async deleteAccountConfirm({ code, twoStepCode } = {}) {
    const client = this._requireClient();
    const st = this._deleteCheck;
    if (!st || Date.now() - st.at > 15 * 60 * 1000) throw new Error('Ask for a new code first.');
    const token = CloudService._cleanEmailCode(code);
    const check = st.client;
    const { error } = await check.auth.verifyOtp({ email: st.email, token, type: 'email' });
    if (error) throw CloudService._emailCodeError(error);
    const { data: f } = await check.auth.mfa.listFactors();
    const totp = ((f && f.totp) || []).find((x) => x.status === 'verified');
    if (totp) {
      const c = CloudService._cleanCode(twoStepCode);
      const v = await check.auth.mfa.challengeAndVerify({ factorId: totp.id, code: c });
      if (v.error) throw CloudService._friendlyCodeError(v.error);
    }
    let res = await check.rpc('delete_my_account_confirmed');
    if (res.error && isMissingRpc(res.error)) res = await check.rpc('delete_my_account');
    await check.auth.signOut({ scope: 'local' }).catch(() => {});
    if (res.error) throw new Error(res.error.message || 'Could not delete your account.');
    const data = res.data || {};
    if (!data.ok) return { ok: false, message: data.message || 'Your account could not be deleted yet.' };
    this._deleteCheck = null;
    await client.auth.signOut({ scope: 'local' }).catch(() => {});
    return { ok: true };
  }

  /**
   * Email a password-reset link. Supabase answers the same way whether or not
   * the address has an account, so this never reveals who is registered.
   */
  async requestPasswordReset({ email } = {}) {
    const client = this._requireClient();
    const addr = String(email || '').trim();
    if (!addr || !addr.includes('@')) throw new Error('Enter the email address you signed up with.');
    const { error } = await client.auth.resetPasswordForEmail(addr, { redirectTo: PASSWORD_RESET_URL });
    if (error) throw error;
    return { sent: true };
  }

  async signIn({ email, password }) {
    const client = this._requireClient();
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) {
      // The account exists but the sign-up code was never entered: send a fresh
      // code and let the app ask for it.
      if (error.code === 'email_not_confirmed' || /email not confirmed/i.test(String(error.message || ''))) {
        await client.auth.resend({ type: 'signup', email }).catch(() => {});
        return { ok: false, needsConfirmation: true, email };
      }
      throw error;
    }
    // With two-step on, the profile can't be written until the code is entered.
    if ((await this._assurance()).needsCode) return { ok: true, needsTwoStep: true };
    const meta = (data.user && data.user.user_metadata) || {};
    await this._ensureProfile(meta.username, meta.display_name);
    return { ok: true };
  }

  /**
   * Sign in with Google via a browser + loopback redirect (PKCE). Opens the
   * user's default browser, waits for the redirect, and creates a profile with
   * a derived username on first login. Requires the Google provider to be
   * enabled in the Supabase project (see CLOUD_SETUP.md).
   */
  async signInWithGoogle() {
    const client = this._requireClient();
    let shell = null;
    try { ({ shell } = require('electron')); } catch (_) {}
    const openExternal = shell
      ? (u) => shell.openExternal(u)
      : () => { throw new Error('Cannot open a browser in this environment.'); };

    // Starting again (e.g. after the browser was closed) replaces the old wait.
    this.cancelGoogleSignIn();
    const { loopbackOAuth } = require('./oauth');
    const ref = {};
    this._googleRef = ref;
    this._googleCancel = () => { if (ref.cancel) ref.cancel(); };
    try {
      await (this._oauthImpl || loopbackOAuth)({ client, provider: 'google', openExternal, cancelRef: ref });
    } catch (e) {
      if (e && e.cancelled) return { ok: false, cancelled: true };
      throw e;
    } finally {
      if (this._googleRef === ref) { this._googleRef = null; this._googleCancel = null; }
    }

    if ((await this._assurance()).needsCode) return { ok: true, needsTwoStep: true };
    const { data: { user } } = await client.auth.getUser();
    const meta = (user && user.user_metadata) || {};
    await this._ensureProfile(deriveUsername(meta, user || {}), meta.full_name || meta.name);
    // The note under the Google button says continuing confirms 18+ and the
    // Terms, so a Google sign-in records the current Terms version.
    if (!CloudService.termsAcceptedBy(user)) {
      try { await client.auth.updateUser({ data: CloudService._termsRecord() }); } catch (_) {}
    }
    return { ok: true };
  }

  /** Stop waiting for a Google sign-in started in the browser. Safe to call any time. */
  cancelGoogleSignIn() {
    const cancel = this._googleCancel;
    this._googleCancel = null;
    this._googleRef = null;
    if (cancel) cancel();
    return { ok: true };
  }

  /**
   * Permanently delete the signed-in account and all its cloud data
   * (delete_my_account RPC). Returns { ok: true } and signs out locally, or
   * { ok: false, message } when the server refuses (e.g. an active subscription).
   */
  async deleteAccount() {
    const client = this._requireClient();
    const { data, error } = await client.rpc('delete_my_account');
    if (error) throw new Error(error.message || 'Could not delete your account.');
    if (data && data.ok) {
      // The session's user no longer exists; clear it locally.
      await client.auth.signOut({ scope: 'local' }).catch(() => {});
      return { ok: true };
    }
    return { ok: false, message: (data && data.message) || 'Your account could not be deleted yet.' };
  }

  async signOut() {
    if (!this.configured()) return { ok: true };
    // A global sign-out needs the network; if it fails, still sign out on this device.
    const { error } = await this.client.auth.signOut();
    if (error) await this.client.auth.signOut({ scope: 'local' }).catch(() => {});
    return { ok: true };
  }

  /** Create/refresh the caller's profile row (idempotent). */
  async _ensureProfile(username, displayName) {
    const client = this.client;
    const { data: { user } } = await client.auth.getUser();
    if (!user) return;
    // Does a profile already exist? If so, don't clobber the chosen username.
    const { data: existing } = await client
      .from('profiles')
      .select('id, username')
      .eq('id', user.id)
      .maybeSingle();
    if (existing) return;

    const base = isValidUsername(username) ? username.trim() : 'user_' + user.id.slice(0, 8);
    // A derived username (e.g. from a Google email) may already be taken, so
    // retry with a short suffix until one sticks.
    for (let attempt = 0; attempt < 6; attempt++) {
      const candidate = attempt === 0
        ? base
        : `${base.slice(0, 16)}_${user.id.slice(0, 3 + attempt)}`;
      const { error } = await client.from('profiles').insert({
        id: user.id,
        username: candidate,
        display_name: displayName || candidate,
      });
      if (!error) return;
      if (error.code === '23505') {
        // Unique violation: either the profile id already exists (someone else
        // created it concurrently) — stop — or the username is taken — retry.
        const { data: now } = await client
          .from('profiles').select('id').eq('id', user.id).maybeSingle();
        if (now) return;
        continue;
      }
      throw error;
    }
  }

  async _uid() {
    const { data: { user } } = await this.client.auth.getUser();
    if (!user) throw new Error('Not signed in.');
    return user.id;
  }

  /** Fetch profile rows for a set of user ids -> map id => profile. */
  async _profilesByIds(ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return {};
    const { data, error } = await this.client
      .from('profiles')
      .select('id, username, display_name')
      .in('id', unique);
    if (error) throw error;
    const map = {};
    for (const p of data || []) map[p.id] = p;
    return map;
  }

  // -- friends ---------------------------------------------------------------

  /**
   * Look up people by username (prefix match, 3+ characters), excluding yourself.
   * Uses the narrow search_profiles RPC; falls back to the legacy table query
   * only while the database migration hasn't been applied yet.
   */
  async searchProfiles(query) {
    const client = this._requireClient();
    const q = String(query || '').trim();
    if (q.length < MIN_SEARCH_CHARS) return [];
    const rpc = await client.rpc('search_profiles', { p_prefix: q });
    if (!rpc.error) return rpc.data || [];
    if (!isMissingRpc(rpc.error)) throw rpc.error;
    const me = await this._uid();
    const { data, error } = await client
      .from('profiles')
      .select('id, username, display_name')
      .ilike('username', `${q}%`)
      .neq('id', me)
      .limit(10);
    if (error) throw error;
    return data || [];
  }

  /** Send a friend request to a username. */
  async sendFriendRequest(username) {
    const client = this._requireClient();
    const me = await this._uid();
    const uname = String(username || '').trim();
    let prof = null;
    const rpc = await client.rpc('find_profile', { p_username: uname });
    if (!rpc.error) {
      prof = Array.isArray(rpc.data) ? (rpc.data[0] || null) : (rpc.data || null);
    } else if (isMissingRpc(rpc.error)) {
      // Legacy path, only until the database migration is applied.
      const { data, error: pErr } = await client
        .from('profiles')
        .select('id, username')
        .ilike('username', uname)
        .maybeSingle();
      if (pErr) throw pErr;
      prof = data || null;
    } else {
      throw rpc.error;
    }
    if (!prof) throw new Error(`No user found with username "${uname}".`);
    if (prof.id === me) throw new Error("You can't add yourself.");
    const { error } = await client.from('friendships').insert({
      requester_id: me,
      addressee_id: prof.id,
      status: 'pending',
    });
    if (error) {
      if (error.code === '23505') throw new Error('You already have a request or friendship with this user.');
      throw error;
    }
    return { ok: true, to: prof.username };
  }

  /** Everything friend-related, resolved with profiles for the UI. */
  async listFriends() {
    const client = this._requireClient();
    const me = await this._uid();
    const { data, error } = await client
      .from('friendships')
      .select('id, requester_id, addressee_id, status');
    if (error) throw error;
    const { friends, incoming, outgoing } = classifyFriendships(data, me);
    const ids = [...friends, ...incoming, ...outgoing].map((x) => x.userId);
    const profiles = await this._profilesByIds(ids);
    const attach = (arr) => arr.map((x) => ({ ...x, profile: profiles[x.userId] || null }));
    return {
      friends: attach(friends),
      incoming: attach(incoming),
      outgoing: attach(outgoing),
    };
  }

  /** Accept or decline an incoming request. */
  async respondToRequest(friendshipId, accept) {
    const client = this._requireClient();
    if (accept) {
      const { error } = await client
        .from('friendships')
        .update({ status: 'accepted' })
        .eq('id', friendshipId);
      if (error) throw error;
    } else {
      const { error } = await client.from('friendships').delete().eq('id', friendshipId);
      if (error) throw error;
    }
    return { ok: true };
  }

  async removeFriend(friendshipId) {
    const client = this._requireClient();
    const { error } = await client.from('friendships').delete().eq('id', friendshipId);
    if (error) throw error;
    return { ok: true };
  }

  // -- libraries & sharing ---------------------------------------------------

  /** The caller's own libraries. */
  async myLibraries() {
    const client = this._requireClient();
    const me = await this._uid();
    const { data, error } = await client
      .from('libraries')
      .select('id, name, snippets, updated_at')
      .eq('owner_id', me)
      .order('updated_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  /** Public: ensure the caller has a default library and return its id. */
  async ensureDefaultLibrary() {
    this._requireClient();
    const id = await this._defaultLibraryId();
    return { id };
  }

  /** Get (or lazily create) the caller's default library id. */
  async _defaultLibraryId() {
    const client = this.client;
    const me = await this._uid();
    const { data } = await client
      .from('libraries')
      .select('id')
      .eq('owner_id', me)
      .order('updated_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (data) return data.id;
    const { data: created, error } = await client
      .from('libraries')
      .insert({ owner_id: me, name: DEFAULT_LIBRARY_NAME, snippets: [] })
      .select('id')
      .single();
    if (error) throw error;
    return created.id;
  }

  /**
   * Publish the caller's personal snippets to their default cloud library so
   * friends who have it shared with them receive the update on next sync.
   */
  async publishSnippets(snippets) {
    const client = this._requireClient();
    const libId = await this._defaultLibraryId();
    const clean = Array.isArray(snippets) ? snippets : [];
    const { error } = await client
      .from('libraries')
      .update({ snippets: clean })
      .eq('id', libId);
    if (error) throw error;
    return { ok: true, libraryId: libId, count: clean.length };
  }

  /** Who a library is currently shared with (owner view). */
  async listShares(libraryId) {
    const client = this._requireClient();
    const { data, error } = await client
      .from('library_shares')
      .select('id, shared_with')
      .eq('library_id', libraryId);
    if (error) throw error;
    const profiles = await this._profilesByIds((data || []).map((s) => s.shared_with));
    return (data || []).map((s) => ({
      shareId: s.id,
      userId: s.shared_with,
      profile: profiles[s.shared_with] || null,
    }));
  }

  /** Share a library with a friend (by their user id). */
  async shareLibrary(libraryId, friendUserId) {
    const client = this._requireClient();
    const { error } = await client
      .from('library_shares')
      .insert({ library_id: libraryId, shared_with: friendUserId });
    if (error && error.code !== '23505') throw error; // ignore already-shared
    return { ok: true };
  }

  async unshareLibrary(libraryId, friendUserId) {
    const client = this._requireClient();
    const { error } = await client
      .from('library_shares')
      .delete()
      .eq('library_id', libraryId)
      .eq('shared_with', friendUserId);
    if (error) throw error;
    return { ok: true };
  }

  /** Libraries other people have shared WITH the caller (with owner profile). */
  async sharedWithMe() {
    const client = this._requireClient();
    const { data, error } = await client
      .from('libraries')
      .select('id, name, owner_id, updated_at');
    if (error) throw error;
    const me = await this._uid();
    const notMine = (data || []).filter((l) => l.owner_id !== me);
    const profiles = await this._profilesByIds(notMine.map((l) => l.owner_id));
    return notMine.map((l) => ({
      id: l.id,
      name: l.name,
      updatedAt: l.updated_at,
      owner: profiles[l.owner_id] || null,
    }));
  }

  /**
   * Fetch and combine the snippets from a set of library ids (the caller's
   * subscriptions). Returns a normalized, de-duplicated snippet array ready to
   * drop into the local team cache.
   */
  async fetchLibrarySnippets(libraryIds = []) {
    const client = this._requireClient();
    const ids = (libraryIds || []).filter(Boolean);
    if (!ids.length) return [];
    const { data, error } = await client
      .from('libraries')
      .select('id, snippets')
      .in('id', ids);
    if (error) throw error;
    return combineLibrarySnippets(data || []);
  }

  // -- support center --------------------------------------------------------
  // Tickets, comments and the admin Support desk. Every call goes through the
  // support_* database functions (see supabase/migrations/20261129_support_center.sql),
  // which enforce who may see and do what.

  async _rpc(name, args, fallback) {
    const client = this._requireClient();
    const { data, error } = await client.rpc(name, args || {});
    if (error) {
      if (isMissingRpc(error)) throw new Error('Support is not available yet. Please try again later.');
      throw new Error(error.message || fallback || 'Request failed.');
    }
    return data;
  }

  /**
   * Open a ticket, then upload its attachments ([{ name, mime, data: base64 }]).
   * Returns { ref, uploaded, failed }.
   */
  async supportCreateTicket(ticket = {}, attachments = []) {
    const t = ticket || {};
    const res = await this._rpc('support_create_ticket', { p: {
      kind: t.kind, title: t.title, description: t.description, steps: t.steps, severity: t.severity,
      platform: t.platform, app_version: t.app_version, os: t.os, diagnostics: t.diagnostics,
    } }, 'Could not open the ticket.');
    const ref = res && res.ref;
    let uploaded = 0; const failed = [];
    for (const a of (attachments || []).slice(0, 5)) {
      try { await this.supportAddAttachment(ref, a); uploaded++; } catch (e) { failed.push((a && a.name) + ': ' + e.message); }
    }
    return { ref, uploaded, failed };
  }

  async supportAddAttachment(ref, a = {}) {
    const client = this._requireClient();
    const uid = await this._uid();
    if (!uid) throw new Error('Sign in first.');
    if (!/^TX-[A-Z2-9]{6}$/.test(String(ref || ''))) throw new Error('Invalid ticket.');
    if (!SUPPORT_MIMES.has(a.mime)) throw new Error('That file type is not accepted.');
    const buf = Buffer.from(String(a.data || ''), 'base64');
    if (!buf.length || buf.length > SUPPORT_MAX_BYTES) throw new Error('Files must be 10 MB or smaller.');
    const safe = String(a.name || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-80) || 'file';
    const path = uid + '/' + ref + '/' + Date.now() + '-' + safe;
    const up = await client.storage.from('support-files').upload(path, buf, { contentType: a.mime, upsert: false });
    if (up.error) throw new Error(up.error.message || 'Upload failed.');
    await this._rpc('support_add_attachment', { p_ref: ref, p_path: path, p_name: a.name || safe, p_mime: a.mime, p_size: buf.length });
    return { path };
  }

  async supportMyTickets() { return (await this._rpc('support_my_tickets')) || []; }
  async supportTicket(ref) { return this._rpc('support_ticket', { p_ref: ref }); }
  async supportComment(ref, body) { return this._rpc('support_add_comment', { p_ref: ref, p_body: body, p_internal: false }); }

  /** Error monitor upload. Works signed in or out (anon key). */
  async supportReportIncidents(batch = []) {
    const client = this._requireClient();
    let sent = 0;
    for (const inc of batch || []) {
      const { error } = await client.rpc('support_report_incident', { p: inc });
      if (error && !isMissingRpc(error)) throw new Error(error.message || 'incident upload failed');
      sent++;
    }
    return { sent };
  }

  // admin (the database refuses non-admins)
  async supportAdminCounts() { return (await this._rpc('support_admin_counts')) || {}; }
  async supportAdminList(bucket = 'all', search = '') {
    return (await this._rpc('support_admin_list', { p_bucket: bucket, p_search: search || null, p_limit: 200 })) || [];
  }
  async supportAdminTicket(ref) {
    const t = await this._rpc('support_admin_ticket', { p_ref: ref });
    // Short-lived links so the admin can open screenshots/files.
    if (t && Array.isArray(t.attachments) && t.attachments.length) {
      const client = this._requireClient();
      for (const a of t.attachments) {
        try {
          const { data } = await client.storage.from('support-files').createSignedUrl(a.path, 600);
          a.url = data && data.signedUrl;
        } catch (_) { a.url = null; }
      }
    }
    return t;
  }
  async supportAdminAction(ref, action, note = null, sha = null) {
    return this._rpc('support_admin_action', { p_ref: ref, p_action: action, p_note: note, p_sha: sha });
  }
  async supportAdminComment(ref, body, internal = false) {
    return this._rpc('support_add_comment', { p_ref: ref, p_body: body, p_internal: !!internal });
  }
}

module.exports = { CloudService, MIN_SEARCH_CHARS, PASSWORD_RESET_URL, TERMS_VERSION };
