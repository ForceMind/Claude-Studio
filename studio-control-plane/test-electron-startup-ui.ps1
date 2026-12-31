[CmdletBinding()]
param([switch]$DesktopInput)
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    if ($user.IsSystem -or ([Security.Principal.WindowsPrincipal]::new($user)).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Use an ordinary Windows desktop token.' }
} finally { $user.Dispose() }

$root = Split-Path -Parent $PSScriptRoot
$relative = '.prototype\electron-startup-ui-' + [guid]::NewGuid().ToString('N')
$run = Join-Path $root $relative
if (Test-Path -LiteralPath $run) { throw 'Test directory is occupied.' }
$bin = Join-Path $run 'bin'
$temp = Join-Path $run 'temp'
$tree = Join-Path $run 'tree'
$dirs = @($temp,$tree)
foreach ($part in 'runtime','spaces','spaces\A','spaces\B','spaces\unselected') {
    $dirs += Join-Path $tree $part
}
$report = Join-Path $run 'report.json'
$test = Join-Path $bin 'StartupUiTests.exe'
$fx = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$wpf = Join-Path $fx 'WPF'

try {
    foreach ($dir in $dirs) { [void][IO.Directory]::CreateDirectory($dir) }
    $null = & (Join-Path $root 'studio-twin-clients\build.ps1') -OutDir $bin
    $null = & (Join-Path $PSScriptRoot 'build.ps1') -OutDir $bin
    # Reference the production controller as a library, never invoke its Program.Main.
    $options = @('/nologo','/platform:x64','/target:exe','/main:StartupUiTests','/define:ELECTRON_SPLIT_REVIEW',
        "/out:$test","/reference:$bin\ClaudeStudioControlPlane.exe",'/reference:System.Web.Extensions.dll',
        '/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:System.Xaml.dll',
        "/reference:$wpf\WindowsBase.dll","/reference:$wpf\PresentationCore.dll",
        "/reference:$wpf\PresentationFramework.dll","/reference:$wpf\UIAutomationProvider.dll",
        "/reference:$wpf\UIAutomationTypes.dll","/reference:$wpf\UIAutomationClient.dll",
        "$PSScriptRoot\tests\StartupDesktopInput.cs","$PSScriptRoot\src\PsecDefaultDenyPolicy.cs",
        "$PSScriptRoot\src\PsecPolicyStartup.cs","$PSScriptRoot\tests\ElectronSplitPolicyReview.cs",
        "$PSScriptRoot\tests\DailyUseTests.cs","$PSScriptRoot\tests\StartupUiTests.cs")
    & "$fx\csc.exe" @options
    if ($LASTEXITCODE -ne 0) { throw 'Startup UI test compilation failed.' }

    # Keep preview profiles under the disposable run directory, even on a shared desktop.
    $start = [Diagnostics.ProcessStartInfo]::new($test)
    $start.UseShellExecute = $false
    $start.RedirectStandardError = $true
    $start.CreateNoWindow = $true
    $start.WorkingDirectory = $bin
    $start.EnvironmentVariables['TEMP'] = $temp
    $start.EnvironmentVariables['TMP'] = $temp
    if ($DesktopInput) { $start.Arguments = '--desktop-input' }
    $process = [Diagnostics.Process]::Start($start)
    $progress = $process.StandardError.ReadToEndAsync()
    try {
        if (!$process.WaitForExit(40000)) {
            $process.Kill()
            [void]$process.WaitForExit(3000)
            if ($progress.Wait(1000)) { Write-Output $progress.Result }
            throw "Startup UI test timed out. Check $relative for leftovers."
        }
        if ($process.ExitCode -ne 0) {
            if ($progress.Wait(1000)) { Write-Output $progress.Result }
            throw "Startup UI test failed ($($process.ExitCode))."
        }
    } finally {
        $process.Dispose()
        if ($DesktopInput) {
            # Check from a fresh process after the controller and test owner have exited.
            & $test --keys-free
            if ($LASTEXITCODE -ne 0) { throw 'Shortcut registration unavailable after the run.' }
        }
    }
    $data = Get-Content -LiteralPath $report -Raw -Encoding utf8 | ConvertFrom-Json
    $entries = if ($DesktopInput) { 'mouseTray','globalHotkey' } else { 'button','hotkey','tray' }
    if (!$data.nonElevated -or $data.defaultDeny -or $data.twinPids.Count -ne (1 + $entries.Count) -or
        $data.results.Count -ne (3 * $entries.Count)) {
        throw 'Unexpected startup UI report.'
    }
    if (!$DesktopInput) {
        if (!$data.dailySettings -or $data.focusReadbacks -ne 6) { throw 'Missing settings or foreground evidence.' }
        Write-Output 'SettingsRoundTrip=True ProxyInputsRejected=7 FocusReadbacks=6 ReopenLocale=True Diagnostics=True'
    }
    if ($DesktopInput) {
        $d = $data.desktopInput
        if ($d.conflict -ne 1409 -or !$d.holderReceivedA -or !$d.bHotkeyBeforeAndAfter -or $d.trayMouseSequences -ne 3 -or
            !$d.previewLabelsChecked -or !$d.aConflictShown -or !$d.aRegisteredInPlace -or !$d.sameController -or
            $d.bLaunches -ne 1 -or $d.bStopsBeforeCleanup -ne 0 -or
            (Get-Process -Id $d.holderPid -ErrorAction SilentlyContinue)) { throw 'Unexpected shortcut or tray result.' }
        Write-Output "ConflictShown=True RecoveryMs=$($d.recoveryMs) SameController=True BHotkeyBeforeAndAfter=True"
    }
    foreach ($childId in $data.twinPids) {
        if (Get-Process -Id $childId -ErrorAction SilentlyContinue) { throw 'A test process is still running.' }
    }
    foreach ($entry in $entries) {
        $rows = @($data.results | Where-Object { $_.entry -eq $entry })
        if ($rows.Count -ne 3 -or $rows[0].op -ne 'enumerate' -or $rows[1].op -ne 'attributes' -or
            $rows[2].outcome -ne 'retried' -or !$rows[2].aResponsive) { throw "Incomplete $entry sequence" }
        foreach ($row in $rows) {
            $expected = [int]($row.outcome -eq 'retried')
            if (!$row.bResponsive -or $row.bPid -ne $data.twinPids[0] -or $row.bHwnd -ne $data.results[0].bHwnd -or
                $row.calls.serializations -ne $expected -or $row.calls.policyWrites -ne $expected -or
                $row.calls.processStarts -ne $expected -or (!$expected -and (!$row.bDuringDialog -or $row.aPid -ne 0))) {
                throw "Unexpected $entry state"
            }
        }
    }
} finally {
    [array]::Reverse($dirs)
    foreach ($dir in $dirs) {
        if ([IO.Directory]::Exists($dir) -and [IO.Directory]::GetFileSystemEntries($dir).Length -eq 0) {
            [IO.Directory]::Delete($dir, $false)
        }
    }
    foreach ($name in 'StartupUiTests.exe','ClaudeStudioControlPlane.exe','ClaudeDesktopTwin.exe','ClaudeCliTwin.exe',
        'StudioLayer1Psec.exe','StudioLayer2DesktopHost.exe','StudioProxyOwner.exe') {
        $path = Join-Path $bin $name
        if ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
    }
    if ([IO.Directory]::Exists($bin)) { [IO.Directory]::Delete($bin, $false) }
    if ([IO.Directory]::Exists($run) -and [IO.Directory]::GetFileSystemEntries($run).Length -eq 0) {
        [IO.Directory]::Delete($run, $false)
    }
}
if ([IO.Directory]::GetFileSystemEntries($run).Length -ne 1 -or ![IO.File]::Exists($report)) {
    throw 'Test files remain alongside the report.'
}
Write-Output "Warnings=$(2 * $entries.Count) Retries=$($entries.Count) BContinuous=True TwinsExited=True FixtureRemoved=True"
Write-Output "Report=$relative\report.json"
