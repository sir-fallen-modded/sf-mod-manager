// Which copy of the manager this is (SPEC 12). One build-time switch:
//   SF_EDITION=next (default): the public version in progress. Its own app id,
//     data folders and a local server, no updater. It can't touch the live
//     manager's files or the friends' server.
//   SF_EDITION=live: the real names, server and updater (the launch build).
// Vite puts the value in as __SF_EDITION__ (vite.config.ts); the Rust side has
// the same switch (src-tauri/src/edition.rs) and the page refuses to start if
// the two disagree.
//
// Every other file reads these names from EDITION. A test checks that no other
// file in src/ spells out a data folder name.

export type EditionName = "next" | "live";

export interface Edition {
  name: EditionName;
  /** Tauri identifier (tauri.conf.json / tauri.live.conf.json). */
  identifier: string;
  productName: string;
  /** The manager's own folder in %LOCALAPPDATA%. */
  homeDir: string;
  /**
   * The mods' data folder in %APPDATA% (override.cfg's custom_user_dir_name, so
   * the game's user://): levels, TAS movies, mod settings, logs. The game's own
   * save stays the player's real one (%APPDATA%\SirFallen, STEAM_SAVE_DIR).
   */
  moddedDir: string;
  /**
   * The two folders' names before 2026-12-16 (the manager's folder was
   * SirFallenMods, the mods' data folder SirFallenModded). The manager moves
   * them to the new names once, at start (move_old_folders in lib.rs).
   */
  oldHomeDir: string;
  oldModdedDir: string;
  /** The level server (mods, blobs, levels). */
  server: string;
  /** X-Game-Key for that server ("" = send none). Only ever sent to its host. */
  gameKey: string;
  /** Where the signed v2 mod list is fetched from, in order (the server first, then backups). */
  indexUrls: string[];
  /** Tauri's updater is registered and checked. */
  updater: boolean;
}

// The friends' Pi (live). The same server and key the level editor uses
// (le_online.gd SERVER and GAME_KEY): change them together. The key only keeps
// strangers out; what makes mods and updates safe is the signatures.
const LIVE_SERVER = "https://computa.taildbdf60.ts.net:8443";
const LIVE_GAME_KEY = "e44f8645724b614719d174fa7cbf6585";
const NEXT_SERVER = "http://127.0.0.1:8790";

const EDITIONS: Record<EditionName, Edition> = {
  next: {
    name: "next",
    identifier: "com.sirfallen.modmanager.next",
    productName: "Sir Fallen Mod Manager (Next)",
    homeDir: "SirFallenModManagerNext",
    moddedDir: "SirFallenModsNext",
    oldHomeDir: "SirFallenModsNext",
    oldModdedDir: "SirFallenModdedNext",
    server: NEXT_SERVER,
    gameKey: "",
    indexUrls: [NEXT_SERVER + "/api/mods/index-v2"],
    updater: false,
  },
  live: {
    name: "live",
    identifier: "com.sirfallen.modmanager",
    productName: "Sir Fallen Mod Manager",
    homeDir: "SirFallenModManager",
    moddedDir: "SirFallenMods",
    oldHomeDir: "SirFallenMods",
    oldModdedDir: "SirFallenModded",
    server: LIVE_SERVER,
    gameKey: LIVE_GAME_KEY,
    // TODO(launch): add the static backup copy (e.g. GitHub Pages) here (LAUNCH_PLAN.md).
    indexUrls: [LIVE_SERVER + "/api/mods/index-v2"],
    updater: true,
  },
};

export function editionFor(name: string): Edition {
  if (name !== "next" && name !== "live") throw new Error(`SF_EDITION must be "next" or "live", not "${name}".`);
  return EDITIONS[name];
}

declare const __SF_EDITION__: string | undefined;

export const EDITION: Edition = editionFor(typeof __SF_EDITION__ === "string" ? __SF_EDITION__ : "next");
