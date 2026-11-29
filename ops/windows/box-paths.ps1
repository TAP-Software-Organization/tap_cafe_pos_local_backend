# Shared paths of a Zakazet box on Windows. Dot-sourced by the other scripts.
#
# Layout since card #174 (update by package, no git/npm on the box):
#   C:\tap\box\releases\<version>\   one unpacked package per version (dist, node_modules, node\node.exe, prisma)
#   C:\tap\box\current               junction -> the release that runs now
#   C:\tap\box\data\                 everything that belongs to THIS machine and survives updates:
#       .env  sync-config.json  licence.json  licence-clock.json  receipt-logo.png  images\
#   C:\tap\backups\  C:\tap\logs\
#
# Older boxes run from a git checkout (C:\tap\tap_cafe_pos_local_backend). Until their
# first update-box.ps1 run, every script falls back to that "legacy" folder.

$BoxRoot     = 'C:\tap\box'
$ReleasesDir = Join-Path $BoxRoot 'releases'
$CurrentDir  = Join-Path $BoxRoot 'current'
$DataDir     = Join-Path $BoxRoot 'data'
$LegacyDir   = 'C:\tap\tap_cafe_pos_local_backend'

# Files the box writes next to itself at runtime (see src/common/box-binding.ts,
# src/modules/licence/licence-files.ts). They live in $DataDir and are found
# through SYNC_CONFIG_PATH (licence files sit beside it).
$StateFiles = @('sync-config.json', 'licence.json', 'licence-clock.json')

function Get-BoxAppDir {
  if (Test-Path (Join-Path $CurrentDir 'dist\main.js')) { return $CurrentDir }
  if (Test-Path (Join-Path $LegacyDir 'dist\main.js'))  { return $LegacyDir }
  return $null
}

function Get-BoxNode($appDir) {
  $bundled = Join-Path $appDir 'node\node.exe'
  if (Test-Path $bundled) { return $bundled }
  $sys = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  if ($sys) { return $sys }
  return 'C:\Program Files\nodejs\node.exe'
}

function Get-BoxEnvFile {
  $app = Get-BoxAppDir
  if ($app -and (Test-Path (Join-Path $app '.env'))) { return (Join-Path $app '.env') }
  if (Test-Path (Join-Path $DataDir '.env')) { return (Join-Path $DataDir '.env') }
  return $null
}

function Get-BoxVersion {
  $v = Join-Path $CurrentDir 'VERSION.json'
  if (Test-Path $v) { return (Get-Content $v -Raw | ConvertFrom-Json).version }
  if (Test-Path (Join-Path $LegacyDir 'dist\main.js')) { return 'legacy (git checkout)' }
  return 'none'
}

# Environment the packaged box runs with: machine state in $DataDir.
function Set-BoxRuntimeEnv {
  $env:SYNC_CONFIG_PATH  = Join-Path $DataDir 'sync-config.json'
  $env:RECEIPT_LOGO_PATH = Join-Path $DataDir 'receipt-logo.png'
  $env:LOCAL_MEDIA_ROOT  = Join-Path $DataDir 'images'
}

function Test-PortOpen($port) {
  try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $c.Close(); return $true } catch { return $false }
}
