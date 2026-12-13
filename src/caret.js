'use strict';

/**
 * Where is the text cursor (caret) on screen?
 *
 * The suggestion popup should open right under the caret, not next to the
 * mouse pointer (which can be anywhere). Windows has no single API for this, so
 * a small long-lived PowerShell helper answers "caret?" with the caret's screen
 * rectangle, using:
 *   1. GetGUIThreadInfo: classic Win32 edit controls, Office, many apps;
 *   2. MSAA OBJID_CARET (IAccessible.accLocation): Windows 11 Notepad, Chrome,
 *      Edge, Electron apps and others that draw their own caret.
 * Nothing about what the user types is read: only the caret's position.
 *
 * No native module is needed (no extra build step on Mac/Windows). On other
 * platforms, or if the helper can't start (e.g. PowerShell is locked down),
 * query() resolves null and the popup falls back to the mouse position.
 */

const { spawn } = require('child_process');

const CSHARP = `
using System;
using System.Runtime.InteropServices;
public static class TrexCaret {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO {
    public int cbSize; public int flags;
    public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
    public RECT rcCaret;
  }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr pid);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO gui);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hWnd, ref POINT pt);
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid,
    [MarshalAs(UnmanagedType.IUnknown)] out object obj);

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  // Report PHYSICAL pixels: a DPI-unaware process gets scaled ("virtualized")
  // coordinates on 125%/150% displays, which would put the popup in the wrong place.
  public static void Init() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { } // PER_MONITOR_AWARE_V2
    try { SetProcessDPIAware(); } catch { }
  }

  public static string Get() {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return "";
    uint tid = GetWindowThreadProcessId(fg, IntPtr.Zero);
    GUITHREADINFO g = new GUITHREADINFO();
    g.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    IntPtr target = fg;
    if (GetGUIThreadInfo(tid, ref g)) {
      if (g.hwndFocus != IntPtr.Zero) target = g.hwndFocus;
      int gh = g.rcCaret.Bottom - g.rcCaret.Top;
      if (g.hwndCaret != IntPtr.Zero && gh > 0) {
        POINT p = new POINT(); p.X = g.rcCaret.Left; p.Y = g.rcCaret.Top;
        if (ClientToScreen(g.hwndCaret, ref p)) return p.X + " " + p.Y + " " + gh + " gui";
      }
    }
    try {
      Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); // IID_IAccessible
      object o;
      if (AccessibleObjectFromWindow(target, 0xFFFFFFF8 /* OBJID_CARET */, ref iid, out o) == 0 && o != null) {
        try {
          Accessibility.IAccessible acc = (Accessibility.IAccessible)o;
          int l, t, w, h;
          acc.accLocation(out l, out t, out w, out h, 0);
          if (h > 0 && (l != 0 || t != 0)) return l + " " + t + " " + h + " acc";
        } finally { Marshal.ReleaseComObject(o); }
      }
    } catch { }
    return "";
  }
}
`;

const PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -ReferencedAssemblies Accessibility -TypeDefinition @'",
  CSHARP,
  "'@",
  '[TrexCaret]::Init()',
  "[Console]::Out.WriteLine('ready')",
  'while ($null -ne ($line = [Console]::In.ReadLine())) {',
  '  try { [Console]::Out.WriteLine([TrexCaret]::Get()) } catch { [Console]::Out.WriteLine("") }',
  '}',
].join('\n');

/** Parse one helper reply ("x y height source") into { x, y, h, source } or null. */
function parseCaretLine(line) {
  const m = /^\s*(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\w+)\s*$/.exec(String(line || ''));
  if (!m) return null;
  const h = Number(m[3]);
  if (!(h > 0) || h > 400) return null; // a "caret" taller than 400px is not a caret
  return { x: Number(m[1]), y: Number(m[2]), h, source: m[4] };
}

/**
 * Pure placement: where the popup's top-left goes. Under the caret when known
 * (flipped above it near the bottom of the screen), otherwise beside the mouse
 * as before; always clamped to the display's work area. All values in DIPs.
 */
function placePopup({ anchor, mouse, width, height, area, gap = 6 }) {
  let x; let y;
  if (anchor) {
    x = anchor.x;
    y = anchor.y + anchor.h + gap;
    if (y + height > area.y + area.height) y = anchor.y - height - gap; // flip above the caret line
  } else {
    x = mouse.x + 14;
    y = mouse.y + 20;
    if (y + height > area.y + area.height) y = mouse.y - height - 8; // flip above the cursor
  }
  if (x + width > area.x + area.width) x = area.x + area.width - width - 8;
  if (x < area.x) x = area.x + 8;
  if (y < area.y) y = area.y + 8;
  return { x: Math.round(x), y: Math.round(y) };
}

class CaretLocator {
  constructor({ platform = process.platform, spawnFn = spawn } = {}) {
    this.platform = platform;
    this.spawnFn = spawnFn;
    this.proc = null;
    this.ready = false;
    this.failed = false;
    this.buf = '';
    this.waiting = []; // FIFO of { resolve, timer }
  }

  available() { return this.platform === 'win32' && !this.failed; }

  /** Start the helper in the background (call once at app start). */
  start() {
    if (!this.available() || this.proc) return;
    try {
      const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
      this.proc = this.spawnFn('powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        // cwd outside the install folder so the helper never holds it open
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: require('os').tmpdir() });
    } catch (_) { this.failed = true; this.proc = null; return; }
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this._onData(chunk));
    const dead = () => {
      this.proc = null; this.ready = false;
      this.failed = true; // don't respawn in a loop; the mouse fallback still works
      this._flush(null);
    };
    this.proc.on('error', dead);
    this.proc.on('exit', dead);
    if (this.proc.stdin) this.proc.stdin.on('error', () => {});
  }

  stop() {
    if (this.proc) { try { this.proc.kill(); } catch (_) {} }
    this.proc = null;
    this._flush(null);
  }

  _onData(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      if (!this.ready) { if (line.trim() === 'ready') this.ready = true; continue; }
      const w = this.waiting.shift();
      if (w) { clearTimeout(w.timer); w.resolve(parseCaretLine(line)); }
    }
  }

  _flush(value) {
    for (const w of this.waiting.splice(0)) { clearTimeout(w.timer); w.resolve(value); }
  }

  /**
   * Resolve the caret's screen rect in PHYSICAL pixels ({x, y, h}) or null if
   * unknown. Never rejects; gives up after timeoutMs so the popup is never held.
   */
  query(timeoutMs = 150) {
    if (!this.proc || !this.ready) return Promise.resolve(null);
    return new Promise((resolve) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        // Keep the FIFO aligned: the late reply is consumed and dropped.
        entry.resolve = () => {};
        resolve(null);
      }, timeoutMs);
      this.waiting.push(entry);
      try { this.proc.stdin.write('caret\n'); } catch (_) { clearTimeout(entry.timer); resolve(null); }
    });
  }
}

module.exports = { CaretLocator, parseCaretLine, placePopup, PS_SCRIPT };
