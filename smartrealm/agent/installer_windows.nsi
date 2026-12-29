Unicode true
!include "MUI2.nsh"

!ifndef VERSION
  !define VERSION "2.5.6"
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

; 程序固定装在 Program Files\CloudRealm\app：装在别处时，用户的其他程序都能替换它，而它开 TUN 时以管理员身份运行。
; 目录权限、更新任务、快捷方式和卸载项都由程序自己的 install-program 完成，与 install.ps1 是同一套。
Name "灵域 CloudRealm ${VERSION}"
OutFile "${OUT_FILE}"
RequestExecutionLevel admin
SetCompressor /SOLID lzma

!define MUI_ICON "${ICON_FILE}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION StartProgram
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 灵域 · CloudRealm"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "灵域 · CloudRealm 主程序" SecMain
  StrCpy $INSTDIR "$PROGRAMFILES64\CloudRealm\setup"
  SetOutPath "$INSTDIR"

  ; 完整路径：否则会先找安装包所在目录（下载目录）里的同名程序
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM SmartRealm.exe'
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM smartrealm-agent.exe'
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM SmartRealm-Windows-x64.exe'
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM CloudRealm-Windows-x64.exe'
  Sleep 400

  File "/oname=CloudRealm-Setup.exe" "${SRC_EXE}"
  nsExec::ExecToLog '"$INSTDIR\CloudRealm-Setup.exe" install-program --desktop'
  Pop $0
  SetOutPath "$TEMP" ; 当前目录不能被删除
  Delete "$INSTDIR\CloudRealm-Setup.exe"
  RMDir "$INSTDIR"
  StrCmp $0 "0" done
    MessageBox MB_ICONSTOP "安装失败（$0）。请关闭正在运行的 灵域 后重试。"
    SetErrorLevel 1
    Abort "安装失败"
  done:
SectionEnd

; 安装程序以管理员身份运行，经资源管理器启动，程序才会以普通用户身份运行
Function StartProgram
  Exec '"$WINDIR\explorer.exe" "$PROGRAMFILES64\CloudRealm\app\SmartRealm.exe"'
FunctionEnd
