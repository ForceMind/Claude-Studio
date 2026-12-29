# Loaded only by the real test runner's -PrivacyOnly path, in Windows PowerShell 5.1.
function Get-PrivacyAclRows($Acl) {
    $Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
        '{0}:{1}:{2}:{3}:{4}' -f $_.IdentityReference.Value, $_.AccessControlType, [int]$_.FileSystemRights, $_.InheritanceFlags, $_.PropagationFlags
    } | Sort-Object
}

function New-PrivacyFixtures {
    $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $hostTemp = Get-LocalDirectory (Join-Path $local 'Temp')
    $createAcl = [ClaudeStudio.ControlPlane.NtfsSingleWriterEnforcer].GetMethod('CreateProjectAcl', $flags)
    if (!$createAcl) { throw 'Missing project ACL template.' }
    foreach ($key in 'host','onlyA','onlyB','shared','unmounted') {
        $parent = if ($key -ceq 'host') { $hostTemp } else { $programData }
        $dir = Join-Path $parent ("ClaudeStudioPrivacy-$RunId-" + $key)
        if (Test-Path -LiteralPath $dir) { throw 'Privacy fixture path occupied.' }
        # Host read/write only, A only, B only, or A writer/B reader. The last
        # two have identical NTFS ACLs. Only "shared" is mounted in PSEC.
        $writer = if ($key -ceq 'onlyB') { $accounts.B.sid } elseif ($key -cne 'host') { $accounts.A.sid }
        $reader = if ($key -in @('shared','unmounted')) { $accounts.B.sid }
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

function Remove-PrivacyFixtures {
    foreach ($key in $privacyFixtures.Keys) {
        try {
            $receipt = $privacyFixtures[$key]
            $path = Get-LocalDirectory $receipt.directory
            $expected = "ClaudeStudioPrivacy-$RunId-" + $key
            $expectedParent = if ($key -ceq 'host') {
                Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)) 'Temp'
            } else { $programData }
            if ($path -ine (Join-Path $expectedParent $expected) -or
                $receipt.marker -ine (Join-Path $path "privacy-$RunId.test")) { throw 'Fixture path changed.' }
            if (Test-Path -LiteralPath $receipt.marker) {
                $item = Get-Item -LiteralPath $receipt.marker -Force
                if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected marker type.' }
                [IO.File]::Delete($receipt.marker)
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
