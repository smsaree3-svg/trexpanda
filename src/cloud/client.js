'use strict';

/**
 * Lazily builds a single Supabase client for the main process.
 *
 * Everything cloud-related runs in the Electron MAIN process (never the
 * renderer), matching the app's existing "renderer only talks through the
 * preload bridge" security model. The auth session is persisted through
 * electron-store via a tiny storage adapter so users stay signed in across
 * restarts.
 *
 * supabase-js is loaded defensively: if the dependency is missing (e.g. someone
 * cloned without `npm install`), the app still boots — cloud features just
 * report themselves as unavailable, exactly like the native modules do.
 */

let createClient = null;
let loadError = null;
try {
  ({ createClient } = require('@supabase/supabase-js'));
} catch (err) {
  loadError = err;
}

const config = require('./config');

/** electron-store-backed storage adapter for the Supabase auth session. */
function makeStorage(backend) {
  const key = (k) => 'sbSession.' + String(k).replace(/[.]/g, '_');
  return {
    getItem: (k) => {
      if (!backend) return null; // no persistent store: behave as "no saved session"
      const v = backend.get(key(k), null);
      return v == null ? null : String(v);
    },
    setItem: (k, v) => { if (backend) backend.set(key(k), String(v)); },
    removeItem: (k) => { if (backend) backend.set(key(k), null); },
  };
}

let client = null;

/**
 * supabase-js eagerly constructs a Realtime client, which requires a global
 * WebSocket. Electron's MAIN process (Node 20) has no global WebSocket, so
 * createClient() would throw "native WebSocket not found" and take the whole
 * cloud service down. We never open realtime connections, but we must satisfy
 * the check — provide the pure-JS `ws` implementation as the global.
 */
function ensureWebSocket() {
  if (typeof globalThis.WebSocket !== 'undefined') return;
  try { globalThis.WebSocket = require('ws'); } catch (_) { /* surfaced via the createClient catch below */ }
}

/**
 * When the backend's monthly quota runs out, every request is answered with
 * HTTP 402 ("service restricted"). The auth library treats a 402 on a token
 * refresh as a rejected sign-in and deletes the saved session, so everyone was
 * signed out within the hour and expansion stopped, and stayed signed out after
 * the service came back. Report that answer as 503 (temporarily unavailable)
 * instead: the session is kept, and the app runs on its cached plan exactly as
 * it does when the computer is offline.
 */
async function quotaSafeFetch(input, init) {
  const res = await fetch(input, init);
  if (res.status !== 402) return res;
  const body = await res.text().catch(() => '');
  const headers = new Headers(res.headers);
  return new Response(body, { status: 503, statusText: 'Service Unavailable', headers });
}

/**
 * @param {object} backend  an electron-store (or get/set compatible) instance,
 *                          used to persist the auth session.
 * @returns {import('@supabase/supabase-js').SupabaseClient|null}
 */
function getClient(backend) {
  if (client) return client;
  if (!createClient || !config.isConfigured()) return null;
  ensureWebSocket();
  try {
    client = createClient(config.url, config.anonKey, {
      global: { fetch: quotaSafeFetch },
      auth: {
        storage: makeStorage(backend),
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
        // PKCE so the desktop OAuth flow can exchange a ?code= on a loopback
        // redirect for a session (see cloud/oauth.js). Password sign-in is
        // unaffected.
        flowType: 'pkce',
      },
    });
  } catch (err) {
    // Never let client construction crash the whole cloud service — record it
    // and degrade to a clear "unavailable" state instead of a broken IPC layer.
    loadError = err;
    client = null;
  }
  return client;
}

/**
 * A short-lived second client that never touches the saved session. Used to
 * check a password or an emailed code without signing the app out (change
 * password, delete account). Its session lives in memory only.
 */
function makeEphemeralClient() {
  if (!createClient || !config.isConfigured()) return null;
  ensureWebSocket();
  const mem = {};
  return createClient(config.url, config.anonKey, {
    auth: {
      storage: { getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => { mem[k] = v; }, removeItem: (k) => { delete mem[k]; } },
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storageKey: 'trexpanda-check',
    },
  });
}

function getLoadError() {
  if (loadError) return String(loadError.message || loadError);
  return null;
}

module.exports = {
  quotaSafeFetch, getClient, makeEphemeralClient, getLoadError, sdkAvailable: !!createClient };
