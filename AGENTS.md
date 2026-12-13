# AGENTS.md: sf-mod-manager

The rules in `C:\Coding\Sir Fallen\AGENTS.md` apply.

**Launch only in the Next edition** (`npm run tauri dev`), and only by the
steps in `C:\Coding\Sir Fallen\AGENTS.md` ("The one exception"): it starts
the game with the test save `%APPDATA%\SirFallenModdedNext`. Before Launch,
record checksums of `%APPDATA%\SirFallen` and `%APPDATA%\SirFallenModded`;
after the game closes, check they are unchanged, and stop everything if not.
Never launch a live-edition build. A game started this way can't reach Steam
from an agent's shell (that is expected).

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
