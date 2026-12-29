[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutDir)
$ErrorActionPreference = 'Stop'
$OutDir = [IO.Path]::GetFullPath($OutDir)
if (Test-Path -LiteralPath $OutDir) { throw 'Supply a new directory for the simulator and instrumented build.' }
& (Join-Path $PSScriptRoot 'build.ps1') -OutDir $OutDir -IncludeIntegrationReceipts
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$tests = Join-Path $PSScriptRoot 'tests'
$refs = @('/reference:System.Web.Extensions.dll', '/reference:System.Security.dll')
$twinRefs = $refs + @('/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll')
& $csc /nologo /platform:x64 /target:winexe /optimize+ @twinRefs "/out:$OutDir\NetworkTwin.exe" (Join-Path $tests 'NetworkTwin.cs')
if ($LASTEXITCODE -ne 0) { throw 'Network simulator compilation failed.' }
# Share the same two DNS API implementations with the host positive control.
& $csc /nologo /platform:x64 /target:library /optimize+ @twinRefs "/reference:$OutDir\ClaudeStudioControlPlane.exe" "/out:$OutDir\RealProxyIntegration.dll" (Join-Path $tests 'ProxyHealthTests.cs') (Join-Path $tests 'RealProxyIntegration.cs') (Join-Path $tests 'NetworkTwin.cs') (Join-Path $tests 'RealPrivacy.cs')
if ($LASTEXITCODE -ne 0) { throw 'Integration runner compilation failed.' }
foreach ($file in 'StudioLayer1Psec.exe','StudioLayer2DesktopHost.exe','StudioProxyOwner.exe','NetworkTwin.exe','RealProxyIntegration.dll','ClaudeStudioControlPlane.exe') {
    Get-FileHash -LiteralPath (Join-Path $OutDir $file) -Algorithm SHA256 | Select-Object Hash,@{n='Name';e={$file}}
}
