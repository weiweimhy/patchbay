param([Parameter(Mandatory)][string]$ReleaseDir)
$ErrorActionPreference = 'Stop'
$version = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../package.json') -Raw | ConvertFrom-Json).version
if ($version -cnotmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw "Invalid release version: $version" }

$expected = @("Patchbay-$version-win-x64-portable.exe", "Patchbay-$version-win-x64-setup.exe")
$files = @(Get-ChildItem -LiteralPath $ReleaseDir -File -Force |
  Where-Object { $_.Extension -in '.exe', '.msi', '.zip', '.7z', '.msix', '.appx', '.nupkg' } |
  Sort-Object Name)
if ($files.Count -ne 2 -or $files[0].Name -cne $expected[0] -or $files[1].Name -cne $expected[1]) {
  throw "Expected only $($expected -join ', ') in $ReleaseDir; found $($files.Name -join ', ')"
}
foreach ($file in $files) {
  if ($file.Length -eq 0 -or $file.LinkType) { throw "Empty or linked binary: $($file.Name)" }
}
$files
