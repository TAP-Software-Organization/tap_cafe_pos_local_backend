# Update a Zakazet box to the latest released version. No git, npm or build on the box:
# it downloads a ready package from our server (reachable over Turkmen LTE).
#
#   powershell -ExecutionPolicy Bypass -File C:\tap\box-setup\update-box.ps1            # update if newer
#   ... update-box.ps1 -Force                                                          # reinstall the same version
#   ... update-box.ps1 -Rollback                                                       # back to the previous version
#
# Steps: manifest -> download (resumes after a dropped LTE) -> sha256 -> unpack beside the
# running version -> backup -> stop -> migrate deploy -> switch -> start -> /health.
# If migrate or start fails, the previous version is switched back and started again.
# The database is never restored automatically: migrations only add (docs/SYNC-CONTRACT.md),
# so the previous version runs on the migrated database, and a restore would lose orders.
param(
  [string]$Source = 'https://api.zakazet.com/media/box-releases',   # URL or a local folder with latest.json + zip
  [switch]$Force,
  [switch]$Rollback,
  [int]$HealthTimeoutSec = 180
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'      # Invoke-WebRequest is 10x slower with the progress bar
. (Join-Path $PSScriptRoot 'box-paths.ps1')

# --- run elevated (the desktop shortcut starts it as a normal user) ---------------------
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', "`"$PSCommandPath`"", '-Source', "`"$Source`"")
  if ($Force) { $a += '-Force' }; if ($Rollback) { $a += '-Rollback' }
  Start-Process powershell.exe -Verb RunAs -ArgumentList $a
  exit 0
}

$TaskName = 'Zakazet Box'
$Lock     = Join-Path $BoxRoot 'updating.lock'
$PrevFile = Join-Path $BoxRoot 'previous.txt'
$UpdLog   = Join-Path $BoxRoot 'update.log'
New-Item -ItemType Directory -Force -Path $BoxRoot, $ReleasesDir, $DataDir, (Join-Path $DataDir 'images'), (Join-Path $BoxRoot 'downloads') | Out-Null

function Say($m, $c = 'Gray') {
  Write-Host $m -ForegroundColor $c
  Add-Content $UpdLog ('{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m)
}
function Fail($m) { Say "FAILED: $m" 'Red'; Remove-Item $Lock -ErrorAction SilentlyContinue; exit 1 }

function Test-Junction($p) { $i = Get-Item $p -Force -ErrorAction SilentlyContinue; return $i -and ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) }
function Remove-Junction($p) { if (Test-Path $p) { if (Test-Junction $p) { cmd.exe /c "rmdir `"$p`"" | Out-Null } else { throw "$p is a real folder, not a junction - refusing to delete it" } } }
function New-Junction($link, $target) { Remove-Junction $link; cmd.exe /c "mklink /J `"$link`" `"$target`"" | Out-Null; if (-not (Test-Junction $link)) { throw "could not link $link -> $target" } }

# cmd's rmdir /s never follows a junction; Windows PowerShell 5's Remove-Item -Recurse can,
# and every release folder holds a junction to data\images (the cafe's photos).
function Remove-Tree($p) { if (Test-Path $p) { cmd.exe /c "rmdir /s /q `"$p`"" | Out-Null } }

function Get-TaskState { (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State }

# Stop-ScheduledTask returns before the planner has actually finished the run, and the
# task is registered -MultipleInstances IgnoreNew: a Start-ScheduledTask sent while the
# previous instance is still winding down is DROPPED WITHOUT AN ERROR. That is what
# happened in Altyn on 17 Dec 2026 — neither the new version nor the rolled-back one
# ever started, the log stayed empty for the whole day, and the script blamed the
# release. So: wait for 'Ready' before starting, and prove the runner came up.
function Wait-TaskState($state, $seconds) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if ((Get-TaskState) -eq $state) { return $true }
    Start-Sleep 1
  }
  return (Get-TaskState) -eq $state
}

function Stop-Box {
  New-Item -ItemType File -Force -Path $Lock | Out-Null      # runner waits while this exists
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $pids = @(Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  foreach ($p in $pids) { if ($p -gt 4) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue } }
  for ($i = 0; $i -lt 30 -and (Test-PortOpen 3000); $i++) { Start-Sleep 1 }
  if (Test-PortOpen 3000) { throw 'port 3000 is still busy - something else runs the box' }
  # The planner may still be stopping the runner; a start now would be ignored.
  if (-not (Wait-TaskState 'Ready' 30)) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Wait-TaskState 'Ready' 15 | Out-Null
  }
}

function Start-Box {
  Remove-Item $Lock -ErrorAction SilentlyContinue
  if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw "task '$TaskName' missing - run install.ps1 first" }
  # Three tries: a start is only real once the task reports Running. Silence here used
  # to look exactly like a version that would not boot.
  for ($try = 1; $try -le 3; $try++) {
    if ((Get-TaskState) -ne 'Running') { Start-ScheduledTask -TaskName $TaskName }
    if (Wait-TaskState 'Running' 20) { return }
    Say "the task did not start (try $try of 3) - stopping it and trying again" 'Yellow'
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Wait-TaskState 'Ready' 15 | Out-Null
  }
  throw "task '$TaskName' will not start (state: $(Get-TaskState)) - run install.ps1 to re-register it"
}

function Wait-Healthy {
  $deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try { $r = Invoke-WebRequest 'http://127.0.0.1:3000/health' -UseBasicParsing -TimeoutSec 5; if ($r.StatusCode -eq 200) { return $true } } catch { }
    Start-Sleep 3
  }
  return $false
}

function Show-LogTail {
  $f = Get-ChildItem 'C:\tap\logs' -Filter 'box-*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($f) { Write-Host "--- last lines of $($f.FullName)" -ForegroundColor DarkGray; Get-Content $f.FullName -Tail 30 | ForEach-Object { Write-Host "    $_" -ForegroundColor DarkGray } }
}

# The previous version: a release folder, 'legacy' (old git checkout) or nothing.
function Get-RunningTarget {
  if (Test-Junction $CurrentDir) { return (Get-Item $CurrentDir -Force).Target | Select-Object -First 1 }
  if (Test-Path (Join-Path $LegacyDir 'dist\main.js')) { return 'legacy' }
  return ''
}

# Point the box at $target ('legacy' = old git checkout) and start it.
function Switch-To($target) {
  if ($target -eq 'legacy') {
    Remove-Junction $CurrentDir
    # the packaged box kept its state in data\ - hand the newest copy back
    foreach ($f in $StateFiles) { $s = Join-Path $DataDir $f; if (Test-Path $s) { Copy-Item $s (Join-Path $LegacyDir $f) -Force } }
  } elseif ($target) {
    New-Junction $CurrentDir $target
  }
}

# Machine state into data\ (first update from a git checkout, or a fresh box).
function Initialize-Data($from) {
  $src = if ($from -eq 'legacy') { $LegacyDir } elseif ($from) { $from } else { $null }
  if ($src -and (Test-Path (Join-Path $src '.env'))) { Copy-Item (Join-Path $src '.env') (Join-Path $DataDir '.env') -Force }
  if ($from -eq 'legacy') {
    foreach ($f in $StateFiles) { $s = Join-Path $LegacyDir $f; if ((Test-Path $s) -and -not (Test-Path (Join-Path $DataDir $f))) { Copy-Item $s $DataDir } }
    $img = Join-Path $LegacyDir 'public\images'
    if (Test-Path $img) { robocopy $img (Join-Path $DataDir 'images') /E /XO /R:1 /W:1 /NFL /NDL /NJH /NJS | Out-Null }
    $logo = Join-Path $LegacyDir 'data\receipt-logo.png'
    if ((Test-Path $logo) -and -not (Test-Path (Join-Path $DataDir 'receipt-logo.png'))) { Copy-Item $logo $DataDir }
  }
  if (-not (Test-Path (Join-Path $DataDir '.env'))) { throw "no .env: put the box's .env into $DataDir first" }
}

# A fresh release folder gets the machine's .env and the shared photo folder.
function Initialize-Release($dir) {
  Copy-Item (Join-Path $DataDir '.env') (Join-Path $dir '.env') -Force
  $pkgImages = Join-Path $dir 'public\images'
  if ((Test-Path $pkgImages) -and -not (Test-Junction $pkgImages)) {
    # demo pictures shipped in the package: add the missing ones, never overwrite the cafe's
    robocopy $pkgImages (Join-Path $DataDir 'images') /E /XC /XN /XO /R:1 /W:1 /NFL /NDL /NJH /NJS | Out-Null
    Remove-Item $pkgImages -Recurse -Force
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $dir 'public') | Out-Null
  New-Junction $pkgImages (Join-Path $DataDir 'images')
}

function Invoke-Migrate($dir) {
  $node = Get-BoxNode $dir
  $env:CHECKPOINT_DISABLE = '1'; $env:PRISMA_HIDE_UPDATE_MESSAGE = '1'
  Push-Location $dir
  $ErrorActionPreference = 'Continue'
  $out = & $node 'node_modules\prisma\build\index.js' migrate deploy 2>&1 | Out-String
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  Pop-Location
  Add-Content $UpdLog $out
  Write-Host ($out.Trim() -split "`n" | Select-Object -Last 4 | Out-String).TrimEnd() -ForegroundColor DarkGray
  return $code -eq 0
}

# =====================================================================================
Say "=== Zakazet box update  (now: $(Get-BoxVersion))" 'Cyan'

if ($Rollback) {
  if (-not (Test-Path $PrevFile)) { Fail 'no previous version recorded' }
  $prev = (Get-Content $PrevFile -Raw).Trim()
  $now = Get-RunningTarget
  Say "rolling back to $prev"
  try { Stop-Box; Switch-To $prev; Start-Box } catch { Fail $_.Exception.Message }
  if (-not (Wait-Healthy)) { Show-LogTail; Fail "previous version did not answer /health in $HealthTimeoutSec s" }
  if ($now) { Set-Content $PrevFile $now }
  Say "OK - running $(Get-BoxVersion)" 'Green'
  exit 0
}

# --- 1. manifest -----------------------------------------------------------------------
try {
  if ($Source -match '^https?://') {
    $m = Invoke-RestMethod "$Source/latest.json?t=$([DateTime]::UtcNow.Ticks)" -TimeoutSec 30
  } else {
    $m = Get-Content (Join-Path $Source 'latest.json') -Raw | ConvertFrom-Json
  }
} catch { Fail "cannot read $Source/latest.json - is the internet up? ($($_.Exception.Message))" }
if (-not $m.version -or -not $m.file -or -not $m.sha256) { Fail 'latest.json is incomplete' }
Say "latest: $($m.version)  ($([math]::Round($m.size / 1MB)) MB, $($m.publishedAt))"

$current = Get-BoxVersion
if ($current -eq $m.version -and -not $Force) { Say 'already up to date' 'Green'; exit 0 }

# --- 2. download + checksum ------------------------------------------------------------
$zip = Join-Path $BoxRoot "downloads\$($m.file)"
function Test-Hash { (Test-Path $zip) -and ((Get-FileHash $zip -Algorithm SHA256).Hash.ToLower() -eq $m.sha256.ToLower()) }
if (-not (Test-Hash)) {
  Say 'downloading...'
  try {
    if ($Source -match '^https?://') {
      try { Start-BitsTransfer -Source "$Source/$($m.file)" -Destination $zip -ErrorAction Stop }   # resumes on a flaky line
      catch { Invoke-WebRequest "$Source/$($m.file)" -OutFile $zip -UseBasicParsing -TimeoutSec 3600 }
    } else { Copy-Item (Join-Path $Source $m.file) $zip -Force }
  } catch { Fail "download failed: $($_.Exception.Message) - run the update again, it continues" }
  if (-not (Test-Hash)) { Remove-Item $zip -Force -ErrorAction SilentlyContinue; Fail 'checksum mismatch - file damaged in transit, run the update again' }
}
Say 'package checksum OK'

# --- 3. unpack beside the running version ------------------------------------------------
$dir = Join-Path $ReleasesDir $m.version
$running = Get-RunningTarget
if ((Test-Path $dir) -and ($running -and ((Resolve-Path $dir).Path -eq $running))) {
  # -Force on the version that runs: unpack to a sibling folder instead of under its feet
  $dir = "$dir-$(Get-Date -Format 'HHmmss')"
}
$partial = "$dir.partial"
Remove-Tree $partial; Remove-Tree $dir
New-Item -ItemType Directory -Force -Path $partial | Out-Null
Say 'unpacking...'
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (Test-Path $tar) { & $tar -xf $zip -C $partial; if ($LASTEXITCODE -ne 0) { Fail 'unpack failed' } }
else { Expand-Archive $zip -DestinationPath $partial -Force }
if (-not (Test-Path (Join-Path $partial 'dist\main.js'))) { Fail 'package has no dist\main.js' }
# An antivirus scanning the freshly unpacked files holds the folder for a few
# seconds, and the rename then fails with "access denied". Wait it out.
$renamed = $false
for ($i = 1; $i -le 10 -and -not $renamed; $i++) {
  try { Rename-Item $partial (Split-Path $dir -Leaf) -ErrorAction Stop; $renamed = $true }
  catch { if ($i -eq 10) { Fail "could not rename the unpacked folder (antivirus?): $($_.Exception.Message)" }; Start-Sleep 3 }
}

try { Initialize-Data $running; Initialize-Release $dir } catch { Fail $_.Exception.Message }

# --- 4. backup ---------------------------------------------------------------------------
if (Get-BoxAppDir) {
  Say 'backup before update...'
  $ErrorActionPreference = 'Continue'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'backup-box.ps1') | Out-Null
  $bcode = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($bcode -ne 0) { Fail 'backup failed (see C:\tap\backups\backup.log) - nothing was changed' }
  Say 'backup OK'
}

# --- 5. stop, migrate, switch, start --------------------------------------------------------
try { Stop-Box } catch { Fail $_.Exception.Message }
Say 'box stopped, applying migrations...'
if (-not (Invoke-Migrate $dir)) {
  Say 'migrations failed - starting the previous version again' 'Yellow'
  try { Start-Box } catch { }
  Fail "migrate deploy failed (details in $UpdLog)"
}

if ($running) { Set-Content $PrevFile $running }
try { Switch-To $dir; Start-Box } catch { Fail $_.Exception.Message }
Say 'starting new version...'

if (-not (Wait-Healthy)) {
  Show-LogTail
  Say "new version did not answer /health in $HealthTimeoutSec s - going back to $running" 'Yellow'
  try { Stop-Box; Switch-To $running; Start-Box } catch { Fail "rollback failed too: $($_.Exception.Message)" }
  if (Wait-Healthy) { Fail "update rolled back, the box runs the previous version ($(Get-BoxVersion))" }
  Fail 'update rolled back, but the previous version does not answer either - call support'
}

try { $s = Invoke-RestMethod 'http://127.0.0.1:3000/sync/status' -TimeoutSec 5; Say ("sync: online={0} {1}" -f $s.online, $s.lastError) } catch { }

# --- 6. tidy: keep the running, the previous and one more release --------------------------
$keep = @((Get-RunningTarget), $running) | Where-Object { $_ -and $_ -ne 'legacy' }
Get-ChildItem $ReleasesDir -Directory | Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 |
  Where-Object { $keep -notcontains $_.FullName } | ForEach-Object { Remove-Tree $_.FullName }
Get-ChildItem (Join-Path $BoxRoot 'downloads') -File | Where-Object { $_.Name -ne $m.file } | Remove-Item -Force -ErrorAction SilentlyContinue

# the package carries the newest versions of these scripts: install them for next time
$pkgOps = Join-Path $dir 'ops\windows'
if ((Test-Path $pkgOps) -and ((Resolve-Path $pkgOps).Path -ne (Resolve-Path $PSScriptRoot).Path)) {
  Copy-Item (Join-Path $pkgOps '*.ps1') $PSScriptRoot -Force -ErrorAction SilentlyContinue
}

Say "OK - box updated to $(Get-BoxVersion)" 'Green'
exit 0
