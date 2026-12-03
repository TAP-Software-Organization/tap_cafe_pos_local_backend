# One-time setup of a Zakazet box on Windows. Run as Administrator:
#   powershell -ExecutionPolicy Bypass -File <folder>\install.ps1 [-CopyTo D:\ZakazetBackup]
# Safe to run again: it replaces its own tasks and rules, nothing else.
#
# Works for both kinds of box:
#   - an old box running from a git checkout in C:\tap\tap_cafe_pos_local_backend;
#   - a new box: put its .env into C:\tap\box\data\ and run update-box.ps1 after this.
param(
  [string]$SetupDir  = 'C:\tap\box-setup',
  [string]$BackupDir = 'C:\tap\backups',
  [string]$CopyTo    = ''      # second disk / USB for backups, e.g. 'D:\ZakazetBackup'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'box-paths.ps1')
function Ok($m)   { Write-Host "  OK    $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  WARN  $m" -ForegroundColor Yellow }

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this as Administrator'
}
$app = Get-BoxAppDir
if (-not $app -and -not (Test-Path (Join-Path $DataDir '.env'))) {
  throw "No box found: neither $LegacyDir\dist\main.js nor $DataDir\.env"
}

# 1. Scripts in place
New-Item -ItemType Directory -Force -Path $SetupDir, $BackupDir, 'C:\tap\logs' | Out-Null
if ((Resolve-Path $PSScriptRoot).Path -ne (Resolve-Path $SetupDir).Path) {
  Copy-Item (Join-Path $PSScriptRoot '*.ps1') $SetupDir -Force
}
Ok "scripts in $SetupDir"

# 2. Postgres starts by itself and restarts when it crashes
$pg = Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($pg) {
  Set-Service $pg.Name -StartupType Automatic
  sc.exe failure $pg.Name reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null
  if ($pg.Status -ne 'Running') { Start-Service $pg.Name }
  Ok "Postgres service $($pg.Name): automatic start, restart on crash"
} else {
  Warn 'No native Postgres service found. If Postgres runs in Docker Desktop, it starts only after a user logs in - install PostgreSQL 16 natively for a box that must survive reboots.'
}

# 3. The box: scheduled task as SYSTEM at startup (no login needed).
#    A 5-minute repeat re-launches the runner if it was ever killed; IgnoreNew stops duplicates.
# SYSTEM by its SID: the account name is translated on a Russian Windows
$system = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-18').Translate([Security.Principal.NTAccount]).Value
$principal = New-ScheduledTaskPrincipal -UserId $system -LogonType ServiceAccount -RunLevel Highest
$taskName = 'Zakazet Box'
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
$action   = New-ScheduledTaskAction -Execute 'powershell.exe' `
            -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$SetupDir\run-box.ps1`""
$tBoot    = New-ScheduledTaskTrigger -AtStartup
$tRepeat  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $tBoot, $tRepeat -Settings $settings -Principal $principal | Out-Null
Ok "task '$taskName': starts at boot, keeps the box running"

# 4. Backups every 3 hours: all of the last 2 days + one a day for a week
$bName = 'Zakazet Box Backup'
Unregister-ScheduledTask -TaskName $bName -Confirm:$false -ErrorAction SilentlyContinue
$bArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$SetupDir\backup-box.ps1`" -BackupDir `"$BackupDir`""
if ($CopyTo) { $bArgs += " -CopyTo `"$CopyTo`"" }
$bAction  = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $bArgs
$bTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddHours(3) -RepetitionInterval (New-TimeSpan -Hours 3) -RepetitionDuration (New-TimeSpan -Days 3650)
$bSet     = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $bName -Action $bAction -Trigger $bTrigger -Settings $bSet -Principal $principal | Out-Null
Ok "task '$bName': every 3 hours into $BackupDir (2 days + 1/day for 7 days)$(if ($CopyTo) { " + copy to $CopyTo" })"

# 5. Firewall: tills, phones and KDS on the cafe LAN reach port 3000.
#    Any profile: a LAN card without a gateway is an "Unidentified network" = Public profile.
Remove-NetFirewallRule -DisplayName 'Zakazet Box 3000' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'Zakazet Box 3000' -Direction Inbound -Protocol TCP -LocalPort 3000 `
  -RemoteAddress LocalSubnet -Profile Any -Action Allow | Out-Null
Ok 'firewall: TCP 3000 open for the local subnet'

# 6. Never sleep; Windows Update does not reboot during working hours
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change disk-timeout-ac 0
powercfg /hibernate off
$wu = 'HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings'
New-Item -Path $wu -Force | Out-Null
Set-ItemProperty $wu -Name ActiveHoursStart -Value 7 -Type DWord
Set-ItemProperty $wu -Name ActiveHoursEnd   -Value 1 -Type DWord
$au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
New-Item -Path $au -Force | Out-Null
Set-ItemProperty $au -Name NoAutoRebootWithLoggedOnUsers -Value 1 -Type DWord
Ok 'power: no sleep / hibernate; updates do not reboot 07:00-01:00'

# 7. Time: Ashgabat zone + automatic sync (wrong clock = wrong order times everywhere)
Set-TimeZone -Id 'West Asia Standard Time'
Set-Service w32time -StartupType Automatic; Start-Service w32time -ErrorAction SilentlyContinue
w32tm /resync /force 2>$null | Out-Null
Ok "time zone: $((Get-TimeZone).DisplayName), now $(Get-Date -Format 'yyyy-MM-dd HH:mm')"

# 8. Desktop shortcuts for the staff: update and check
$sh = New-Object -ComObject WScript.Shell
$desk = [Environment]::GetFolderPath('CommonDesktopDirectory')
foreach ($s in @(@{ n = 'Zakazet - update box'; f = 'update-box.ps1' }, @{ n = 'Zakazet - check box'; f = 'check-box.ps1' })) {
  $lnk = $sh.CreateShortcut((Join-Path $desk "$($s.n).lnk"))
  $lnk.TargetPath = 'powershell.exe'
  $lnk.Arguments  = "-NoProfile -ExecutionPolicy Bypass -NoExit -File `"$SetupDir\$($s.f)`""
  $lnk.WorkingDirectory = $SetupDir
  $lnk.Save()
}
Ok 'desktop shortcuts: "Zakazet - update box", "Zakazet - check box"'

# 9. Start
if ($app) {
  Start-ScheduledTask -TaskName $taskName
  Write-Host '  ...   starting the box and the first backup, about 40 s' -ForegroundColor Cyan
  Start-Sleep 20
  Start-ScheduledTask -TaskName $bName
  Start-Sleep 15
  Write-Host ''
  & (Join-Path $SetupDir 'check-box.ps1') -BackupDir $BackupDir
} else {
  Write-Host ''
  Write-Host "No box version installed yet - run: $SetupDir\update-box.ps1" -ForegroundColor Cyan
}
Write-Host ''
Write-Host 'By hand: BIOS -> "Restore on AC power loss" = Power On, so the PC turns itself on after a power cut.' -ForegroundColor Cyan
