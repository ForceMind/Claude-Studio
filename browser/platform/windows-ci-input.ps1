[CmdletBinding(DefaultParameterSetName = 'Engine')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Engine')][switch] $Engine,
  [Parameter(Mandatory, ParameterSetName = 'Migration')][switch] $MigrationSeed
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

function Assert-Sha256([string] $File, [string] $Expected) {
  if ($Expected -notmatch '^[A-Fa-f0-9]{64}$') { throw 'Expected a SHA-256 digest.' }
  $actual = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
  if ($actual -ne $Expected) { throw "SHA-256 mismatch for $([IO.Path]::GetFileName($File))." }
  Write-Host "$([IO.Path]::GetFileName($File)) SHA-256 $actual"
}

$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$scratch = New-Item -ItemType Directory -Force -Path (Join-Path $workspace '.prototype/windows-ci')

if ($Engine) {
  if (!$env:NATIVE_INPUT -and !$env:NATIVE_DOWNLOAD_URL) {
    'executable=' >> $env:GITHUB_OUTPUT
    Write-Host 'Using the official Electron pinned in package.json.'
    return
  }
  if (!$env:NATIVE_INPUT -or !$env:NATIVE_DOWNLOAD_URL) {
    throw 'Prebuilt mode requires both the engine digests and the temporary GitHub download URL.'
  }

  $inputHashes = ConvertFrom-Json -InputObject $env:NATIVE_INPUT
  if ($inputHashes.archiveSha256 -notmatch '^[A-Fa-f0-9]{64}$' -or
      $inputHashes.engineSha256 -notmatch '^[A-Fa-f0-9]{64}$') {
    throw 'Prebuilt mode requires valid archiveSha256 and engineSha256.'
  }
  $downloadUrls = $env:NATIVE_DOWNLOAD_URL.Trim() -split '\r?\n'
  if ($downloadUrls.Count -gt 16) { throw 'Expected at most 16 ordered archive parts.' }
  foreach ($downloadUrl in $downloadUrls) {
    [Uri]$uri = $null
    if (![Uri]::TryCreate($downloadUrl, [UriKind]::Absolute, [ref]$uri) -or $uri.UserInfo -or
        $uri.Scheme -ne 'https' -or $uri.Host -ne 'release-assets.githubusercontent.com' -or !$uri.IsDefaultPort) {
      throw 'Expected a temporary HTTPS URL from GitHub Release Assets for every archive part.'
    }
    if ($env:GITHUB_ACTIONS -eq 'true') { Write-Host "::add-mask::$($downloadUrl.Replace('%', '%25'))" }
  }

  $zip = Join-Path $scratch.FullName 'electron-dist.zip'
  $part = Join-Path $scratch.FullName 'electron-dist.part'
  $archive = [IO.File]::Create($zip)
  try {
    foreach ($downloadUrl in $downloadUrls) {
      & curl.exe --silent --fail --retry 3 --max-time 180 --output $part $downloadUrl
      $stream = [IO.File]::OpenRead($part)
      try { $stream.CopyTo($archive) } finally { $stream.Dispose() }
    }
  } finally {
    $archive.Dispose()
    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
  }
  Assert-Sha256 $zip $inputHashes.archiveSha256
  $dist = Join-Path $scratch.FullName 'dist'
  Expand-Archive -LiteralPath $zip -DestinationPath $dist
  $exe = Join-Path $dist 'electron.exe'
  Assert-Sha256 $exe $inputHashes.engineSha256
  $expectedVersion = (Get-Content (Join-Path $workspace 'package.json') -Raw | ConvertFrom-Json).devDependencies.electron
  if ((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion -ne $expectedVersion) {
    throw "The supplied engine does not match Electron $expectedVersion."
  }
  "executable=$exe" >> $env:GITHUB_OUTPUT
  return
}

# Only extract the pinned ASAR. Never run downloaded installers.
function Get-MigrationSeed([string] $Version, [string] $ExeHash, [string] $AsarHash) {
  $oldPackage = Join-Path $workspace "release/windows/checks/$Version/portable/win-unpacked"
  $asar = Join-Path $oldPackage 'resources/app.asar'
  if (Test-Path -LiteralPath $asar) {
    $cachedHash = (Get-FileHash -LiteralPath $asar -Algorithm SHA256).Hash
    if ($cachedHash -eq $AsarHash) {
      Write-Host "Reusing cached $Version migration seed app.asar SHA-256 $cachedHash"
      return
    }
    Remove-Item -LiteralPath $asar -Force
  }
  $seed = Join-Path $scratch.FullName "ClaudeBrowser-$Version.exe"
  $url = "https://github.com/ForceMind/Claude-Studio/releases/download/v$Version/ClaudeBrowser.exe"
  & curl.exe --silent --show-error --fail --location --retry 3 --max-time 180 --output $seed $url
  Assert-Sha256 $seed $ExeHash
  $sevenZip = Join-Path $workspace 'node_modules/electron-winstaller/vendor/7z-x64.exe'
  $entries = & $sevenZip l -slt $seed
  $payload = @($entries | ForEach-Object { if ($_ -match '^Path = ((?:.*[/\\])?app-64\.7z)$') { $Matches[1] } })
  if ($payload.Count -ne 1) { throw 'Expected exactly one x64 payload in the migration fixture.' }
  & $sevenZip e -y -bsp0 "-o$($scratch.FullName)" $seed $payload[0]
  $nested = Join-Path $scratch.FullName 'app-64.7z'
  & $sevenZip x -y -bsp0 "-o$oldPackage" $nested 'resources\app.asar'
  if ((Get-Item -LiteralPath $asar).Length -le 0) { throw 'The migration fixture is missing app.asar.' }
  Assert-Sha256 $asar $AsarHash
}

Get-MigrationSeed '0.8.2' 'e8c205984a87d2c51c03bd586fbbe7396c2527c61210126982a281ed2ad0670c' '06be0cb427e21d3b21a670419d545ad37379bbb055b37dd6d3ae24d2f3f5f2f9'
Get-MigrationSeed '0.8.6' 'f643d9128ef0ddaa22b995c2b62ba2603af2155ec624faf0e82a262a4795ab54' 'd3b2809410b2c6d4d145f3e4da6ee6e6067597339225f6db37ac8dd2adf75464'
