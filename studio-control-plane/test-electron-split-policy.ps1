[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    if ($identity.IsSystem -or ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Use a non-elevated Windows shell.' }
} finally { $identity.Dispose() }

$repository = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$policy = Join-Path $PSScriptRoot 'src\PsecDefaultDenyPolicy.cs'
$startup = Join-Path $PSScriptRoot 'src\PsecPolicyStartup.cs'
$supportSources = @($policy, (Join-Path $PSScriptRoot 'src\ProjectLeaseManager.cs'),
    (Join-Path $PSScriptRoot 'src\ControlPlaneModels.cs'))
$reviewSource = Join-Path $PSScriptRoot 'tests\ElectronSplitPolicyReview.cs'
$relativeRun = '.prototype\electron-split-review-' + [guid]::NewGuid().ToString('N')
$runDirectory = Join-Path $repository $relativeRun
if (Test-Path -LiteralPath $runDirectory) { throw 'Review directory is occupied.' }
[void][IO.Directory]::CreateDirectory($runDirectory)
$pathsAssembly = Join-Path $runDirectory 'ReviewPathSupport.dll'
$reviewExe = Join-Path $runDirectory 'ElectronSplitPolicyReview.exe'
$fixture = Join-Path $runDirectory 'tree'
$directories = @($fixture)
foreach ($relative in 'runtime','spaces','spaces\A','spaces\B','spaces\shared','spaces\unselected','outside-group') {
    $directories += Join-Path $fixture $relative
}

$report = $null
try {
    # First compile path canonicalization with its real filesystem dependencies.
    & $compiler /nologo /platform:x64 /target:library "/out:$pathsAssembly" @supportSources
    if ($LASTEXITCODE -ne 0) { throw 'Path support compilation failed.' }
    # Keep the production policy and startup order. Only the review assembly contains the test adapters.
    & $compiler /nologo /platform:x64 /target:exe /define:ELECTRON_SPLIT_REVIEW "/out:$reviewExe" "/reference:$pathsAssembly" /reference:System.Web.Extensions.dll $policy $startup $reviewSource
    if ($LASTEXITCODE -ne 0) { throw 'Split policy review compilation failed.' }
    foreach ($dir in $directories) { [void][IO.Directory]::CreateDirectory($dir) }
    $json = & $reviewExe $fixture
    $code = $LASTEXITCODE
    if ($code -notin 0,1 -or !$json) {
        Write-Error "Review harness failed (exit $code)." -ErrorAction Continue
        exit 2
    }
    $report = $json | ConvertFrom-Json
    if (!$report.nonElevated -or $report.cases -ne 14 -or $report.passed + $report.failed -ne $report.cases -or
        (($code -eq 0) -ne ($report.failed -eq 0))) { throw 'Incomplete or inconsistent review report.' }
} finally {
    [array]::Reverse($directories)
    foreach ($dir in $directories) {
        if ([IO.Directory]::Exists($dir)) { [IO.Directory]::Delete($dir, $false) }
    }
    foreach ($file in $reviewExe,$pathsAssembly) { if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) } }
    if ($null -eq $report -and [IO.Directory]::GetFileSystemEntries($runDirectory).Length -eq 0) {
        [IO.Directory]::Delete($runDirectory, $false)
    }
}
if ([IO.Directory]::Exists($fixture) -or [IO.File]::Exists($reviewExe) -or [IO.File]::Exists($pathsAssembly)) {
    throw 'Review fixture or test binaries remain.'
}
$report | Add-Member -NotePropertyName fixtureRemoved -NotePropertyValue $true
$report | Add-Member -NotePropertyName policySourceSha256 -NotePropertyValue ((Get-FileHash -LiteralPath $policy -Algorithm SHA256).Hash)
$report | Add-Member -NotePropertyName startupSourceSha256 -NotePropertyValue ((Get-FileHash -LiteralPath $startup -Algorithm SHA256).Hash)
$reportPath = Join-Path $runDirectory 'report.json'
[IO.File]::WriteAllText($reportPath, ($report | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
Write-Output ("Checks={0} Passed={1} Failed={2} FixtureRemoved={3}" -f $report.cases,$report.passed,$report.failed,$report.fixtureRemoved)
Write-Output ("Report=" + $relativeRun + '\report.json')
exit $code
