# Zakazet box backup. Run by the "Zakazet Box Backup" scheduled task every 3 hours
# and by update-box.ps1 before every update.
# Dumps the box database (pg_dump custom format), checks the dump is readable,
# keeps every dump of the last 2 days plus the newest dump of each day for a week,
# copies the machine's own files (.env, sync-config.json, licence)
# next to it, and optionally mirrors everything to a second disk / USB ($CopyTo).
# Exit code 0 = backup written and checked.
param(
  [string]$BackupDir = 'C:\tap\backups',
  [string]$CopyTo    = '',          # e.g. 'D:\ZakazetBackup' - empty = no second copy
  [int]$KeepDays      = 2,       # every dump (8 a day) this many days back
  [int]$KeepDailyDays = 7        # then one dump per day (the newest) up to this many days
)
# Continue, not Stop: PowerShell 5 turns any stderr line of pg_dump/docker into a fatal error.
# Failures are caught by exit codes and explicit throws below.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'box-paths.ps1')
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
$logFile = Join-Path $BackupDir 'backup.log'
function Log($msg) { Add-Content $logFile ('{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg) }

try {
  $envFile = Get-BoxEnvFile
  if (-not $envFile) { throw 'no .env found (box not installed?)' }
  $envLine = Get-Content $envFile | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' } | Select-Object -First 1
  if (-not $envLine) { throw "DATABASE_URL not found in $envFile" }
  $url = ($envLine -replace '^\s*DATABASE_URL\s*=\s*', '').Trim().Trim('"').Trim("'")
  $u = [Uri]$url
  $user = [Uri]::UnescapeDataString($u.UserInfo.Split(':')[0])
  $pass = [Uri]::UnescapeDataString(($u.UserInfo.Split(':', 2))[1])
  $dbHost = $u.Host; $port = if ($u.Port -gt 0) { $u.Port } else { 5432 }
  $db = $u.AbsolutePath.TrimStart('/')

  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $file = Join-Path $BackupDir "pos_local-$stamp.dump"

  $pgDump = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\pg_dump.exe' -ErrorAction SilentlyContinue |
            Sort-Object { [int]($_.FullName -replace '.*PostgreSQL\\(\d+).*', '$1') } -Descending | Select-Object -First 1
  if ($env:PGBIN -and (Test-Path (Join-Path $env:PGBIN 'pg_dump.exe'))) { $pgDump = Get-Item (Join-Path $env:PGBIN 'pg_dump.exe') }
  if ($pgDump) {
    $env:PGPASSWORD = $pass
    & $pgDump.FullName -h $dbHost -p $port -U $user -d $db -Fc -f $file
    $code = $LASTEXITCODE
    if ($code -ne 0) { throw "pg_dump exit code $code" }
    & (Join-Path $pgDump.DirectoryName 'pg_restore.exe') --list $file | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'dump is not readable (pg_restore --list failed)' }
    Remove-Item Env:\PGPASSWORD
  } else {
    # Postgres in Docker: dump inside the container, then copy the file out
    # (piping a binary dump through PowerShell would corrupt it).
    $cid = (docker ps --filter 'ancestor=postgres:16-alpine' -q | Select-Object -First 1)
    if (-not $cid) { throw 'no pg_dump.exe and no running postgres container' }
    docker exec -e PGPASSWORD=$pass $cid pg_dump -U $user -d $db -Fc -f /tmp/box.dump
    if ($LASTEXITCODE -ne 0) { throw "docker pg_dump exit code $LASTEXITCODE" }
    docker cp "${cid}:/tmp/box.dump" $file
  }

  $size = (Get-Item $file).Length
  if ($size -lt 10240) { throw "dump is suspiciously small: $size bytes" }

  # The machine's identity: without sync-config.json a restored box does not know its branch.
  $stateDir = if ((Get-BoxAppDir) -eq $CurrentDir) { $DataDir } else { $LegacyDir }
  Copy-Item $envFile (Join-Path $BackupDir '.env.latest') -Force
  foreach ($f in $StateFiles) {
    $src = Join-Path $stateDir $f
    if (Test-Path $src) { Copy-Item $src (Join-Path $BackupDir "$f.latest") -Force }
  }

  # Retention: ~16 dumps of the last 2 days + 5 daily ones. A mistake noticed on Monday
  # (a deleted dish, a wrong stock count on Friday) still has a point to go back to.
  $now = Get-Date; $daily = @{}
  foreach ($f in (Get-ChildItem $BackupDir -Filter 'pos_local-*.dump' | Sort-Object LastWriteTime -Descending)) {
    $age = ($now - $f.LastWriteTime).TotalDays
    if ($age -le $KeepDays) { continue }
    $day = $f.LastWriteTime.ToString('yyyy-MM-dd')
    if ($age -le $KeepDailyDays -and -not $daily.ContainsKey($day)) { $daily[$day] = $true; continue }
    Remove-Item $f.FullName -Force
  }

  if ($CopyTo -and (Test-Path (Split-Path $CopyTo -Qualifier))) {
    New-Item -ItemType Directory -Force -Path $CopyTo | Out-Null
    robocopy $BackupDir $CopyTo /MIR /R:1 /W:1 /NFL /NDL /NJH /NJS | Out-Null
  }

  Log ("OK  {0}  {1:N1} MB" -f (Split-Path $file -Leaf), ($size / 1MB))
  Write-Output $file
  exit 0
} catch {
  Log "FAILED  $($_.Exception.Message)"
  Write-Error $_.Exception.Message
  exit 1
}
