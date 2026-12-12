'use strict';

/**
 * Desktop OAuth via a loopback redirect (PKCE).
 *
 * Browsers/Supabase can't redirect straight back into an Electron app, so we:
 *   1. spin up a throwaway HTTP server on 127.0.0.1:<port>,
 *   2. ask Supabase for the provider's authorize URL with redirectTo pointing
 *      at that loopback address (skipBrowserRedirect so WE open it),
 *   3. open the URL in the user's real browser,
 *   4. catch the `?code=...` the provider sends back to the loopback server,
 *   5. exchange it for a session with exchangeCodeForSession().
 *
 * The fixed port keeps setup simple: you allowlist exactly one redirect URL
 * (http://localhost:8765/callback) in your Supabase project.
 *
 * CSRF: PKCE is what protects the handshake. The loopback server will exchange
 * any `?code=` it receives, but exchangeCodeForSession() only succeeds when
 * paired with the code_verifier that this client generated and holds locally,
 * so a code injected by another local process can't be turned into a session.
 * A separate `state` nonce would add belt-and-suspenders but isn't required for
 * safety here, and Supabase manages its own state internally.
 */

const http = require('http');

const DEFAULT_PORT = 8765;
const CALLBACK_PATH = '/callback';
const CANCEL_PATH = '/cancel';
// Only our own app sends this header. A web page can't add it without a CORS
// preflight, which this server never approves, so sites can't cancel sign-ins.
const CANCEL_HEADER = 'x-trexpanda-cancel';
const PORT_BUSY_MESSAGE = 'Google sign-in couldn\'t start because an earlier sign-in is still waiting. Wait a minute and try again.';

/** Ask an earlier Trexpanda sign-in that still holds the port to stop waiting. */
function askOldSignInToStop(port) {
  return new Promise((resolve) => {
    const req = http.request({ host: 'localhost', port, path: CANCEL_PATH, method: 'POST',
      headers: { [CANCEL_HEADER]: '1' }, timeout: 1500 }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', () => resolve());
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end();
  });
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let iconCache = null;
function iconDataUrl() {
  if (iconCache !== null) return iconCache;
  try {
    const file = require('path').join(__dirname, '..', '..', 'assets', 'icon.png');
    iconCache = 'data:image/png;base64,' + require('fs').readFileSync(file).toString('base64');
  } catch (_) { iconCache = ''; }
  return iconCache;
}

/**
 * The page the browser shows after sign-in. Light, branded, and it replaces
 * the address (which holds the one-time code) with a clean one at once.
 */
function page(title, message, ok = true) {
  title = escapeHtml(title);
  message = escapeHtml(message);
  const icon = iconDataUrl();
  const clean = ok ? '/signed-in' : '/sign-in-failed';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Trexpanda</title>
<script>try{history.replaceState(null,'','${clean}')}catch(e){}</script>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
font-family:-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#f5f6f8;color:#1d1d1f}
.card{width:min(440px,calc(100vw - 32px));background:#fff;border:1px solid #e5e7eb;border-radius:16px;
padding:36px 32px 30px;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.06)}
.logo{width:64px;height:64px;border-radius:14px;display:block;margin:0 auto 14px}
.brand{font-weight:700;font-size:15px;letter-spacing:.2px;color:#6b7280;margin:0 0 18px}
.badge{width:44px;height:44px;border-radius:50%;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;
background:${ok ? '#e8f8ee' : '#fdecec'};color:${ok ? '#1f9d55' : '#d93025'};font-size:24px;font-weight:700}
h1{font-size:22px;margin:0 0 8px}
p{margin:0;color:#6b7280;font-size:14.5px;line-height:1.5}
.hint{margin-top:22px;font-size:12.5px;color:#9ca3af}
@media (prefers-color-scheme:dark){body{background:#111318;color:#f2f2f7}.card{background:#1c1f26;border-color:#2c313c;box-shadow:none}
.brand,p{color:#a1a7b3}.hint{color:#7b8190}.badge{background:${ok ? '#173a26' : '#3d1d1d'}}}
</style></head>
<body><main class="card">
${icon ? `<img class="logo" src="${icon}" alt="">` : ''}
<div class="brand">Trexpanda</div>
<div class="badge" aria-hidden="true">${ok ? '&#10003;' : '!'}</div>
<h1>${title}</h1><p>${message}</p>
<p class="hint">You can close this tab.</p>
</main></body></html>`;
}

/**
 * Run the loopback OAuth handshake for a given provider.
 * @returns {Promise<object>} the exchanged session data
 */
function loopbackOAuth({ client, provider, openExternal, port = DEFAULT_PORT, timeoutMs = 180000, cancelRef = null }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { server.close(); } catch (_) {}
      fn(arg);
    };

    const server = http.createServer(async (req, res) => {
      let url;
      try { url = new URL(req.url, `http://localhost:${port}`); } catch (_) { res.writeHead(400); res.end(); return; }
      if (url.pathname === CANCEL_PATH && req.method === 'POST' && req.headers[CANCEL_HEADER] === '1') {
        res.writeHead(204); res.end();
        const e = new Error('Sign-in cancelled.');
        e.cancelled = true;
        finish(reject, e);
        return;
      }
      if (url.pathname !== CALLBACK_PATH) { res.writeHead(404); res.end('Not found'); return; }

      const err = url.searchParams.get('error_description') || url.searchParams.get('error');
      const code = url.searchParams.get('code');
      if (err) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(page('Sign-in didn\'t finish', 'Go back to Trexpanda and try again.', false));
        finish(reject, new Error(err));
        return;
      }
      if (!code) { res.writeHead(400); res.end('Missing authorization code'); return; }

      try {
        const { data, error } = await client.auth.exchangeCodeForSession(code);
        if (error) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(page('Sign-in didn\'t finish', 'Go back to Trexpanda and try again.', false));
          finish(reject, error);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(page('You\'re signed in', 'Go back to Trexpanda to start using your account.'));
        finish(resolve, data);
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(page('Sign-in didn\'t finish', 'Go back to Trexpanda and try again.', false));
        finish(reject, e);
      }
    });

    // Lets the caller stop waiting (e.g. the person closed the browser tab).
    if (cancelRef) {
      cancelRef.cancel = () => {
        const e = new Error('Sign-in cancelled.');
        e.cancelled = true;
        finish(reject, e);
      };
    }

    const timer = setTimeout(
      () => finish(reject, Object.assign(new Error('Sign-in timed out. If you closed the browser, just try again.'), { timedOut: true })),
      timeoutMs
    );

    // If an earlier sign-in (in this or an older app window) still holds the
    // port, ask it to stop and try once more before giving up.
    let retried = false;
    server.on('error', (e) => {
      if (e && e.code === 'EADDRINUSE' && !retried && !settled) {
        retried = true;
        askOldSignInToStop(port)
          .then(() => new Promise((r) => setTimeout(r, 300)))
          .then(() => { if (!settled) server.listen(port, 'localhost', onListening); });
        return;
      }
      if (e && e.code === 'EADDRINUSE') {
        finish(reject, Object.assign(new Error(PORT_BUSY_MESSAGE), { portBusy: true }));
      } else {
        finish(reject, e);
      }
    });

    // Bind to the SAME hostname the redirect uses ("localhost"), not the literal
    // 127.0.0.1. If Node listens on 127.0.0.1 while the browser is redirected to
    // "localhost" and the OS resolves localhost to IPv6 ::1 first, the callback
    // hits ::1 where nothing is listening and the sign-in hangs until timeout.
    // Using the same name on both sides makes them resolve to the same address.
    async function onListening() {
      try {
        const redirectTo = `http://localhost:${port}${CALLBACK_PATH}`;
        const { data, error } = await client.auth.signInWithOAuth({
          provider,
          options: {
            redirectTo,
            skipBrowserRedirect: true,
            queryParams: { access_type: 'offline', prompt: 'consent' },
          },
        });
        if (error) return finish(reject, error);
        if (!data || !data.url) return finish(reject, new Error('Could not start the sign-in flow.'));
        await openExternal(data.url);
      } catch (e) {
        finish(reject, e);
      }
    }
    server.listen(port, 'localhost', onListening);
  });
}

module.exports = { loopbackOAuth, DEFAULT_PORT, CALLBACK_PATH, PORT_BUSY_MESSAGE };
