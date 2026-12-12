# Reviewing a mod (for Frogorian)

The index is fully curated. A mod is listed only when you merge its pull
request. The merge is your sign-off. CI and the scanner help, but **you
reading the code is the real check**. A clean scan doesn't mean a mod is safe.

## 1. Before you read

- CI must be green, except "not reviewed yet" (you fix that last).
- The PR changes only `mods/<id>.json`. If it touches `tools/`, `scanner/`,
  `schema/`, `keys/`, `reviewers.json`, `revoked.json` or `.github/`, treat it
  as a change to the index itself, not a mod. Read every line.
- New mod: is the id sensible and not a near-copy of another mod's name?
- Open the mod's repo at the `commit` in the entry. Check the `tag` points at
  the same commit.

## 2. What to read

New mod: read every `.gd` file. Update: read the diff between the last
reviewed commit and the new one
(`https://github.com/<owner>/<repo>/compare/<old>...<new>`).

Look hard at:

- **Autoloads** (`manifest.json` → `autoloads`). They run as soon as the game
  starts, in every level.
- **Extensions** (`extensions`). Every function in `overrides` must call
  `super()`. Anything in `replaces` switches off the game's or another mod's
  code; ask why.
- **Network.** Which server, what is sent, what comes back. Nothing personal
  may leave the PC (Steam id is fine only if the mod needs it, e.g. a
  leaderboard). No downloading code or scenes that get run.
- **Files.** Only `user://` paths that belong to the mod. Never the game's
  save (`user://` save folders, `settings.cfg`) unless that is the mod's
  whole point and it says so. Never `res://` writes.
- **Loading.** `load()` / `preload()` of paths built at run time. Make sure
  they can't point at a script in `user://` or outside the game.
- **Calls by name.** `call()`, `callv()`, `Callable()`, `get()`/`set()` with a
  name that isn't written in the code. Find where the name comes from.
- **Anything you can't read.** Long strings, base64, binary `.scn`/`.res`
  files, generated code. Ask the author to ship it readable or drop it.
- **The zip, not just the repo.** CI checks the zip's manifest matches. If you
  want to be sure the zip is the repo, build it yourself from `commit` with
  `sfmod build` and compare the sha256 (builds are reproducible).

## 3. Using the scanner output

CI prints every finding in the job summary. You can also run it:

```
wsl.exe -e python3 scanner/sfscan.py <zip or mod folder> --info
```

- **error**: CI fails until it is gone or you allow it.
- **error (never allowed)**: `exec`, `dyn.code`, `dlc`, `sfboot`, `native`,
  `fs.write_res`, `resource.code`, `class_name`, `layout`, `pack.file`. No
  allow entry can pass these. The author must change the code.
- **warn**: CI passes, but read every one. Most `dyn.call`, `fs.dynamic` and
  `load.dynamic` warnings are fine; a few are how a bad mod hides.
- **info**: background (files outside `sfmods/<id>/`, engine timing).

Things the scanner can't see: a name built at run time from user input or a
server reply; a mod that downloads data and uses it to decide what to do; a
mod that behaves well until a date. That's why you read the code.

## 4. Allow-list sign-off

When you accept an error finding, add an entry to that version's
`scan_allow` in the PR (you can push to the PR branch or suggest it):

```json
"scan_allow": [
  { "key": "net.http:level_editor/*", "by": "frogorian", "why": "Level sharing server (sf-level-server)" }
]
```

- `by` must be in `reviewers.json`. `why` says what you checked.
- Keep keys narrow: one folder or one file. `net.http:*` allows HTTP anywhere
  in the mod, which is rarely what you mean.
- Keys use the line's hash, so a key with a hash (`net.http:a/b.gd:1a2b3c4d`)
  stops matching when that line changes. A `*` key keeps matching new lines:
  re-read those files on every update.
- CI warns about allow entries that matched nothing. Remove them.
- Allow entries carry over only if you copy them into the next version.

## 5. Paid DLC

Mods must never unlock paid DLC. This is a hard rule.

- The scanner's `dlc` rule (`phoenix_dlc`, `dlc_door`,
  `check_phoenix_dlc_install`, `check_supporter_dlc_install`) can't be
  allowed. Core's guard also resets these keys while modded (SPEC 3.7).
- `dlc.gold` (the gold armour) is a warning until you confirm whether it
  belongs to the Supporter DLC. If it does, make it an error in
  `scanner/rules.json` and fix Unlock Everything.
- Also look for loops that set "every" item or skin: they unlock DLC items
  without naming them.

## 6. Leaderboards

- A mod that changes how the game plays (speed, physics, inputs, timers,
  checkpoints, save states) must mark runs assisted: `SFCore.register_mode`
  with `assisted` (SPEC 3.5). Then the run never reaches a leaderboard.
- No direct Steam writes (`steam.write`): no stats, achievements, uploads,
  leaderboard scores. Leaderboards go through `SFCore.register_board_provider`.
- A mod with its own boards (like the Level Editor) must keep them separate
  from the game's boards.

## 7. Merging

1. Set `reviewed_by: ["frogorian"]` and `reviewed_at: "YYYY-MM-DD"` on the new
   version. Add `scan_allow` entries if needed.
2. CI is fully green. Merge.
3. On your PC: `python3 tools/build_index.py --key <your private key>`.
   This writes `site/index-v2.json` with a higher `seq`. Commit and push it.
   Agents use the test key only; never put the real key in the repo.

## 8. Pulling a mod

Add an entry to `revoked.json` (by `sha256`, or by `id` + `versions`), then
build and sign a new index. Managers turn the mod off and delete it. Never
delete a mod's file or a version from `mods/`: revoke it instead.

## Proposed allow entries for Frogorian's mods

From scanning `public/mods/*` on 2026-12-11. Add them when you review the
real 1.0.0 zips. Only `level_editor` needs any.

| Key | Why |
|---|---|
| `net.http:level_editor/level_select.gd:*` | Browse, upload, likes, comments, times: the level server |
| `net.http:sfmods/level_editor/le_boards.gd:*` | Per-level leaderboards on the level server |
| `net.http:level_editor/le_update.gd:*` | Only if the updater stays (see below) |

Must change before Level Editor can be listed (never-allowed findings):

- `level_editor.gd` `_hid_script`: `GDScript.new()` + `source_code`. Ship the
  two small scripts as files and `preload` them.
- `level_editor.gd` (two places): `take_over_path` on a loaded scene. Load
  with `CACHE_MODE_REPLACE` / `CACHE_MODE_IGNORE` instead.
- `le_art.gd`, `le_thumbs.gd`: `str_to_var` (can make objects). Use JSON.
- `le_update.gd`: a game updater that downloads files and copies them into
  the game folder (`copy_absolute`). Inside a mod this is the manager's job.
  Suggest removing it.
