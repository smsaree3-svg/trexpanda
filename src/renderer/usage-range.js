// Usage totals for a time range (Last 7 days / 30 days / This month /
// 12 months / Lifetime). Shared by the app window (window.UsageRange) and the
// tests (require). Pure: no I/O.
//
// Dated buckets live in usage totals, kept small (synced row is size-capped):
//   totals.d = { 'YYYY-MM-DD': [expansions, savedChars, typedChars] }  last 35 days
//   totals.m = { 'YYYY-MM':    [expansions, savedChars, typedChars] }  last 13 months
// Dates are the person's local calendar dates.
(function (root) {
  const DAYS_KEPT = 35;
  const MONTHS_KEPT = 13;
  const RANGES = ['7d', '30d', 'month', '12m', 'all'];

  const pad = (n) => String(n).padStart(2, '0');
  function dayKey(ms) { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function monthKey(ms) { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1); }

  function bump(map, key, e, c, t) {
    const cur = Array.isArray(map[key]) ? map[key] : [0, 0, 0];
    map[key] = [(+cur[0] || 0) + e, (+cur[1] || 0) + c, (+cur[2] || 0) + t];
  }
  function prune(map, keep) {
    const keys = Object.keys(map).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - keep))) delete map[k];
    return map;
  }

  /** Add one expansion to the dated buckets of `totals` (mutates and returns it). */
  function recordDated(totals, savedChars, typedChars, now) {
    const t = totals;
    t.d = t.d && typeof t.d === 'object' ? t.d : {};
    t.m = t.m && typeof t.m === 'object' ? t.m : {};
    if (!t.df) t.df = dayKey(now); // first day counted by date (never pruned)
    bump(t.d, dayKey(now), 1, savedChars, typedChars);
    bump(t.m, monthKey(now), 1, savedChars, typedChars);
    prune(t.d, DAYS_KEPT);
    prune(t.m, MONTHS_KEPT);
    return t;
  }

  /** Sum dated buckets from several devices into `into` (mutates and returns it). */
  function mergeDated(into, totals) {
    if (totals && typeof totals.df === 'string' && (!into.df || totals.df < into.df)) into.df = totals.df;
    for (const f of ['d', 'm']) {
      const src = totals && totals[f];
      if (!src || typeof src !== 'object') continue;
      into[f] = into[f] || {};
      for (const [k, v] of Object.entries(src)) {
        if (!Array.isArray(v)) continue;
        bump(into[f], k, Math.max(0, +v[0] || 0), Math.max(0, +v[1] || 0), Math.max(0, +v[2] || 0));
      }
    }
    return into;
  }

  /**
   * Totals for a range. Returns { expansions, savedChars, typedChars, datedSince }
   * where datedSince is the first dated day/month we have (dates were only
   * recorded from this version on), so the window can say so.
   */
  function usageInRange(totals, range, now) {
    const t = totals || {};
    if (!range || range === 'all' || RANGES.indexOf(range) < 0) {
      return { expansions: +t.expansions || 0, savedChars: +t.savedChars || 0, typedChars: +t.typedChars || 0, datedSince: null };
    }
    const out = { expansions: 0, savedChars: 0, typedChars: 0, datedSince: null };
    const add = (v) => { if (Array.isArray(v)) { out.expansions += +v[0] || 0; out.savedChars += +v[1] || 0; out.typedChars += +v[2] || 0; } };
    const base = new Date(now);
    let keys = [];
    let src = {};
    if (range === '7d' || range === '30d') {
      const n = range === '7d' ? 7 : 30;
      src = t.d || {};
      for (let i = 0; i < n; i++) keys.push(dayKey(new Date(base.getFullYear(), base.getMonth(), base.getDate() - i).getTime()));
    } else if (range === 'month') {
      src = t.m || {};
      keys = [monthKey(now)];
    } else if (range === '12m') {
      src = t.m || {};
      for (let i = 0; i < 12; i++) keys.push(monthKey(new Date(base.getFullYear(), base.getMonth() - i, 1).getTime()));
    }
    for (const k of keys) add(src[k]);
    const have = Object.keys(src).sort();
    out.datedSince = have.length ? have[0] : null;
    return out;
  }

  /** First local day ('YYYY-MM-DD') a range covers; null for Lifetime. */
  function rangeStartDay(range, now) {
    const b = new Date(now);
    const at = (y, m, d) => dayKey(new Date(y, m, d).getTime());
    if (range === '7d') return at(b.getFullYear(), b.getMonth(), b.getDate() - 6);
    if (range === '30d') return at(b.getFullYear(), b.getMonth(), b.getDate() - 29);
    if (range === 'month') return at(b.getFullYear(), b.getMonth(), 1);
    if (range === '12m') return at(b.getFullYear(), b.getMonth() - 11, 1);
    return null;
  }

  /**
   * True when a range reaches back before dated counting began and there is
   * older (undated) use, so the window should say "earlier use is in Lifetime".
   */
  function rangeIncomplete(totals, range, now) {
    const t = totals || {};
    const start = rangeStartDay(range, now);
    if (!start) return false;
    if (!t.df) return (+t.expansions || 0) > 0;
    if (start >= t.df) return false;
    const dated = Object.values(t.m || {}).reduce((n, v) => n + (Array.isArray(v) ? (+v[0] || 0) : 0), 0);
    return (+t.expansions || 0) > dated;
  }

  const api = { RANGES, DAYS_KEPT, MONTHS_KEPT, dayKey, monthKey, recordDated, mergeDated, usageInRange, rangeStartDay, rangeIncomplete };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.UsageRange = api;
})(typeof window !== 'undefined' ? window : this);
