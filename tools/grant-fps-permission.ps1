# 把当前 Windows 账号加进「Performance Log Users」组（SID S-1-5-32-559），让帧率监测（PresentMon）不用管理员也能读帧率。
# 需要管理员身份运行；用 SID 指定账号和组，微软账号和非中文系统也适用。
# 用法：powershell -ExecutionPolicy Bypass -File grant-fps-permission.ps1 -UserSid <账号 SID>
param([Parameter(Mandatory = $true)][string]$UserSid)

$log = Join-Path $PSScriptRoot '..\perm-result.txt'
try {
  $already = Get-LocalGroupMember -SID 'S-1-5-32-559' -ErrorAction Stop | Where-Object { $_.SID.Value -eq $UserSid }
  if ($already) {
    $msg = 'OK（已经在组里了）'
  } else {
    Add-LocalGroupMember -SID 'S-1-5-32-559' -Member $UserSid -ErrorAction Stop
    $msg = 'OK'
  }
} catch {
  $msg = "失败：$($_.Exception.Message)"
}
Set-Content -Path $log -Value $msg -Encoding UTF8
