<#
.SYNOPSIS
    Secret Keeper - Windows Local Heartbeat Installer
.DESCRIPTION
    Installs heartbeat.ps1 into %LOCALAPPDATA%\SecretKeeper\ and creates a Windows
    Scheduled Task (SecretKeeperHeartbeat) that runs every 15 minutes while logged in,
    and sends at most 1 heartbeat every 6 hours when real human activity is detected.
#>

$ErrorActionPreference = "Stop"

$ScriptDir       = Split-Path -Parent $MyInvocation.MyCommand.Path
$SourceScript    = Join-Path $ScriptDir "heartbeat.ps1"
$InstallDir      = Join-Path $env:LOCALAPPDATA "SecretKeeper"
$InstalledScript = Join-Path $InstallDir "heartbeat.ps1"
$ConfigPath      = Join-Path $InstallDir "config.json"
$TaskName        = "SecretKeeperHeartbeat"

if (-not (Test-Path $SourceScript)) {
    Write-Error "heartbeat.ps1 not found at $SourceScript"
    exit 1
}

Write-Host "=================================================="
Write-Host "  Secret Keeper - Windows Heartbeat Setup"
Write-Host "=================================================="
Write-Host ""

# 1. GAS Web App URL
$gasUrl = (Read-Host "1) GAS Web App URL (https://script.google.com/macros/s/.../exec)").Trim()
if ([string]::IsNullOrWhiteSpace($gasUrl)) {
    Write-Error "GAS Web App URL cannot be empty."
    exit 1
}
if ($gasUrl -notmatch '^https://script\.google\.com/macros/s/.+/exec$') {
    Write-Warning "URL does not match standard GAS Web App format (https://script.google.com/macros/s/.../exec)."
    $confirmUrl = Read-Host "Continue anyway? [y/N]"
    if ($confirmUrl -notmatch '^[Yy]$') { exit 1 }
}

# 2. Heartbeat Secret
Write-Host ""
Write-Host "2) HEARTBEAT_SECRET (ต้องตรงกับ Script Property 'HEARTBEAT_SECRET' บน GAS, อย่างน้อย 16 ตัวอักษร)"
$heartbeatSecret = (Read-Host "   กด Enter เพื่อสุ่มสร้างใหม่อัตโนมัติ หรือวางค่าที่ตั้งไว้แล้ว").Trim()
if ([string]::IsNullOrWhiteSpace($heartbeatSecret)) {
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $heartbeatSecret = ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
    Write-Host ""
    Write-Host "   >>> สุ่มสร้าง HEARTBEAT_SECRET ให้แล้ว:" -ForegroundColor Green
    Write-Host "   $heartbeatSecret" -ForegroundColor Yellow
    Write-Host "   >>> กรุณาคัดลอกค่านี้ไปใส่ใน GAS > Project Settings > Script Properties (Key: HEARTBEAT_SECRET)"
    Write-Host ""
}

if ($heartbeatSecret.Length -lt 16) {
    Write-Error "HEARTBEAT_SECRET must be at least 16 characters long."
    exit 1
}

# 3. Device Name
$defaultDevice = ($env:COMPUTERNAME -replace '[^\w.\- ]', '')
$deviceInput = (Read-Host "3) Device Name [$defaultDevice]").Trim()
$deviceName = if ([string]::IsNullOrWhiteSpace($deviceInput)) { $defaultDevice } else { $deviceInput }

# 4. Intervals
$hoursInput = (Read-Host "4) ส่ง Heartbeat ห่างกันอย่างน้อยกี่ชั่วโมง [6]").Trim()
$intervalHours = if ([string]::IsNullOrWhiteSpace($hoursInput)) { 6 } else { [int]$hoursInput }
if ($intervalHours -lt 1) {
    Write-Error "Interval hours must be >= 1"
    exit 1
}
$minIntervalSeconds = $intervalHours * 3600

$idleInput = (Read-Host "5) ถือว่ากำลังใช้งานอยู่ถ้า Idle ไม่เกินกี่นาที [10]").Trim()
$maxIdleMins = if ([string]::IsNullOrWhiteSpace($idleInput)) { 10 } else { [int]$idleInput }
if ($maxIdleMins -lt 1) {
    Write-Error "Max idle minutes must be >= 1"
    exit 1
}
$maxIdleSeconds = $maxIdleMins * 60

# Install script & config
if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}
Copy-Item -Path $SourceScript -Destination $InstalledScript -Force

$configObj = [ordered]@{
    gasWebAppUrl       = $gasUrl
    heartbeatSecret    = $heartbeatSecret
    deviceName         = $deviceName
    minIntervalSeconds = $minIntervalSeconds
    maxIdleSeconds     = $maxIdleSeconds
}
$configObj | ConvertTo-Json -Depth 2 | Set-Content -Path $ConfigPath -Encoding UTF8

# Lock down NTFS permissions on config.json to current user only (best effort)
try {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    icacls $ConfigPath /inheritance:r /grant:r "${currentUser}:(R,W)" | Out-Null
} catch {
    Write-Warning "Could not tighten NTFS ACL on $ConfigPath (non-fatal): $($_.Exception.Message)"
}

# Register Scheduled Task (runs every 15 minutes while user is logged in)
$action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$InstalledScript`""

$triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$triggerRepeat = New-ScheduledTaskTrigger `
    -Once `
    -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 15) `
    -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew

# IMPORTANT: Interactive logon type is required so GetLastInputInfo & OpenInputDesktop
# can observe the user's real desktop session (and it won't run when nobody is logged in).
$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger @($triggerLogon, $triggerRepeat) `
    -Settings $settings `
    -Principal $principal `
    -Description "Secret Keeper human-activity heartbeat agent" `
    -Force | Out-Null

Write-Host ""
Write-Host "ติดตั้งเรียบร้อยแล้ว!" -ForegroundColor Green
Write-Host "   Script : $InstalledScript"
Write-Host "   Config : $ConfigPath"
Write-Host "   Task   : $TaskName (เช็คทุก 15 นาที, ส่งเมื่อ active ทุก $intervalHours ชม.)"
Write-Host ""
Write-Host "คำสั่งที่มีประโยชน์:"
Write-Host "   ดูสถานะ       : powershell -ExecutionPolicy Bypass -File `"$InstalledScript`" -Status"
Write-Host "   ทดสอบไม่ยิงจริง : powershell -ExecutionPolicy Bypass -File `"$InstalledScript`" -DryRun"
Write-Host "   ทดสอบยิงทันที  : powershell -ExecutionPolicy Bypass -File `"$InstalledScript`" -Force"
Write-Host ""

$runTest = Read-Host "ต้องการทดสอบยิง Heartbeat ทันทีเลยไหม? (ต้องตั้ง HEARTBEAT_SECRET และ Deploy GAS แล้ว) [y/N]"
if ($runTest -match '^[Yy]$') {
    Write-Host ""
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $InstalledScript -Force
}
