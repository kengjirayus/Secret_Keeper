<#
.SYNOPSIS
    Secret Keeper - Windows Local Heartbeat Uninstaller
#>

$ErrorActionPreference = "Stop"

$TaskName   = "SecretKeeperHeartbeat"
$InstallDir = Join-Path $env:LOCALAPPDATA "SecretKeeper"

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "ลบ Scheduled Task '$TaskName' เรียบร้อยแล้ว" -ForegroundColor Green
} else {
    Write-Host "ไม่พบ Scheduled Task '$TaskName'"
}

if (Test-Path $InstallDir) {
    $remove = Read-Host "ต้องการลบโฟลเดอร์ตั้งค่าและ Log ($InstallDir) ด้วยไหม? [y/N]"
    if ($remove -match '^[Yy]$') {
        Remove-Item -Path $InstallDir -Recurse -Force
        Write-Host "ลบ $InstallDir เรียบร้อยแล้ว" -ForegroundColor Green
    } else {
        Write-Host "เก็บ $InstallDir ไว้ตามเดิม"
    }
}
