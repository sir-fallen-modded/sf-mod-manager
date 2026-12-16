# AGENTS.md: sf-mod-manager

The rules in `C:\Coding\Sir Fallen\AGENTS.md` apply.

**Agents never press Launch** (since 2026-12-14): the Next edition starts the
game on Frogorian's REAL save (`%APPDATA%\SirFallen`, since 2026-12-15) with
real achievements, and its mods' folder `%APPDATA%\SirFallenModdedNext` is
Frogorian's too. Never call `restore_save` / Restore outside unit tests.
Agents run the game only through `..\sf-sdk\devplay.ps1` (their own save,
`SirFallenModdedAgent`; see `C:\Coding\Sir Fallen\AGENTS.md`). To look at
the manager's screens, use `npm run dev` (a browser, sample data in memory,
Launch starts nothing) or `npm run tauri dev` without pressing Launch. Never
build or run a live-edition build.

`npm test`, `npm run typecheck` and `npm run build` are safe: the tests use
an in-memory fake host (`tests/fakehost.ts`) and touch no real files.

- Keep the logic in `src/core` and test it there. The Rust side stays dumb I/O.
- Keep the write guard (`check_write` in `src-tauri/src/lib.rs`) in place.
- `src/core/overridecfg.ts` and `../sf-sdk/tools/sfmod.py`
  (`override_cfg`) must produce the same autoload order. Change both together.
  The same goes for the load order (`src/core/resolve.ts` `loadOrder`, SPEC 6).
- The default build is the **next** edition (`SF_EDITION`, `src/core/edition.ts`):
  its own folders (`SirFallenModsNext`, `SirFallenModdedNext`), a local server
  (`http://127.0.0.1:8790`) and no updater. Never build or run the live edition.
