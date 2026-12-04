[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutDir,
    [Parameter(Mandatory)][string]$MakeNsis,
    [Parameter(Mandatory)][string]$SevenZip,
    [switch]$RunPreviewTest,
    [datetime]$ReleaseDate = (Get-Date),
    [ValidateRange(1, 65535)][int]$Revision = 1
)
$ErrorActionPreference = 'Stop'

$releaseVersion = $ReleaseDate.ToString('yyyy.MM.dd', [Globalization.CultureInfo]::InvariantCulture)
if ($Revision -gt 1) { $releaseVersion += ".$Revision" }
$peVersion = '{0}.{1}.{2}.{3}' -f $ReleaseDate.Year, $ReleaseDate.Month, $ReleaseDate.Day, $Revision
$outputName = "ClaudeStudioSandbox-$releaseVersion-windows-x64-Setup.exe"
$reportName = "$outputName.json"

$MakeNsis = (Get-Item -LiteralPath $MakeNsis).FullName
$SevenZip = (Get-Item -LiteralPath $SevenZip).FullName
$repo = Split-Path $PSScriptRoot -Parent
$OutDir = [IO.Path]::GetFullPath($OutDir)
$outSetup = Join-Path $OutDir $outputName
$outReport = Join-Path $OutDir $reportName
if ((Test-Path -LiteralPath $outSetup) -or (Test-Path -LiteralPath $outReport)) {
    throw "This version already has a build in '$OutDir'. Use a fresh output directory."
}

$appFiles = @('ClaudeStudioControlPlane.exe', 'StudioProxyOwner.exe', 'StudioLayer1Psec.exe',
    'StudioLayer2DesktopHost.exe', 'ClaudeDesktopTwin.exe', 'ClaudeCliTwin.exe')
$payload = $appFiles + 'LICENSE.txt'
$installerEntries = @('Uninstall.exe', '[NSIS].nsi', '$PLUGINSDIR\System.dll', '[LICENSE]\license-1033.txt')
$tempParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$stage = Join-Path $tempParent ('ClaudeStudioSandboxPackage-' + [guid]::NewGuid().ToString('N'))
$fresh = Join-Path $stage 'payload'
$unpacked = Join-Path $stage 'unpacked'
$setup = Join-Path $stage $outputName

function Assert-X64Pe {
    param([string]$Path)
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -lt 70 -or [BitConverter]::ToUInt16($bytes, 0) -ne 0x5A4D) { throw "Invalid PE: $Path" }
    $pe = [BitConverter]::ToInt32($bytes, 60)
    if ($pe -lt 64 -or $pe -gt ($bytes.Length - 6) -or
        [BitConverter]::ToUInt32($bytes, $pe) -ne 0x4550 -or
        [BitConverter]::ToUInt16($bytes, $pe + 4) -ne 0x8664) { throw "Expected x64 PE: $Path" }
}

function Get-CleanSourceRevision {
    $revision = & git -C $repo rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Cannot identify source revision.' }
    $changes = & git -C $repo status --porcelain -- studio-control-plane studio-twin-clients mock-desktop LICENSE
    if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Build the install candidate from committed packaging and product sources.' }
    $revision
}

$sourceRevision = Get-CleanSourceRevision
try {
    [void][IO.Directory]::CreateDirectory($stage)
    $console = & (Join-Path $PSScriptRoot 'build.ps1') -OutDir $fresh | ConvertFrom-Json
    if (!$console.built -or !$console.helpers.proxyOwner -or !$console.helpers.layer1 -or !$console.helpers.layer2) {
        throw 'Expected the new console and all three helpers in the fresh staging directory.'
    }
    $twin = & (Join-Path $repo 'studio-twin-clients\build.ps1') -OutDir $fresh | ConvertFrom-Json
    if (!$twin.built) { throw 'Synthetic preview clients failed to build.' }
    foreach ($name in $appFiles) { Assert-X64Pe (Join-Path $fresh $name) }
    Copy-Item -LiteralPath (Join-Path $repo 'LICENSE') -Destination (Join-Path $fresh 'LICENSE.txt')

    $script = Join-Path $PSScriptRoot 'installer\Setup.nsi'
    $buildLog = & $MakeNsis /V2 /WX "/DRELEASE_VERSION=$releaseVersion" "/DPE_VERSION=$peVersion" "/DPAYLOAD_DIR=$fresh" "/DSETUP_PATH=$setup" $script
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $setup -PathType Leaf)) {
        throw ('NSIS build failed: ' + ($buildLog -join [Environment]::NewLine))
    }
    $extractLog = & $SevenZip x -tNsis -y "-o$unpacked" $setup
    if ($LASTEXITCODE -ne 0) { throw ('Installer extraction failed: ' + ($extractLog -join [Environment]::NewLine)) }

    $archived = @(Get-ChildItem -LiteralPath $unpacked -File -Force -Recurse | ForEach-Object { $_.FullName.Substring($unpacked.Length + 1) })
    $unexpected = @($archived | Where-Object { $_ -notin $payload -and $_ -notin $installerEntries })
    if ($unexpected.Count) {
        throw "The installer has unexpected payload entries: $($unexpected -join ', ')"
    }
    if ('Uninstall.exe' -notin $archived) { throw 'The installer has no generated uninstaller.' }
    $files = foreach ($name in $payload) {
        $builtFile = Join-Path $fresh $name
        $extracted = Join-Path $unpacked $name
        $builtHash = (Get-FileHash -LiteralPath $builtFile -Algorithm SHA256).Hash
        $actualHash = (Get-FileHash -LiteralPath $extracted -Algorithm SHA256).Hash
        if ($actualHash -ne $builtHash) { throw "Installer payload hash mismatch: $name" }
        [ordered]@{ name = $name; size = (Get-Item -LiteralPath $extracted).Length; sha256 = $actualHash }
    }

    $selfTestCount = $null
    if ($RunPreviewTest) {
        $consoleExe = Join-Path $unpacked 'ClaudeStudioControlPlane.exe'
        $preview = Join-Path $stage 'preview.json'
        $process = Start-Process -FilePath $consoleExe -WorkingDirectory $unpacked -ArgumentList @('--self-test', ('"' + $preview + '"'), '--packaged-preview') -WindowStyle Hidden -Wait -PassThru
        $checks = (Get-Content -Raw -Encoding utf8 -LiteralPath $preview | ConvertFrom-Json).checks
        $selfTestCount = @($checks.PSObject.Properties).Count
        if ($process.ExitCode -ne 0 -or !$checks.packagedSyntheticPreviewIsLocal -or
            @($checks.PSObject.Properties | Where-Object Value -ne $true).Count) {
            throw 'Preview regression or standalone twin discovery failed.'
        }
    }
    if ((Get-CleanSourceRevision) -ne $sourceRevision) { throw 'The source revision changed during the build.' }
    $report = [ordered]@{
        product = 'Claude Studio Sandbox'
        version = $releaseVersion
        architecture = 'x64'
        sourceCommit = $sourceRevision
        setup = $outputName
        setupSize = (Get-Item -LiteralPath $setup).Length
        setupSha256 = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash
        signatureStatus = (Get-AuthenticodeSignature -LiteralPath $setup).Status.ToString()
        payload = @($files)
        previewTestsPassed = $selfTestCount
        installerExecuted = $false
    }
    [void][IO.Directory]::CreateDirectory($OutDir)
    [IO.File]::Copy($setup, $outSetup, $false)
    [IO.File]::WriteAllText($outReport, ($report | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    $report | ConvertTo-Json -Depth 5
} finally {
    $resolvedStage = [IO.Path]::GetFullPath($stage)
    if ((Split-Path -Parent $resolvedStage).TrimEnd('\') -eq $tempParent.TrimEnd('\') -and
        (Split-Path -Leaf $resolvedStage) -match '^ClaudeStudioSandboxPackage-[a-f0-9]{32}$' -and
        (Test-Path -LiteralPath $resolvedStage)) {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
