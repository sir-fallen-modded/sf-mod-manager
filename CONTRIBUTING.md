# Contributing to the manager

The main guide is [sf-sdk/CONTRIBUTING.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/CONTRIBUTING.md): how to
propose a change, review, commit style, and how to test in the game safely.
[Code of conduct](https://github.com/sir-fallen-modded/sf-sdk/blob/main/CODE_OF_CONDUCT.md). Security problems:
[SECURITY.md](SECURITY.md), not a public issue.

What's special here:

- **Work with a copy built from source** (`npm run tauri dev`). It keeps its
  own folders and has no updater, so it can't touch an installed manager.
  Release builds are made by Frogorian (`scripts/release.ps1`).
- **Logic goes in `src/core`**, with unit tests in `tests/` (they use the fake
  host in `tests/fakehost.ts`). The Rust side stays plain I/O.
- **Keep the write guard** (`check_write` in `src-tauri/src/lib.rs`).
- **Names come from `src/core/edition.ts`.** Don't write data folder names
  anywhere else; a test checks this.
- **Some logic exists twice.** The load order (`src/core/resolve.ts`) and the
  override.cfg plan (`src/core/overridecfg.ts`) must match `sf-sdk`'s
  `tools/sfmodlib.py`. Change both, and keep SPEC 6.2's test vectors passing.
- **Never run downloaded content in the window.** Mod text (names,
  descriptions, help, changelogs) always goes through the escape helper
  (`h()` in `src/app/main.ts`), never in as raw HTML.
- Before a pull request: `npm test`, `npm run typecheck`, and
  `cargo test` in `src-tauri` if you changed Rust.
- Don't change version numbers in a pull request: they're raised when a
  release is made ([VERSIONING.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/docs/VERSIONING.md)). Add notes under
  `## Unreleased` at the top of `CHANGELOG.md`.

Frogorian reviews and merges every pull request for now.
