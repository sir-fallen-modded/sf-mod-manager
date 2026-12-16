> **Merged into [sf-sdk/TEST_PLAN.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/TEST_PLAN.md) (Wave 3, 2026-12-12). Follow that one; this file is kept for reference.**

# Test plan: manager (area C, Wave 1)

Everything here is **UNTESTED** in the real app with the game. Agents only ran
the unit tests, the Rust tests and one `npm run tauri dev` start (the window
opened as "Sir Fallen Mod Manager (Next)"; nothing was clicked).

Use the **next** edition (the default build). It keeps to its own folders:
`%LOCALAPPDATA%\SirFallenModsNext` and `%APPDATA%\SirFallenModdedNext`. The
live manager and its folders (`SirFallenMods`, `SirFallenModded`) must stay
untouched. Note their "last modified" times before you start.

For a mod list, run the local server from `sf-level-server` on port 8790
(SPEC 13.3) with an index built by `sfmod index` (test key).

## 1. Editions (SPEC 12)

1. `npm run tauri dev`. The window title says **(Next)**. UNTESTED
2. Settings > Your save shows `...\SirFallen`, Mods' files `...\SirFallenModdedNext`, Save backups none yet. UNTESTED
3. With the server off: the Mods page says it couldn't reach the server (no
   crash, no update notice). There is no manager-update check at all. UNTESTED
4. After the steps below: `SirFallenMods` and `SirFallenModded` have the same
   modified times as before. UNTESTED
5. (At launch only) `.\scripts\release.ps1` builds the live edition: title
   without "(Next)", real folders, updater on. Not for now. UNTESTED

## 2. Mod list v2 (SPEC 9)

1. Server on with `index-v2.json`: Refresh lists the mods. UNTESTED
2. Stop the server, restart the manager: "Offline: using the mod list from
   <date>" under the list; mods still launch from downloaded zips. UNTESTED
3. Serve an older index (lower `seq`): refused ("older than the list you
   have"), the newer cached one stays. UNTESTED
4. Server answers 429 or 503: "The server is busy. Try again later." UNTESTED
5. Index entry with two `urls` where the first is wrong/missing: the download
   falls through to the next and then to `/api/mods/blob/<sha>`. UNTESTED
6. A large mod (tens of MB) downloads without the manager's memory jumping
   (it's streamed to disk). UNTESTED

## 3. Withdrawn mods (SPEC 9.4)

1. Add a mod to `revoked` (by id, `versions: "*"`), rebuild the index, Refresh.
   A red notice: "<Name> <version> was withdrawn: <reason>. It has been turned
   off." It's off in every profile, its zip in `mods\<id>\` is gone. UNTESTED
2. Restart the manager: the notice doesn't come back. UNTESTED
3. "Add mod from file" with that mod's zip: refused. UNTESTED
4. A profile that had `bhop_fix` or `unlock_everything` (mods the list no
   longer has): they leave the profile and their downloads are deleted, with
   no notice. UNTESTED

## 4. Load order and overlaps (SPEC 5, 6)

1. All of Frogorian's mods on: Launch works. The order is by id (SPEC 6.2
   vector 7): modapi, level_editor, practice, tas, uncapped_fps. Play normally
   a while (SPEC 15.6). UNTESTED (needs the game)
2. Two test mods whose manifests both claim `player_tick`: the Mods page shows
   the error and Launch refuses. UNTESTED
3. A mod that `replaces` a function another mod `overrides`: yellow
   **Overlaps** tag, and the fold-out says "X replaces f.g, so Y's change to it
   doesn't run." UNTESTED
4. After a launch with v2 mods: Settings > Troubleshooting > Last launch lists
   the loader's warnings (if any). UNTESTED (needs the game)

## 5. Local mods (SPEC 8)

1. Mods > **Add mod from file** the first time: the "haven't been reviewed"
   warning, with Add it / Cancel. Only once. UNTESTED
2. A good zip: added, on in the profile, red **Local – not reviewed** tag.
   UNTESTED
3. A zip with a `.dll`, a `../` name, or `sfmods/modapi/`: refused with the
   reason. UNTESTED
4. **Add mod folder** on `public\mods\<some mod>` (has `manifest.json`, `res\`):
   added with the folder path shown. Change a file in it, Launch: the change
   is in the game (the folder is zipped again into `SirFallenModsNext\dev\`).
   UNTESTED (needs the game)
5. A folder with a junction inside `res\`: refused ("link or junction").
   UNTESTED
6. A local copy of a mod the index also has: the row gets a **Copy:
   reviewed/local** switch; Launch uses the chosen one (see `sf_launch.json`
   `source`). UNTESTED
7. **Remove local copy**: gone; the folder itself is untouched. UNTESTED

## 6. Resource packs (SPEC 7.5)

1. Add two packs (zip or folder). They're listed under **Resource packs**.
   UNTESTED
2. Turn both on: the last one turned on is on top. ▲/▼ reorder them. UNTESTED
3. Launch: `runtime\<build>\sf_launch.json` lists code mods first, then the
   packs in the shown order, `"type": "pack"`. UNTESTED
4. In the game, the higher pack wins a file both replace (needs area E's
   loader part, SPEC 7.7). UNTESTED (needs the game)
5. (Wave 3b) After that launch, close the game and open Settings >
   Troubleshooting > **Last launch**. Under **Resource packs** each pack shows
   "N files applied, M skipped". Click a pack: every file is listed. Skipped
   files say why in plain words (a misspelled file, e.g. `Knight.png` for
   `knight.png`, says the game has no file there; the lower pack's copy of a
   shared file says a higher pack replaces it). Pack warnings (wrong picture
   size) show in amber under the packs. A dev pack folder with a `Thumbs.db` or
   `desktop.ini` in it still launches. UNTESTED (needs the game). The merged
   plan is in `sf-sdk/TEST_PLAN.md`; add this step there in the next merge.

## 7. Launch file v2 (SPEC 9.5)

1. After a Launch, `sf_launch.json` has `format: 2`, `edition: "next"`,
   `user_dir: "SirFallenModdedNext"`, `server: "http://127.0.0.1:8790"`, and
   each mod's `type` and `source`. UNTESTED
2. The game's save goes to `%APPDATA%\SirFallenModdedNext` only (SPEC 15.8;
   needs area A's loader). UNTESTED (needs the game)
3. `runtime\<build>\sfboot\` holds every loader file the SDK has (`boot.gd`,
   and `packs.gd` once area E adds it; run `npm run sync-sdk` first). UNTESTED
