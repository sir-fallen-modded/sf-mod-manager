# Builds the LIVE edition of the manager (SPEC 12): the real app id, folders,
# server and updater. Signed for the updater, plus the zip for friends.
#   .\scripts\release.ps1
# Then publish it with (in ..\sf-sdk):  .\sfmod.ps1 publish-manager
#
# SF_EDITION=live and --config src-tauri\tauri.live.conf.json turn the next
# edition's names (the default, for working on it) into the real ones.
#
# It also copies the loader (sfboot\*.gd) and the newest dist\modapi-x.y.z.zip
# from ..\sf-sdk into the manager first (npm run sync-sdk): Mod API ships inside
# the manager. Mod API's source is ..\mods\modapi.
#
# Every build is stamped with its build time (SF_BUILD_TIME, built into the
# manager, and build_time.txt next to the installer for publish-manager).
# Installed managers only take a higher version (1.0.0 also took the same
# version built later), so every release gets a new one: raise it in
# package.json, src-tauri\Cargo.toml and src-tauri\tauri.conf.json, all three
# the same, with a "## <version>" section in CHANGELOG.md. This script refuses a
# version that is already tagged; tag v<version> after publishing.
#
# The updater key: ..\sf-sdk\keys\manager_updater.key. At launch that must be
# Frogorian's current updater key (its public half is in tauri.live.conf.json), so
# friends' installs keep updating by themselves.
#
# The zip for friends: ..\Share\Sir Fallen Mod Manager.zip (the installer and
# READ ME FIRST.txt from share\). They only need it to install the first time.
#   .\scripts\release.ps1 -NoPassword   the updater key has no password: don't ask for one
#   .\scripts\release.ps1 -Key <path>   sign with the key at <path> (Frogorian's real
#                                       updater key, wherever it's kept; never copy it here)
param([switch]$NoPassword, [string]$Key)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$key = if ($Key) { $Key } else { Join-Path $root "..\sf-sdk\keys\manager_updater.key" }
if (-not (Test-Path $key)) { throw "No updater key at $key." }
# The key must be the one installed managers trust (tauri.live.conf.json's pubkey):
# a build signed with any other key is refused by every friend's manager.
if (Test-Path "$key.pub") {
    $livePub = ((Get-Content (Join-Path $root "src-tauri\tauri.live.conf.json") -Raw | ConvertFrom-Json).plugins.updater.pubkey)
    if ((Get-Content "$key.pub" -Raw).Trim() -ne $livePub) { throw "$key is not the updater key in tauri.live.conf.json: installed managers would refuse this build." }
}

$liveConf = Join-Path $root "src-tauri\tauri.live.conf.json"
$live = Get-Content $liveConf -Raw | ConvertFrom-Json
if (-not $live.plugins.updater.pubkey -or $live.plugins.updater.pubkey -like "REPLACE_WITH*") { throw "The updater key isn't in tauri.live.conf.json." }
$conf = Get-Content (Join-Path $root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
$ver = $conf.version
$pkg = (Get-Content (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
$cargo = (Select-String -Path (Join-Path $root "src-tauri\Cargo.toml") -Pattern '^version = "(.+)"' | Select-Object -First 1).Matches[0].Groups[1].Value
if ($pkg -ne $ver -or $cargo -ne $ver) { throw "Versions differ: tauri.conf.json $ver, package.json $pkg, Cargo.toml $cargo. Make them the same." }
if (-not (Select-String -Path (Join-Path $root "CHANGELOG.md") -Pattern "^## $([regex]::Escape($ver))\b" -Quiet)) { throw "CHANGELOG.md has no '## $ver' section (it's the update's notes)." }
# A released version never changes (..\sf-sdk\docs\VERSIONING.md). The tag v<version> is made after publishing.
if (git -C $root tag --list "v$ver") { throw "v$ver is already released (git tag v$ver): raise the version in package.json, src-tauri\tauri.conf.json and src-tauri\Cargo.toml, and add a '## <version>' section to CHANGELOG.md." }

$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content $key -Raw
if ($NoPassword) {
    # (no password variable at all: Windows can't hold an empty one, and Tauri then signs with none)
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
} else {
    $sec = Read-Host -AsSecureString "Password of the updater key (Enter if it has none)"
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
$buildTime = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$env:SF_BUILD_TIME = "$buildTime"
$env:SF_EDITION = "live"
try {
    Push-Location $root
    # npm and cargo print progress on stderr. When this script's output is
    # captured, Windows PowerShell turns those lines into errors, and "Stop"
    # would end the build at the first one: go by the exit codes instead.
    $ErrorActionPreference = "Continue"
    # The loader and Mod API ship inside the manager: take the SDK's current ones.
    npm run sync-sdk
    if ($LASTEXITCODE -ne 0) { throw "sync-sdk failed" }
    npm run tauri build -- --config src-tauri/tauri.live.conf.json
    if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
} finally {
    $ErrorActionPreference = "Stop"
    Pop-Location
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD, Env:SF_BUILD_TIME, Env:SF_EDITION -ErrorAction SilentlyContinue
}

$nsis = Join-Path $root "src-tauri\target\release\bundle\nsis"
$exe = Get-ChildItem $nsis -Filter "*_${ver}_x64-setup.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $exe) { throw "No installer for $ver in $nsis" }
if ($exe.Name -like "*(Next)*") { throw "$($exe.Name) is the next edition, not the live one." }
Set-Content -Path (Join-Path $nsis "build_time.txt") -Value "$buildTime" -Encoding ascii -NoNewline

# The zip for friends.
$share = Join-Path $root "..\Share"
$stage = Join-Path $share "Sir Fallen Mod Manager"
New-Item -ItemType Directory -Force $stage | Out-Null
Get-ChildItem $stage | Remove-Item -Force
Copy-Item $exe.FullName (Join-Path $stage "Sir Fallen Mod Manager Setup.exe")
Copy-Item (Join-Path $root "share\READ ME FIRST.txt") $stage
$zip = Join-Path $share "Sir Fallen Mod Manager.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip
Remove-Item $stage -Recurse -Force

$built = [DateTimeOffset]::FromUnixTimeSeconds($buildTime).ToLocalTime().ToString("MMM d yyyy, HH:mm")
Write-Host ""
Write-Host "Built Sir Fallen Mod Manager $ver (live edition), build $built ($($exe.Name))."
Write-Host "Zip for friends: $((Resolve-Path $zip).Path)"
Write-Host "Publish it:  cd ..\sf-sdk; .\sfmod.ps1 publish-manager"
