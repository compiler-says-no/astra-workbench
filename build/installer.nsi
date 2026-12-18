; Astra 工作台 Windows 安装脚本（NSIS 3，可在 macOS / Windows / Linux 上编译）
Unicode true
!include "MUI2.nsh"

!define APP_NAME "Astra 工作台"
!ifndef APP_VERSION
  !define APP_VERSION "0.5.0"
!endif
!define APP_PUBLISHER "Astra Workbench"
!define APP_EXE "Astra 工作台.exe"
!ifndef APPDIR
  !define APPDIR "../dist/Astra 工作台-win32-x64/*.*"
!endif
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AstraWorkbench"

Name "${APP_NAME}"
!ifndef OUTFILE
  !define OUTFILE "../dist/Astra-Workbench-0.5.0-win-x64-setup.exe"
!endif
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Astra 工作台"
InstallDirRegKey HKCU "Software\AstraWorkbench" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即运行 ${APP_NAME}"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Section "安装 ${APP_NAME}"
  SetOutPath "$INSTDIR"
  File /r "${APPDIR}"

  WriteRegStr HKCU "Software\AstraWorkbench" "InstallDir" "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateShortcut "$DESKTOP\Astra 工作台.lnk" "$INSTDIR\${APP_EXE}"
  CreateDirectory "$SMPROGRAMS\Astra 工作台"
  CreateShortcut "$SMPROGRAMS\Astra 工作台\Astra 工作台.lnk" "$INSTDIR\${APP_EXE}"
  CreateShortcut "$SMPROGRAMS\Astra 工作台\卸载 Astra 工作台.lnk" "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  RMDir /r "$INSTDIR"
  Delete "$DESKTOP\Astra 工作台.lnk"
  RMDir /r "$SMPROGRAMS\Astra 工作台"
  DeleteRegKey HKCU "Software\AstraWorkbench"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd