param(
  [Parameter(Mandatory)]
  [string] $Checkout,
  [Parameter(Mandatory)]
  [string] $DepotTools,
  [ValidatePattern('^[a-zA-Z0-9_-]+$')]
  [string] $OutputName = 'AccountPrivacy'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$patchHome = $PSScriptRoot
$project = (Resolve-Path -LiteralPath (Join-Path $patchHome '../../..')).Path
$prototype = [IO.Path]::GetFullPath((Join-Path $project '.prototype'))
$checkoutPath = (Resolve-Path -LiteralPath $Checkout).Path
$toolPath = (Resolve-Path -LiteralPath $DepotTools).Path
$prefix = $prototype + [IO.Path]::DirectorySeparatorChar
if (!$checkoutPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or
    !$toolPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'The source checkout and depot_tools must be under the browser worktree .prototype directory.'
}
$chromium = (Resolve-Path -LiteralPath (Join-Path $checkoutPath 'src')).Path
$electron = (Resolve-Path -LiteralPath (Join-Path $chromium 'electron')).Path
$chromiumCommit = '46876a0c2df3492ed67a8846950ba6d37170b58c'
$electronCommit = 'deaded07eebdfe9a3737884933b1acbe65971f64'
if ((git -C $electron rev-parse HEAD) -ne $electronCommit) {
  throw 'The Electron checkout does not match v45.4.1.'
}
git -C $chromium merge-base --is-ancestor $chromiumCommit HEAD
if ((git -C $chromium rev-parse HEAD) -eq $chromiumCommit) {
  throw 'Run the pinned Electron DEPS hooks to apply its upstream Chromium patches first.'
}

# Check both source trees before editing either one. Accept the exact same
# patch on re-runs, and reject drift rather than attempting a fuzzy apply.
$pending = @()
$PSNativeCommandUseErrorActionPreference = $false
foreach ($pair in @(@($chromium, 'chromium.patch'), @($electron, 'electron.patch'))) {
  $tree = $pair[0]
  $patch = Join-Path $patchHome $pair[1]
  git -C $tree apply --check --reverse $patch 2>$null
  if ($LASTEXITCODE -eq 0) { continue }
  git -C $tree apply --check $patch
  if ($LASTEXITCODE -ne 0) { throw "Patch does not match the checked-out files: $patch" }
  $pending += [pscustomobject]@{ Tree = $tree; Patch = $patch }
}
$PSNativeCommandUseErrorActionPreference = $true
foreach ($item in $pending) {
  git -C $item.Tree apply $item.Patch
}

$env:Path = $toolPath + ';' + $env:Path
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$env:DEPOT_TOOLS_UPDATE = '0'
$outArg = "out/$OutputName"
$out = Join-Path $chromium $outArg
if (!(Test-Path -LiteralPath $out -PathType Container)) {
  New-Item -Path $out -ItemType Directory | Out-Null
}
$argsPath = Join-Path $out 'args.gn'
@'
import("//electron/build/args/testing.gn")
target_cpu = "x64"
symbol_level = 0
'@ | Set-Content -LiteralPath $argsPath -Encoding utf8NoBOM
Push-Location -LiteralPath $chromium
try {
  gn.bat gen $outArg
  autoninja.bat -C $outArg electron
} finally {
  Pop-Location
}
$binary = Join-Path $out 'electron.exe'
if (!(Test-Path -LiteralPath $binary -PathType Leaf)) { throw 'No native Electron binary produced.' }
Get-FileHash -LiteralPath $binary -Algorithm SHA256
