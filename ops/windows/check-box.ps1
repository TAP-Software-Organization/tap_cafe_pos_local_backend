# Quick health check of a Zakazet box. Read-only.
#   powershell -ExecutionPolicy Bypass -File C:\tap\box-setup\check-box.ps1
param([string]$BackupDir = 'C:\tap\backups')
. (Join-Path $PSScriptRoot 'box-paths.ps1')
$script:bad = 0
function Row($ok, $name, $detail) {
  if (-not $ok) { $script:bad++ }
  $tag = if ($ok) { 'OK  ' } else { 'FAIL' }
  $col = if ($ok) { 'Green' } else { 'Red' }
  Write-Host ("  {0}  {1,-18} {2}" -f $tag, $name, $detail) -ForegroundColor $col
}

$app = Get-BoxAppDir
Row ([bool]$app) 'Box version' ("{0}  ({1})" -f (Get-BoxVersion), $app)

$pg = Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($pg) { Row ($pg.Status -eq 'Running' -and $pg.StartType -eq 'Automatic') 'Postgres service' "$($pg.Name) $($pg.Status) $($pg.StartType)" }

$t = Get-ScheduledTask -TaskName 'Zakazet Box' -ErrorAction SilentlyContinue
Row ($t -and $t.State -eq 'Running') 'Box task' $(if ($t) { $t.State } else { 'not installed (run install.ps1)' })

try { $h = Invoke-RestMethod 'http://127.0.0.1:3000/health' -TimeoutSec 5; Row $true 'Box /health' ($h | ConvertTo-Json -Compress) }
catch { Row $false 'Box /health' $_.Exception.Message }

try {
  $s = Invoke-RestMethod 'http://127.0.0.1:3000/sync/status' -TimeoutSec 5
  Row ([bool]$s.online) 'Sync with cloud' ("online={0} lastError={1}" -f $s.online, $s.lastError)
} catch { Row $false 'Sync with cloud' $_.Exception.Message }

$ips = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }).IPAddress -join ', '
Row ([bool]$ips) 'Box addresses' "$ips  (tills use http://<LAN address>:3000)"

$last = Get-ChildItem $BackupDir -Filter 'pos_local-*.dump' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($last) {
  $age = [int]((Get-Date) - $last.LastWriteTime).TotalHours
  Row ($age -le 6) 'Last backup' ("{0}  {1:N1} MB  {2} h ago" -f $last.Name, ($last.Length / 1MB), $age)
} else { Row $false 'Last backup' "none in $BackupDir (see $BackupDir\backup.log)" }

$d = Get-PSDrive C
Row ($d.Free -gt 10GB) 'Disk C: free' ("{0:N1} GB" -f ($d.Free / 1GB))
Row ((Get-TimeZone).Id -eq 'West Asia Standard Time') 'Time zone' "$((Get-TimeZone).Id)  now $(Get-Date -Format 'HH:mm')"
$fw = Get-NetFirewallRule -DisplayName 'Zakazet Box 3000' -ErrorAction SilentlyContinue
Row ([bool]$fw) 'Firewall 3000' $(if ($fw) { 'open for local subnet' } else { 'no rule' })
exit $script:bad
