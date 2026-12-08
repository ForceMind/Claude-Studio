[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Prepare', 'VerifyAndClean')][string]$Stage,
    [switch]$Elevated,
    [string]$RunId = '',
    [string]$StatePath = '',
    [string]$ReportPath = '',
    [string]$SummaryPath = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or ![Environment]::Is64BitProcess) { throw 'Run in x64 Windows PowerShell 5.1' }

$reportDir = 'E:\Prive\Claude-Studio\.prototype\mock-results'
if (!$StatePath) { $StatePath = Join-Path $reportDir 'windows-real-cross-reboot-state.json' }

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (!$Elevated) {
    if (!$RunId) { $RunId = [guid]::NewGuid().ToString('N').Substring(0, 16) }
    if (!$ReportPath) { $ReportPath = Join-Path $reportDir ("windows-real-cross-reboot-reuse-$RunId.json") }
    $SummaryPath = Join-Path ([IO.Path]::GetTempPath()) ("ClaudeCrossReboot-$Stage-$RunId.json")
    if ($isAdmin) {
        & $PSCommandPath -Stage $Stage -Elevated -RunId $RunId -StatePath $StatePath -ReportPath $ReportPath -SummaryPath $SummaryPath
    } else {
        $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Stage ' + $Stage + ' -Elevated -RunId "' + $RunId + '" -StatePath "' + $StatePath + '" -ReportPath "' + $ReportPath + '" -SummaryPath "' + $SummaryPath + '"'
        $proc = Start-Process -FilePath $psExe -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList $argLine
        $sw = [Diagnostics.Stopwatch]::StartNew()
        while (!(Test-Path -LiteralPath $SummaryPath) -and !$proc.HasExited -and $sw.ElapsedMilliseconds -lt 120000) { Start-Sleep -Milliseconds 100 }
        if (!$proc.HasExited) { [void]$proc.WaitForExit(3000) }
        if (!(Test-Path -LiteralPath $SummaryPath)) { throw "Elevated runner exited ($($proc.ExitCode)) without summary" }
    }
    $txt = [IO.File]::ReadAllText($SummaryPath, [Text.Encoding]::UTF8)
    Remove-Item -LiteralPath $SummaryPath -Force
    Write-Output $txt
    return
}

$srcDir = Join-Path $PSScriptRoot 'src'
$repoRoot = Split-Path $PSScriptRoot -Parent
$fixturesDir = Join-Path $repoRoot 'mock-desktop\fixtures\startup-permissions'
$mockDir = Join-Path $repoRoot 'mock-desktop'

$buildDir = Join-Path ([IO.Path]::GetTempPath()) ("ClaudeCrossRebootBuild-$RunId")
[void][IO.Directory]::CreateDirectory($buildDir)
$exePath = Join-Path $buildDir 'CrossRebootOwnershipTests.exe'

try {
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $sources = @(
        (Join-Path $PSScriptRoot 'tests\CrossRebootOwnershipTests.cs'),
        (Join-Path $srcDir 'ControlPlaneModels.cs'),
        (Join-Path $srcDir 'SpaceAccountProvisioner.cs'),
        (Join-Path $srcDir 'PersistentAccountPair.cs'),
        (Join-Path $fixturesDir 'DesktopRead.cs'),
        (Join-Path $fixturesDir 'PsecStartupGuard.cs'),
        (Join-Path $mockDir 'windows-lab-n4-preflight.cs'),
        (Join-Path $mockDir 'windows-lab-wfp.cs'),
        (Join-Path $mockDir 'windows-lab-wfp-container.cs')
    )
    $cOut = & $csc /nologo /platform:x64 /target:exe /main:CrossRebootOwnershipTests /define:N4_HOST_CREATE /warn:4 `
        /reference:System.Core.dll /reference:System.Security.dll /reference:System.Web.Extensions.dll `
        "/out:$exePath" @sources 2>&1
    if ($LASTEXITCODE -ne 0) { throw ("Compile failed:`n" + ($cOut -join "`n")) }

    $os = Get-CimInstance Win32_OperatingSystem
    $bootIso = $os.LastBootUpTime.ToUniversalTime().ToString('o')
    $windows = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $winBuild = "$($windows.CurrentBuildNumber).$($windows.UBR)"

    if ($Stage -eq 'Prepare') {
        & $exePath 'prepare' $RunId $bootIso $StatePath
        if ($LASTEXITCODE -ne 0) { throw "Prepare exited $LASTEXITCODE" }
        $st = [IO.File]::ReadAllText($StatePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
        [IO.File]::WriteAllText($SummaryPath, ([ordered]@{
            stage = 'Prepare'
            readyForReboot = $true
            runId = $st.runId
            windowsBuild = $winBuild
            preRebootOsBootTimeUtc = $st.preRebootOsBootTimeUtc
            accountsCreated = @($st.accountA, $st.accountB)
            vaultExists = $st.vaultExists
            statePath = $StatePath
        } | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    } else {
        if (!(Test-Path -LiteralPath $StatePath)) { throw "Missing Stage 1 state file: $StatePath" }
        $innerRep = Join-Path $buildDir 'verify-inner.json'
        & $exePath 'verify' $StatePath $bootIso $innerRep
        $ec = $LASTEXITCODE
        if (!(Test-Path -LiteralPath $innerRep)) { throw "Verify exited ($ec) without report" }
        $inner = [IO.File]::ReadAllText($innerRep, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $full = [ordered]@{
            runId = $inner.runId
            windowsBuild = $winBuild
            mode = $inner.mode
            outcome = $inner.outcome
            preRebootOsBootTimeUtc = $inner.preRebootOsBootTimeUtc
            postRebootOsBootTimeUtc = $inner.postRebootOsBootTimeUtc
            utcFinished = $inner.utcFinished
            error = $inner.error
            checks = $inner.checks
            cleanup = $inner.cleanup
        }
        [IO.File]::WriteAllText($ReportPath, ($full | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $sha256 = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($ReportPath)))).Replace('-', '') } finally { $sha.Dispose() }
        if ($full.outcome -ceq 'passed-real-cross-reboot-account-reuse' -and (Test-Path -LiteralPath $StatePath)) {
            Remove-Item -LiteralPath $StatePath -Force
        }
        [IO.File]::WriteAllText($SummaryPath, ([ordered]@{
            stage = 'VerifyAndClean'
            runId = $full.runId
            windowsBuild = $winBuild
            outcome = $full.outcome
            reportPath = $ReportPath
            reportSha256 = $sha256
            preRebootOsBootTimeUtc = $full.preRebootOsBootTimeUtc
            postRebootOsBootTimeUtc = $full.postRebootOsBootTimeUtc
            error = $full.error
            checks = $full.checks
            cleanup = $full.cleanup
        } | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
    }
} catch {
    [IO.File]::WriteAllText($SummaryPath, ([ordered]@{
        stage = $Stage
        outcome = 'failed-runner-exception'
        error = $_.Exception.ToString()
    } | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
} finally {
    if (Test-Path -LiteralPath $buildDir) { Remove-Item -LiteralPath $buildDir -Recurse -Force -ErrorAction SilentlyContinue }
}
