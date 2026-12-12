# Sir Fallen Mod Manager

A standalone app, like Balatro's mod toolkit:
- finds the Steam copy of Sir Fallen and your save;
- lists and downloads mods (signed, from the level server);
- builds profiles, with share codes;
- has a **Launch <profile>** button (normal play is just Steam's Play button).

Modded play runs a copy of the Steam game's exe from the manager's own folder,
with its own save. The Steam folder and the Steam save are only ever read.

How it works with the game: [../sf-sdk/DESIGN.md](../sf-sdk/DESIGN.md).
What to test: [../sf-sdk/TEST_PLAN.md](../sf-sdk/TEST_PLAN.md) and [TEST_PLAN_manager.md](TEST_PLAN_manager.md).

## Editions

One build-time switch, `SF_EDITION` (`src/core/edition.ts`, `src-tauri/src/edition.rs`):

| | `next` (default) | `live` (`scripts/release.ps1`) |
|---|---|---|
| App id | `com.sirfallen.modmanager.next` | `com.sirfallen.modmanager` |
| Data | `%LOCALAPPDATA%\SirFallenModsNext`, `%APPDATA%\SirFallenModdedNext` | `SirFallenMods`, `SirFallenModded` |
| Server | `http://127.0.0.1:8790` | the Pi |
| Updater | off | on (`src-tauri/tauri.live.conf.json`) |

## Layout

```
src/core/      all the logic, plain TypeScript, unit-tested (tests/)
  manager.ts     find game + saves, runtime folder, seeding/backups, downloads, Play, report
  resolve.ts     dependencies, conflicts, versions, load order
  overridecfg.ts the override.cfg the game reads (autoload order, modded save folder)
  server.ts      the built-in Pi address and game key
  trust.ts       the mod-index signature (npm run set-keys puts the public key here)
  vdf.ts semver.ts zipread.ts profiles.ts types.ts host.ts
src/app/       the window (main.ts, style.css) and TauriHost (Rust commands)
src/assets/sfboot/   the loader (*.gd)           } both copied from ../sf-sdk by `npm run sync-sdk`:
src/assets/core_zip.ts  Sir Fallen Core's zip    } they ship inside the manager as a pair
src-tauri/     Rust: file, network and process I/O only. Refuses to write outside
               %LOCALAPPDATA%\SirFallenMods and %APPDATA%\SirFallenModded
```

## Building

You need Rust (rustup.rs) and Node.js LTS on Windows.

```powershell
npm install
npm run tauri icon path\to\icon-512.png   # optional: replaces the placeholder icons
npm test                                   # the logic's unit tests
npm run tauri dev                          # run it
.\scripts\release.ps1                      # signed installer (see "Releasing" below)
```

After changing `../sf-sdk/loader/sfboot/*.gd` or rebuilding Core (`sfmod build core`, from `../mods/core`): `npm run sync-sdk`.
Core is never in the Pi's mod list and can't be added from a file; `release.ps1` runs `sync-sdk` itself.

## Data

The edition's folder in `%LOCALAPPDATA%` (`SirFallenModsNext` / `SirFallenMods`):
- `settings.json`, `profiles.json`;
- `mods\<id>\<version>.zip`, plus `local.json` for mods you added (zips and mod folders);
- `dev\<id>.zip`: a mod folder, zipped again on every Launch;
- `index_cache.json` (the signed list), `index_seq.json` (the newest `seq` accepted), `notices_seen.json`;
- `runtime\<steam build>\`: the exe copy, `override.cfg`, `sf_launch.json`,
  `sf_report.json`;
- `save_backups\<time>\`;
- `learned_autoloads.json`.

## The Pi

The manager uses the edition's server and game key, built in
(`src/core/edition.ts`; live: the same values as `le_online.gd`; next: `http://127.0.0.1:8790`, no key). Nobody types an
address. To test against another server, put `"serverUrl"` (and `"gameKey"`) in
`%LOCALAPPDATA%\SirFallenMods\settings.json` by hand; manager updates always come
from the built-in Pi.

## Keys (once)

Both private keys live in `sir-fallen-sdk\keys\` (git-ignored). Back them up:
without them, installed managers can't be sent mods or updates.

```powershell
cd ..\sir-fallen-sdk; .\sfmod.ps1 keygen; cd ..\sf-mod-manager      # mod list key
npm run tauri signer generate -- -w ..\sir-fallen-sdk\keys\manager_updater.key
npm run set-keys     # copies both PUBLIC keys into trust.ts and tauri.conf.json
```

## Releasing (friends test: everything stays 1.0.0)

While friends test, the manager and every mod stay at 1.0.0. Builds are told
apart by their build time: `release.ps1` builds it in (SF_BUILD_TIME) and writes
`build_time.txt` next to the installer; `publish-manager` sends it to the Pi as
latest.json `pub_date` / `build`. An installed manager takes a release with a
higher version, or the same version built later (src-tauri/src/lib.rs), and its
"i" box shows the build date.

1. Add to the `## 1.0.0` section of `CHANGELOG.md` if you like (the update's notes).
2. `.\scripts\release.ps1`: builds the signed installer (it asks for the updater
   key's password) and `..\Share\Sir Fallen Mod Manager.zip` for friends: the
   installer plus `share\READ ME FIRST.txt`.
3. `cd ..\sir-fallen-sdk; .\sfmod.ps1 publish-manager`: sends it to the Pi.

Mods: `sfmod build`, `index`, `publish` at the same version. Friends' managers
download a mod again when its checksum changed. Core ships inside the manager,
so a Core fix is a manager release.

Installed managers check `/api/manager/latest` when they start. With a newer
build there, they download it and check its signature against the pubkey in
`tauri.conf.json`. Then they install it: a small installer window, then the
manager opens again. `npm run tauri dev` only shows the notice.

For the official release, start real versions: raise all three version files
and add a `## <version>` section.
