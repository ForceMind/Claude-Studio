$ErrorActionPreference = 'Stop'
$testDir = Join-Path ([IO.Path]::GetTempPath()) ('ClaudeStudioOwnershipTest-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -Type Directory -Path $testDir
$exe = Join-Path $testDir 'OwnershipTests.exe'
try {
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $csc /nologo /platform:x64 /r:System.Web.Extensions.dll /r:System.Security.dll "/out:$exe" (Join-Path $PSScriptRoot 'src\PersistentAccountPair.cs') (Join-Path $PSScriptRoot 'src\SpaceAccountProvisioner.cs') (Join-Path $PSScriptRoot 'tests\AccountOwnershipTests.cs')
    if ($LASTEXITCODE) { throw 'Ownership test compilation failed' }
    & $exe
    if ($LASTEXITCODE) { throw 'Ownership regression failed' }
} finally {
    if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe -Force }
    [IO.Directory]::Delete($testDir)
}
