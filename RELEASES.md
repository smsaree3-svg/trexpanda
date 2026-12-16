# Trexpanda release log

One line per desktop release: version, date, what changed. Newest first.
The version lives only in `package.json`; the release tag is `v<version>` (see "Versions" in CLAUDE.md).
Test builds (`<version>-test.<run>`) are not listed here; they are draft releases on GitHub.

| Version | Date | What changed |
|---|---|---|
| 0.3.30 | (not released yet) | Mac: Cmd+Shift+Y with text selected opens a new snippet filled with that text, like Ctrl+Shift+Y on Windows. Asks for the Accessibility permission when it is missing, with a clear message, and falls back to copying through System Events. The shortcut also closes Settings first, so the new snippet is never hidden behind it. Mac: no more "Trexpanda — Type Less. Do More." label stuck in the middle of the screen (the menu bar icon has no hover label on the Mac now). |
| 0.3.29 | 2026-12-15 | Mac menu bar icon is a clean one-colour icon like the system icons (black on a light menu bar, white on a dark one); Windows keeps the colour panda (PR 47). "Check for updates" no longer stays on "Checking…": it gives up after 30 seconds with a clear message. |
| 0.3.28 | 2026-12-14 | Popup arrow keys still work when another program holds Escape; Check for updates works in test builds. Uninstalling now removes everything from the PC (sign-in, cached snippets, settings, logs, start-with-Windows entry, right-click menu); updates keep everything (PR 46). A comma, full stop, ! or ? no longer opens the snippet popup on its own ("Dear Joey," + Enter inserted a ",,," snippet); Enter inserts only after 2+ trigger characters or an arrow press (Tab always does); new triggers can't start with that punctuation, existing ones keep working. |
| 0.3.27 | 2026-12-13 | New sidebar design, Help & support and Support desk, Settings fix; FilesBolt-style redesign, keyboard picking in the snippet popup, two-step sign-in (PR 26); Settings window, 6-digit email codes, refer a friend (PR 30); create a snippet from selected text: shortcut, Explorer right-click, browser extension (PR 32). Version numbers in installer names; tag must match `package.json`. Windows install prompt shows just "Trexpanda"; installer moves the old Trexpanda.exe aside so File Explorer's right-click menu can't block an update ("cannot be closed"). Installer pages like FilesBolt: Welcome, folder, Additional tasks (Desktop shortcut, right-click menu, start with Windows), Finish. Simpler sign-up, plain payment errors, read-only email, friend request alerts (PR 37); no blank gap above text copied from Teams (PR 38); on/off switch moved to Settings (PR 39); Mac starts hidden at login (PR 40); sign-up asks to confirm 13 or older and accept the Terms (PR 41); silent background updates: "Keep Trexpanda up to date automatically" (installer box and Settings toggle, on by default), installs only when the whole PC is idle, comes back hidden in the tray, never a UAC prompt. |
| 0.3.26 | 2026-10-31 | Desktop: start with Windows/macOS sign-in (hidden in tray), tell users the app keeps running after closing the window (0.3.26). iPhone: version 0.3.25, App Store update flow (new version + What's New, withdraw before editing) |
| 0.3.25 | 2026-10-31 | 0.3.25 |
| 0.3.24 | 2026-10-30 | 0.3.24 |
| 0.3.23 | 2026-10-30 | 0.3.23 |
| 0.3.22 | 2026-10-29 | 0.3.22 |
| 0.3.21 | 2026-10-28 | Image/file snippets: paste the attachment first, then the text once the app has read the clipboard (fixes missing text on Mac) (0.3.21) |
| 0.3.20 | 2026-10-28 | Sync: never drop snippet images/files (same id or same trigger), push attachments in size-limited batches (0.3.20) |
| 0.3.19 | 2026-10-28 | Desktop updates install by themselves when idle, hourly checks, restart-to-update menu item (0.3.19) |
| 0.3.18 | 2026-10-28 | Usage combined across devices: per-device usage_stats rows (desktop, Android, iPhone), default 35 WPM (0.3.18) |
| 0.3.17 | 2026-10-28 | Snippets: time saved (WPM-based), per-snippet use counts, created dates, sort, bulk delete (0.3.17) |
| 0.3.16 | 2026-10-28 | macOS: ask for Accessibility, open its settings, start expansion once allowed; enable Mac auto-update (0.3.16) |
| 0.3.15 | 2026-10-28 | Version 0.3.15: universal macOS build (Apple silicon + Intel) |
| 0.3.14 | 2026-10-27 | Version 0.3.14: signed and notarized macOS app |
| 0.3.13 | 2026-10-27 | Version 0.3.13: signed and notarized macOS build |
| 0.3.12 | 2026-10-26 | Android any-keyboard mode: keep the suggestion strip off the keyboard's letters |
| 0.3.11 | 2026-10-26 | Attachments on Android and iPhone: deliver a snippet's image/file when it expands, add/remove them in the phone editors, sync them |
| 0.3.10 | 2026-10-26 | Android any-keyboard mode: suggestion strip above Gboard/any keyboard |
| 0.3.9 | 2026-10-26 | Android: any-keyboard mode in its own process; show when the phone stopped it. Desktop: show version |
| 0.3.8 | 2026-10-26 | Android: merge duplicate companion object (compile fix) |
| 0.3.7 | 2026-10-26 | Website: make the Windows and macOS download buttons work |
| 0.3.5 | 2026-10-17 | Bump version from 0.3.4 to 0.3.5 |
| 0.3.4 | 2026-09-25 | Bump version from 0.2.1 to 0.3.4 |
| 0.3.3 | 2026-08-06 | Add ws dependency to package.json |
| 0.3.2 | 2026-08-06 | Merge pull request #3 from smsaree3-svg/feature/inline-suggestions |
| 0.3.1 | 2026-08-06 | Configure code signing in build workflow |
| 0.3.0 | 2026-08-06 | Merge pull request #1 from smsaree3-svg/feature/accounts-friends-sharing |
| 0.2.0 | 2026-08-05 | Enhance snippet editor with rich-text support |
| 0.1.5 | 2026-08-05 | Correct display property and implement CSV functions |
| 0.1.4 | 2026-08-05 | Update build.yml to set version from tag |
| 0.1.3 | 2026-08-05 | Update renderer.js |
| 0.1.2 | 2026-08-05 | Update package.json |
| 0.1.1 | 2026-08-05 | Update build workflow by removing npm cache |
| 0.1.0 | 2026-08-05 | Add GitHub Actions workflow for building installers |
