; Versionstead's electron-builder NSIS hooks (checked against app-builder-lib 26.18.0's templates).
; Each hook runs the installed copy's hidden `versionstead __installer` step with the installed exe as
; Node. nsExec starts it as this installer's direct child: the step spares its parent process (an
; upgrade's old uninstaller runs in place from the install folder), so never go through cmd.exe.
; Every exit code is ignored: a failed step must not stop an install, upgrade or uninstall.

; Does nothing when the install folder holds no hook script (a fresh install, or a damaged one).
!macro versionsteadInstallerStep ARGS
  InitPluginsDir
  ${If} ${FileExists} "$INSTDIR\resources\app\scripts\versionstead.mjs"
    ; Only this process's environment, inherited by the step; cleared again right after.
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
    Push $0
    nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "$INSTDIR\resources\app\scripts\versionstead.mjs" __installer ${ARGS}'
    Pop $0
    Pop $0
    System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)'
  ${EndIf}
!macroend

; Replaces electron-builder's own running-app check in both the installer and the uninstaller.
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    ; The uninstaller's state is not used; `before` still stops what runs from this install.
    !insertmacro versionsteadInstallerStep 'before "$PLUGINSDIR\versionstead-uninstall.json"'
  !else
    !insertmacro versionsteadInstallerStep 'before "$PLUGINSDIR\versionstead-upgrade.json"'
  !endif
!macroend

; Runs after the new files are in place; the state exists only when `before` ran on an earlier install.
!macro customInstall
  ${If} ${FileExists} "$PLUGINSDIR\versionstead-upgrade.json"
    !insertmacro versionsteadInstallerStep 'after "$PLUGINSDIR\versionstead-upgrade.json"'
  ${EndIf}
!macroend

; Runs before the files are removed. An upgrade's old uninstaller must leave the service and command.
!macro customUnInstall
  ${IfNot} ${isUpdated}
    !insertmacro versionsteadInstallerStep uninstall
  ${EndIf}
!macroend
