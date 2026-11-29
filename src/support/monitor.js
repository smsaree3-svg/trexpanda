'use strict';

const { redact } = require('./redact');
const { fingerprint } = require('./fingerprint');

/**
 * Automatic error monitor. Collects significant errors from the main process,
 * the app windows and failed operations, groups repeats by fingerprint, and
 * sends them in small batches. It never throws and never blocks the app.
 *
 * Not sent: harmless chatter (offline network blips, browser noise), typed text,
 * snippet contents, or anything when the user has switched error reports off.
 */
const NOISE = /(ResizeObserver loop|Script error\.?$|net::ERR_INTERNET_DISCONNECTED|net::ERR_NETWORK_CHANGED|NetworkError when attempting|Failed to fetch$|Load failed$|AbortError|The user aborted|cancelled by user|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|offline|Cloud unreachable)/i;
const KINDS = new Set(['main', 'renderer', 'crash', 'cloud', 'inject', 'perf']);

function safeContext(context) {
  if (!context) return null;
  try { return JSON.parse(redact(JSON.stringify(context), 1e6)); } catch (_) { return null; }
}

class ErrorMonitor {
  /**
   * @param {object} o
   * @param {(batch: object[]) => Promise<any>} o.send   uploads a batch
   * @param {() => boolean} [o.enabled]                  user setting
   * @param {object} [o.meta]                            { app_version, platform, os }
   * @param {number} [o.maxDistinct]                     distinct errors per session hour
   * @param {() => number} [o.now]
   */
  constructor(o = {}) {
    this.send = o.send || (async () => {});
    this.enabled = o.enabled || (() => true);
    this.meta = o.meta || {};
    this.maxDistinct = o.maxDistinct || 25;
    this.now = o.now || (() => Date.now());
    this.pending = new Map();   // fingerprint -> incident
    this.recent = [];           // last few errors, for diagnostics attached to user tickets
    this.windowStart = this.now();
    this.sentThisWindow = new Set();
    this.flushing = false;
  }

  isNoise(message) { return !String(message || '').trim() || NOISE.test(String(message)); }

  /** Record one error. Returns the fingerprint, or null when ignored. */
  capture({ kind = 'renderer', message = '', stack = '', context = null } = {}) {
    try {
      if (!KINDS.has(kind)) kind = 'renderer';
      const msg = redact(message, 1000);
      if (this.isNoise(msg)) return null;
      const fp = fingerprint(kind, message, stack);
      this.recent.push({ at: new Date(this.now()).toISOString(), kind, message: msg.split('\n')[0].slice(0, 300) });
      if (this.recent.length > 20) this.recent.shift();
      if (!this.enabled()) return null;
      if (this.now() - this.windowStart > 3600e3) { this.windowStart = this.now(); this.sentThisWindow.clear(); }
      const existing = this.pending.get(fp);
      if (existing) { existing.count++; return fp; }
      if (!this.sentThisWindow.has(fp) && this.sentThisWindow.size + this.pending.size >= this.maxDistinct) return null;
      this.pending.set(fp, {
        fingerprint: fp, kind, message: msg, stack: redact(stack, 8000), count: 1,
        context: safeContext(context),
        app_version: this.meta.app_version || '', platform: this.meta.platform || '', os: this.meta.os || '',
      });
      return fp;
    } catch (_) {
      return null;
    }
  }

  captureError(kind, err, context) {
    if (!err) return null;
    const message = err && err.message ? (err.name && !String(err.message).startsWith(err.name) ? err.name + ': ' + err.message : err.message) : String(err);
    return this.capture({ kind, message, stack: (err && err.stack) || '', context });
  }

  /** Upload what is pending. Failed uploads are kept for the next try. */
  async flush() {
    if (this.flushing || !this.pending.size || !this.enabled()) return 0;
    this.flushing = true;
    const batch = [...this.pending.values()].slice(0, 20);
    try {
      await this.send(batch);
      for (const b of batch) { this.pending.delete(b.fingerprint); this.sentThisWindow.add(b.fingerprint); }
      return batch.length;
    } catch (_) {
      return 0;
    } finally {
      this.flushing = false;
    }
  }

  recentErrors() { return this.recent.slice(); }
}

module.exports = { ErrorMonitor, NOISE };
