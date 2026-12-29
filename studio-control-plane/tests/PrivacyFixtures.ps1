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
    if ($Key -in 'unmountedB','onlyB','onlyBSrc','onlyB-backup') { return 'unmountedB' }
    return 'unmounted'
}

function Get-PrivacyAclRows($Acl) {
    $Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
        '{0}:{1}:{2}:{3}:{4}' -f $_.IdentityReference.Value, $_.AccessControlType, [int]$_.FileSystemRights, $_.InheritanceFlags, $_.PropagationFlags
    } | Sort-Object
}

function New-PrivacyFixtures {
    param([switch]$DenyPaths, [switch]$ChildGrant)
    if ($ChildGrant) {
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
    foreach ($key in $keys) {
        $parent = if ($key -ceq 'host') { $hostTemp } else { $programData }
        $dir = Join-Path $parent ("ClaudeStudioPrivacy-$RunId-" + $key)
        if ($ChildGrant) {
            $dir = Get-ChildGrantDirectory $key
            $null = Get-LocalDirectory (Split-Path -Parent $dir)
        } elseif ($key -ceq 'protected') {
            $dir = Join-Path (Get-LocalDirectory $privacyFixtures['shared'].directory) 'protected'
        }
        if (Test-Path -LiteralPath $dir) { throw 'Privacy fixture path occupied.' }
        # The unmounted controls have the same DACL as their deny counterparts.
        $template = if ($ChildGrant) { Get-ChildGrantControl $key } else { $key }
        $writer = if ($template -in @('onlyB','unmountedB','deniedB')) { $accounts.B.sid } elseif ($template -cne 'host') { $accounts.A.sid }
        $reader = if ($template -in @('shared','protected','unmounted','denied')) { $accounts.B.sid }
                  elseif ($template -in @('unmountedB','deniedB')) { $accounts.A.sid }
        $acl = $createAcl.Invoke($null, [object[]]@([string]$hostSid, [string]$writer, [string]$reader, $null))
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
    if ($ChildGrantOnly) {
        $pairs = @()
        foreach ($key in $childGrantLayout.Keys) {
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

function Remove-PrivacyFixtures {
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
            if ($ChildGrantOnly) {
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
            if ($DenyPathsOnly -or $ChildGrantOnly) {
                foreach ($actor in 'A','B') { $files += Join-Path $path "new-$RunId-$actor.test" }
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
    $report.cleanup.privacyDirectoriesRemoved = @($privacyFixtures.Values | Where-Object { Test-Path -LiteralPath $_.directory }).Count -eq 0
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
