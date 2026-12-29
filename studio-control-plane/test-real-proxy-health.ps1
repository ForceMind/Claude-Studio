[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$BinDir,
    [Parameter(Mandatory)][string]$ReportDir,
    [switch]$UpstreamExitOnly,
    [switch]$PrivacyOnly,
    [switch]$DenyPathsOnly,
    [switch]$ChildGrantOnly,
    [switch]$PathGuardOnly,
    [switch]$DefaultDenyOnly,
    [switch]$MinimalPolicyOnly,
    [Parameter(DontShow)][ValidatePattern('^[a-f0-9]{32}$')][string]$RunId,
    [Parameter(DontShow)][ValidatePattern('^S-1-[0-9-]+$')][string]$InitiatingSid
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (@(@($UpstreamExitOnly,$PrivacyOnly,$DenyPathsOnly,$ChildGrantOnly,$PathGuardOnly,$DefaultDenyOnly,$MinimalPolicyOnly) | Where-Object { $_.IsPresent }).Count -gt 1) {
    throw 'Select only one scenario.'
}
if ($PSVersionTable.PSEdition -ne 'Desktop' -or ![Environment]::Is64BitProcess) {
    throw 'Run in x64 Windows PowerShell 5.1.'
}

function Get-LocalDirectory([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path -match '["\r\n]') { throw "Expected an absolute local directory: $Path" }
    $full = [IO.Path]::GetFullPath($Path)
    $item = Get-Item -LiteralPath $full -Force
    if (!$item.PSIsContainer) { throw "Expected a directory: $full" }
    for ($parent = $item; $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse path rejected: $full" }
    }
    return $item.FullName
}

$BinDir = Get-LocalDirectory $BinDir
$ReportDir = Get-LocalDirectory $ReportDir
if (!(Split-Path -Parent $BinDir) -or !(Split-Path -Parent $ReportDir)) { throw 'Use dedicated build and report directories.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $hostSid = $identity.User.Value
    $isAdmin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} finally { $identity.Dispose() }

if (!$RunId) { $RunId = [guid]::NewGuid().ToString('N') }
$hostReport = Join-Path $ReportDir "real-proxy-host-$RunId.json"
if (!$isAdmin) {
    if ($InitiatingSid) { throw 'The elevated runner did not receive administrator rights.' }
    $psExe = Join-Path $PSHOME 'powershell.exe'
    $elevatedArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -BinDir "{1}" -ReportDir "{2}" -RunId {3} -InitiatingSid {4}' -f `
        $PSCommandPath, $BinDir.TrimEnd('\'), $ReportDir.TrimEnd('\'), $RunId, $hostSid
    if ($UpstreamExitOnly) { $elevatedArgs += ' -UpstreamExitOnly' }
    if ($PrivacyOnly) { $elevatedArgs += ' -PrivacyOnly' }
    if ($DenyPathsOnly) { $elevatedArgs += ' -DenyPathsOnly' }
    if ($ChildGrantOnly) { $elevatedArgs += ' -ChildGrantOnly' }
    if ($PathGuardOnly) { $elevatedArgs += ' -PathGuardOnly' }
    if ($DefaultDenyOnly) { $elevatedArgs += ' -DefaultDenyOnly' }
    if ($MinimalPolicyOnly) { $elevatedArgs += ' -MinimalPolicyOnly' }
    $child = Start-Process -FilePath $psExe -ArgumentList $elevatedArgs -Verb RunAs -WindowStyle Hidden -PassThru
    try {
        $child.WaitForExit()
        $exitCode = $child.ExitCode
    } finally { $child.Dispose() }
    if (!(Test-Path -LiteralPath $hostReport -PathType Leaf)) { throw "Elevated runner exited $exitCode without a host report." }
    Get-Content -Raw -LiteralPath $hostReport
    if ($exitCode -ne 0) { throw "Elevated runner exited $exitCode. See $hostReport." }
    return
}
if ($InitiatingSid -and $InitiatingSid -cne $hostSid) { throw 'UAC must elevate the initiating administrator account.' }
if (Test-Path -LiteralPath $hostReport) { throw 'Host report already exists for this run.' }

$programData = Get-LocalDirectory ([Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData))
$receiptRoot = Join-Path $programData "ClaudeStudioProxyHealth-$RunId"
$manifestDir = Join-Path $receiptRoot 'wfp'
$stage = Join-Path $programData "ClaudeStudioNetworkTwin-$RunId"
$target = Join-Path $stage 'NetworkTwin.exe'
$accounts = [ordered]@{}
$trustedSids = @($hostSid, 'S-1-5-18', 'S-1-5-32-544')
$hostListener = $null
$hostOld = $null
$lease = $null
$receiptRootCreated = $false
$stageCreated = $false
$backendEntered = $false
$privacyFixtures = [ordered]@{}
$pathGuardState = [ordered]@{}
$trace = $null
$profileRoot = $null
$runStartedUtc = [datetime]::UtcNow
$report = [ordered]@{
    runId = $RunId
    startedUtc = $runStartedUtc.ToString('o')
    success = $false
    integrationPassed = $false
    inputSha256 = [ordered]@{}
    preflight = [ordered]@{}
    host = [ordered]@{}
    cleanup = [ordered]@{ errors = @(); accounts = [ordered]@{} }
}

function Write-NewJson([string]$Path, $Value) {
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes(($Value | ConvertTo-Json -Depth 12))
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
}

function Assert-LabAcl([string]$Path, [string[]]$Readers, [bool]$Directory) {
    $acl = Get-Acl -LiteralPath $Path
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    $expected = @($trustedSids) + @($Readers)
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trustedSids -or
        $acl.AreAccessRulesProtected -ne $Directory -or $rules.Count -ne $expected.Count) { throw "Unexpected fixture ACL: $Path" }
    foreach ($sid in $expected) {
        $ace = @($rules | Where-Object { $_.IdentityReference.Value -ceq $sid })
        $rights = if ($sid -in $trustedSids) { 'FullControl' } else { 'ReadAndExecute, Synchronize' }
        if ($ace.Count -ne 1 -or $ace[0].AccessControlType -ne 'Allow' -or
            $ace[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]$rights) { throw "Unexpected fixture ACL: $Path" }
    }
}

function New-LabDirectory([string]$Path, [string[]]$Readers = @()) {
    if ($Path -notin @($receiptRoot, $manifestDir, $stage) -or (Test-Path -LiteralPath $Path)) { throw "Unexpected fixture path: $Path" }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in (@($trustedSids) + @($Readers))) {
        $rights = if ($sid -in $trustedSids) { 'FullControl' } else { 'ReadAndExecute' }
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid), $rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    [void][IO.Directory]::CreateDirectory($Path, $acl)
}

function Remove-LabDirectory([string]$Path, [string[]]$Readers = @()) {
    $actual = Get-LocalDirectory $Path
    if ($actual -ine $Path -or $actual -notin @($receiptRoot, $manifestDir, $stage) -or
        $actual -in @($BinDir, $ReportDir)) { throw "Fixture removal refused: $Path" }
    Assert-LabAcl $actual $Readers $true
    $files = @(Get-ChildItem -LiteralPath $actual -Force)
    foreach ($file in $files) {
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Unexpected fixture entry: $($file.FullName)"
        }
    }
    foreach ($file in $files) { [IO.File]::Delete($file.FullName) }
    [IO.Directory]::Delete($actual, $false)
    if (Test-Path -LiteralPath $actual) { throw "Fixture directory remains: $actual" }
}

function Read-Sandboxie {
    $service = Get-CimInstance Win32_Service -Filter "Name = 'SbieSvc'"
    $driver = Get-CimInstance Win32_SystemDriver -Filter "Name = 'SbieDrv'"
    return [ordered]@{
        service = if ($service) { "$($service.State)/$($service.StartMode)" } else { 'Absent' }
        driver = if ($driver) { "$($driver.State)/$($driver.StartMode)" } else { 'Absent' }
        processCount = @(Get-Process | Where-Object { $_.ProcessName -in @('SbieSvc', 'SbieCtrl', 'SandMan', 'SbieIni', 'SbieMsg', 'SbieRpcSs') }).Count
    }
}

function Get-RegistryValue([string]$Path, [string]$Name) {
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($Path, $false)
    if (!$key) { return $null }
    try { return $key.GetValue($Name) } finally { $key.Dispose() }
}

function Get-ProjectAclReceiptCount {
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("SOFTWARE\ClaudeStudioSandbox\ProjectAcl\$hostSid", $false)
    if (!$key) { return 0 }
    try { return $key.ValueCount + $key.SubKeyCount } finally { $key.Dispose() }
}

function Get-LabProfile($Account) {
    $profileList = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList'
    $cim = Get-CimInstance Win32_UserProfile -Filter "SID = '$($Account.sid)'"
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("$profileList\$($Account.sid)", $false)
    $hasProfileKey = $null -ne $key
    $path = $null
    if ($key) {
        try { $path = $key.GetValue('ProfileImagePath') } finally { $key.Dispose() }
    }
    if ($cim -or $hasProfileKey) {
        if (!$cim -or !$path -or $cim.Special -or $cim.SID -cne $Account.sid -or
            $cim.LocalPath -ine $Account.profilePath -or $path -ine $Account.profilePath -or
            (Get-LocalDirectory $path) -ine $Account.profilePath) { throw "Profile SID/path mismatch for $($Account.name)." }
    } elseif (Test-Path -LiteralPath $Account.profilePath) { throw "Profile path has no matching SID: $($Account.profilePath)" }
    return $cim
}

function Get-TestProcesses {
    $sidList = @($accounts.Values | ForEach-Object { $_.sid })
    $fixtureImages = @($target, (Join-Path $BinDir 'StudioProxyOwner.exe'))
    foreach ($account in $accounts.Values) {
        $fixtureImages += Join-Path $account.work "sealed\Studio$($account.space)Layer1.exe"
        $fixtureImages += Join-Path $account.work "sealed\Studio$($account.space)Layer2.exe"
    }
    $processFilter = "Name = 'NetworkTwin.exe' OR Name = 'StudioProxyOwner.exe' OR Name = 'StudioALayer1.exe' OR Name = 'StudioALayer2.exe' OR Name = 'StudioBLayer1.exe' OR Name = 'StudioBLayer2.exe'"
    if ($sidList.Count) { $processFilter += " OR Name = 'cmd.exe'" }
    foreach ($process in @(Get-CimInstance Win32_Process -Filter $processFilter)) {
        if ($process.ExecutablePath -in $fixtureImages) { $process.ProcessId; continue }
        if ($process.ExecutablePath -and $process.Name -ine 'cmd.exe') { continue }
        if ($process.Name -ieq 'cmd.exe' -and $process.CreationDate.ToUniversalTime() -lt $runStartedUtc) { continue }
        try {
            $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
            if ($owner.ReturnValue -ne 0) { throw 'GetOwnerSid failed.' }
            if ($owner.Sid -in $sidList) { $process.ProcessId }
        } catch {
            $again = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.ProcessId)"
            if ($again -and $again.CreationDate -eq $process.CreationDate) {
                throw "Could not read fixture candidate process $($process.ProcessId)."
            }
        }
    }
}

function Read-HostContinuity([byte]$Marker) {
    $fresh = Open-GatePair $hostListener
    try {
        $oldOk = Send-GateMarker $hostOld $Marker
        $newOk = Send-GateMarker $fresh ($Marker + 1)
        $dns = [StudioProxyLabHostIo]::ProbeDns()
        return [ordered]@{
            utc = [datetime]::UtcNow.ToString('o')
            oldConnection = $hostOld.client.LocalEndPoint.ToString()
            freshConnection = $fresh.client.LocalEndPoint.ToString()
            oldTcp = $oldOk
            freshTcp = $newOk
            dnsQuery = 'example.com.'
            dnsStatus = $dns
            passed = $oldOk -and $newOk -and $dns -eq 0
        }
    } finally { Close-GatePair $fresh }
}

try {
    foreach ($file in @('ClaudeStudioControlPlane.exe', 'RealProxyIntegration.dll', 'NetworkTwin.exe',
        'StudioLayer1Psec.exe', 'StudioLayer2DesktopHost.exe', 'StudioProxyOwner.exe')) {
        $item = Get-Item -LiteralPath (Join-Path $BinDir $file) -Force
        if ($item.PSIsContainer -or $item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected build input: $file" }
        $report.inputSha256[$file] = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
    }
    $controlPlane = [Reflection.Assembly]::LoadFrom((Join-Path $BinDir 'ClaudeStudioControlPlane.exe'))
    $integration = [Reflection.Assembly]::LoadFrom((Join-Path $BinDir 'RealProxyIntegration.dll'))
    $runMethod = $integration.GetType('RealProxyIntegration', $true).GetMethod('Run')
    if (!$runMethod -or $runMethod.GetParameters().Count -ne 6) { throw 'Rebuild the simulator test runner before running.' }
    if ($DenyPathsOnly -or $ChildGrantOnly -or $PathGuardOnly -or $DefaultDenyOnly -or $MinimalPolicyOnly) {
        $fileEntry = if ($MinimalPolicyOnly) { 'RunMinimalPolicy' } elseif ($DefaultDenyOnly) { 'RunDefaultDeny' } elseif ($PathGuardOnly) { 'RunPathGuard' } elseif ($ChildGrantOnly) { 'RunChildGrant' } else { 'RunDenyPaths' }
        if (!$integration.GetType('RealProxyIntegration', $true).GetMethod($fileEntry)) { throw 'Rebuild the file deny lab first.' }
        . (Join-Path $PSScriptRoot 'tests\PrivacyFixtures.ps1')
        $report.scenario = if ($MinimalPolicyOnly) { 'minimal-policy-multidrive-child' } elseif ($DefaultDenyOnly) { 'drive-root-default-deny' } elseif ($PathGuardOnly) { 'path-alias-reparse-guard' } elseif ($ChildGrantOnly) { 'denied-parent-child-grant' } else { 'explicit-file-deny-cold' }
    } elseif ($PrivacyOnly) {
        if (!$integration.GetType('RealProxyIntegration', $true).GetMethod('RunPrivacy')) { throw 'Rebuild the privacy lab first.' }
        . (Join-Path $PSScriptRoot 'tests\PrivacyFixtures.ps1')
        . (Join-Path (Split-Path $PSScriptRoot -Parent) 'mock-desktop\windows-lab-dns-trace.ps1')
        if ((Get-LabDnsServicePid) -le 0) { throw 'Missing DNS Client positive control.' }
        $report.scenario = 'privacy'
    }
    $backendType = $controlPlane.GetType('ClaudeStudio.ControlPlane.RealDesktopPsecBackend', $true)
    if (!$backendType.GetMethod('RecoverLabRules', [type[]]@([string]))) { throw 'Expected the test-build WFP recovery entry point.' }
    $flags = [Reflection.BindingFlags]'NonPublic,Static'
    $lease = $controlPlane.GetType('ClaudeStudio.ControlPlane.RegistryAclReceipts', $true).GetMethod('Claim', $flags).Invoke($null, $null)
    $report.preflight.projectAclReceiptCount = Get-ProjectAclReceiptCount
    if ($report.preflight.projectAclReceiptCount -ne 0) { throw 'Existing ProjectAcl recovery receipts must be preserved.' }
    $report.preflight.sandboxie = Read-Sandboxie
    if ($report.preflight.sandboxie.service -notin @('Stopped/Disabled', 'Absent') -or
        $report.preflight.sandboxie.driver -notin @('Stopped/Disabled', 'Absent') -or
        $report.preflight.sandboxie.processCount -ne 0) { throw 'Sandboxie preflight failed.' }
    $report.preflight.bfe = (Get-Service -Name BFE).Status.ToString()
    if ($report.preflight.bfe -ne 'Running') { throw 'Base Filtering Engine is unavailable.' }
    $wfpReader = [StudioLabWfp]::new()
    $wfpReader.Dispose()
    $report.preflight.desktop = [StudioReadDesktop]::Read()
    $report.preflight.defaultDesktop = [StudioPsecGuardHost]::ReadDefaultDesktopDigest()
    if ($report.preflight.desktop.station -ine 'WinSta0' -or $report.preflight.desktop.desktop -ine 'Default' -or
        !$report.preflight.defaultDesktop.readable) { throw 'Expected the interactive WinSta0\Default desktop.' }

    $profileRoot = Get-LocalDirectory (Get-RegistryValue 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList' 'ProfilesDirectory')
    $provisioner = [ClaudeStudio.ControlPlane.SpaceAccountProvisioner]
    $getProfile = $provisioner.GetMethod('ProfileDirectory', $flags)
    $guardType = [StudioPsecGuardHost]
    $seedToken = $guardType.GetMethod('AcquireOwnedSeedToken', $flags)
    $loadProfile = $guardType.GetMethod('LoadOwnedProfile', $flags)
    if (!$getProfile -or !$seedToken -or !$loadProfile) { throw 'Expected the SID-bound lab account helpers.' }
    foreach ($space in @('A', 'B')) {
        $name = 'CSProxy' + $space + $RunId.Substring(0, 12)
        if ($provisioner::UserExists($name) -or (Test-Path -LiteralPath (Join-Path $profileRoot $name))) {
            throw "Temporary account or profile path is already occupied: $name"
        }
    }

    . (Join-Path (Split-Path $PSScriptRoot -Parent) 'mock-desktop\windows-lab-bind-gate.ps1') -FunctionsOnly
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class StudioProxyLabHostIo {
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
    for ($attempt = 0; $attempt -lt 12 -and !$hostListener; $attempt++) {
        $socket = New-GateSocket
        try {
            [StudioProxyLabHostIo]::NoInherit($socket.Handle)
            $socket.ExclusiveAddressUse = $true
            $socket.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback, (Get-Random -Minimum 49152 -Maximum 65536)))
            $socket.Listen(4)
            $hostListener = $socket
        } catch [Net.Sockets.SocketException] {
            if ($_.Exception.SocketErrorCode -notin @('AddressAlreadyInUse', 'AccessDenied')) { throw }
        } finally { if (!$hostListener) { $socket.Dispose() } }
    }
    if (!$hostListener) { throw 'Could not bind a temporary host canary port.' }
    $hostOld = Open-GatePair $hostListener
    [StudioProxyLabHostIo]::NoInherit($hostOld.client.Handle)
    [StudioProxyLabHostIo]::NoInherit($hostOld.server.Handle)
    $report.host.before = Read-HostContinuity 41
    if (!$report.host.before.passed) { throw 'Host continuity baseline failed.' }
    if (@(Get-TestProcesses).Count -ne 0) { throw 'The supplied fixture binaries already have running processes.' }

    New-LabDirectory $receiptRoot
    $receiptRootCreated = $true
    Assert-LabAcl $receiptRoot @() $true
    New-LabDirectory $manifestDir
    Assert-LabAcl $manifestDir @() $true
    $report.preflight.accounts = [ordered]@{}
    foreach ($space in @('A', 'B')) {
        $name = 'CSProxy' + $space + $RunId.Substring(0, 12)
        $profilePath = Join-Path $profileRoot $name
        $account = @{
            space = $space; name = $name; profilePath = $profilePath; sid = $null
            work = Join-Path $profilePath "AppData\Local\Temp\ClaudeStudioProxyHealth-$RunId"
            orig = [IntPtr]::Zero; copy = [IntPtr]::Zero; profile = [IntPtr]::Zero
        }
        $password = $provisioner::GenerateRandomStrongPassword()
        $account.sid = $provisioner::CreateStandardSpaceAccount($name, $password, "Proxy health lab $RunId")
        $accounts[$space] = $account
        Write-NewJson (Join-Path $receiptRoot "account-$space.json") @{ name = $name; sid = $account.sid; profilePath = $profilePath }
        $securePassword = $provisioner::ToSecureString($password)
        $password = $null
        try { $account.orig = $seedToken.Invoke($null, @($name, $securePassword, $account.sid)) } finally { $securePassword.Dispose() }
        $account.profile = $loadProfile.Invoke($null, @($account.orig, $name, $account.sid))
        $tokenHome = $getProfile.Invoke($null, @($account.orig))
        if ($tokenHome -ine $profilePath -or !(Get-LabProfile $account)) { throw "Profile does not match the token for space $space." }
        $tokenIdentity = [Security.Principal.WindowsIdentity]::new($account.orig)
        try {
            $tokenSids = @($tokenIdentity.Groups | ForEach-Object { $_.Value })
            if ($tokenIdentity.User.Value -cne $account.sid -or 'S-1-5-32-545' -notin $tokenSids -or 'S-1-5-32-544' -in $tokenSids) {
                throw "Expected the temporary standard Users token for space $space."
            }
        } finally { $tokenIdentity.Dispose() }
        $report.preflight.accounts[$space] = @{ sid = $account.sid; profilePath = $profilePath; standardToken = $true }
        $account.copy = $guardType::DuplicateHardened($account.orig, $hostSid)
    }

    $stageReaders = @($accounts['A'].sid, $accounts['B'].sid, 'S-1-15-2-1')
    New-LabDirectory $stage $stageReaders
    $stageCreated = $true
    Assert-LabAcl $stage $stageReaders $true
    [IO.File]::Copy((Join-Path $BinDir 'NetworkTwin.exe'), $target, $false)
    Assert-LabAcl $target $stageReaders $false
    if ((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -cne $report.inputSha256['NetworkTwin.exe']) {
        throw 'NetworkTwin staging hash mismatch.'
    }

    $specs = @{}
    foreach ($account in $accounts.Values) {
        $spec = [ClaudeStudio.ControlPlane.RealDesktopSpaceSpec]::new()
        $spec.Space = [ClaudeStudio.ControlPlane.SpaceId]$account.space
        $spec.AccountName = $account.name
        $spec.AccountSid = $account.sid
        $spec.HostSid = $hostSid
        $spec.UserHomeDir = $account.profilePath
        $spec.WorkRootDir = $account.work
        $spec.TargetDesktopExe = $target
        $spec.SharedAppReadOnlyDir = $stage
        $spec.OrigToken = $account.orig
        $spec.CopyToken = $account.copy
        if ($account.space -ceq 'A') {
            $spec.UiLanguage = 'zh-CN'; $spec.EnvLang = 'zh_CN.UTF-8'; $spec.EnvTimezone = 'Asia/Shanghai'
        } else {
            $spec.UiLanguage = 'en-US'; $spec.EnvLang = 'en_US.UTF-8'; $spec.EnvTimezone = 'America/Los_Angeles'
        }
        $specs[$account.space] = $spec
    }
    if ((Get-ProjectAclReceiptCount) -ne 0) { throw 'ProjectAcl receipts appeared after preflight.' }
    if (Test-Path -LiteralPath (Join-Path ([IO.Path]::GetTempPath()) "ClaudeStudioTwinPreview-$PID")) {
        throw 'An existing preview directory uses this controller PID.'
    }
    if ($DenyPathsOnly -or $ChildGrantOnly -or $PathGuardOnly -or $DefaultDenyOnly -or $MinimalPolicyOnly) {
        $extRoot = if ($DefaultDenyOnly -or $MinimalPolicyOnly) { Join-Path (Split-Path -Parent $ReportDir) "ext-drive-$RunId" } else { '' }
        New-PrivacyFixtures -DenyPaths:$DenyPathsOnly -ChildGrant:$ChildGrantOnly -PathGuard:$PathGuardOnly -DefaultDeny:$DefaultDenyOnly -MinimalPolicy:$MinimalPolicyOnly -ExtRoot:$extRoot
        if ($PathGuardOnly) { New-PathGuardLinks }
        if ($DefaultDenyOnly -or $MinimalPolicyOnly) { New-DefaultDenyLinks }
        $report.preflight.privacyAclReadbacks = $privacyFixtures.Count
        $report.preflight.matchedAclPairs = Assert-MatchedFileAcls
        $pairCount = if ($DefaultDenyOnly -or $MinimalPolicyOnly) { 13 } elseif ($ChildGrantOnly -or $PathGuardOnly) { 10 } else { 3 }
        if ($report.preflight.matchedAclPairs -ne $pairCount) { throw 'Missing ACL comparison before test.' }
        $backendEntered = $true
        if ($MinimalPolicyOnly) {
            $report.integrationPassed = [RealProxyIntegration]::RunMinimalPolicy($specs['A'], $specs['B'], $BinDir,
                $manifestDir, $ReportDir, $RunId, $extRoot)
        } elseif ($DefaultDenyOnly) {
            $report.integrationPassed = [RealProxyIntegration]::RunDefaultDeny($specs['A'], $specs['B'], $BinDir,
                $manifestDir, $ReportDir, $RunId, $extRoot)
        } elseif ($PathGuardOnly) {
            $report.integrationPassed = [RealProxyIntegration]::RunPathGuard($specs['A'], $specs['B'], $BinDir,
                $manifestDir, $ReportDir, $RunId)
        } elseif ($ChildGrantOnly) {
            $report.integrationPassed = [RealProxyIntegration]::RunChildGrant($specs['A'], $specs['B'], $BinDir,
                $manifestDir, $ReportDir, $RunId)
        } else {
            $report.integrationPassed = [RealProxyIntegration]::RunDenyPaths($specs['A'], $specs['B'], $BinDir,
                $manifestDir, $ReportDir, $RunId)
        }
        $report.cleanup.matchedAclPairs = Assert-MatchedFileAcls
        if ($report.cleanup.matchedAclPairs -ne $pairCount) { throw 'Missing ACL comparison after test.' }
    } elseif ($PrivacyOnly) {
        New-PrivacyFixtures
        $report.preflight.privacyAclReadbacks = $privacyFixtures.Count
        $trace = Start-LabDnsTrace -RunDirectory $receiptRoot -Prefix ('studio-' + $RunId.Substring(0, 16)) -AccountMatch
        $backendEntered = $true
        $report.integrationPassed = [RealProxyIntegration]::RunPrivacy($specs['A'], $specs['B'], $BinDir,
            $manifestDir, $ReportDir, $RunId, $privacyFixtures['host'].directory)
    } else {
        $backendEntered = $true
        $report.integrationPassed = [RealProxyIntegration]::Run($specs['A'], $specs['B'], $BinDir, $manifestDir, $ReportDir, $UpstreamExitOnly.IsPresent)
    }
} catch {
    $report.error = $_.Exception.ToString()
} finally {
    if ($trace) {
        try {
            $observed = Stop-LabDnsTrace -Trace $trace -MeasureLoss
            $report.cleanup.traceStopped = $observed.stopped
            $report.cleanup.traceFileRemoved = !(Test-Path -LiteralPath $trace.file)
            $report.dns = Get-PrivacyDnsEvidence $trace $observed
            if (!$report.dns.passed -or !$report.cleanup.traceStopped -or !$report.cleanup.traceFileRemoved) {
                $report.integrationPassed = $false
            }
        } catch {
            $report.integrationPassed = $false
            $report.dnsError = $_.Exception.Message
            $active = & logman.exe query $trace.name -ets 2>&1
            if ($LASTEXITCODE -eq 0) {
                $stop = & logman.exe stop $trace.name -ets 2>&1
                if ($LASTEXITCODE -ne 0) { $report.cleanup.errors += 'Temporary DNS trace did not stop.' }
            }
            try {
                if (Test-Path -LiteralPath $trace.file) { [IO.File]::Delete($trace.file) }
            } catch { $report.cleanup.errors += $_.Exception.Message }
        }
    }
    $processesStopped = !$backendEntered
    if ($backendEntered -or $accounts.Count) {
        try {
            $report.cleanup.remainingPids = @(Get-TestProcesses)
            if ($report.cleanup.remainingPids.Count) {
                $processesStopped = $false
                throw 'Fixture processes remain. Recovery was deferred.'
            }
            $processesStopped = $true
            if ($backendEntered) {
                Assert-LabAcl (Get-LocalDirectory $manifestDir) @() $true
                [ClaudeStudio.ControlPlane.RealDesktopPsecBackend]::RecoverLabRules($manifestDir)
                $report.cleanup.wfpReadback = $true
            }
        } catch {
            if (!$report.cleanup.Contains('remainingPids')) { $processesStopped = $false }
            $report.cleanup.errors += $_.Exception.Message
        }
    }
    if ($processesStopped -and $privacyFixtures.Count) {
        try { Remove-PrivacyFixtures } catch { $report.cleanup.errors += $_.Exception.Message }
    }
    foreach ($account in $accounts.Values) {
        try {
            if ($account.profile -ne [IntPtr]::Zero) { [StudioPsecGuardHost]::UnloadLabProfile($account.orig, $account.profile) }
        } catch { $report.cleanup.errors += $_.Exception.Message }
        finally {
            [StudioPsecGuardHost]::CloseToken($account.copy)
            [StudioPsecGuardHost]::CloseToken($account.orig)
        }
        if (!$processesStopped) { continue }
        try {
            for ($attempt = 0; $attempt -lt 5; $attempt++) {
                $profile = Get-LabProfile $account
                if (!$profile -or !$profile.Loaded) { break }
                Start-Sleep -Milliseconds 200
            }
            if ($profile -and $profile.Loaded) { throw "Temporary profile still loaded: $($account.name)" }
            if ($provisioner::ResolveUserSid($account.name) -cne $account.sid) { throw "Account SID changed: $($account.name)" }
            $provisioner::DeleteStandardSpaceAccountAndProfile($account.name, $account.sid)
            $accountGone = !$provisioner::UserExists($account.name) -and !@(Get-LocalUser | Where-Object { $_.SID.Value -ceq $account.sid }).Count
            $profileGone = !(Get-LabProfile $account) -and !(Test-Path -LiteralPath "Registry::HKEY_USERS\$($account.sid)") -and
                !(Test-Path -LiteralPath "Registry::HKEY_USERS\$($account.sid)_Classes")
            $report.cleanup.accounts[$account.space] = @{ accountGone = $accountGone; profileGone = $profileGone }
            if (!$accountGone -or !$profileGone) { throw "Temporary account or profile remains: $($account.name)" }
        } catch { $report.cleanup.errors += $_.Exception.Message }
    }
    if ($stageCreated -and $processesStopped) {
        try { Remove-LabDirectory $stage $stageReaders; $report.cleanup.stagingRemoved = $true }
        catch { $report.cleanup.errors += $_.Exception.Message }
    }
    if ($hostOld) {
        try {
            $report.host.after = Read-HostContinuity 91
            if (!$report.host.after.passed) { throw 'Host continuity after rollback failed.' }
        } catch { $report.cleanup.errors += $_.Exception.Message }
        finally {
            try { Close-GatePair $hostOld } catch { $report.cleanup.errors += $_.Exception.Message }
        }
    }
    if ($hostListener) { $hostListener.Dispose() }
    if ($lease) {
        try {
            $report.cleanup.projectAclReceiptCount = Get-ProjectAclReceiptCount
            $report.cleanup.sandboxie = Read-Sandboxie
            $report.cleanup.bfe = (Get-Service -Name BFE).Status.ToString()
            if ($report.preflight.Contains('bfe') -and $report.cleanup.bfe -ne $report.preflight.bfe) {
                throw 'Base Filtering Engine state changed during the run.'
            }
            if ($report.preflight.Contains('sandboxie') -and
                ($report.cleanup.sandboxie | ConvertTo-Json -Compress) -cne ($report.preflight.sandboxie | ConvertTo-Json -Compress)) {
                throw 'Sandboxie state changed during the run.'
            }
            if ($report.preflight.Contains('desktop') -and $report.preflight.Contains('defaultDesktop')) {
                $desktop = [StudioReadDesktop]::Read()
                $defaultDesktop = [StudioPsecGuardHost]::ReadDefaultDesktopDigest()
                $report.cleanup.desktopUnchanged = $defaultDesktop.readable -and $defaultDesktop.digest -ceq $report.preflight.defaultDesktop.digest -and
                    ($desktop | ConvertTo-Json -Compress) -ceq ($report.preflight.desktop | ConvertTo-Json -Compress)
                if (!$report.cleanup.desktopUnchanged) { throw 'Window station or desktop ACL changed.' }
            }
            if ($report.cleanup.projectAclReceiptCount -ne $report.preflight.projectAclReceiptCount) { throw 'ProjectAcl receipts changed.' }
        } catch { $report.cleanup.errors += $_.Exception.Message }
        finally { $lease.Dispose() }
    }
    if ($receiptRootCreated -and !$report.cleanup.errors.Count) {
        try {
            if (Test-Path -LiteralPath $manifestDir) { Remove-LabDirectory $manifestDir }
            Remove-LabDirectory $receiptRoot
            $report.cleanup.manifestRemoved = $true
        }
        catch { $report.cleanup.errors += $_.Exception.Message }
    }
    if ($receiptRootCreated -and (Test-Path -LiteralPath $receiptRoot)) { $report.cleanup.retainedReceiptRoot = $receiptRoot }
    if ($receiptRootCreated -and (Test-Path -LiteralPath $manifestDir)) { $report.cleanup.retainedManifestDir = $manifestDir }
    $report.success = $report.integrationPassed -and !$report.Contains('error') -and !$report.cleanup.errors.Count
    $report.finishedUtc = [datetime]::UtcNow.ToString('o')
    Write-NewJson $hostReport $report
}

Get-Content -Raw -LiteralPath $hostReport
if (!$report.success) { throw "Real proxy health integration failed. See $hostReport." }
