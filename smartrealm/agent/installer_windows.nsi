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

; 用户可以自选安装目录，设置和日志也会放在那里（install_dir_windows.go）。
; 目录权限、更新任务、快捷方式和卸载项都由程序自己的 install-program 完成，与 install.ps1 是同一套。
Name "灵域 CloudRealm ${VERSION}"
OutFile "${OUT_FILE}"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
InstallDir "$PROGRAMFILES64\CloudRealm" ; 默认位置；点“浏览”选文件夹时会自动补上 \CloudRealm

Var Choice ; 用户选的目录
Var Setup  ; 安装时临时放程序的目录，只有管理员能写

!define MUI_ICON "${ICON_FILE}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION StartProgram
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 灵域 · CloudRealm"

!define MUI_DIRECTORYPAGE_TEXT_TOP "可以装到任意本地磁盘的文件夹，例如 D:\CloudRealm，设置和日志也会放在那里。$\r$\n如果选的文件夹里已经有别的文件，会在里面新建一个 CloudRealm 文件夹。"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

; 重装时默认选中上次的目录
Function .onInit
  SetRegView 64
  ReadRegStr $0 HKLM "Software\CloudRealm" "InstallDir"
  StrCmp $0 "" 0 found
  ReadRegStr $0 HKCU "Software\SmartRealm" "InstallDir" ; 旧版安装包记下的
  StrCmp $0 "" done
  StrCmp $0 "$LOCALAPPDATA\Programs\SmartRealm" done ; 旧版的默认位置，不是用户选的
  found:
    StrCpy $INSTDIR $0
  done:
FunctionEnd

Section "灵域 · CloudRealm 主程序" SecMain
  StrCpy $Choice $INSTDIR
  StrCpy $Setup "$PROGRAMFILES64\CloudRealm\setup"
  SetOutPath "$Setup"

  ; 完整路径：否则会先找安装包所在目录（下载目录）里的同名程序
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM SmartRealm.exe'
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM smartrealm-agent.exe'
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM SmartRealm-Windows-x64.exe'
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM CloudRealm-Windows-x64.exe'
  Sleep 400

  File "/oname=CloudRealm-Setup.exe" "${SRC_EXE}"
!ifdef CORE_BUNDLE
  ; 自带的内核和分流数据，install-program 会从程序旁边复制到安装目录，没有网络也能装好
  SetOutPath "$Setup\core-bundle"
  File "${CORE_BUNDLE}/*.*"
  SetOutPath "$Setup"
!endif
  ; 末尾加 \. ：目录以反斜杠结尾时，它不会和后面的引号连在一起
  nsExec::ExecToLog '"$Setup\CloudRealm-Setup.exe" install-program --desktop --error-file "$Setup\error.txt" --dir "$Choice\."'
  Pop $0
  StrCpy $1 "错误代码 $0"
  IfFileExists "$Setup\error.txt" 0 noReason
    FileOpen $2 "$Setup\error.txt" r
    FileReadUTF16LE $2 $1
    FileClose $2
    Delete "$Setup\error.txt"
  noReason:
  SetOutPath "$TEMP" ; 当前目录不能被删除
  Delete "$Setup\CloudRealm-Setup.exe"
  RMDir /r "$Setup\core-bundle"
  RMDir "$Setup"
  RMDir "$PROGRAMFILES64\CloudRealm" ; 只删得掉空目录
  StrCmp $0 "0" done
    MessageBox MB_ICONSTOP "安装失败：$\r$\n$1$\r$\n请按上面的提示处理后重试；如果灵域还在运行，请先退出。"
    SetErrorLevel 1
    Abort "安装失败"
  done:
SectionEnd

; 安装程序以管理员身份运行，经资源管理器启动，程序才会以普通用户身份运行
Function StartProgram
  ReadRegStr $0 HKLM "Software\CloudRealm" "InstallDir"
  StrCmp $0 "" 0 +2
    StrCpy $0 "$PROGRAMFILES64\CloudRealm\app"
  Exec '"$WINDIR\explorer.exe" "$0\SmartRealm.exe"'
FunctionEnd
