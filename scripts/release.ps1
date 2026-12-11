# Builds the manager's installer, signed for the updater, and the zip for friends.
#   .\scripts\release.ps1
# Then publish it with (in sir-fallen-sdk):  .\sfmod.ps1 publish-manager
#
# It also copies boot.gd and the newest dist\core-x.y.z.zip from the SDK into
# the manager first (npm run sync-sdk): Core ships inside the manager.
#
# Every build is stamped with its build time (SF_BUILD_TIME, built into the
# manager, and build_time.txt next to the installer for publish-manager).
# Installed managers take a release with a higher version, or the same version
# built later. While friends test, everything stays 1.0.0: just build and
# publish. (For a new version: raise it in package.json, src-tauri\Cargo.toml
# and src-tauri\tauri.conf.json, all three the same, with a "## <version>"
# section in CHANGELOG.md.)
#
# The zip for friends: ..\Share\Sir Fallen Mod Manager.zip (the installer and
# READ ME FIRST.txt from share\). They only need it to install the first time.
#   .\scripts\release.ps1 -NoPassword   the updater key has no password: don't ask for one
param([switch]$NoPassword)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$key = Join-Path $root "..\sir-fallen-sdk\keys\manager_updater.key"
if (-not (Test-Path $key)) { throw "No updater key at $key. See README.md, 'Keys (once)'." }

$conf = Get-Content (Join-Path $root "src-tauri\tauri.conf.json") -Raw | ConvertFrom-Json
if ($conf.plugins.updater.pubkey -like "REPLACE_WITH*") { throw "The updater key isn't in tauri.conf.json yet: npm run set-keys" }
$ver = $conf.version
$pkg = (Get-Content (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
$cargo = (Select-String -Path (Join-Path $root "src-tauri\Cargo.toml") -Pattern '^version = "(.+)"' | Select-Object -First 1).Matches[0].Groups[1].Value
if ($pkg -ne $ver -or $cargo -ne $ver) { throw "Versions differ: tauri.conf.json $ver, package.json $pkg, Cargo.toml $cargo. Make them the same." }
if (-not (Select-String -Path (Join-Path $root "CHANGELOG.md") -Pattern "^## $([regex]::Escape($ver))\b" -Quiet)) { throw "CHANGELOG.md has no '## $ver' section (it's the update's notes)." }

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
try {
    Push-Location $root
    # npm and cargo print progress on stderr. When this script's output is
    # captured, Windows PowerShell turns those lines into errors, and "Stop"
    # would end the build at the first one: go by the exit codes instead.
    $ErrorActionPreference = "Continue"
    # The bootstrap and Core ship inside the manager: take the SDK's current ones.
    npm run sync-sdk
    if ($LASTEXITCODE -ne 0) { throw "sync-sdk failed" }
    npm run tauri build
    if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
} finally {
    $ErrorActionPreference = "Stop"
    Pop-Location
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD, Env:SF_BUILD_TIME -ErrorAction SilentlyContinue
}

$nsis = Join-Path $root "src-tauri\target\release\bundle\nsis"
$exe = Get-ChildItem $nsis -Filter "*_${ver}_x64-setup.exe" | Select-Object -First 1
if (-not $exe) { throw "No installer for $ver in $nsis" }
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
Write-Host "Built Sir Fallen Mod Manager $ver, build $built ($($exe.Name))."
Write-Host "Zip for friends: $((Resolve-Path $zip).Path)"
Write-Host "Publish it:  cd ..\sir-fallen-sdk; .\sfmod.ps1 publish-manager"
