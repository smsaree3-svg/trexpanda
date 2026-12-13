; Remove Trexpanda's per-user right-click menu and trexpanda:// link handler when
; the app is uninstalled. Skipped during auto-updates (the old version is
; uninstalled then too); the new version re-adds both when it starts.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\*\shell\Trexpanda"
    DeleteRegKey HKCU "Software\Classes\trexpanda"
  ${endIf}
!macroend
