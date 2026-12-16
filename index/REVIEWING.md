# Reviewing a mod (for Frogorian)

The index is fully curated. A mod is listed only when you merge its pull
request. The merge is your sign-off. CI and the scanner help, but **you
reading the code is the real check**. A clean scan doesn't mean a mod is safe.

What a mod may and may not do is in [MOD_RULES.md](MOD_RULES.md). Refuse a
mod that breaks them, and point the author at the rule.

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
  allowed. Mod API's guard also resets these keys while modded (SPEC 3.7).
- `dlc.gold` (the gold armour) is a warning until you confirm whether it
  belongs to the Supporter DLC. If it does, make it an error in
  `scanner/rules.json` and fix Unlock Everything.
- Also look for loops that set "every" item or skin: they unlock DLC items
  without naming them.

## 6. Leaderboards

- A mod that changes how the game plays (speed, physics, inputs, timers,
  checkpoints, save states) must mark runs assisted: `ModAPI.register_mode`
  with `assisted` (SPEC 3.5). Then the run never reaches a leaderboard.
- No direct Steam writes (`steam.write`): no stats, achievements, uploads,
  leaderboard scores. Leaderboards go through `ModAPI.register_board_provider`.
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

From scanning `public/mods/*` again on 2026-12-12. Only `level_editor`
needs any. Both are already in `mods/level_editor.json` (`scan_allow`),
marked **pending your sign-off**: when you review the real 1.0.0 zip, keep
them (drop the "PENDING" words) or remove them.

| Key | Why |
|---|---|
| `net.http:level_editor/level_select.gd:*` | Browse, upload, likes, comments, times: the level server |
| `net.http:sfmods/level_editor/le_boards.gd:*` | Per-level leaderboards on the level server |

Checked 2026-12-12: every request in those two files goes to
`LeOnline.base_url(cfg["server"])`, and `cfg["server"]` is always
`ModAPI.server_url()` (`le_online.gd` `load_cfg`). The `:*` covers any line
in that one file, so read new HTTP lines in those files on every update.

The 2026-12-11 blockers are gone: the hidden-wall scripts are files,
`take_over_path` and `str_to_var` are gone, and `le_update.gd` is removed.
The scanner finds no never-allowed findings in `level_editor` now.
