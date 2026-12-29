[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$src = Join-Path $root 'studio-twin-clients\src'
$out = Join-Path $root '.prototype\privacy-check'
$fx = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $fx 'csc.exe'
if (!(Test-Path -LiteralPath 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat')) {
    throw 'MSVC is required to build the current native guardian'
}
$null = & (Join-Path $PSScriptRoot 'build.ps1') -OutDir $out
$common = @('/nologo','/platform:x64','/optimize+','/reference:System.Web.Extensions.dll')
# Alternate entry points exist only in this test build. No browser, live backend, user or rule creation.
$probe = Join-Path $PSScriptRoot 'tests\PrivacyProbe.cs'
& $csc @common /target:exe /define:CLI_PROBE /main:PrivacyProbe "/out:$out\ClaudeCliTwin.exe" "$src\TwinShared.cs" "$src\ClaudeCliTwin.cs" $probe
if ($LASTEXITCODE) { throw 'CLI probe build failed' }
& $csc @common /target:winexe /main:PrivacyProbe /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$out\ClaudeDesktopTwin.exe" "$src\TwinShared.cs" "$src\PreviewLogin.cs" "$src\DesktopMailbox.cs" "$src\ClaudeDesktopTwin.cs" $probe
if ($LASTEXITCODE) { throw 'Desktop probe build failed' }
& $csc @common /target:exe "/reference:$out\ClaudeStudioControlPlane.exe" "/out:$out\PrivacyTests.exe" "$PSScriptRoot\tests\PrivacyTests.cs"
if ($LASTEXITCODE) { throw 'Privacy test build failed' }
& "$out\PrivacyTests.exe"
if ($LASTEXITCODE) { throw 'Privacy regression failed' }
