# sfscan: the mod scanner

`sfscan.py` reads a Sir Fallen mod and lists the risky things in it. It is
stdlib Python (3.9 or newer) and has two files: `sfscan.py` and `rules.json`.
`sf-sdk` keeps a copy of both (`sfmod vendor-scanner`).

## What it can and can't do

Read this first.

- **A static scanner cannot catch everything.** GDScript can build a method
  name, a path or a class name at run time. The scanner sees the code, not
  what it does when it runs. A careful author can hide things it will miss.
- It catches the usual ways to do harm, and the usual ways to hide them:
  names split into pieces (`"exe" + "cute"`), `%` formatting, `join()`,
  `replace()`, `\u` escapes, character codes, `char()` chains, base64 and hex
  strings, `call()` / `callv()` / `Callable()` by name, `ClassDB.instantiate`,
  `Engine.get_singleton("OS")`, `OS` kept in a variable.
- When it can't tell, it warns (`dyn.call`, `fs.dynamic`, `load.dynamic`).
  A warning means "a person must read this line".
- **Human review is the real gate.** A mod gets into the index only when Frogorian
  has read its code and merged the pull request. The scanner helps the reviewer look in
  the right places. A clean scan never means "safe". See `../REVIEWING.md`.

## Run it

```
python3 sfscan.py PATH [--type code|pack] [--allow FILE] [--json] [--info]
```

- `PATH` is a mod zip or a mod repo folder (`manifest.json` + `res/` or `pack/`).
- `--allow FILE`: reviewed allow entries, a JSON list of
  `{"key", "by", "why"}` (or `{"scan_allow": [...]}`).
- `--json`: the whole result as JSON. `--info`: also print info findings.
- Exit 0 = no unallowed errors. 1 = unallowed errors. 2 = it couldn't read the mod.

On Windows, run it in WSL: `wsl.exe -e python3 scanner/sfscan.py ../mods/tas`.

From Python:

```python
from sfscan import scan_path, VERSION
r = scan_path(path, allow=[{"key": "net.http:level_editor/*", "by": "frogorian", "why": "Level server"}])
r["errors"], r["warnings"], r["findings"]
```

## Findings and keys

Each finding has `rule`, `severity` (`error`, `warn`, `info`), `allowable`,
`file` (the game path without `res://`), `line`, `text`, `msg`, `key` and
`allowed_by`.

`key` is `<rule>:<file>:<h8>`. `h8` is the first 8 hex of the sha1 of the line
with spaces squeezed. It stays the same when the line moves.

Allow entries match keys with `fnmatch`. `*` also matches `/` and `:`.
So `net.http:level_editor/*` allows every HTTP finding under `level_editor/`.

- Entries in the index's `scan_allow` are reviewed. They switch errors off.
- A mod repo's own `scan_allow.json` is the author's proposal. The scanner
  shows those findings as "allowed by author, needs review". They still count.
- Some rules can **never** be allowed (`exec`, `dyn.code`, `dlc`, `sfboot`,
  `native`, `layout`, ...). Allow entries are ignored for them. The only
  exception is Mod API's own scan (Mod API is not listed in the index).

## Rules

The table is in SPEC.md section 11.3. `rules.json` holds the patterns and
lists. Additions to the spec's list:

| Rule | Severity | Why |
|---|---|---|
| `fs.literal` | warn | A string that looks like a path on the player's PC (`C:\`, `/home/`, `%APPDATA%`). |
| `load.dynamic` | warn | `load()` with a path built at run time. |
| `dlc.gold` | warn | The gold armour (Supporter DLC?). Warn until Frogorian confirms (SPEC 3.7). |

Small differences from the spec's table, on purpose:

- `get()` / `set()` with a non-literal name are `info`, not `warn`.
  Dictionaries use `get(key)` all the time.
- Loading a `.gd` from `res://` outside the mod (a game script, Mod API's
  `export_compat.gd`) is fine. From `user://` or outside the game it is
  `dyn.code`. Another mod's `sfmods/<id>/` script is a `load.path` warning
  (the mod must `requires` it). Extension scripts (`sfmods/<id>/ext/...`) are
  never allowed.
- `layout` "files at game paths" uses `game_paths` in `rules.json`: the
  game's script, scene and data files from the December decompile. Files
  outside `sfmods/<id>/` that aren't game files are `info`.

## Tests

`../tests/test_scanner.py`. The files in `../tests/fixtures/evasion/` each try
to sneak something past the scanner and say what it must find
(`# expect: dlc`). Add a fixture whenever someone finds a new trick.

```
wsl.exe -e python3 -m unittest discover -s tests
```
