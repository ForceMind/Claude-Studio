[CmdletBinding()]
param([switch]$Capture, [switch]$NoFocusWait)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$twins = Join-Path $root 'studio-twin-clients'
$out = Join-Path $root '.prototype\mailbox-check'
$fx = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
$wpf = Join-Path $fx 'WPF'
& (Join-Path $twins 'build.ps1') -OutDir $out
& (Join-Path $PSScriptRoot 'build.ps1') -OutDir $out
$common = @('/nologo','/platform:x64','/target:exe',"/reference:$out\ClaudeStudioControlPlane.exe","/reference:$wpf\WindowsBase.dll")
& "$fx\csc.exe" @common "/reference:$wpf\PresentationFramework.dll" "/reference:$wpf\PresentationCore.dll" `
    /reference:System.Web.Extensions.dll /reference:System.Xaml.dll "/out:$out\MailboxTests.exe" `
    "$PSScriptRoot\tests\MailboxTests.cs" "$twins\src\PreviewLogin.cs"
if ($LASTEXITCODE -ne 0) { throw 'Mailbox test compilation failed' }
& "$fx\csc.exe" @common "/reference:$wpf\UIAutomationClient.dll" "/reference:$wpf\UIAutomationTypes.dll" `
    /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/out:$out\TwinFocus.exe" "$PSScriptRoot\tests\TwinFocus.cs"
if ($LASTEXITCODE -ne 0) { throw 'Focus test compilation failed' }
if ($Capture) { & "$out\MailboxTests.exe" --capture } else { & "$out\MailboxTests.exe" }
if ($LASTEXITCODE -ne 0) { throw 'Mailbox test failed' }
if ($NoFocusWait) { & "$out\TwinFocus.exe" --no-wait } else { & "$out\TwinFocus.exe" }
if ($LASTEXITCODE -eq 2) { throw 'Focus test blocked. Check the BLOCKED message. Unlock or reconnect the desktop if needed, then run TwinFocus.exe again.' }
if ($LASTEXITCODE -ne 0) { throw 'Twin focus test failed' }
