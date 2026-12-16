# Sir Fallen Mod Manager

A Windows app for playing Sir Fallen with mods:
- finds the Steam copy of Sir Fallen and your save;
- lists and downloads mods from the curated, signed mod list;
- adds your own mods from a zip or a mod folder ("Local – not reviewed");
- profiles (which mods and resource packs are on), with share codes;

Modded play runs a copy of the Steam game's exe from the manager's own folder,
on your real save: progress, unlocks and achievements
count; Steam leaderboards stay off.

## Download

**[Download the latest release](https://github.com/sir-fallen-modded/sf-mod-manager/releases/latest)**
(`SirFallenModManager-<version>-setup.exe`). Once installed, it updates itself.

- How it works with the game: [sf-sdk/DESIGN.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/DESIGN.md).
- [Contributing](CONTRIBUTING.md). [Security](SECURITY.md).
  [Mod rules](index/MOD_RULES.md). The mod list itself: [index/](index/README.md).


## Folders

| | |
|---|---|
| The manager's data | `%LOCALAPPDATA%\SirFallenModManager` |
| Mods' files (the game's `user://` while modded) | `%APPDATA%\SirFallenMods` |
| Game save (the player's real one) | `%APPDATA%\SirFallen` |

Until 2026-12-16 the first two were `SirFallenMods` and `SirFallenModded`. The
manager renames them once, when it starts (not while the game runs, and never
over a folder that already has the new name).

The app checks for updates of itself when it starts
(`src-tauri/tauri.live.conf.json`).

## Building

You need Rust (rustup.rs) and Node.js LTS on Windows.

```powershell
npm install
npm test                 # unit tests (an in-memory fake host; touches no real files)
npm run typecheck
npm run build            # type check + the web part into dist\
cd src-tauri; cargo test; cd ..   # the Rust side's tests
npm run dev              # the window in a browser at http://localhost:1420, with sample data
npm run tauri dev        # the app from source
```

A copy built from source (`npm run tauri dev`) keeps its own folders and has no
updater, so it never touches an installed manager.

The loader and Mod API ship inside the manager. After changing
`../sf-sdk/loader/sfboot/*.gd`, or after `sfmod build modapi` (Mod API's source is
`../mods/modapi`), run:

```powershell
npm run sync-sdk         # copies every sfboot\*.gd and the newest dist\modapi-x.y.z.zip from ..\sf-sdk
```

Mod API is never in the mod list and can't be added from a file.

## Layout

```
src/core/      all the logic, plain TypeScript, unit-tested (tests/)
  edition.ts     folder names, the built-in server and game key, index URLs
  manager.ts     find game + saves, runtime folder, save backups, downloads, Play, report
  resolve.ts     dependencies, conflicts, versions, load order (SPEC 6)
  overlap.ts     the overlap report shown before Play (SPEC 5)
  overridecfg.ts the override.cfg the game reads (autoload order, mods' folder)
  manifest.ts    manifest v2, and v1 read as SPEC 1.3
  trust.ts       the mod list's signature check and public keys
  revoke.ts      withdrawn mods
  zipcheck.ts    zip safety checks; zipread.ts, zipwrite.ts, devzip.ts (mod folders)
  server.ts      server address and game key (settings.json may name another)
  vdf.ts semver.ts profiles.ts report.ts types.ts host.ts
src/app/       the window (main.ts, style.css), TauriHost (Rust commands), preview_host.ts (npm run dev)
src/assets/sfboot/      the loader (*.gd)        } both copied from ../sf-sdk by `npm run sync-sdk`;
src/assets/core_zip.ts  Sir Fallen Mod API's zip   } they ship inside the manager as a pair
src-tauri/     Rust: file, network and process I/O only. Writes only inside its
               own two folders (check_write in src/lib.rs), plus restoring a
               save backup
scripts/       sync-sdk.mjs, set-keys.mjs, release.ps1, make_icons.py
share/         READ ME FIRST.txt, zipped with the installer
```

## Data

`%LOCALAPPDATA%\SirFallenModManager`:
- `settings.json`, `profiles.json`;
- `mods\<id>\<version>.zip`, plus `local.json` for mods you added (zips and mod folders);
- `dev\<id>.zip`: a mod folder, zipped again on every Play;
- `index_cache.json` (the signed list), `index_seq.json` (the newest `seq` accepted), `notices_seen.json`;
- `runtime\<steam build>\`: the exe copy, `override.cfg`, `sf_launch.json`,
  `sf_report.json`;
- `save_backups\<time>\`: your real save (account folders, `custom_player_texture`,
  `settings.cfg`, `backup.json`), backed up before each Launch;
- `learned_autoloads.json`.

## Licence

MIT. See [LICENSE](LICENSE).
