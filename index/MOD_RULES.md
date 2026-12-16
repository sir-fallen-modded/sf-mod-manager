# Mod rules

These are the rules for every Sir Fallen mod in the mod list. This file is the
one true copy; other repos link here. Reviewers refuse or pull a mod that breaks
them.

Mods you add to the manager yourself ("Local – not reviewed") aren't checked
against these rules by a person. The loader's safety checks still apply to
them.

## Hard rules

A mod that breaks one of these is refused, or pulled from the list if it is
already there.

1. **No paid DLC.** A mod must never unlock paid DLC (the Phoenix DLC, its door,
   Supporter items), directly or by unlocking "everything" in a loop. Mod API resets
   DLC items to what Steam says you own on every scene change.
2. **No leaderboard abuse.** Modded runs never reach the game's Steam
   leaderboards. Modded play uses the player's real save, so progress and
   achievements count, except in assisted runs and Level Editor levels. A mod
   must not try to get round the Steam gate, call Steam's achievement or stat
   functions itself, change the save's progress outside normal play, or upload
   scores. A mod that changes how the game plays
   (speed, physics, inputs, timers, checkpoints, save states) must mark its runs
   as assisted (`ModAPI.register_mode`). A mod with its own boards keeps them
   separate from the game's.
3. **Nothing taken without permission.** No art, sound, music, fonts or code
   from other games or other people unless you have their permission, and the
   licence lets you share it. Say where every asset comes from in your README.
4. **No malware.** Nothing that harms the player, their PC, their accounts or
   other players. No hidden downloads, no collecting personal data, no
   behaving differently after a date or on a signal.
5. **No native code or programs.** No `.dll`, `.so`, `.dylib`, GDExtension,
   `.exe`, scripts for other languages, nested zips or `.pck` files. No running
   programs (`OS.execute` and friends).
6. **No code made at run time.** No `Expression`, `GDScript.new`, `str_to_var`,
   or loading scripts from `user://` or from the internet.
7. **Readable code.** Reviewers must be able to read everything. No packed,
   encoded or minified code, no binary scenes that hide scripts.
8. **No touching the loader.** Don't read or change `SFBoot`, `sf_launch.json`,
   `sf_report.json` or `override.cfg`, and don't ship files under `sfboot/`.

## Rules for code

- **Chain, don't own.** A function you override must call `super()`. If your mod
  really replaces a function, list it in the manifest's `replaces`, and say why.
- Don't extend `class_name` scripts or `steam.gd`. Use the SF API hooks instead.
- No `class_name` in your mod. Use `const X = preload("res://...")`.
- Keep your files under `res://sfmods/<id>/`. Never ship a file the game already
  has, or one another mod ships.
- Names you add to game scripts start with `<your mod id>_`.
- Inside a link, use plain names only for the game's members and your own.
  Something another mod (or Mod API) adds to the same game script: `get("name")`,
  `call("name")`, or the SF API. (Godot checks a link against the game's
  script, not the links under it; see sf-sdk/DESIGN.md "What a link can see".)
- Files: only your own `user://` files. Never write `res://`. Leave the game's
  save alone unless that is the mod's whole point and its page says so.
- Network: only if the mod needs it, to a server named in the README. Nothing
  personal leaves the PC.
- List what you register with the SF API in the manifest's `hooks`.

## Rules for resource packs

- Pictures, sounds and fonts only. No scripts, scenes or resources that can
  carry code (`.gd`, `.tscn`, `.tres`).
- You made it, or you have permission and a licence that allows sharing.
- Pick a licence for your art (for example `CC-BY-4.0`) and put it in the
  manifest and `LICENSE`.

## Rules for listing

- One public git repo per mod, with `README.md`, `CHANGELOG.md` and `LICENSE`.
- Manifest v2 with `licence` and `source`.
- The zip in the list is built from a tagged commit in that repo.
- Ids are unique forever. `modapi` and its old id `core` can't be used.

## What happens when a rule is broken

- Before listing: the pull request is refused, or the author is asked to fix it.
- After listing: the mod is added to `revoked.json`. Every manager turns it off
  and deletes it the next time it reads the list.
- Malware, or trying to get round review, can get an author banned from the
  list.

How to submit: [SUBMITTING.md](SUBMITTING.md). How reviewers check:
[REVIEWING.md](REVIEWING.md). Report a malicious mod privately:
[SECURITY.md](SECURITY.md).
