; FleetCam Companion — Windows installer (NSIS).
;
; Built by `npm run dist` on a Windows runner, which supplies these defines:
;   VERSION, STAGE_DIR (contains FleetCam.exe, public\, bin\), OUT_FILE, ICON_FILE
;
; Design goals, in the order they matter for a technician standing at a desk:
;   1. Double-click → install → app is running. No command prompt, ever.
;   2. One elevation prompt, then nothing else asks for a password. Elevation is
;      required for a reason: the firewall rules below are what make a camera
;      able to reach this PC at all, and a silent failure there is the single
;      most time-wasting outcome of an on-site install.
;   3. Programs and Features lists it with a working Uninstall.
;   4. Uninstalling removes the program but NEVER the data: a support call should
;      not be able to destroy a customer's recordings or pairing.
;   5. Program files go under %LOCALAPPDATA% (per user), data under %PROGRAMDATA%
;      (shared, survives upgrades and per-user reinstalls).

Unicode true
SetCompressor /SOLID lzma
ManifestDPIAware true
RequestExecutionLevel admin
ShowInstDetails show
ShowUnInstDetails show
BrandingText "FleetCam Studio"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

!ifndef VERSION
  !define VERSION "1.0.0"
!endif
!ifndef STAGE_DIR
  !define STAGE_DIR "release"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "FleetCam-Setup.exe"
!endif
!ifndef ICON_FILE
  !define ICON_FILE ""
!endif

!define APP_NAME "FleetCam Companion"
!define APP_SHORT "FleetCam"
!define APP_EXE "FleetCam.exe"
!define APP_PUBLISHER "FleetCam Studio"
!define APP_REGKEY "Software\FleetCam\Companion"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FleetCamCompanion"

Name "${APP_NAME}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\FleetCam"
InstallDirRegKey HKCU "${APP_REGKEY}" "InstallDir"

!define MUI_ABORTWARNING
!define MUI_ICON "${__FILEDIR__}\..\assets\fleetcam.ico"
!define MUI_UNICON "${__FILEDIR__}\..\assets\fleetcam.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Start FleetCam now"
!define MUI_FINISHPAGE_SHOWREADME ""
!define MUI_WELCOMEPAGE_TITLE "Install ${APP_NAME}"
; NSIS has no multi-line string literals: a !define must be one line, and
; newlines inside it are written as $\r$\n. Splitting these over several lines
; is a parse error ("unterminated string"), not a formatting issue.
!define MUI_WELCOMEPAGE_TEXT "This installs FleetCam Companion on this PC.$\r$\n$\r$\nIt runs the dashcam gateway and opens its own dashboard window — you will not need a browser or a command prompt.$\r$\n$\r$\nWindows will ask for permission once, to open the firewall ports the dashcam needs.$\r$\n$\r$\nClick Next to continue."
!define MUI_FINISHPAGE_TEXT "${APP_NAME} is installed.$\r$\n$\r$\nFleetCam is running now. Look for its icon at the right-hand end of the taskbar (you may need to click the ^ arrow); closing its window stops it.$\r$\n$\r$\nNext: pair a dashcam. The dashboard shows a checklist that tells you exactly what is still needed."

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; ---------------------------------------------------------------- helpers ----

; Windows Firewall: inbound JT/T 808 (7808) and 1078 (7107) must be reachable
; from the dashcam, and the dashboard port from the LAN. Without these rules the
; install "works" and then silently never sees a camera — the worst outcome for
; a technician on site. Added for Private/Domain only: these are LAN protocols
; and should not be exposed on public networks (cafe wifi).
Function AddFirewallRules
  DetailPrint "Opening firewall ports for dashcam traffic (private networks only)..."
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam JT/T 808"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="FleetCam JT/T 808" dir=in action=allow protocol=TCP localport=7808 profile=private,domain'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam JT/T 1078"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="FleetCam JT/T 1078" dir=in action=allow protocol=TCP localport=7107 profile=private,domain'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam Dashboard"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="FleetCam Dashboard" dir=in action=allow protocol=TCP localport=3000 profile=private,domain'
FunctionEnd

Function RemoveFirewallRules
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam JT/T 808"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam JT/T 1078"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam Dashboard"'
FunctionEnd

; Stop a running instance so files are not locked during upgrade/uninstall.
Function StopRunning
  nsExec::ExecToLog 'taskkill /IM ${APP_EXE} /F'
  Sleep 600
FunctionEnd

; ---------------------------------------------------------------- install ----

Section "!${APP_NAME} (required)" SEC_MAIN
  SectionIn RO
  SetShellVarContext current
  SetOutPath "$INSTDIR"

  Call StopRunning

  ; Remove previous program files but keep %PROGRAMDATA%\FleetCam (user data).
  RMDir /r "$INSTDIR\public"
  RMDir /r "$INSTDIR\bin"
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\*.md"
  Delete "$INSTDIR\build-info.json"

  File "${STAGE_DIR}\${APP_EXE}"
  File "${STAGE_DIR}\build-info.json"
  File "${STAGE_DIR}\README.md"
  File "${STAGE_DIR}\DEPLOY.md"
  File "${STAGE_DIR}\INSTALL.md"
  File "${STAGE_DIR}\provision-engine.ps1"
  RMDir /r "$INSTDIR\docs"
  SetOutPath "$INSTDIR\docs"
  File /r "${STAGE_DIR}\docs\*.*"
  SetOutPath "$INSTDIR"

  ; Native window runtime. Without these files the app cannot open a window and
  ; falls back to the browser -- which is why the first installer left the user
  ; typing localhost by hand. launcher.exe must be the entry point on Windows:
  ; it applies the WebView2 loopback exemption so the window can load
  ; http://localhost:3000. webview.exe, webview.dll and WebView2Loader.dll sit
  ; beside it because launcher.exe forwards its flags to webview.exe.
  RMDir /r "$INSTDIR\node_modules\webview"
  SetOutPath "$INSTDIR\node_modules\webview\bin\windows-amd64"
  File "${STAGE_DIR}\node_modules\webview\bin\windows-amd64\*.*"
  SetOutPath "$INSTDIR"

  SetOutPath "$INSTDIR\public"
  File /r "${STAGE_DIR}\public\*.*"

  ; Runtime assets the gateway and tray load by path.
  SetOutPath "$INSTDIR\assets"
  File "${STAGE_DIR}\assets\fleetcam.ico"
  ; tray.ps1 sits beside the exe: __dirname in the bundled app is the app folder.
  File "${STAGE_DIR}\tray.ps1"
  SetOutPath "$INSTDIR"

  ; Engine binaries: shipped by `npm run dist` when provisioning succeeded.
  !if /FILEEXISTS "${STAGE_DIR}\bin\mediamtx.exe"
    SetOutPath "$INSTDIR\bin"
    File "${STAGE_DIR}\bin\mediamtx.exe"
  !endif
  !if /FILEEXISTS "${STAGE_DIR}\bin\ffmpeg.exe"
    SetOutPath "$INSTDIR\bin"
    File "${STAGE_DIR}\bin\ffmpeg.exe"
  !endif

  SetOutPath "$INSTDIR"

  ; ---- Start menu + desktop shortcuts ----
  CreateDirectory "$SMPROGRAMS\FleetCam"
  CreateShortcut "$SMPROGRAMS\FleetCam\${APP_SHORT}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortcut "$SMPROGRAMS\FleetCam\FleetCam Server.lnk" "$INSTDIR\${APP_EXE}" "--server" "$INSTDIR\${APP_EXE}" 0
  CreateShortcut "$SMPROGRAMS\FleetCam\Open data folder.lnk" "$PROGRAMDATA\FleetCam" "" "" 0
  CreateShortcut "$SMPROGRAMS\FleetCam\Uninstall ${APP_SHORT}.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${APP_SHORT}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  ; ---- Uninstaller ----
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; ---- Registry: Programs and Features entry ----
  WriteRegStr HKCU "${APP_REGKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${APP_REGKEY}" "Version" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"

  ; ---- Data directory: created but never populated by us ----
  ; The gateway runs as the logged-in user and must be able to write here, but
  ; this installer ran elevated — so grant Users explicitly instead of relying on
  ; inherited ACLs, which would leave the app unable to write its own log.
  CreateDirectory "$PROGRAMDATA\FleetCam"
  CreateDirectory "$PROGRAMDATA\FleetCam\recordings"
  SetOutPath "$PROGRAMDATA\FleetCam"
  File /oname=gateway.env.example "${STAGE_DIR}\gateway.env.example"
  SetOutPath "$INSTDIR"
  nsExec::ExecToLog 'icacls "$PROGRAMDATA\FleetCam" /grant *S-1-5-32-545:(OI)(CI)M /T /C'
  Pop $0

  ; ---- Autostart: optional, off by default ----
  ; Deliberately not default. A gateway that starts with Windows before the
  ; technician has finished configuring it is confusing, and on a shared PC it
  ; is somebody else's surprise. Section 2 turns it on.
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "FleetCam"

  Call AddFirewallRules
SectionEnd

Section /o "Start headless gateway when I sign in" SEC_AUTOSTART
  ; Logon startup runs under the installing user so that its tunnel-agent
  ; credentials are available, and it does not open a browser/window.
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "FleetCam" '"$INSTDIR\${APP_EXE}" --server'
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_MAIN} "The FleetCam gateway, its dashboard and the media engine. Required."
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_AUTOSTART} "Launch FleetCam automatically after signing in to Windows. Useful on the PC that stays with the dashcam."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; -------------------------------------------------------------- uninstall ----

Section "Uninstall"
  SetShellVarContext current
  Call un.StopRunning

  Delete "$DESKTOP\${APP_SHORT}.lnk"
  RMDir /r "$SMPROGRAMS\FleetCam"

  RMDir /r "$INSTDIR\public"
  RMDir /r "$INSTDIR\bin"
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$INSTDIR\README.md"
  Delete "$INSTDIR\DEPLOY.md"
  Delete "$INSTDIR\INSTALL.md"
  Delete "$INSTDIR\provision-engine.ps1"
  RMDir /r "$INSTDIR\docs"
  Delete "$INSTDIR\build-info.json"
  Delete "$INSTDIR\tray.ps1"
  RMDir /r "$INSTDIR\assets"
  RMDir /r "$INSTDIR\node_modules"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINST_KEY}"
  DeleteRegKey HKCU "${APP_REGKEY}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "FleetCam"

  Call un.RemoveFirewallRules

  ; Data is intentionally preserved: recordings, pairing and logs stay so an
  ; uninstall/reinstall (or an upgrade) never loses a customer's setup.
  MessageBox MB_YESNO|MB_ICONQUESTION \
    "Keep FleetCam data (paired cameras, recordings, logs) in $\"$PROGRAMDATA\FleetCam$\"?$\n$\nChoose No to delete it permanently." \
    /SD IDYES IDYES keepData
    RMDir /r "$PROGRAMDATA\FleetCam"
  keepData:
SectionEnd

Function un.StopRunning
  nsExec::ExecToLog 'taskkill /IM ${APP_EXE} /F'
  Sleep 600
FunctionEnd

; Uninstall-side firewall cleanup. NSIS needs an explicit un.* counterpart for
; every helper called from the uninstall section: the installer aborts at
; compile time otherwise ("resolving uninstall function"), which is how this was
; caught.
Function un.RemoveFirewallRules
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam JT/T 808"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam JT/T 1078"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="FleetCam Dashboard"'
FunctionEnd
