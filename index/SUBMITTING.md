# Getting your mod listed

The mod list in the Sir Fallen Mod Manager comes from this repo. Frogorian reads
every mod before it is listed. To ask for a listing, you open a pull request
that adds one small file.

You can always use a mod without listing it: the manager can add a zip or a
mod folder ("Local – not reviewed").

Read the [mod rules](MOD_RULES.md) first. Every listed mod follows them.

## 1. Make your mod repo

- One public git repo per mod, named after the mod's id (e.g. `my_mod`).
- Lay it out as [SPEC section 1.6](https://github.com/sir-fallen-modded/sf-sdk/blob/main/docs/SPEC.md#16-repo-and-zip-layout) says: `manifest.json`, `res/` (code mods) or
  `pack/` (resource packs), `README.md`, `CHANGELOG.md`, `LICENSE`.
- Use manifest v2 (`"manifest": 2`). A listed mod needs `licence` and
  `source` (your repo's `https://` URL).
- The id: lowercase letters, digits and `_`, starting with a letter. It must
  be new: not `modapi` or `core`, not used by another mod.
- Keep your files under `res/sfmods/<id>/`.
- Run the checks: `sfmod check <id>` (in sf-sdk) and the scanner:
  `python3 scanner/sfscan.py path/to/your/mod`. Fix what you can. For anything
  left, write down why your mod needs it.

## 2. Tag a release

1. Write the version's notes in `CHANGELOG.md` under `## 1.0.0`.
2. Commit. Tag the commit: `git tag v1.0.0`, push the tag.
3. Build the zip: `sfmod build <id>`. The same commit always gives the same zip.
4. Make a GitHub release for the tag and attach the zip
   (`<id>-<version>.zip`).
5. Note the zip's sha256 and size in bytes:
   `sha256sum my_mod-1.0.0.zip` and `stat -c %s my_mod-1.0.0.zip`
   (PowerShell: `Get-FileHash` and `(Get-Item file).Length`).

## 3. Open a pull request here

Fork this repo and add `mods/<id>.json`:

```json
{
  "id": "my_mod",
  "type": "code",
  "repo": "https://github.com/you/my_mod",
  "versions": [
    {
      "version": "1.0.0",
      "sha256": "the zip's sha256, 64 lowercase hex",
      "size": 12345,
      "urls": ["https://github.com/you/my_mod/releases/download/v1.0.0/my_mod-1.0.0.zip"],
      "commit": "the full 40-character commit id",
      "tag": "v1.0.0",
      "manifest": { "copy of sfmods/my_mod/manifest.json from the zip": "" },
      "changelog": "the notes for this version",
      "scan_allow": [],
      "reviewed_by": [],
      "reviewed_at": ""
    }
  ]
}
```

- Leave `scan_allow`, `reviewed_by` and `reviewed_at` empty. Frogorian fills them.
- `type` is `"code"` or `"pack"` and must match the manifest.
- Fill in the pull request template. Explain each scanner error.
- One mod per pull request.

CI checks the file, downloads your zip, compares it, and runs the scanner. A
"not reviewed yet" warning is normal: it goes away when Frogorian signs off.

## Updating your mod

Same steps for the new version. In your pull request, add one new object at
the **end** of `versions`. Don't change the old ones (only Frogorian may add a
mirror URL to them). Versions only go up.

Frogorian reads what changed between your last listed commit and the new one, so
small, clear commits get reviewed faster.

## What gets a mod refused

The full list is in [MOD_RULES.md](MOD_RULES.md). The short version:

- Unlocking paid DLC, in any way.
- Running programs, native code (`.dll`, `.so`, GDExtension), or making code
  at run time (`Expression`, `GDScript.new`, `str_to_var`).
- Hiding what the code does (packed or encoded code, unreadable files).
- Sending runs that the mod changed to the game's leaderboards.
- Touching files outside the game's `user://` folder, or the game's own save,
  without a clear reason that the mod's page states.

If your mod is pulled later (a bug or a problem), it goes in `revoked.json`
and the manager turns it off for everyone.
