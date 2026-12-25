<#
.SYNOPSIS
    Secret Keeper - Windows Local Human-Activity Heartbeat Agent
.DESCRIPTION
    Sends a check-in heartbeat to Google Apps Script ONLY when:
      1. Windows workstation is unlocked (no LogonUI lock screen & interactive desktop accessible)
      2. Real mouse/keyboard input occurred within maxIdleSeconds (default: 600s / 10 min)
      3. At least minIntervalSeconds (default: 21600s / 6 hours) passed since last successful send
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File heartbeat.ps1
    powershell -ExecutionPolicy Bypass -File heartbeat.ps1 -Status
    powershell -ExecutionPolicy Bypass -File heartbeat.ps1 -DryRun
    powershell -ExecutionPolicy Bypass -File heartbeat.ps1 -Force
#>

[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$DryRun,
    [switch]$Status,
    [string]$ConfigPath = (Join-Path $env:LOCALAPPDATA "SecretKeeper\config.json")
)

$ErrorActionPreference = "Stop"

# Ensure TLS 1.2+ on Windows PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    # Ignore on platforms where SecurityProtocol is managed automatically
}

$StateDir  = Split-Path -Parent $ConfigPath
$StateFile = Join-Path $StateDir "state.json"
$LogFile   = Join-Path $StateDir "heartbeat.log"

if (-not (Test-Path $StateDir)) {
    New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
}

function Write-Log {
    param(
        [string]$Level,
        [string]$Message
    )
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$ts] [$Level] $Message"
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    if ($Force -or $DryRun -or $Status) {
        Write-Host $line
    }
}

function Trim-Log {
    if (Test-Path $LogFile) {
        $lines = Get-Content -Path $LogFile -ErrorAction SilentlyContinue
        if ($lines -and $lines.Count -gt 500) {
            $lines | Select-Object -Last 300 | Set-Content -Path $LogFile -Encoding UTF8
        }
    }
}

# Win32 helper for real HID idle time + workstation lock detection
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class SecretKeeperWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO {
        public uint cbSize;
        public uint dwTime;
    }

    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    private const uint DESKTOP_SWITCHDESKTOP = 0x0100;

    public static int GetIdleSeconds() {
        LASTINPUTINFO lii = new LASTINPUTINFO();
        lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref lii)) {
            return -1;
        }
        uint tickCount = unchecked((uint)Environment.TickCount);
        uint idleMs = unchecked(tickCount - lii.dwTime);
        return (int)(idleMs / 1000);
    }

    public static bool IsInputDesktopAccessible() {
        IntPtr hDesktop = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
        if (hDesktop == IntPtr.Zero) {
            return false;
        }
        CloseDesktop(hDesktop);
        return true;
    }
}
"@ -ErrorAction SilentlyContinue

function Test-WorkstationUnlocked {
    # 1. Check if Windows Lock Screen process (LogonUI) is active
    $logonUi = Get-Process -Name "LogonUI" -ErrorAction SilentlyContinue
    if ($logonUi) {
        return $false
    }
    # 2. Check if interactive desktop is accessible (returns false when locked / secure desktop)
    try {
        return [SecretKeeperWin32]::IsInputDesktopAccessible()
    } catch {
        return $false
    }
}

function Get-HidIdleSeconds {
    try {
        return [SecretKeeperWin32]::GetIdleSeconds()
    } catch {
        return -1
    }
}

function Get-LastSentEpoch {
    if (Test-Path $StateFile) {
        try {
            $state = Get-Content -Path $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $state.lastSentEpoch) {
                return [long]$state.lastSentEpoch
            }
        } catch {
            return 0
        }
    }
    return 0
}

function Save-LastSentEpoch {
    param([long]$Epoch)
    $stateObj = @{
        lastSentEpoch = $Epoch
        lastSentISO   = (Get-Date).ToUniversalTime().ToString("o")
    }
    $stateObj | ConvertTo-Json | Set-Content -Path $StateFile -Encoding UTF8
}

function Show-FinalWarningAlert {
    param([int]$Count)
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        $balloon = New-Object System.Windows.Forms.NotifyIcon
        $balloon.Icon = [System.Drawing.SystemIcons]::Warning
        $balloon.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Warning
        $balloon.BalloonTipTitle = "Secret Keeper - FINAL WARNING"
        $balloon.BalloonTipText = "มี Vault $Count รายการอยู่ในสถานะ FINAL_WARNING ต้องกด Check-in เองผ่าน LINE หรือ Email ด่วน!"
        $balloon.Visible = $true
        $balloon.ShowBalloonTip(10000)
        Start-Sleep -Seconds 2
        $balloon.Dispose()
    } catch {
        # Best-effort UI alert only
    }
}

# Load config
if (-not (Test-Path $ConfigPath)) {
    Write-Log "ERROR" "Config file not found: $ConfigPath (run install.ps1 first)"
    exit 1
}

try {
    $config = Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    Write-Log "ERROR" "Failed to parse config JSON ($ConfigPath): $($_.Exception.Message)"
    exit 1
}

$gasUrl            = [string]$config.gasWebAppUrl
$heartbeatSecret   = [string]$config.heartbeatSecret
$deviceName        = if ($config.deviceName) { [string]$config.deviceName } else { $env:COMPUTERNAME }
$ownerLineId       = if ($config.ownerLineId) { [string]$config.ownerLineId } else { "" }
$minIntervalSec    = if ($config.minIntervalSeconds) { [int]$config.minIntervalSeconds } else { 21600 }
$maxIdleSec        = if ($config.maxIdleSeconds) { [int]$config.maxIdleSeconds } else { 600 }

if ([string]::IsNullOrWhiteSpace($gasUrl) -or [string]::IsNullOrWhiteSpace($heartbeatSecret)) {
    Write-Log "ERROR" "gasWebAppUrl or heartbeatSecret is empty in $ConfigPath"
    exit 1
}

$nowEpoch        = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$lastSentEpoch   = Get-LastSentEpoch
$elapsedSeconds  = $nowEpoch - $lastSentEpoch
$isUnlocked      = Test-WorkstationUnlocked
$idleSeconds     = Get-HidIdleSeconds

if ($Status) {
    $tail = if ($heartbeatSecret.Length -ge 4) { $heartbeatSecret.Substring($heartbeatSecret.Length - 4) } else { "****" }
    $lastSentHuman = if ($lastSentEpoch -gt 0) {
        [DateTimeOffset]::FromUnixTimeSeconds($lastSentEpoch).ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss zzz")
    } else { "Never" }
    $nextEpoch = $lastSentEpoch + $minIntervalSec
    $nextEligibleHuman = if ($lastSentEpoch -gt 0 -and $nextEpoch -gt $nowEpoch) {
        [DateTimeOffset]::FromUnixTimeSeconds($nextEpoch).ToLocalTime().ToString("yyyy-MM-dd HH:mm:ss zzz")
    } else { "Now" }

    Write-Host "Secret Keeper Windows Heartbeat Status"
    Write-Host "--------------------------------------"
    Write-Host "Config File    : $ConfigPath"
    Write-Host "GAS URL        : $gasUrl"
    Write-Host "Device Name    : $deviceName"
    Write-Host "Token          : ***$tail (len=$($heartbeatSecret.Length))"
    Write-Host "Interval       : ${minIntervalSec}s ($([math]::Round($minIntervalSec / 3600, 1))h)"
    Write-Host "Max Idle       : ${maxIdleSec}s"
    Write-Host "Screen Unlocked: $isUnlocked"
    Write-Host "HID Idle Time  : ${idleSeconds}s"
    Write-Host "Last Sent      : $lastSentHuman"
    Write-Host "Next Eligible  : $nextEligibleHuman"
    Write-Host "Log File       : $LogFile"
    exit 0
}

# Step 1: Client-side throttling
if (-not $Force -and $lastSentEpoch -gt 0 -and $elapsedSeconds -lt $minIntervalSec) {
    $remaining = $minIntervalSec - $elapsedSeconds
    if ($DryRun) {
        Write-Log "DRY-RUN" "Throttled: last heartbeat was ${elapsedSeconds}s ago (${remaining}s remaining before next send)."
    }
    exit 0
}

# Step 2: Human activity verification (unlocked + recent HID input)
if (-not $Force) {
    if (-not $isUnlocked) {
        if ($DryRun) {
            Write-Log "DRY-RUN" "Skipped: workstation is locked or desktop inaccessible."
        }
        exit 0
    }

    if ($idleSeconds -lt 0) {
        Write-Log "WARN" "Skipped: could not read GetLastInputInfo (fail-closed)."
        exit 0
    }

    if ($idleSeconds -gt $maxIdleSec) {
        if ($DryRun) {
            Write-Log "DRY-RUN" "Skipped: user idle for ${idleSeconds}s (threshold: ${maxIdleSec}s)."
        }
        exit 0
    }
}

if ($DryRun) {
    Write-Log "DRY-RUN" "Would send heartbeat NOW! (device=$deviceName, unlocked=$isUnlocked, idle=${idleSeconds}s)"
    exit 0
}

# Step 3: Send heartbeat POST to GAS Web App
$payloadObj = @{
    action = "heartbeat"
    token  = $heartbeatSecret
    device = $deviceName
}
if (-not [string]::IsNullOrWhiteSpace($ownerLineId)) {
    $payloadObj.ownerLineId = $ownerLineId
}
$payloadJson = $payloadObj | ConvertTo-Json -Compress

try {
    $response = Invoke-RestMethod `
        -Uri $gasUrl `
        -Method Post `
        -ContentType "application/json; charset=utf-8" `
        -Body $payloadJson `
        -TimeoutSec 30

    if ($response -is [string]) {
        $response = $response | ConvertFrom-Json
    }
} catch {
    Write-Log "ERROR" "HTTP/Network error sending heartbeat: $($_.Exception.Message)"
    Trim-Log
    exit 1
}

if ($response -and $response.ok -eq $true) {
    Save-LastSentEpoch -Epoch $nowEpoch
    $respCompact = $response | ConvertTo-Json -Compress
    Write-Log "OK" "Heartbeat succeeded (idle=${idleSeconds}s): $respCompact"

    if ($response.skippedFinalWarningCount -and [int]$response.skippedFinalWarningCount -gt 0) {
        $fwCount = [int]$response.skippedFinalWarningCount
        Write-Log "ALERT" "$fwCount vault(s) in FINAL_WARNING were NOT renewed by local heartbeat! Manual LINE/Email check-in required!"
        Show-FinalWarningAlert -Count $fwCount
    }
} else {
    $respText = if ($response) { ($response | ConvertTo-Json -Compress) } else { "<empty>" }
    Write-Log "ERROR" "Server rejected or returned unexpected response: $respText"
    Trim-Log
    exit 1
}

Trim-Log
exit 0
