[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or ![Environment]::Is64BitProcess) { throw 'Run in x64 Windows PowerShell 5.1' }

$runId = [guid]::NewGuid().ToString('N').Substring(0, 16)
$cpExe = Join-Path $PSScriptRoot 'bin\ClaudeStudioControlPlane.exe'
if (!(Test-Path -LiteralPath $cpExe)) { & (Join-Path $PSScriptRoot 'build.ps1') | Out-Null }
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($cpExe))

$reportDir = 'E:\Prive\Claude-Studio\.prototype\mock-results'
$innerReport = Join-Path $reportDir ("windows-ab-phase10-standalone-app-$runId.json")

$cRootBefore = [IO.Directory]::GetAccessControl('C:\').GetSecurityDescriptorSddlForm('Access')
$info = [ClaudeStudio.ControlPlane.OfficialClaudeLocator]::Discover($null)
$winAppsBefore = if ($info.Found -and $info.InstallRoot) { [IO.Directory]::GetAccessControl($info.InstallRoot).GetSecurityDescriptorSddlForm('Access') } else { '' }

# Invoke ClaudeStudioControlPlane.exe directly with UAC (ZERO PowerShell provisioning inside!)
$proc = Start-Process -FilePath $cpExe -Verb RunAs -PassThru -ArgumentList "--ephemeral-e2e-test `"$innerReport`""
$sw = [Diagnostics.Stopwatch]::StartNew()
while (!$proc.HasExited -and $sw.ElapsedMilliseconds -lt 180000) { Start-Sleep -Milliseconds 150 }
if (!$proc.HasExited) { throw 'ClaudeStudioControlPlane.exe --ephemeral-e2e-test timed out' }
if (!(Test-Path -LiteralPath $innerReport)) { throw "Standalone app E2E exited ($($proc.ExitCode)) without report" }

$cRootAfter = [IO.Directory]::GetAccessControl('C:\').GetSecurityDescriptorSddlForm('Access')
$winAppsAfter = if ($info.Found -and $info.InstallRoot) { [IO.Directory]::GetAccessControl($info.InstallRoot).GetSecurityDescriptorSddlForm('Access') } else { '' }
$labAAbsent = ![ClaudeStudio.ControlPlane.SpaceAccountProvisioner]::UserExists('ClaudeStudioLabA') -and ![IO.Directory]::Exists('C:\Users\ClaudeStudioLabA')
$labBAbsent = ![ClaudeStudio.ControlPlane.SpaceAccountProvisioner]::UserExists('ClaudeStudioLabB') -and ![IO.Directory]::Exists('C:\Users\ClaudeStudioLabB')

$parsed = [IO.File]::ReadAllText($innerReport, [Text.Encoding]::UTF8) | ConvertFrom-Json
$sha = [Security.Cryptography.SHA256]::Create()
try { $sha12 = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($innerReport)))).Replace('-', '').Substring(0, 12) } finally { $sha.Dispose() }

[ordered]@{
    runId = $runId
    exitCode = $proc.ExitCode
    outcome = $parsed.outcome
    reportPath = $innerReport
    reportSha256Prefix12 = $sha12
    error = $parsed.error
    checks = $parsed.checks
    details = $parsed.details
    externalHostAudit = [ordered]@{
        cRootAclUnchanged = ($cRootBefore -ceq $cRootAfter)
        winAppsAclUnchanged = ($winAppsBefore -ceq $winAppsAfter)
        labAAbsent = $labAAbsent
        labBAbsent = $labBAbsent
    }
} | ConvertTo-Json -Depth 6
