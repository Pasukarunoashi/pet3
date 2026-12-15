; 卸载时清掉指向本安装目录的开机自启项（升级安装时保留；从源码运行时登记的那条不动）
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "pet3"
    StrCpy $1 '"$INSTDIR\'
    StrLen $2 $1
    StrCpy $3 $0 $2
    StrCpy $1 "$INSTDIR\"
    StrLen $2 $1
    StrCpy $4 $0 $2
    ${if} $3 == '"$INSTDIR\'
    ${orIf} $4 == "$INSTDIR\"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "pet3"
    ${endIf}
  ${endIf}
!macroend
