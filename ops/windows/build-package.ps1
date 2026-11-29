# Builds the box package for Windows: zakazet-box-<version>-win-x64.zip + latest.json.
# Runs in CI on windows-latest (.github/workflows/box-package.yml); needs node + npm + network.
# The package is everything a box needs, nothing it must download or compile:
#   dist\  node_modules\ (production + the Prisma CLI for migrate deploy, engines for Windows)
#   node\node.exe (the exact Node it was built with - bcrypt's native module must match it)
#   prisma\ (schema + migrations - the box reads prisma\migrations to report its schema)
#   public\  package.json  ops\windows\  VERSION.json
param([string]$OutDir = 'out')
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $repo
function Run($exe, [string[]]$a) { & $exe @a; if ($LASTEXITCODE -ne 0) { throw "$exe $($a -join ' ') -> exit $LASTEXITCODE" } }

$pkg = Get-Content package.json -Raw | ConvertFrom-Json
$sha = if ($env:GITHUB_SHA) { $env:GITHUB_SHA } else { (git rev-parse HEAD).Trim() }
$version = "$($pkg.version)-$($sha.Substring(0, 7))"
$name = "zakazet-box-$version-win-x64.zip"
Write-Host "building $name"

# 1. build from the repo as CI does
Run npm @('ci', '--no-audit', '--no-fund')
Run npx @('--no-install', 'prisma', 'generate')
Run npm @('run', 'build')

# 2. stage a clean copy with production dependencies only (+ prisma CLI)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
$stage = Join-Path $OutDir 'stage'
if (Test-Path $stage) { cmd.exe /c "rmdir /s /q `"$stage`"" }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
foreach ($d in 'dist', 'prisma', 'public') { Copy-Item $d (Join-Path $stage $d) -Recurse }
New-Item -ItemType Directory -Force -Path (Join-Path $stage 'ops') | Out-Null
Copy-Item 'ops\windows' (Join-Path $stage 'ops\windows') -Recurse
Copy-Item package.json, package-lock.json $stage
Remove-Item (Join-Path $stage 'ops\windows\build-package.ps1')

Push-Location $stage
# the box runs `prisma migrate deploy` itself, so the CLI moves to dependencies here (only in the package)
Run node @('-e', "const f='package.json',p=require('./'+f);p.dependencies.prisma=p.devDependencies.prisma;delete p.devDependencies;p.scripts={};require('fs').writeFileSync(f,JSON.stringify(p,null,2))")
Run npm @('install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts=false')
Run node @('node_modules\prisma\build\index.js', 'generate')
Pop-Location

New-Item -ItemType Directory -Force -Path (Join-Path $stage 'node') | Out-Null
Copy-Item (Get-Command node.exe).Source (Join-Path $stage 'node\node.exe')
$nodeV = (node -v).Trim()

# 3. smoke: the staged app loads its native modules with the bundled node
Push-Location $stage
Run (Join-Path $stage 'node\node.exe') @('-e', "require('bcrypt');require('@prisma/client');console.log('native modules OK')")
Pop-Location

@{ version = $version; commit = $sha; builtAt = (Get-Date).ToUniversalTime().ToString('o'); node = $nodeV } |
  ConvertTo-Json | Set-Content (Join-Path $stage 'VERSION.json') -Encoding ASCII

# 4. zip (bsdtar ships with Windows; -a picks the format from .zip) + manifest
$zip = Join-Path $OutDir $name
Remove-Item $zip -ErrorAction SilentlyContinue
Push-Location $stage
Run tar @('-a', '-c', '-f', $zip, '.')
Pop-Location
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
@{ version = $version; file = $name; sha256 = $hash; size = (Get-Item $zip).Length; commit = $sha;
   publishedAt = (Get-Date).ToUniversalTime().ToString('o'); node = $nodeV } |
  ConvertTo-Json | Set-Content (Join-Path $OutDir 'latest.json') -Encoding ASCII
cmd.exe /c "rmdir /s /q `"$stage`""
Write-Host ("OK {0}  {1:N0} MB  sha256 {2}" -f $name, ((Get-Item $zip).Length / 1MB), $hash)
