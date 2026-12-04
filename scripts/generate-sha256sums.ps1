param(
  [string]$ReleaseDir = "release",
  [string]$OutputFile = "release/SHA256SUMS.txt"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $ReleaseDir)) {
  throw "Release directory not found: $ReleaseDir"
}

$artifacts = Get-ChildItem -LiteralPath $ReleaseDir -File |
  Where-Object { $_.Extension -in @('.exe', '.zip', '.msi', '.blockmap') -and $_.Name -notlike '*.blockmap' } |
  Sort-Object Name

if ($artifacts.Count -eq 0) {
  throw "No packaged release binaries found in $ReleaseDir"
}

$lines = foreach ($file in $artifacts) {
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash.ToLowerInvariant()
  "$hash  $($file.Name)"
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$resolvedOut = [System.IO.Path]::GetFullPath($OutputFile)
[System.IO.File]::WriteAllText($resolvedOut, (($lines -join "`n") + "`n"), $utf8NoBom)
Write-Host "Wrote $($artifacts.Count) checksum(s) to $OutputFile"
