# Loaded only by the real privacy and file-deny labs in Windows PowerShell 5.1.
# Parents precede children. Removal walks the same fixed paths in reverse.
$childGrantLayout = [ordered]@{
    unmounted = 'unmounted'; unmountedB = 'unmountedB'
    parent = 'parent'
    onlyA = 'parent\onlyA'; onlyB = 'parent\onlyB'; shared = 'parent\shared'
    onlyASrc = 'parent\onlyA\src'; onlyBSrc = 'parent\onlyB\src'; sharedSrc = 'parent\shared\src'
    'onlyA-backup' = 'parent\onlyA-backup'; 'onlyB-backup' = 'parent\onlyB-backup'
    backupSrc = 'parent\onlyA-backup\src'
}

function Get-ChildGrantDirectory([string]$Key) {
    if (!$childGrantLayout.Contains($Key)) { throw 'Unknown child grant fixture.' }
    Join-Path $programData ("ClaudeStudioPrivacy-$RunId-" + $childGrantLayout[$Key])
}

function Get-ChildGrantControl([string]$Key) {
    if ($Key -in 'unmountedB','onlyB','onlyBSrc','onlyB-backup','extAllowedB') { return 'unmountedB' }
    return 'unmounted'
}

function Get-PrivacyAclRows($Acl) {
    $Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
        '{0}:{1}:{2}:{3}:{4}' -f $_.IdentityReference.Value, $_.AccessControlType, [int]$_.FileSystemRights, $_.InheritanceFlags, $_.PropagationFlags
    } | Sort-Object
}

function New-PrivacyFixtures {
    param([switch]$DenyPaths, [switch]$ChildGrant, [switch]$PathGuard, [switch]$DefaultDeny, [switch]$MinimalPolicy, [string]$ExtRoot = '')
    if ($MinimalPolicy) {
        $keys = @($childGrantLayout.Keys) + @('extDenied','extAllowedA','extAllowedB','psecRoOnly')
    } elseif ($DefaultDeny) {
        $keys = @($childGrantLayout.Keys) + @('extDenied','extAllowedA','extAllowedB')
    } elseif ($ChildGrant -or $PathGuard) {
        $keys = @($childGrantLayout.Keys)
    } elseif ($DenyPaths) {
        $keys = 'onlyA','onlyB','shared','unmounted','denied','unmountedB','deniedB','protected'
    } else {
        $keys = 'host','onlyA','onlyB','shared','unmounted'
        $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
        $hostTemp = Get-LocalDirectory (Join-Path $local 'Temp')
    }
    $createAcl = [ClaudeStudio.ControlPlane.NtfsSingleWriterEnforcer].GetMethod('CreateProjectAcl', $flags)
    if (!$createAcl) { throw 'Missing project ACL template.' }
    if ($DefaultDeny -or $MinimalPolicy) {
        if (!$ExtRoot) { throw 'DefaultDeny/MinimalPolicy requires ExtRoot.' }
        $extAcl = $createAcl.Invoke($null, [object[]]@([string]$hostSid, $null, [string]$accounts.A.sid, [string]$accounts.B.sid))
        [void][IO.Directory]::CreateDirectory($ExtRoot, $extAcl)
        $pathGuardState.extRoot = $ExtRoot
    }
    foreach ($key in $keys) {
        $parent = if ($key -ceq 'host') { $hostTemp } else { $programData }
        $dir = Join-Path $parent ("ClaudeStudioPrivacy-$RunId-" + $key)
        if (($DefaultDeny -or $MinimalPolicy) -and $key -in 'extDenied','extAllowedA','extAllowedB','psecRoOnly') {
            $dir = Join-Path $ExtRoot $key
            $null = Get-LocalDirectory $ExtRoot
        } elseif ($ChildGrant -or $PathGuard -or $DefaultDeny -or $MinimalPolicy) {
            $dir = Get-ChildGrantDirectory $key
            $null = Get-LocalDirectory (Split-Path -Parent $dir)
        } elseif ($key -ceq 'protected') {
            $dir = Join-Path (Get-LocalDirectory $privacyFixtures['shared'].directory) 'protected'
        }
        if (Test-Path -LiteralPath $dir) { throw 'Privacy fixture path occupied.' }
        # The unmounted controls have the same DACL as their deny counterparts.
        $template = if ($ChildGrant -or $PathGuard -or $DefaultDeny -or $MinimalPolicy) { Get-ChildGrantControl $key } else { $key }
        $writer = if ($template -in @('onlyB','unmountedB','deniedB')) { $accounts.B.sid } elseif ($template -cne 'host') { $accounts.A.sid }
        $reader = if ($template -in @('shared','protected','unmounted','denied')) { $accounts.B.sid }
                  elseif ($template -in @('unmountedB','deniedB')) { $accounts.A.sid }
        $acl = $createAcl.Invoke($null, [object[]]@([string]$hostSid, [string]$writer, [string]$reader, $null))
        if ($key -ceq 'psecRoOnly') {
            # Grant BOTH Space A and Space B Modify in NTFS so Space B's read-only enforcement is attributable solely to PSEC fs_read_only!
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                [Security.Principal.SecurityIdentifier]::new($accounts.B.sid),
                [Security.AccessControl.FileSystemRights]::Modify, 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        }
        if ($key -ceq 'host') {
            $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new('S-1-15-2-1'))
        }
        $marker = Join-Path $dir "privacy-$RunId.test"
        $receipt = [ordered]@{ directory = $dir; marker = $marker; original = 'absent'; acl = @(Get-PrivacyAclRows $acl) }
        Write-NewJson (Join-Path $receiptRoot "privacy-$key.json") $receipt
        [void][IO.Directory]::CreateDirectory($dir, $acl)
        $privacyFixtures[$key] = $receipt
        if ((Get-LocalDirectory $dir) -ine $dir) { throw 'Unexpected fixture path.' }
        $actual = [IO.Directory]::GetAccessControl($dir)
        if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trustedSids -or
            (Compare-Object $receipt.acl @(Get-PrivacyAclRows $actual))) { throw "ACL readback failed for $key" }
        $bytes = [Text.Encoding]::ASCII.GetBytes("$RunId-$key")
        $stream = [IO.File]::Open($marker, 'CreateNew', 'Write', 'None')
        try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
        if ([IO.File]::ReadAllText($marker) -cne "$RunId-$key") { throw 'Marker readback failed.' }
    }
}

function Assert-MatchedFileAcls {
    $pairs = @(@('unmounted','denied'),@('unmountedB','deniedB'),@('shared','protected'))
    if ($ChildGrantOnly -or $PathGuardOnly -or $DefaultDenyOnly -or $MinimalPolicyOnly) {
        $pairs = @()
        $allKeys = if ($DefaultDenyOnly -or $MinimalPolicyOnly) { @($childGrantLayout.Keys) + @('extDenied','extAllowedA','extAllowedB') } else { @($childGrantLayout.Keys) }
        foreach ($key in $allKeys) {
            $control = Get-ChildGrantControl $key
            if ($key -cne $control) { $pairs += ,@($control, $key) }
        }
    }
    foreach ($pair in $pairs) {
        $left = $privacyFixtures[$pair[0]]
        $right = $privacyFixtures[$pair[1]]
        $dirA = [IO.Directory]::GetAccessControl((Get-LocalDirectory $left.directory))
        $dirB = [IO.Directory]::GetAccessControl((Get-LocalDirectory $right.directory))
        $fileA = [IO.File]::GetAccessControl($left.marker)
        $fileB = [IO.File]::GetAccessControl($right.marker)
        if (!$dirA.AreAccessRulesProtected -or !$dirB.AreAccessRulesProtected -or
            (Compare-Object $left.acl @(Get-PrivacyAclRows $dirA)) -or
            (Compare-Object $left.acl @(Get-PrivacyAclRows $dirB)) -or
            (Compare-Object @(Get-PrivacyAclRows $fileA) @(Get-PrivacyAclRows $fileB))) {
            throw "File or directory ACL mismatch for $($pair[0]) and $($pair[1])"
        }
    }
    return $pairs.Count
}

function Initialize-PathGuardNative {
    if ('StudioPathGuardNative' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class StudioPathGuardNative {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] inBuf, int inLen, IntPtr outBuf, int outLen, out uint ret, IntPtr ovl);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateHardLinkW(string fileName, string existingFileName, IntPtr reserved);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.U1)]
    static extern bool CreateSymbolicLinkW(string symlinkFileName, string targetFileName, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool RemoveDirectoryW(string path);

    public static void CreateDirSymlink(string link, string target) {
        if (!CreateSymbolicLinkW(link, target, 1)) throw new IOException("CreateSymbolicLinkW(dir) failed: " + Marshal.GetLastWin32Error());
    }
    public static void CreateFileSymlink(string link, string target) {
        if (!CreateSymbolicLinkW(link, target, 0)) throw new IOException("CreateSymbolicLinkW(file) failed: " + Marshal.GetLastWin32Error());
    }
    public static void CreateHardLink(string link, string target) {
        if (!CreateHardLinkW(link, target, IntPtr.Zero)) throw new IOException("CreateHardLinkW failed: " + Marshal.GetLastWin32Error());
    }
    public static void SetCustomReparse(string dir) {
        using (var h = CreateFileW(dir, 0x40000000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            if (h.IsInvalid) throw new IOException("Open for custom reparse failed: " + Marshal.GetLastWin32Error());
            var buf = new byte[28];
            Buffer.BlockCopy(BitConverter.GetBytes((uint)0x0000000A), 0, buf, 0, 4);
            Buffer.BlockCopy(BitConverter.GetBytes((ushort)4), 0, buf, 4, 2);
            Buffer.BlockCopy(Guid.NewGuid().ToByteArray(), 0, buf, 8, 16);
            buf[24] = 0x54; buf[25] = 0x45; buf[26] = 0x53; buf[27] = 0x54;
            uint ret;
            if (!DeviceIoControl(h, 0x000900A4, buf, buf.Length, IntPtr.Zero, 0, out ret, IntPtr.Zero))
                throw new IOException("FSCTL_SET_REPARSE_POINT failed: " + Marshal.GetLastWin32Error());
        }
    }
    public static void ClearCustomReparse(string dir) {
        using (var h = CreateFileW(dir, 0x40000000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            if (h.IsInvalid) return;
            IntPtr outBuf = Marshal.AllocHGlobal(1024);
            try {
                uint ret;
                if (!DeviceIoControl(h, 0x000900A8, null, 0, outBuf, 1024, out ret, IntPtr.Zero)) return;
                var del = new byte[24];
                Marshal.Copy(outBuf, del, 0, 24);
                del[4] = 0; del[5] = 0;
                DeviceIoControl(h, 0x000900AC, del, 24, IntPtr.Zero, 0, out ret, IntPtr.Zero);
            } finally { Marshal.FreeHGlobal(outBuf); }
        }
    }
    public static bool ExistsRaw(string path) {
        using (var h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) return !h.IsInvalid;
    }
    public static void RemoveDirLinkOnly(string path) {
        if (!ExistsRaw(path)) return;
        if (!RemoveDirectoryW(path)) throw new IOException("RemoveDirectoryW failed on " + path + ": " + Marshal.GetLastWin32Error());
    }
}
'@
}

function New-PathGuardLinks {
    Initialize-PathGuardNative
    $linksRoot = Join-Path $programData "ClaudeStudioPrivacy-$RunId-links"
    if (Test-Path -LiteralPath $linksRoot) { throw 'PathGuard links directory occupied.' }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in (@($trustedSids) + @($accounts.A.sid, $accounts.B.sid, 'S-1-15-2-1'))) {
        $rights = if ($sid -in $trustedSids) { 'FullControl' } else { 'ReadAndExecute' }
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid), $rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    [void][IO.Directory]::CreateDirectory($linksRoot, $acl)
    $pathGuardState.linksRoot = $linksRoot
    $pathGuardState.dirLinks = @()
    $pathGuardState.fileLinks = @()
    $pathGuardState.customReparse = @()
    $pathGuardState.containers = @()

    $parentDir = $privacyFixtures['parent'].directory
    $onlyADir = $privacyFixtures['onlyA'].directory
    $onlyBDir = $privacyFixtures['onlyB'].directory
    $backupDir = $privacyFixtures['onlyA-backup'].directory
    $backupMarker = $privacyFixtures['onlyA-backup'].marker
    $onlyAMarker = $privacyFixtures['onlyA'].marker
    $onlyBMarker = $privacyFixtures['onlyB'].marker

    $ephemeralTarget = Join-Path $linksRoot 'ephemeral-gone'
    [void][IO.Directory]::CreateDirectory($ephemeralTarget)

    $juncSpecs = @(
        @((Join-Path $linksRoot 'junc-to-backup'), $backupDir),
        @((Join-Path $linksRoot 'junc-to-onlyB'), $onlyBDir),
        @((Join-Path $linksRoot 'junc-to-onlyA'), $onlyADir),
        @((Join-Path $linksRoot 'junc-parent'), $parentDir),
        @((Join-Path $linksRoot 'junc-broken'), $ephemeralTarget),
        @((Join-Path $onlyADir 'escape-junc-backup'), $backupDir),
        @((Join-Path $onlyADir 'escape-junc-peer'), $onlyBDir),
        @((Join-Path $onlyBDir 'escape-junc-backup'), $backupDir),
        @((Join-Path $onlyBDir 'escape-junc-peer'), $onlyADir)
    )
    foreach ($spec in $juncSpecs) {
        & cmd.exe /c "mklink /J `"$($spec[0])`" `"$($spec[1])`"" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "mklink /J failed for $($spec[0])" }
        $pathGuardState.dirLinks += $spec[0]
    }

    $symDirSpecs = @(
        @((Join-Path $linksRoot 'sym-to-backup'), $backupDir),
        @((Join-Path $linksRoot 'sym-to-onlyB'), $onlyBDir),
        @((Join-Path $linksRoot 'sym-to-onlyA'), $onlyADir),
        @((Join-Path $linksRoot 'sym-parent'), $parentDir),
        @((Join-Path $linksRoot 'sym-broken'), $ephemeralTarget),
        @((Join-Path $onlyADir 'escape-sym-backup'), $backupDir),
        @((Join-Path $onlyADir 'escape-sym-peer'), $onlyBDir),
        @((Join-Path $onlyBDir 'escape-sym-backup'), $backupDir),
        @((Join-Path $onlyBDir 'escape-sym-peer'), $onlyADir)
    )
    foreach ($spec in $symDirSpecs) {
        [StudioPathGuardNative]::CreateDirSymlink($spec[0], $spec[1])
        $pathGuardState.dirLinks += $spec[0]
    }
    [IO.Directory]::Delete($ephemeralTarget, $false)

    $symFileSpecs = @(
        @((Join-Path $linksRoot 'symfile-to-backup.test'), $backupMarker),
        @((Join-Path $linksRoot 'symfile-to-onlyB.test'), $onlyBMarker),
        @((Join-Path $linksRoot 'symfile-to-onlyA.test'), $onlyAMarker),
        @((Join-Path $onlyADir 'escape-fsym-backup.test'), $backupMarker),
        @((Join-Path $onlyBDir 'escape-fsym-backup.test'), $backupMarker)
    )
    foreach ($spec in $symFileSpecs) {
        [StudioPathGuardNative]::CreateFileSymlink($spec[0], $spec[1])
        $pathGuardState.fileLinks += $spec[0]
    }

    $customRp = Join-Path $linksRoot 'custom-rp'
    [void][IO.Directory]::CreateDirectory($customRp)
    [StudioPathGuardNative]::SetCustomReparse($customRp)
    $pathGuardState.customReparse += $customRp

    # Sub-projects containing internal links/reparse/hardlink for ProjectAclRecovery rejection checks
    $projJunc = Join-Path $linksRoot 'proj-with-junc'
    $projDsym = Join-Path $linksRoot 'proj-with-dsym'
    $projFsym = Join-Path $linksRoot 'proj-with-fsym'
    $projRp = Join-Path $linksRoot 'proj-with-rp'
    $projRpChild = Join-Path $projRp 'custom-child'
    $projHl = Join-Path $linksRoot 'proj-with-hlink'
    foreach ($d in @($projJunc, $projDsym, $projFsym, $projRp, $projRpChild, $projHl)) {
        [void][IO.Directory]::CreateDirectory($d)
    }
    $pathGuardState.containers += @($projJunc, $projDsym, $projFsym, $projRp, $projHl)

    $pjLink = Join-Path $projJunc 'escape'
    & cmd.exe /c "mklink /J `"$pjLink`" `"$backupDir`"" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "mklink /J failed for $pjLink" }
    $pathGuardState.dirLinks += $pjLink

    $pdLink = Join-Path $projDsym 'escape'
    [StudioPathGuardNative]::CreateDirSymlink($pdLink, $backupDir)
    $pathGuardState.dirLinks += $pdLink

    $pfLink = Join-Path $projFsym 'escape.test'
    [StudioPathGuardNative]::CreateFileSymlink($pfLink, $backupMarker)
    $pathGuardState.fileLinks += $pfLink

    [StudioPathGuardNative]::SetCustomReparse($projRpChild)
    $pathGuardState.customReparse += $projRpChild

    $phLink = Join-Path $projHl 'hl.test'
    [StudioPathGuardNative]::CreateHardLink($phLink, $backupMarker)
    $pathGuardState.fileLinks += $phLink

    Write-NewJson (Join-Path $receiptRoot 'path-guard-links.json') $pathGuardState
}

function New-DefaultDenyLinks {
    Initialize-PathGuardNative
    $pathGuardState.dirLinks = @()
    $pathGuardState.fileLinks = @()
    $pathGuardState.customReparse = @()
    $pathGuardState.containers = @()
    $onlyADir = $privacyFixtures['onlyA'].directory
    $onlyBDir = $privacyFixtures['onlyB'].directory
    $unmountedDir = $privacyFixtures['unmounted'].directory
    $unmountedBDir = $privacyFixtures['unmountedB'].directory
    $extDeniedDir = $privacyFixtures['extDenied'].directory

    $juncs = @(
        @((Join-Path $onlyADir 'junc-to-unmounted'), $unmountedDir),
        @((Join-Path $onlyADir 'junc-to-extDenied'), $extDeniedDir),
        @((Join-Path $onlyBDir 'junc-to-unmounted'), $unmountedBDir),
        @((Join-Path $onlyBDir 'junc-to-extDenied'), $extDeniedDir)
    )
    foreach ($spec in $juncs) {
        & cmd.exe /c "mklink /J `"$($spec[0])`" `"$($spec[1])`"" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "mklink /J failed for $($spec[0])" }
        $pathGuardState.dirLinks += $spec[0]
    }
    $syms = @(
        @((Join-Path $onlyADir 'sym-to-unmounted'), $unmountedDir),
        @((Join-Path $onlyBDir 'sym-to-unmounted'), $unmountedBDir)
    )
    foreach ($spec in $syms) {
        [StudioPathGuardNative]::CreateDirSymlink($spec[0], $spec[1])
        $pathGuardState.dirLinks += $spec[0]
    }
    # Pre-register runtime-created junction candidate paths for safe non-recursive cleanup!
    foreach ($d in @($onlyADir, $onlyBDir)) {
        foreach ($rt in @('rt-junc-unmounted','rt-junc-extE','rt-junc-peer','child-rt-junc')) {
            $pathGuardState.dirLinks += (Join-Path $d $rt)
        }
    }
    Write-NewJson (Join-Path $receiptRoot 'default-deny-links.json') $pathGuardState
}

function Remove-PathGuardLinks {
    if (!$pathGuardState.linksRoot -and !$pathGuardState.dirLinks.Count) { return }
    Initialize-PathGuardNative
    # Remove ONLY links/reparse points first (never following into targets).
    foreach ($rp in @($pathGuardState.customReparse)) {
        try {
            if ([StudioPathGuardNative]::ExistsRaw($rp)) {
                [StudioPathGuardNative]::ClearCustomReparse($rp)
                [IO.Directory]::Delete($rp, $false)
            }
        } catch { $report.cleanup.errors += "custom-reparse $rp`: $($_.Exception.Message)" }
    }
    foreach ($fl in @($pathGuardState.fileLinks)) {
        try {
            if ([StudioPathGuardNative]::ExistsRaw($fl)) { [IO.File]::Delete($fl) }
        } catch { $report.cleanup.errors += "file-link $fl`: $($_.Exception.Message)" }
    }
    foreach ($dl in @($pathGuardState.dirLinks)) {
        try {
            [StudioPathGuardNative]::RemoveDirLinkOnly($dl)
        } catch { $report.cleanup.errors += "dir-link $dl`: $($_.Exception.Message)" }
    }
    foreach ($c in @($pathGuardState.containers)) {
        try {
            if (Test-Path -LiteralPath $c) { [IO.Directory]::Delete($c, $false) }
        } catch { $report.cleanup.errors += "link-container $c`: $($_.Exception.Message)" }
    }
    if ($pathGuardState.linksRoot) {
        try {
            if (Test-Path -LiteralPath $pathGuardState.linksRoot) {
                [IO.Directory]::Delete($pathGuardState.linksRoot, $false)
            }
        } catch { $report.cleanup.errors += "links-root: $($_.Exception.Message)" }
    }
    $report.cleanup.pathGuardLinksRemoved = (!$pathGuardState.linksRoot -or !(Test-Path -LiteralPath $pathGuardState.linksRoot)) -and
        (@($pathGuardState.dirLinks + $pathGuardState.fileLinks + $pathGuardState.customReparse | Where-Object { [StudioPathGuardNative]::ExistsRaw($_) }).Count -eq 0)

    # Independently confirm link cleanup did NOT follow links and delete target contents!
    $allIntact = $true
    foreach ($key in $privacyFixtures.Keys) {
        $m = $privacyFixtures[$key].marker
        if (!(Test-Path -LiteralPath $m -PathType Leaf)) { $allIntact = $false }
        else {
            $txt = [IO.File]::ReadAllText($m)
            if (!$txt.StartsWith("$RunId-$key")) { $allIntact = $false }
        }
    }
    $report.cleanup.targetsIntactAfterLinkRemoval = $allIntact
    if (!$allIntact) { $report.cleanup.errors += 'Target marker missing or altered after link cleanup.' }
}

function Remove-PrivacyFixtures {
    if ($PathGuardOnly -or $DefaultDenyOnly -or $MinimalPolicyOnly) { Remove-PathGuardLinks }
    $keys = @($privacyFixtures.Keys)
    [array]::Reverse($keys)
    foreach ($key in $keys) {
        try {
            $receipt = $privacyFixtures[$key]
            $path = Get-LocalDirectory $receipt.directory
            $expected = "ClaudeStudioPrivacy-$RunId-" + $key
            $expectedParent = if ($key -ceq 'host') {
                Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)) 'Temp'
            } else { $programData }
            if (($DefaultDenyOnly -or $MinimalPolicyOnly) -and $key -in 'extDenied','extAllowedA','extAllowedB','psecRoOnly') {
                $expectedParent = $pathGuardState.extRoot
                $expected = $key
            } elseif ($ChildGrantOnly -or $PathGuardOnly -or $DefaultDenyOnly -or $MinimalPolicyOnly) {
                $targetDir = Get-ChildGrantDirectory $key
                $expectedParent = Split-Path -Parent $targetDir
                $expected = Split-Path -Leaf $targetDir
            } elseif ($key -ceq 'protected') {
                $expectedParent = Join-Path $programData "ClaudeStudioPrivacy-$RunId-shared"
                $expected = 'protected'
            }
            if ($path -ine (Join-Path $expectedParent $expected) -or
                $receipt.marker -ine (Join-Path $path "privacy-$RunId.test")) { throw 'Fixture path changed.' }
            $files = @($receipt.marker)
            if ($DenyPathsOnly -or $ChildGrantOnly -or $PathGuardOnly -or $DefaultDenyOnly -or $MinimalPolicyOnly) {
                foreach ($actor in 'A','B') {
                    $files += Join-Path $path "new-$RunId-$actor.test"
                    if ($PathGuardOnly -or $DefaultDenyOnly -or $MinimalPolicyOnly) {
                        $files += Join-Path $path "escape-$RunId-$actor.test"
                        $files += Join-Path $path "child-$RunId-$actor.test"
                    }
                }
            }
            foreach ($file in $files) {
                if (!(Test-Path -LiteralPath $file)) { continue }
                $item = Get-Item -LiteralPath $file -Force
                if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected marker type.' }
                [IO.File]::Delete($file)
            }
            [IO.Directory]::Delete($path, $false)
            if (Test-Path -LiteralPath $path) { throw "Fixture remains: $key" }
        } catch { $report.cleanup.errors += $_.Exception.Message }
    }
    if (($DefaultDenyOnly -or $MinimalPolicyOnly) -and $pathGuardState.extRoot) {
        try {
            if (Test-Path -LiteralPath $pathGuardState.extRoot) {
                [IO.Directory]::Delete($pathGuardState.extRoot, $false)
            }
            if (Test-Path -LiteralPath $pathGuardState.extRoot) { throw 'ExtRoot remains.' }
        } catch { $report.cleanup.errors += $_.Exception.Message }
    }
    $report.cleanup.privacyDirectoriesRemoved = (@($privacyFixtures.Values | Where-Object { Test-Path -LiteralPath $_.directory }).Count -eq 0) -and
        (!$pathGuardState.extRoot -or !(Test-Path -LiteralPath $pathGuardState.extRoot))
}

function Get-PrivacyDnsEvidence($trace, $observed) {
    $loss = $observed.lossBeforeStop
    $stable = $observed.servicePid -gt 0 -and $observed.servicePid -eq $observed.servicePidAfter
    $lossZero = $null -ne $loss -and $loss.eventsLost -eq 0 -and $loss.logBuffersLost -eq 0 -and $loss.realtimeBuffersLost -eq 0
    $evidence = [ordered]@{ stable = $stable; lossZero = $lossZero; rows = @(); unknownWireEvents = 0; passed = $stable -and $lossZero }
    $names = @()
    foreach ($phase in 'cold','healthy','outage','recovered') {
        foreach ($role in 'host','a','b') {
            foreach ($api in 'addr','dns') {
                $name = $trace.prefix + "-$role-$phase-$api.test"
                $names += $name
                $events = @($observed.events | Where-Object { $_.name -ieq $name })
                $sends = @($events | Where-Object { $_.event -eq 3010 })
                $replies = @($events | Where-Object { $_.event -eq 3011 })
                $hostSends = @($sends | Where-Object { $_.emitterPid -eq $observed.servicePid -and $_.clientPid -eq $PID })
                $hostReplies = @($replies | Where-Object { $_.emitterPid -eq $observed.servicePid -and $_.clientPid -eq $PID })
                $ok = if ($role -ceq 'host') { $hostSends.Count -gt 0 -and $hostReplies.Count -gt 0 }
                      else { $sends.Count -eq 0 -and $replies.Count -eq 0 }
                if (!$ok) { $evidence.passed = $false }
                $evidence.rows += [ordered]@{
                    phase=$phase; role=$role; api=$api; sends=$sends.Count; replies=$replies.Count
                    matchedHostSends=$hostSends.Count; matchedHostReplies=$hostReplies.Count; ok=$ok
                }
            }
        }
    }
    $evidence.unknownWireEvents = @($observed.events | Where-Object { $_.event -in 3010,3011 -and $_.name -notin $names }).Count
    if ($evidence.unknownWireEvents) { $evidence.passed = $false }
    return $evidence
}
