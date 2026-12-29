$ErrorActionPreference = 'Stop'
$testDir = Join-Path ([IO.Path]::GetTempPath()) ('ClaudeStudioAclTest-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $testDir
$exe = Join-Path $testDir 'ProjectAclTests.exe'
try {
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $files = 'ProjectAclRecovery', 'WindowsProjectAclTree', 'ProjectLeaseManager', 'PsecDefaultDenyPolicy', 'NtfsSingleWriterEnforcer', 'HandoffGenerator', 'ControlPlaneModels', 'SpaceAccountProvisioner' |
        ForEach-Object { Join-Path $PSScriptRoot "src\$_.cs" }
    & $csc /nologo /platform:x64 /r:System.Web.Extensions.dll /r:System.Security.dll "/out:$exe" @files (Join-Path $PSScriptRoot 'tests\ProjectAclTests.cs')
    if ($LASTEXITCODE) { throw 'Project ACL test compilation failed' }
    & $exe $testDir
    if ($LASTEXITCODE) { throw 'Project ACL regression failed' }
} finally {
    if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe -Force }
    [IO.Directory]::Delete($testDir)
}
