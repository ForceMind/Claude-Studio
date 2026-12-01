Unicode true
!include "LogicLib.nsh"
!include "x64.nsh"
!include "WinVer.nsh"

!define APP_NAME "Claude Studio Sandbox"
!define APP_EXE "ClaudeStudioControlPlane.exe"
!define APP_DIR "$PROGRAMFILES64\ForceMind Claude Studio Sandbox"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\ForceMind.ClaudeStudioSandbox"
!define APP_SHORTCUT "$SMPROGRAMS\Claude Studio Sandbox.lnk"

Name "${APP_NAME} ${RELEASE_VERSION}"
OutFile "${SETUP_PATH}"
InstallDir "${APP_DIR}"
RequestExecutionLevel admin
CRCCheck force
SetCompressor /SOLID lzma
SetOverwrite on

VIProductVersion "${PE_VERSION}"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "FileDescription" "Claude Studio Sandbox Windows Installer"
VIAddVersionKey "ProductVersion" "${RELEASE_VERSION}"
VIAddVersionKey "FileVersion" "${PE_VERSION}"
VIAddVersionKey "CompanyName" "ForceMind"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 ForceMind"

Page license
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
LicenseText "Review the license before installing the sandbox console."
LicenseData "${PAYLOAD_DIR}\LICENSE.txt"

Function .onInit
  ${IfNot} ${IsNativeAMD64}
  ${OrIfNot} ${AtLeastWin11}
    MessageBox MB_OK|MB_ICONSTOP "This candidate requires native x64 Windows 11." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  SetRegView 64
  SetShellVarContext all
  ; Ignore command-line path overrides for binaries that can request UAC later.
  StrCpy $INSTDIR "${APP_DIR}"
  ClearErrors
  ReadRegStr $0 HKLM "${UNINSTALL_KEY}" "DisplayVersion"
  ${IfNot} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "Claude Studio Sandbox is already registered. Close it and uninstall the previous program first." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 == 2
    ${OrIf} $1 == 3
      Return
    ${EndIf}
  ${EndIf}
  MessageBox MB_OK|MB_ICONSTOP "The program folder exists or could not be verified. Setup did not overwrite it." /SD IDOK
  SetErrorLevel 2
  Abort
FunctionEnd

!macro Payload Action Filename
  !if "${Action}" == "copy"
    File "${PAYLOAD_DIR}\${Filename}"
  !else
    Delete "$INSTDIR\${Filename}"
  !endif
!macroend

!macro PayloadFiles Action
  !insertmacro Payload ${Action} "ClaudeStudioControlPlane.exe"
  !insertmacro Payload ${Action} "StudioProxyOwner.exe"
  !insertmacro Payload ${Action} "StudioLayer1Psec.exe"
  !insertmacro Payload ${Action} "StudioLayer2DesktopHost.exe"
  !insertmacro Payload ${Action} "ClaudeDesktopTwin.exe"
  !insertmacro Payload ${Action} "ClaudeCliTwin.exe"
  !insertmacro Payload ${Action} "LICENSE.txt"
!macroend

Section "${APP_NAME}"
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors install_failed
  !insertmacro PayloadFiles copy
  IfErrors install_failed
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  IfErrors install_failed
  CreateShortCut "${APP_SHORTCUT}" "$INSTDIR\${APP_EXE}"
  IfErrors install_failed
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${RELEASE_VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "Publisher" "ForceMind"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoRepair" 1
  IfErrors install_failed
  Goto done
install_failed:
  Delete "${APP_SHORTCUT}"
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
  !insertmacro PayloadFiles remove
  Delete "$INSTDIR\Uninstall.exe"
  SetOutPath "$TEMP"
  RMDir "$INSTDIR"
  MessageBox MB_OK|MB_ICONSTOP "Setup could not complete." /SD IDOK
  SetErrorLevel 2
  Abort
done:
SectionEnd

Function un.onInit
  SetRegView 64
  SetShellVarContext all
  ClearErrors
  ReadRegStr $0 HKLM "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 != "${APP_DIR}"
    MessageBox MB_OK|MB_ICONSTOP "Could not verify the registered program folder." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  StrCpy $INSTDIR "${APP_DIR}"
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  IntOp $1 $0 & 0x400
  ${If} $0 == -1
  ${OrIf} $1 != 0
    MessageBox MB_OK|MB_ICONSTOP "Could not verify the program folder." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
FunctionEnd

Section "Uninstall"
  ClearErrors
  ; A locked launcher leaves all installed files and registration for a retry.
  Delete "$INSTDIR\${APP_EXE}"
  IfErrors uninstall_failed
  !insertmacro PayloadFiles remove
  IfErrors uninstall_failed
  Delete "${APP_SHORTCUT}"
  IfErrors uninstall_failed
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
  IfErrors uninstall_failed
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Goto done
uninstall_failed:
  MessageBox MB_OK|MB_ICONSTOP "Close the console and its preview windows, then retry uninstall." /SD IDOK
  SetErrorLevel 2
  Abort
done:
SectionEnd
