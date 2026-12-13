; Trexpanda installer: close the running app reliably before files are replaced.
;
; electron-builder's default check closes "Trexpanda.exe" by image name for the
; current user and gives up with "Trexpanda cannot be closed", which people then
; had to fix in Task Manager. Seen on a real PC: the Trexpanda processes survive
; a normal force-close (they were running with admin rights). This replaces the
; check:
;   1. ask the app to close (whole process tree), then force-close it,
;   2. build/trex-close.ps1 closes every Trexpanda process and anything running
;      from the install folder; if one survives it asks Windows for permission
;      once (Yes/No prompt) and closes it with admin rights,
;   3. retry for ~10 seconds before asking the user.
; What happened is written to %TEMP%\trexpanda-install.log.
; Picked up automatically by electron-builder from build/installer.nsh.

!macro customCheckAppRunning
  ${if} ${isUpdated}
    ; an auto-update: the app is already quitting by itself
    Sleep 500
  ${endIf}

  InitPluginsDir
  File "/oname=$PLUGINSDIR\trex-close.ps1" "${BUILD_RESOURCES_DIR}\trex-close.ps1"

  DetailPrint `Closing "${PRODUCT_NAME}"...`
  nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /t /im "${APP_EXECUTABLE_FILENAME}"`
  Pop $0
  Sleep 800

  StrCpy $R1 0
  trexCloseLoop:
    IntOp $R1 $R1 + 1
    nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /f /t /im "${APP_EXECUTABLE_FILENAME}"`
    Pop $0
    ${if} $R1 == 2
      ; second round: allow the one-time admin prompt if something survives
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\trex-close.ps1" -InstDir "$INSTDIR" -Elevate`
    ${else}
      nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\trex-close.ps1" -InstDir "$INSTDIR"`
    ${endIf}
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

  ; Nothing is running now, but File Explorer keeps Trexpanda.exe open for the
  ; icon of its right-click menu, so the old version could not be removed and
  ; the new files could not be copied ("Trexpanda cannot be closed" with no
  ; Trexpanda process left). A file Windows keeps open can still be moved, so
  ; move the old Trexpanda.exe to %TEMP% before the old version is removed.
  ; If Explorer still holds it, it is left there and deleted by the next install.
  StrCpy $R3 1
  trexOldLoop:
    Delete "$TEMP\trexpanda-old-$R3.exe"
    ${if} ${FileExists} "$TEMP\trexpanda-old-$R3.exe"
    ${andIf} $R3 < 9
      IntOp $R3 $R3 + 1
      Goto trexOldLoop
    ${endIf}
  ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ClearErrors
    Rename "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$TEMP\trexpanda-old-$R3.exe"
    ${ifNot} ${Errors}
      Delete "$TEMP\trexpanda-old-$R3.exe"
      StrCpy $R4 "moved old ${APP_EXECUTABLE_FILENAME} aside (trexpanda-old-$R3.exe)"
    ${else}
      StrCpy $R4 "could not move old ${APP_EXECUTABLE_FILENAME} aside"
    ${endIf}
    ClearErrors
    FileOpen $R5 "$TEMP\trexpanda-install.log" a
    ${ifNot} ${Errors}
      FileSeek $R5 0 END
      FileWrite $R5 "installer: $R4$\r$\n"
      FileClose $R5
    ${endIf}
  ${endIf}
!macroend

; Remove Trexpanda's per-user right-click menu and trexpanda:// link handler when
; the app is uninstalled. Skipped during auto-updates (the old version is
; uninstalled then too); the new version re-adds both when it starts.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\*\shell\Trexpanda"
    DeleteRegKey HKCU "Software\Classes\trexpanda"
  ${endIf}
!macroend
