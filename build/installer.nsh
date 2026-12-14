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

!include nsDialogs.nsh

!macro customCheckAppRunning
  Var /GLOBAL trexUpdating
  StrCpy $trexUpdating 0
  ${if} ${isUpdated}
    ; an auto-update: the app is already quitting by itself
    StrCpy $trexUpdating 1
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
    ${andIf} $trexUpdating == 0
      ; second round: allow the one-time admin prompt if something survives
      ; (never during an automatic update: that must stay silent, no UAC prompt)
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
      ; Giving up. During an automatic update the app has already closed itself
      ; for the update, so start the current version again (hidden in the tray)
      ; instead of leaving the user with no Trexpanda until they notice.
      ${if} $trexUpdating == 1
      ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --hidden'
      ${endIf}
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

; Uninstall = complete uninstall (decided by the maintainer, Dec 2026): remove
; everything Trexpanda left on this PC for this Windows user, so a reinstall
; starts signed out with no snippets or settings:
;   - the app data folder (%APPDATA%\Trexpanda: sign-in session and tokens,
;     cached snippets, settings, logs), the update cache, temp files (snippet
;     attachments copied to %TEMP%\trexpanda) and the install log,
;   - the start-with-Windows entry, the right-click menu and trexpanda:// links.
; Data in the user's online account is not touched.
; Skipped for updates: every install over an existing version (auto-update or a
; manual reinstall) runs the old uninstaller with --updated, so updates keep
; everything.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; app data is always per user, also when Trexpanda was installed for all users
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endIf}
    DeleteRegKey HKCU "Software\Classes\*\shell\Trexpanda"
    DeleteRegKey HKCU "Software\Classes\trexpanda"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.${PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCT_NAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "electron.app.${PRODUCT_NAME}"
    RMDir /r "$APPDATA\${PRODUCT_NAME}"
    RMDir /r "$APPDATA\trexpanda"
    RMDir /r "$LOCALAPPDATA\${PRODUCT_NAME}"
    RMDir /r "$LOCALAPPDATA\trexpanda-updater"
    RMDir /r "$TEMP\trexpanda"
    Delete "$TEMP\trexpanda-install.log"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endIf}
  ${endIf}
!macroend

; Installer pages, like FilesBolt: Welcome, install location, Additional tasks
; (this page), installing, Finish with "Run Trexpanda" ticked. No Terms page:
; the Terms are accepted in the app at sign-up. Tasks are all ticked by default
; and skipped for auto-updates (the app keeps the choices already in Settings).
; The choices go to $INSTDIR\installer-choices.txt; the app applies them to its
; Settings the first time it starts and then deletes the file
; (src/installer-choices.js).
!macro customWelcomePage
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customPageAfterChangeDir
  Page custom trexOptionsShow trexOptionsLeave

  Function trexOptionsShow
    ${if} ${isUpdated}
      Abort
    ${endIf}
    Var /GLOBAL trexCbLogin
    Var /GLOBAL trexCbMenu
    Var /GLOBAL trexCbDesktop
    Var /GLOBAL trexCbUpdate
    !insertmacro MUI_HEADER_TEXT "Additional tasks" "Pick how Trexpanda works on this PC. You can change these later in Settings."
    nsDialogs::Create 1018
    Pop $0
    ${if} $0 == error
      Abort
    ${endIf}
    ${NSD_CreateCheckbox} 0 6u 100% 12u "Create a Desktop shortcut"
    Pop $trexCbDesktop
    ${NSD_Check} $trexCbDesktop
    ${NSD_CreateCheckbox} 0 26u 100% 12u "Add Trexpanda to the right-click menu (create a snippet from a file in File Explorer)"
    Pop $trexCbMenu
    ${NSD_Check} $trexCbMenu
    ${NSD_CreateCheckbox} 0 46u 100% 20u "Start Trexpanda in the background when Windows starts, so snippets work right away (no window opens)"
    Pop $trexCbLogin
    ${NSD_Check} $trexCbLogin
    ${NSD_CreateCheckbox} 0 72u 100% 20u "Keep Trexpanda up to date automatically (new versions install quietly when you're not using your PC)"
    Pop $trexCbUpdate
    ${NSD_Check} $trexCbUpdate
    ${NSD_CreateLabel} 0 102u 100% 24u "Trexpanda needs to see what you type so it can expand your snippets. What you type stays on this PC and is never sent anywhere."
    Pop $0
    nsDialogs::Show
  FunctionEnd

  Function trexOptionsLeave
    ${NSD_GetState} $trexCbLogin $1
    ${NSD_GetState} $trexCbMenu $2
    ${NSD_GetState} $trexCbDesktop $3
    ${NSD_GetState} $trexCbUpdate $4
    InitPluginsDir
    FileOpen $0 "$PLUGINSDIR\trex-choices.txt" w
    ${if} $1 == ${BST_CHECKED}
      FileWrite $0 "launchAtLogin=1$\r$\n"
    ${else}
      FileWrite $0 "launchAtLogin=0$\r$\n"
    ${endIf}
    ${if} $2 == ${BST_CHECKED}
      FileWrite $0 "explorerMenu=1$\r$\n"
    ${else}
      FileWrite $0 "explorerMenu=0$\r$\n"
    ${endIf}
    ${if} $4 == ${BST_CHECKED}
      FileWrite $0 "autoUpdate=1$\r$\n"
    ${else}
      FileWrite $0 "autoUpdate=0$\r$\n"
    ${endIf}
    FileClose $0
    Delete "$PLUGINSDIR\trex-no-desktop"
    ${if} $3 != ${BST_CHECKED}
      FileOpen $0 "$PLUGINSDIR\trex-no-desktop" w
      FileClose $0
    ${endIf}
  FunctionEnd
!macroend

; After the files are in place: hand the choices to the app and honour the
; desktop shortcut choice (electron-builder has just created the shortcut).
!macro customInstall
  ${ifNot} ${isUpdated}
    ${if} ${FileExists} "$PLUGINSDIR\trex-choices.txt"
      CopyFiles /SILENT "$PLUGINSDIR\trex-choices.txt" "$INSTDIR\installer-choices.txt"
    ${endIf}
    ${if} ${FileExists} "$PLUGINSDIR\trex-no-desktop"
      Delete "$newDesktopLink"
    ${endIf}
  ${endIf}
!macroend
