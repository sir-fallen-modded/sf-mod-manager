# AGENTS.md: sf-mod-manager

The rules in `C:\Coding\Sir Fallen\AGENTS.md` apply.

**Never press Play** (modded or normal), and never call the `spawn_game` command.
That starts Sir Fallen, and Frogorian is the only one who runs the game. `npm run tauri dev`
to look at the window is fine; clicking Play in it is not.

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
