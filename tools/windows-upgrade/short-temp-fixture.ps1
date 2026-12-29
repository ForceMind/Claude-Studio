# Test-only source package. A disposable signing identity lives solely in this runner.
param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$From)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY -ne 'ForceMind/Claude-Studio' -or
    $env:GITHUB_REF -ne 'refs/heads/claude-browser' -or $From -notmatch '^\d+\.\d+\.\d+$') { throw 'Hosted fixture only' }
$base = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA Temp))
if ((Split-Path -Parent $Root) -ne $base -or (Split-Path -Leaf $Root) -notmatch '^live-[A-Za-z0-9]+$') { throw 'Unexpected scratch root' }
$work = Join-Path $Root 'src'
$zip = Join-Path $Root 'src.zip'
if (Test-Path -LiteralPath $work) { throw 'Fixture already exists' }
git archive --format=zip --output=$zip HEAD browser package.json package-lock.json tsconfig.json LICENSE
Expand-Archive -LiteralPath $zip -DestinationPath $work
Set-Location -LiteralPath $work
npm.cmd ci --no-audit --no-fund
npm.cmd run setup
# Only this private copy has the start version. No package or key is uploaded.
node --input-type=module -e "import fs from 'node:fs';let p=JSON.parse(fs.readFileSync('package.json'));p.version=process.argv[1];fs.writeFileSync('package.json', JSON.stringify(p))" $From
$env:SIGNTOOL_PATH = (Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
    Sort-Object FullName -Descending | Select-Object -First 1).FullName
if (!$env:SIGNTOOL_PATH) { throw 'No Windows SDK' }
$env:ELECTRON_BUILDER_COMPRESSION_LEVEL = '5'
$env:CSC_LINK = Join-Path $Root 'fixture.pfx'
$env:CSC_KEY_PASSWORD = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
Write-Host "::add-mask::$env:CSC_KEY_PASSWORD"
$rsa = [Security.Cryptography.RSA]::Create(2048)
try {
  $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Disposable upgrade fixture',
    $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $oids = [Security.Cryptography.OidCollection]::new()
  [void]$oids.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
  $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($oids, $true))
  $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature', $true))
  $now = [DateTimeOffset]::UtcNow
  $cert = $request.CreateSelfSigned($now.AddMinutes(-5), $now.AddHours(1))
  [IO.File]::WriteAllBytes($env:CSC_LINK, $cert.Export('Pfx', $env:CSC_KEY_PASSWORD))
  $pin = $cert.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256).ToLowerInvariant()
  # Production public verification material only. Never request project signing secrets.
  $policy = @{
    schema = 1; product = 'com.claudestudio.browser'; channel = 'stable'
    publicKey = "-----BEGIN PUBLIC KEY-----`nMCowBQYDK2VwAyEAqmB3K7fMYsZSLfnjz12mIrAmnFUu0Qnut09lifdT60o=`n-----END PUBLIC KEY-----`n"
    targets = @{ 'win32-x64' = @{
      feed = 'https://raw.githubusercontent.com/ForceMind/Claude-Studio/windows-updates/win32-x64.json'
      assets = @('https://github.com/ForceMind/Claude-Studio/releases/download/')
      signerPins = @($pin, '51ca26bc3814c8834813300a08d636287f2deb4653903246b12913a84fdc15f4')
      minSequence = 1; projectTrust = $true
    }}
  }
  $policy | ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8NoBOM fixture.json
  node browser/build.mjs --package --release-policy=fixture.json
  Copy-Item -LiteralPath "release\windows\project\$From\portable\ClaudeBrowser.exe" -Destination $Root
} finally {
  if ($cert) { $cert.Dispose() }
  $rsa.Dispose()
  if (Test-Path -LiteralPath $env:CSC_LINK) { Remove-Item -LiteralPath $env:CSC_LINK -Force }
}
