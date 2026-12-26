; electron-builder custom NSIS hooks for one-click Windows updates.

; electron-updater launches an update with --updated. Older Cove versions do
; not pass /S, so switch to silent mode here to keep the setup wizard hidden.
; A fresh install or a manual run does not pass --updated and keeps its pages.
!macro preInit
  ${if} ${isUpdated}
    SetSilent silent
  ${endif}
!macroend

; Older updaters also omit --force-run. After a silent update, open the new app
; once. When --force-run is present the normal installer already starts it.
!macro customInstall
  ${if} ${isUpdated}
  ${andIf} ${Silent}
  ${andIfNot} ${isForceRun}
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
  ${endif}
!macroend
