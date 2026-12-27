Unicode true
!include "MUI2.nsh"

!ifndef VERSION
  !define VERSION "2.5.1"
!endif
!ifndef SRC_EXE
  !define SRC_EXE "dist/smartrealm-agent-windows-amd64.exe"
!endif
!ifndef ICON_FILE
  !define ICON_FILE "icons/app_icon.ico"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "dist-apps/CloudRealm-Windows-x64-Setup.exe"
!endif

Name "灵域 CloudRealm ${VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\SmartRealm"
InstallDirRegKey HKCU "Software\SmartRealm" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_ABORTWARNING
!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择 灵域 · CloudRealm 的安装目录（支持自定义任意磁盘与文件夹，例如 D:\CloudRealm）："
!define MUI_FINISHPAGE_RUN "$INSTDIR\SmartRealm.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 灵域 · CloudRealm"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "灵域 · CloudRealm 主程序" SecMain
  SetOutPath "$INSTDIR"

  ; Stop any running older instances cleanly before replacing binary
  nsExec::ExecToLog 'taskkill /F /IM SmartRealm.exe'
  nsExec::ExecToLog 'taskkill /F /IM smartrealm-agent.exe'
  nsExec::ExecToLog 'taskkill /F /IM SmartRealm-Windows-x64.exe'
  nsExec::ExecToLog 'taskkill /F /IM CloudRealm-Windows-x64.exe'
  Sleep 400

  File "/oname=SmartRealm.exe" "${SRC_EXE}"
  File "/oname=SmartRealm.ico" "${ICON_FILE}"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Remember user's chosen custom install directory for future upgrades
  WriteRegStr HKCU "Software\SmartRealm" "InstallDir" "$INSTDIR"

  ; Register in Windows Settings -> Apps & Features
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "DisplayName" "灵域 · CloudRealm"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "Publisher" "灵域 · CloudRealm"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "DisplayIcon" "$INSTDIR\SmartRealm.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm" "NoRepair" 1

  ; Start Menu & Desktop shortcuts
  CreateDirectory "$SMPROGRAMS\灵域"
  CreateShortCut "$SMPROGRAMS\灵域\灵域.lnk" "$INSTDIR\SmartRealm.exe" "" "$INSTDIR\SmartRealm.ico" 0
  CreateShortCut "$SMPROGRAMS\灵域\卸载 灵域.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\SmartRealm.ico" 0
  CreateShortCut "$DESKTOP\灵域.lnk" "$INSTDIR\SmartRealm.exe" "" "$INSTDIR\SmartRealm.ico" 0
  ; Clean up older SmartRealm shortcuts if upgrading
  Delete "$DESKTOP\SmartRealm.lnk"
  Delete "$SMPROGRAMS\SmartRealm\SmartRealm.lnk"
  Delete "$SMPROGRAMS\SmartRealm\卸载 SmartRealm.lnk"
  RMDir "$SMPROGRAMS\SmartRealm"
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /F /IM SmartRealm.exe'
  Sleep 300
  Delete "$DESKTOP\灵域.lnk"
  Delete "$DESKTOP\SmartRealm.lnk"
  Delete "$SMPROGRAMS\灵域\灵域.lnk"
  Delete "$SMPROGRAMS\灵域\卸载 灵域.lnk"
  RMDir "$SMPROGRAMS\灵域"
  Delete "$SMPROGRAMS\SmartRealm\SmartRealm.lnk"
  Delete "$SMPROGRAMS\SmartRealm\卸载 SmartRealm.lnk"
  RMDir "$SMPROGRAMS\SmartRealm"
  Delete "$INSTDIR\SmartRealm.exe"
  Delete "$INSTDIR\SmartRealm.exe.old"
  Delete "$INSTDIR\SmartRealm.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SmartRealm"
  DeleteRegKey HKCU "Software\SmartRealm"
SectionEnd
