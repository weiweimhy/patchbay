#Requires -Version 5.1
<#
.SYNOPSIS
  Synchronize Codex app-server TypeScript protocol definitions into the read-only generated directory
  using atomic staging replacement, then run TypeScript static typecheck.
#>
[CmdletBinding()]
param(
  [switch]$SkipTypecheck
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$outDir = Join-Path $repoRoot 'src\core\adapters\codex\generated'
$outParent = Split-Path $outDir -Parent
$stageDir = Join-Path $outParent (".codex-types-stage-" + [guid]::NewGuid().ToString('N'))
$backupDir = Join-Path $outParent (".codex-types-bak-" + [guid]::NewGuid().ToString('N'))

$codexCmd = Get-Command codex -ErrorAction SilentlyContinue
if (-not $codexCmd) {
  throw 'codex CLI not found in PATH. Install or add codex to PATH before syncing protocol types.'
}

try {
  New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
  Write-Host "[sync-codex-types] Generating TS protocol types into staging dir ..."
  & $codexCmd.Source app-server generate-ts --out $stageDir
  if ($LASTEXITCODE -ne 0) {
    throw "codex app-server generate-ts failed with exit code $LASTEXITCODE"
  }

  $fileCount = (Get-ChildItem -LiteralPath $stageDir -Recurse -File -Filter '*.ts').Count
  if ($fileCount -lt 10) {
    throw "Unexpectedly few generated TS files ($fileCount); aborting swap to preserve existing generated dir."
  }

  $bannerPath = Join-Path $stageDir 'README.md'
  $banner = @"
# Generated Codex App-Server Protocol Types (DO NOT EDIT)

Generated automatically by ``scripts/sync-codex-types.ps1`` via ``codex app-server generate-ts``.
Do not hand-edit files in this directory; re-run ``npm run sync:codex-types`` after upgrading Codex CLI.
"@
  [System.IO.File]::WriteAllText($bannerPath, $banner, [System.Text.UTF8Encoding]::new($false))

  # Atomic same-volume swap only after staging generation verified
  if (Test-Path $backupDir) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force
  }
  if (Test-Path $outDir) {
    Move-Item -LiteralPath $outDir -Destination $backupDir
  }
  try {
    Move-Item -LiteralPath $stageDir -Destination $outDir
    if (Test-Path $backupDir) {
      Remove-Item -LiteralPath $backupDir -Recurse -Force
    }
  } catch {
    if ((Test-Path $backupDir) -and -not (Test-Path $outDir)) {
      Move-Item -LiteralPath $backupDir -Destination $outDir
    }
    throw
  }

  Write-Host "[sync-codex-types] Generated $fileCount TypeScript files into $outDir."

  if (-not $SkipTypecheck) {
    Push-Location $repoRoot
    try {
      if ((Test-Path (Join-Path $repoRoot 'pnpm-lock.yaml')) -and (Get-Command pnpm -ErrorAction SilentlyContinue)) {
        Write-Host '[sync-codex-types] Running pnpm typecheck ...'
        & pnpm typecheck
      } else {
        Write-Host '[sync-codex-types] Running npm run typecheck ...'
        & npm run typecheck
      }
      if ($LASTEXITCODE -ne 0) {
        throw "Typecheck failed with exit code $LASTEXITCODE"
      }
    } finally {
      Pop-Location
    }
  }

  Write-Host '[sync-codex-types] Done.'
} finally {
  if (Test-Path $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  if ((Test-Path $outDir) -and (Test-Path $backupDir)) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
