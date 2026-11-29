# Zakazet box runner. Started by the "Zakazet Box" scheduled task as SYSTEM.
# Keeps the box alive: waits for Postgres, runs node from the app folder,
# restarts it 5 s after any exit, writes a log per day, keeps 30 days of logs.
# The app folder is C:\tap\box\current (packaged box) or, on a box that has not
# had its first update-box.ps1 yet, the old git checkout.
param([string]$LogDir = 'C:\tap\logs')
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'box-paths.ps1')
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function LogFile { Join-Path $LogDir ("box-{0}.log" -f (Get-Date -Format 'yyyy-MM-dd')) }
function Log($msg) { Add-Content -Path (LogFile) -Value ('{0}  [runner] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) }

while ($true) {
  Get-ChildItem $LogDir -Filter 'box-*.log' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force -ErrorAction SilentlyContinue

  # update-box.ps1 drops this file while it swaps versions: stay out of its way.
  if (Test-Path (Join-Path $BoxRoot 'updating.lock')) { Start-Sleep 5; continue }

  $app = Get-BoxAppDir
  if (-not $app) { Log 'no box installed yet (no dist\main.js) - waiting'; Start-Sleep 30; continue }

  # Postgres first: after a power cut it can come up later than this task.
  $waited = 0
  while (-not (Test-PortOpen 5432) -and $waited -lt 300) { Start-Sleep 5; $waited += 5 }
  if ($waited -gt 0) { Log "waited $waited s for Postgres on 5432" }

  if (Test-PortOpen 3000) {
    Log 'port 3000 is already taken (box started by hand or by another service?) - waiting 30 s'
    Start-Sleep 30; continue
  }

  if ($app -eq $CurrentDir) { Set-BoxRuntimeEnv }
  $node = Get-BoxNode $app
  Log "starting box $(Get-BoxVersion) from $app with $node"
  # Working directory MUST be the app folder: the box finds prisma/migrations
  # and .env relative to it. cmd does the redirect so the log stays plain text.
  Push-Location $app
  cmd.exe /c "`"$node`" dist\main.js >> `"$(LogFile)`" 2>&1"
  $code = $LASTEXITCODE
  Pop-Location
  Log "box exited with code $code - restarting in 5 s"
  Start-Sleep 5
}
