# Sir Fallen Mod Manager

A Windows app for playing Sir Fallen with mods:
- finds the Steam copy of Sir Fallen and your save;
- lists and downloads mods from the curated, signed mod list;
- adds your own mods from a zip or a mod folder ("Local – not reviewed");
- profiles (which mods and resource packs are on), with share codes;
- warns when two mods change the same game function;
- a **Play** button for the chosen profile. Normal play is still Steam's Play
  button.

Modded play runs a copy of the Steam game's exe from the manager's own folder,
on your real save (`%APPDATA%\SirFallen`): progress, unlocks and achievements
count; Steam leaderboards stay off. Runs with the TAS or practice tools on, and
Level Editor levels, don't count at all. The save is backed up before every
Launch (the last 20, and the first one for good) and can be restored in
Settings. The Steam game folder is only ever read.

- How it works with the game: [../sf-sdk/DESIGN.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/DESIGN.md).
- What to test: [TEST_PLAN_manager.md](TEST_PLAN_manager.md) and
  [../sf-sdk/TEST_PLAN.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/TEST_PLAN.md).
- [Contributing](CONTRIBUTING.md). [Security](SECURITY.md).
  [Mod rules](../sf-mod-manager/index/MOD_RULES.md).

## Status

Work in progress for the public release. The unit tests pass; most of the
new parts haven't been tried with the game yet (see the test plan). Everything
stays version `1.0.0` until the public release.

## Editions

One build-time switch, `SF_EDITION` (`src/core/edition.ts`,
`src-tauri/src/edition.rs`). The two copies never share folders.

| | `next` (default) | `live` (`scripts/release.ps1`) |
|---|---|---|
| App id | `com.sirfallen.modmanager.next` | `com.sirfallen.modmanager` |
| Window title | Sir Fallen Mod Manager (Next) | Sir Fallen Mod Manager |
| Data | `%LOCALAPPDATA%\SirFallenModsNext` | `%LOCALAPPDATA%\SirFallenMods` |
| Mods' files (the game's user://) | `%APPDATA%\SirFallenModdedNext` | `%APPDATA%\SirFallenModded` |
| Game save | `%APPDATA%\SirFallen` (real) | `%APPDATA%\SirFallen` (real) |
| Server | `http://127.0.0.1:8790`, no game key | the Pi, with the built-in game key |
| Mod list key | test key (`npm run set-keys`) | Frogorian's current key (in `trust.ts`) |
| Updater | off | on (`src-tauri/tauri.live.conf.json`) |

Build and run the `next` edition while working on the manager. The `live`
edition is for the release.

## Building

You need Rust (rustup.rs) and Node.js LTS on Windows.

```powershell
npm install
npm test                 # unit tests (an in-memory fake host; touches no real files)
npm run typecheck
npm run build            # type check + the web part into dist\
cd src-tauri; cargo test; cd ..   # the Rust side's tests
npm run dev              # the window in a browser at http://localhost:1420, with sample data
npm run tauri dev        # the real app (next edition)
```

For a mod list, run `sf-level-server` on port 8790 with an index from
`sfmod index` (see its README).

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
  edition.ts     next/live names, the built-in server and game key, index URLs
  manager.ts     find game + saves, runtime folder, seeding/backups, downloads, Play, report
  resolve.ts     dependencies, conflicts, versions, load order (SPEC 6)
  overlap.ts     the overlap report shown before Play (SPEC 5)
  overridecfg.ts the override.cfg the game reads (autoload order, modded save folder)
  manifest.ts    manifest v2, and v1 read as SPEC 1.3
  trust.ts       the mod list's signature check and public keys
  revoke.ts      withdrawn mods
  zipcheck.ts    zip safety checks; zipread.ts, zipwrite.ts, devzip.ts (mod folders)
  server.ts      server address and game key (settings.json may name another)
  vdf.ts semver.ts profiles.ts report.ts types.ts host.ts
src/app/       the window (main.ts, style.css), TauriHost (Rust commands), preview_host.ts (npm run dev)
src/assets/sfboot/      the loader (*.gd)        } both copied from ../sf-sdk by `npm run sync-sdk`;
src/assets/core_zip.ts  Sir Fallen Mod API's zip   } they ship inside the manager as a pair
src-tauri/     Rust: file, network and process I/O only. Writes only inside the
               edition's two folders (check_write in src/lib.rs)
scripts/       sync-sdk.mjs, set-keys.mjs, release.ps1, make_icons.py
share/         READ ME FIRST.txt, zipped with the installer for friends
```

## Data

The edition's folder in `%LOCALAPPDATA%` (`SirFallenModsNext` / `SirFallenMods`):
- `settings.json`, `profiles.json`;
- `mods\<id>\<version>.zip`, plus `local.json` for mods you added (zips and mod folders);
- `dev\<id>.zip`: a mod folder, zipped again on every Play;
- `index_cache.json` (the signed list), `index_seq.json` (the newest `seq` accepted), `notices_seen.json`;
- `runtime\<steam build>\`: the exe copy, `override.cfg`, `sf_launch.json`,
  `sf_report.json`;
- `save_backups\<time>\`: your real save (account folders, `custom_player_texture`,
  `settings.cfg`, `backup.json`), backed up before each Launch;
- `learned_autoloads.json`.

## The server

The manager uses its edition's server and game key, built in
(`src/core/edition.ts`). Nobody types an address. The live values are the same
as the Level Editor's (`le_online.gd`): change them together. The game key isn't
a secret; the signatures are what make downloads safe.

To test against another server, put `"serverUrl"` (and `"gameKey"`) in the
edition's `settings.json` by hand. Manager updates (live only) always come from
the endpoint in `src-tauri/tauri.live.conf.json`.

## Keys

The manager holds only public keys. Private keys live in `..\sf-sdk\keys\`
(git-ignored) and never go into the manager.

**Next edition (for working on it):** a test mod-list key.

```powershell
cd ..\sf-sdk; .\sfmod.ps1 keygen; cd ..\sf-mod-manager   # test keys; refuses to overwrite
npm run set-keys
```

`set-keys` copies `..\sf-sdk\keys\mods_public.pem` into `src/core/trust.ts`
(`NEXT_MODS_PUBLIC_KEY_PEM`) and nothing else. It refuses Frogorian's live key. The
next edition has no updater, so it needs no updater key.

**Live edition (release only, Frogorian):** it keeps Frogorian's current keys so friends'
installs keep trusting it and update by themselves:
- the mod-list public key: `LIVE_MODS_PUBLIC_KEY_PEM` in `src/core/trust.ts`;
- the updater public key: `plugins.updater.pubkey` in
  `src-tauri/tauri.live.conf.json`;
- the updater private key: `..\sf-sdk\keys\manager_updater.key` when you run
  `release.ps1` (a copy of Frogorian's current one).

Never make new live keys: installed managers would stop accepting the list or
updates. (A fork with its own keys: `npm run tauri signer generate -- -w
..\sf-sdk\keys\manager_updater.key`, then put the public key in
`tauri.live.conf.json` by hand.)

## Releasing (Frogorian, at launch)

While friends test, the manager and every mod stay at 1.0.0. Builds are told
apart by their build time: `release.ps1` builds it in (`SF_BUILD_TIME`) and
writes `build_time.txt` next to the installer. An installed manager takes a
release with a higher version, or the same version built later
(`src-tauri/src/lib.rs`), and its "i" box shows the build date.

1. Add to the `## 1.0.0` section of `CHANGELOG.md` (the update's notes).
2. `.\scripts\release.ps1` (or `-NoPassword` if the updater key has none). It
   sets `SF_EDITION=live`, runs `npm run sync-sdk`, checks that
   `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json` have
   the same version and that `CHANGELOG.md` has its section, then builds with
   `--config src-tauri/tauri.live.conf.json`. It also makes
   `..\Share\Sir Fallen Mod Manager.zip` for first installs: the installer plus
   `share\READ ME FIRST.txt`.
3. `cd ..\sf-sdk; .\sfmod.ps1 publish-manager` copies the update into
   `..\_local_publish\manager`. Sending it to the real server needs
   `--target pi` and `SF_ALLOW_PI=1`.

Installed live managers check `/api/manager/latest` when they start. With a
newer build there, they download it, check its signature against the updater
public key, and install it (a small installer window, then the manager opens
again). `npm run tauri dev` only shows the notice.

Mods: `sfmod build`, `index`, `publish` at the same version. Managers download
a mod again when its checksum changed. Mod API ships inside the manager, so a Mod API
fix is a manager release.

For the official release, start real versions: raise all three version files
and add a `## <version>` section.

## Licence

MIT. See [LICENSE](LICENSE).
