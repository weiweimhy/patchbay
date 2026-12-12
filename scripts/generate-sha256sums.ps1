param(
  [string]$ReleaseDir = 'release',
  [string]$OutputFile = (Join-Path $ReleaseDir 'SHA256SUMS.txt')
)
$ErrorActionPreference = 'Stop'
$files = & "$PSScriptRoot/get-release-binaries.ps1" -ReleaseDir $ReleaseDir
$lines = foreach ($file in $files) {
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash.ToLowerInvariant()
  "$hash  $($file.Name)"
}
$destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputFile)
if ($destination -in $files.FullName) { throw 'Manifest cannot overwrite a release binary' }
[System.IO.File]::WriteAllText($destination, (($lines -join "`n") + "`n"), [System.Text.UTF8Encoding]::new($false))
Write-Host "Wrote $($files.Count) checksums to $destination"
