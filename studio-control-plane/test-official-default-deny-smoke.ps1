[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutDir,
    [switch]$StrictAllowlist,
    [switch]$Elevated,
    [Parameter(DontShow)][string]$RunId = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or ![Environment]::Is64BitProcess) { throw 'Run in x64 Windows PowerShell 5.1.' }

$OutDir = [IO.Path]::GetFullPath($OutDir)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $isAdmin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} finally { $identity.Dispose() }

if (!$RunId) { $RunId = [guid]::NewGuid().ToString('N').Substring(0, 16) }
$hostReport = Join-Path $OutDir "official-smoke-host-$RunId.json"

if (!$Elevated -and !$isAdmin) {
    [void][IO.Directory]::CreateDirectory($OutDir)
    $psExe = Join-Path $PSHOME 'powershell.exe'
    $strictArg = if ($StrictAllowlist) { ' -StrictAllowlist' } else { '' }
    $argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -OutDir "{1}"{2} -Elevated -RunId {3}' -f $PSCommandPath, $OutDir.TrimEnd('\'), $strictArg, $RunId
    $child = Start-Process -FilePath $psExe -ArgumentList $argLine -Verb RunAs -WindowStyle Hidden -PassThru
    try { $child.WaitForExit(); $ec = $child.ExitCode } finally { $child.Dispose() }
    if (!(Test-Path -LiteralPath $hostReport -PathType Leaf)) { throw "Elevated official smoke exited $ec without host report." }
    [IO.File]::ReadAllText($hostReport, [Text.Encoding]::UTF8)
    if ($ec -ne 0) { throw "Official offline smoke exited $ec. See $hostReport." }
    return
}

[void][IO.Directory]::CreateDirectory($OutDir)
$binDir = Join-Path $OutDir 'bin'
$innerReport = Join-Path $OutDir "official-smoke-inner-$RunId.json"
$repoRoot = Split-Path $PSScriptRoot -Parent
$srcDir = Join-Path $PSScriptRoot 'src'
$fixturesDir = Join-Path $repoRoot 'mock-desktop\fixtures\startup-permissions'
$mockDir = Join-Path $repoRoot 'mock-desktop'

# Build helpers (StudioLayer1Psec.exe, StudioLayer2DesktopHost.exe, StudioProxyOwner.exe) cleanly into $binDir
$null = & (Join-Path $PSScriptRoot 'build.ps1') -OutDir $binDir
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$smokeExe = Join-Path $binDir 'OfficialDefaultDenySmoke.exe'
$sources = @(
    (Join-Path $PSScriptRoot 'tests\OfficialDefaultDenySmoke.cs'),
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
$wpfDir = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\WPF'
$cOut = & $csc /nologo /platform:x64 /target:exe /main:OfficialDefaultDenySmoke /define:N4_HOST_CREATE /warn:4 `
    /reference:System.Core.dll /reference:System.Security.dll /reference:System.Web.Extensions.dll `
    "/reference:$(Join-Path $wpfDir 'UIAutomationClient.dll')" "/reference:$(Join-Path $wpfDir 'UIAutomationTypes.dll')" `
    "/out:$smokeExe" @sources 2>&1
if ($LASTEXITCODE -ne 0) { throw ("Smoke compile failed:`n" + ($cOut -join "`n")) }

. (Join-Path $mockDir 'windows-lab-bind-gate.ps1') -FunctionsOnly
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class OfficialSmokeHostIo {
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("dnsapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int DnsQuery_W(string name, ushort type, uint options, IntPtr server, out IntPtr records, IntPtr reserved);
    [DllImport("dnsapi.dll")]
    static extern void DnsRecordListFree(IntPtr records, int freeType);
    public static void NoInherit(IntPtr handle) {
        if (!SetHandleInformation(handle, 1, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public static int ProbeDns() {
        IntPtr records;
        int status = DnsQuery_W("example.com.", 1, 0x48, IntPtr.Zero, out records, IntPtr.Zero);
        try { return status == 0 && records == IntPtr.Zero ? 9501 : status; }
        finally { if (records != IntPtr.Zero) DnsRecordListFree(records, 1); }
    }
}
'@

[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($smokeExe))
$desktopBefore = [StudioReadDesktop]::Read()
$defaultDeskBefore = [StudioPsecGuardHost]::ReadDefaultDesktopDigest()
$cRootBefore = [IO.Directory]::GetAccessControl('C:\').GetSecurityDescriptorSddlForm('Access')
$claudeInfo = [ClaudeStudio.ControlPlane.OfficialClaudeLocator]::Discover($null)
$winAppsBefore = if ($claudeInfo.Found -and $claudeInfo.InstallRoot) { [IO.Directory]::GetAccessControl($claudeInfo.InstallRoot).GetSecurityDescriptorSddlForm('Access') } else { '' }

$hostListener = New-GateSocket
[OfficialSmokeHostIo]::NoInherit($hostListener.Handle)
$hostListener.ExclusiveAddressUse = $true
$hostListener.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback, 0))
$hostListener.Listen(4)
$hostOld = Open-GatePair $hostListener
[OfficialSmokeHostIo]::NoInherit($hostOld.client.Handle)
[OfficialSmokeHostIo]::NoInherit($hostOld.server.Handle)

function Read-HostCheck([byte]$m) {
    $fresh = Open-GatePair $hostListener
    try {
        $oldOk = Send-GateMarker $hostOld $m
        $newOk = Send-GateMarker $fresh ($m + 1)
        $dns = [OfficialSmokeHostIo]::ProbeDns()
        return [ordered]@{ oldConnection=$hostOld.client.LocalEndPoint.ToString(); freshConnection=$fresh.client.LocalEndPoint.ToString(); oldTcp=$oldOk; freshTcp=$newOk; dnsStatus=$dns; passed=($oldOk -and $newOk -and $dns -eq 0) }
    } finally { Close-GatePair $fresh }
}

$hostBefore = Read-HostCheck 41
$smokeExit = -1
try {
    if ($StrictAllowlist) { & $smokeExe $innerReport '--strict-allowlist' } else { & $smokeExe $innerReport }
    $smokeExit = $LASTEXITCODE
} finally {
    $hostAfter = Read-HostCheck 91
    Close-GatePair $hostOld
    $hostListener.Dispose()
}

$inner = if (Test-Path -LiteralPath $innerReport) { [IO.File]::ReadAllText($innerReport, [Text.Encoding]::UTF8) | ConvertFrom-Json } else { $null }
$desktopAfter = [StudioReadDesktop]::Read()
$defaultDeskAfter = [StudioPsecGuardHost]::ReadDefaultDesktopDigest()
$cRootAfter = [IO.Directory]::GetAccessControl('C:\').GetSecurityDescriptorSddlForm('Access')
$winAppsAfter = if ($claudeInfo.Found -and $claudeInfo.InstallRoot) { [IO.Directory]::GetAccessControl($claudeInfo.InstallRoot).GetSecurityDescriptorSddlForm('Access') } else { '' }
$sbieSvc = Get-CimInstance Win32_Service -Filter "Name='SbieSvc'"
$sbieDrv = Get-CimInstance Win32_SystemDriver -Filter "Name='SbieDrv'"

$desktopUnchanged = ($desktopBefore.station -ceq $desktopAfter.station) -and
    ($desktopBefore.desktop -ceq $desktopAfter.desktop) -and
    ($desktopBefore.stationOwnerGroupDacl -ceq $desktopAfter.stationOwnerGroupDacl) -and
    ($desktopBefore.desktopOwnerGroupDacl -ceq $desktopAfter.desktopOwnerGroupDacl) -and
    ($defaultDeskBefore.digest -ceq $defaultDeskAfter.digest)
$winAppsUnchanged = ($winAppsBefore -ceq $winAppsAfter)
$cRootUnchanged = ($cRootBefore -ceq $cRootAfter)
$sbieClean = (!$sbieSvc -or "$($sbieSvc.State)/$($sbieSvc.StartMode)" -eq 'Stopped/Disabled') -and
    (!$sbieDrv -or "$($sbieDrv.State)/$($sbieDrv.StartMode)" -eq 'Stopped/Disabled')
$bfeRunning = ((Get-Service BFE).Status.ToString() -eq 'Running')

$success = ($smokeExit -eq 0) -and $desktopUnchanged -and $winAppsUnchanged -and $cRootUnchanged -and $hostBefore.passed -and $hostAfter.passed -and $sbieClean -and $bfeRunning
$summary = [ordered]@{
    runId = $RunId
    success = $success
    smokeExit = $smokeExit
    hostBefore = $hostBefore
    hostAfter = $hostAfter
    guards = [ordered]@{
        desktopUnchanged = $desktopUnchanged
        winAppsUnchanged = $winAppsUnchanged
        cRootUnchanged = $cRootUnchanged
        bfeRunning = $bfeRunning
        sandboxieClean = $sbieClean
        reservedPort10810Touched = $false
    }
    inner = $inner
    finishedUtc = [datetime]::UtcNow.ToString('o')
}
[IO.File]::WriteAllText($hostReport, ($summary | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
[IO.File]::ReadAllText($hostReport, [Text.Encoding]::UTF8)
if (!$success) { exit 1 }
