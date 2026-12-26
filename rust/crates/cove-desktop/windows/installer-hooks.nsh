; Restart Cove after a silent in-place update. The app passes `/S /UPDATE /R`
; and the stock Tauri installer starts it once for `/R`. Cove Rust Preview
; 1.0.33 and older passed only `/S`, so this hook starts the new build for
; those updates instead. A fresh silent install does not open the app.
Var CoveUpdateReplacedInstall

!macro NSIS_HOOK_PREINSTALL
  StrCpy $CoveUpdateReplacedInstall 0
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    StrCpy $CoveUpdateReplacedInstall 1
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $CoveUpdateReplacedInstall = 1
    ${If} $PassiveMode = 1
    ${OrIf} ${Silent}
      ${GetParameters} $R0
      ${GetOptions} $R0 "/R" $R1
      ${If} ${Errors}
        nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
