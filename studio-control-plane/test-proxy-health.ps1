[CmdletBinding()]
param(
    [string]$ReportPath = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$runId = [guid]::NewGuid().ToString('N').Substring(0, 16)
if (!$ReportPath) {
    $reportDir = 'E:\Prive\Claude-Studio\.prototype\mock-results'
    if (Test-Path -LiteralPath $reportDir) {
        $ReportPath = Join-Path $reportDir ("windows-proxy-protocol-health-$runId.json")
    }
}

$testDir = Join-Path ([IO.Path]::GetTempPath()) ("ClaudeStudioProxyHealthTest-$runId")
[void][IO.Directory]::CreateDirectory($testDir)
$exe = Join-Path $testDir 'ProxyHealthTests.exe'

try {
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $srcDir = Join-Path $PSScriptRoot 'src'
    $repoRoot = Split-Path $PSScriptRoot -Parent
    $fixturesDir = Join-Path $repoRoot 'mock-desktop\fixtures\startup-permissions'
    $mockDir = Join-Path $repoRoot 'mock-desktop'

    $sources = @(
        (Join-Path $PSScriptRoot 'tests\ProxyHealthTests.cs'),
        (Join-Path $srcDir 'ControlPlaneModels.cs'),
        (Join-Path $srcDir 'ProjectLeaseManager.cs'),
        (Join-Path $srcDir 'PsecDefaultDenyPolicy.cs'),
        (Join-Path $srcDir 'HandoffGenerator.cs'),
        (Join-Path $srcDir 'OAuthCallbackRouter.cs'),
        (Join-Path $srcDir 'StudioConfig.cs'),
        (Join-Path $srcDir 'OfficialClaudeLocator.cs'),
        (Join-Path $srcDir 'SpaceAccountProvisioner.cs'),
        (Join-Path $srcDir 'PersistentAccountPair.cs'),
        (Join-Path $srcDir 'LiveSessionHost.cs'),
        (Join-Path $srcDir 'ClientAdapter.cs'),
        (Join-Path $repoRoot 'studio-twin-clients\src\PreviewLogin.cs'),
        (Join-Path $srcDir 'PreviewMailbox.cs'),
        (Join-Path $srcDir 'UpstreamProtocolProbe.cs'),
        (Join-Path $srcDir 'EmbeddedProxyRelay.cs'),
        (Join-Path $srcDir 'NtfsSingleWriterEnforcer.cs'),
        (Join-Path $srcDir 'ProjectAclRecovery.cs'),
        (Join-Path $srcDir 'WindowsProjectAclTree.cs'),
        (Join-Path $srcDir 'LivePsecBackend.cs'),
        (Join-Path $srcDir 'RealDesktopPsecBackend.cs'),
        (Join-Path $srcDir 'PsecPolicyStartup.cs'),
        (Join-Path $srcDir 'StudioEngine.cs'),
        (Join-Path $fixturesDir 'DesktopRead.cs'),
        (Join-Path $fixturesDir 'PsecStartupGuard.cs'),
        (Join-Path $mockDir 'windows-lab-n4-preflight.cs'),
        (Join-Path $mockDir 'windows-lab-wfp.cs'),
        (Join-Path $mockDir 'windows-lab-wfp-container.cs')
    )

    $cOut = & $csc /nologo /platform:x64 /target:exe /main:ProxyHealthTests /define:N4_HOST_CREATE /warn:4 `
        /reference:System.Core.dll /reference:System.Security.dll /reference:System.Web.Extensions.dll `
        "/out:$exe" @sources 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw ("ProxyHealthTests compile failed:`n" + ($cOut -join "`n"))
    }

    if ($ReportPath) {
        $raw = & $exe $ReportPath
    } else {
        $raw = & $exe
    }
    $exitCode = $LASTEXITCODE
    if ($ReportPath -and (Test-Path -LiteralPath $ReportPath)) {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $sha256 = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($ReportPath)))).Replace('-', '') } finally { $sha.Dispose() }
        $parsed = [IO.File]::ReadAllText($ReportPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
        [ordered]@{
            runId = $runId
            exitCode = $exitCode
            reportPath = $ReportPath
            reportSha256 = $sha256
            outcome = $parsed.outcome
            error = $parsed.error
            checks = $parsed.checks
            scenarios = $parsed.scenarios
            hostContinuity = $parsed.hostContinuity
        } | ConvertTo-Json -Depth 10
    } else {
        Write-Output $raw
    }
    if ($exitCode -ne 0) { throw "ProxyHealthTests failed with exit code $exitCode" }
} finally {
    if (Test-Path -LiteralPath $testDir) { Remove-Item -LiteralPath $testDir -Recurse -Force -ErrorAction SilentlyContinue }
}
