; Trexpanda installer: close the running app reliably before files are replaced.
;
; electron-builder's default check closes "Trexpanda.exe" by image name for the
; current user and gives up after two tries with "Trexpanda cannot be closed",
; which people then had to fix in Task Manager. This replaces that check:
;   1. ask the app to close (whole process tree), then
;   2. force-close the tree, plus anything still running from the install
;      folder, and wait until nothing is left, retrying for ~10 seconds,
;   3. only then (very rare: e.g. the app runs as administrator) ask the user.
; Picked up automatically by electron-builder from build/installer.nsh.

!macro customCheckAppRunning
  ${if} ${isUpdated}
    ; an auto-update: the app is already quitting by itself
    Sleep 500
  ${endIf}

  DetailPrint `Closing "${PRODUCT_NAME}"...`
  nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /t /im "${APP_EXECUTABLE_FILENAME}"`
  Pop $0
  Sleep 800

  StrCpy $R1 0
  trexCloseLoop:
    IntOp $R1 $R1 + 1
    nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /f /t /im "${APP_EXECUTABLE_FILENAME}"`
    Pop $0
    ; Anything else still running from the install folder (by path, any name).
    ; Exit code 1 = something is still running there, 0 = folder is free.
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = '$INSTDIR\'; function trexLeft { @(Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) }) }; trexLeft | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 700; if ((trexLeft).Count -gt 0) { exit 1 } else { exit 0 }"`
    Pop $R2
    nsExec::Exec `"$SYSDIR\cmd.exe" /c tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO csv | "$SYSDIR\find.exe" /I "${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    ${if} $R0 == 0
    ${orIf} $R2 == 1
      ${if} $R1 < 10
        DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
        Sleep 1000
        Goto trexCloseLoop
      ${endIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY trexCloseLoop
      Quit
    ${endIf}
!macroend
