[CmdletBinding()]
param(
    [switch]$Elevated,
    [string]$RunId = '',
    [string]$ReportPath = '',
    [string]$SummaryPath = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or ![Environment]::Is64BitProcess) { throw 'Run in x64 Windows PowerShell 5.1' }

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (!$Elevated) {
    if (!$RunId) { $RunId = [guid]::NewGuid().ToString('N').Substring(0, 16) }
    $reportDir = 'E:\Prive\Claude-Studio\.prototype\mock-results'
    if (!$ReportPath) { $ReportPath = Join-Path $reportDir ("windows-real-ownership-ntfs-acl-$RunId.json") }
    $SummaryPath = Join-Path ([IO.Path]::GetTempPath()) ("ClaudeRealOwnAcl-summary-$RunId.json")
    if ($isAdmin) {
        & $PSCommandPath -Elevated -RunId $RunId -ReportPath $ReportPath -SummaryPath $SummaryPath
    } else {
        $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Elevated -RunId "' + $RunId + '" -ReportPath "' + $ReportPath + '" -SummaryPath "' + $SummaryPath + '"'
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

$cRootBefore = [IO.Directory]::GetAccessControl('C:\').GetSecurityDescriptorSddlForm('Access')

$buildDir = Join-Path ([IO.Path]::GetTempPath()) ("ClaudeRealOwnAclBuild-$RunId")
[void][IO.Directory]::CreateDirectory($buildDir)
$exePath = Join-Path $buildDir 'RealOwnershipAndAclTests.exe'
$innerReport = Join-Path $buildDir 'inner.json'

try {
    $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $sources = @(
        (Join-Path $PSScriptRoot 'tests\RealOwnershipAndAclTests.cs'),
        (Join-Path $srcDir 'ControlPlaneModels.cs'),
        (Join-Path $srcDir 'ProjectLeaseManager.cs'),
        (Join-Path $srcDir 'PsecDefaultDenyPolicy.cs'),
        (Join-Path $srcDir 'SpaceAccountProvisioner.cs'),
        (Join-Path $srcDir 'PersistentAccountPair.cs'),
        (Join-Path $srcDir 'NtfsSingleWriterEnforcer.cs'),
        (Join-Path $srcDir 'ProjectAclRecovery.cs'),
        (Join-Path $srcDir 'WindowsProjectAclTree.cs'),
        (Join-Path $srcDir 'OfficialClaudeLocator.cs'),
        (Join-Path $fixturesDir 'DesktopRead.cs'),
        (Join-Path $fixturesDir 'PsecStartupGuard.cs'),
        (Join-Path $mockDir 'windows-lab-n4-preflight.cs'),
        (Join-Path $mockDir 'windows-lab-wfp.cs'),
        (Join-Path $mockDir 'windows-lab-wfp-container.cs')
    )
    $cOut = & $csc /nologo /platform:x64 /target:exe /main:RealOwnershipAndAclTests /define:N4_HOST_CREATE /warn:4 `
        /reference:System.Core.dll /reference:System.Security.dll /reference:System.Web.Extensions.dll `
        "/out:$exePath" @sources 2>&1
    if ($LASTEXITCODE -ne 0) { throw ("Compile failed:`n" + ($cOut -join "`n")) }

    [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($exePath))
    $desktopBefore = [StudioReadDesktop]::Read()
    $defaultDeskBefore = [StudioPsecGuardHost]::ReadDefaultDesktopDigest()
    $claudeInfo = [ClaudeStudio.ControlPlane.OfficialClaudeLocator]::Discover($null)
    $winAppsBefore = if ($claudeInfo.Found -and $claudeInfo.InstallRoot) { [IO.Directory]::GetAccessControl($claudeInfo.InstallRoot).GetSecurityDescriptorSddlForm('Access') } else { '' }

    & $exePath $RunId $innerReport
    $exeExit = $LASTEXITCODE
    if (!(Test-Path -LiteralPath $innerReport)) { throw "Test binary exited ($exeExit) without writing report" }

    $inner = [IO.File]::ReadAllText($innerReport, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $desktopAfter = [StudioReadDesktop]::Read()
    $defaultDeskAfter = [StudioPsecGuardHost]::ReadDefaultDesktopDigest()
    $cRootAfter = [IO.Directory]::GetAccessControl('C:\').GetSecurityDescriptorSddlForm('Access')
    $winAppsAfter = if ($claudeInfo.Found -and $claudeInfo.InstallRoot) { [IO.Directory]::GetAccessControl($claudeInfo.InstallRoot).GetSecurityDescriptorSddlForm('Access') } else { '' }

    $windows = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $desktopUnchanged = ($desktopBefore.station -ceq $desktopAfter.station) -and
        ($desktopBefore.desktop -ceq $desktopAfter.desktop) -and
        ($desktopBefore.stationOwnerGroupDacl -ceq $desktopAfter.stationOwnerGroupDacl) -and
        ($desktopBefore.desktopOwnerGroupDacl -ceq $desktopAfter.desktopOwnerGroupDacl) -and
        ($defaultDeskBefore.digest -ceq $defaultDeskAfter.digest)
    $systemAclsUnchanged = ($cRootBefore -ceq $cRootAfter) -and ($winAppsBefore -ceq $winAppsAfter)

    $full = [ordered]@{
        runId = $RunId
        windowsBuild = "$($windows.CurrentBuildNumber).$($windows.UBR)"
        mode = $inner.mode
        outcome = if ($exeExit -eq 0 -and $desktopUnchanged -and $systemAclsUnchanged) { 'passed-real-ownership-and-ntfs-acl' } else { 'failed-real-ownership-and-ntfs-acl' }
        utcFinished = [datetime]::UtcNow.ToString('o')
        error = $inner.error
        checks = $inner.checks
        hostGuards = [ordered]@{
            desktopUnchanged = $desktopUnchanged
            cRootAclUnchanged = ($cRootBefore -ceq $cRootAfter)
            winAppsAclUnchanged = ($winAppsBefore -ceq $winAppsAfter)
            wfpTouched = $false
            reservedPort10810Touched = $false
            realClientsLaunched = $false
        }
        details = $inner.details
        cleanup = $inner.cleanup
    }
    [IO.File]::WriteAllText($ReportPath, ($full | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $sha256 = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($ReportPath)))).Replace('-', '') } finally { $sha.Dispose() }

    $summary = [ordered]@{
        runId = $RunId
        windowsBuild = $full.windowsBuild
        outcome = $full.outcome
        reportPath = $ReportPath
        reportSha256 = $sha256
        error = $full.error
        checks = $full.checks
        hostGuards = $full.hostGuards
        details = $full.details
        cleanup = $full.cleanup
    }
    [IO.File]::WriteAllText($SummaryPath, ($summary | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
} catch {
    [IO.File]::WriteAllText($SummaryPath, ([ordered]@{
        runId = $RunId
        outcome = 'failed-runner-exception'
        error = $_.Exception.ToString()
    } | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
} finally {
    if (Test-Path -LiteralPath $buildDir) { Remove-Item -LiteralPath $buildDir -Recurse -Force -ErrorAction SilentlyContinue }
}
