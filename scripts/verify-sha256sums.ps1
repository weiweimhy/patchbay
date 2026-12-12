param(
  [string]$ReleaseDir = 'release',
  [string]$ChecksumFile = (Join-Path $ReleaseDir 'SHA256SUMS.txt')
)
$ErrorActionPreference = 'Stop'
$files = & "$PSScriptRoot/get-release-binaries.ps1" -ReleaseDir $ReleaseDir
# Recompute from disk without trusting paths or hashes supplied by the manifest.
$lines = foreach ($file in $files) {
  $stream = $file.OpenRead()
  try {
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant()
    "$hash  $($file.Name)"
  } finally {
    $stream.Dispose()
  }
}
$bytes = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $ChecksumFile).Path)
$actual = [Text.UTF8Encoding]::new($false, $true).GetString($bytes)
# Enforce the generator's exact UTF-8, no BOM, two sorted lines, LF format.
if (-not [string]::Equals($actual, (($lines -join "`n") + "`n"), [StringComparison]::Ordinal)) {
  throw "SHA256 or manifest format mismatch: $ChecksumFile"
}
Write-Host "Verified $($files.Count) checksums in $ChecksumFile"
