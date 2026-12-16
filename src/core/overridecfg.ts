// override.cfg for the modded runtime folder. Godot reads it from next to the
// exe at startup, before any script runs:
//   - the modded save folder (the edition's, edition.ts), and file logging;
//   - the autoload order: every game autoload is erased (=null) and added
//     again after SFBoot, so the bootstrap runs first. Setting a key to null
//     erases it; adding it again puts it at the end of the order.
//
// Written as text: Godot's ConfigFile drops null values.

import type { AutoloadDecl, ExtensionDecl } from "./types.ts";
import { EDITION } from "./edition.ts";

export const BOOT_PATH = "res://sfboot/boot.gd";

/** The game's autoloads, in order: 3.000.007 (August 2026) plus two the Phase 0 test found in build 25522898. The Steam
 *  build's pack is encrypted, so the manager can't read the live list; the
 *  loader reports it after each launch and `learned` adds any new ones. */
export const VANILLA_AUTOLOADS: { name: string; path: string }[] = [
  { name: "Utils", path: "res://singletons/utils.gd" },
  { name: "Events", path: "res://singletons/Events.gd" },
  { name: "Sounds", path: "res://singletons/sounds.tscn" },
  { name: "Stats", path: "res://singletons/stats.gd" },
  { name: "SirDownwellStats", path: "res://levels/other_levels/sir_downwell/sir_downwell_stats.gd" },
  { name: "GlobalSteam", path: "res://singletons/steam.tscn" },
  { name: "SaveAndLoad", path: "res://save_and_load/save_and_load.gd" },
  { name: "GlobalTimer", path: "res://singletons/global_timer.tscn" },
  { name: "MPManager", path: "res://singletons/mp_manager.gd" },
  { name: "RaceManager", path: "res://singletons/race_manager.gd" },
  { name: "Comms", path: "res://singletons/comms.gd" },
  { name: "GhostRecorder", path: "res://singletons/ghost_recorder.gd" },
  { name: "DevConsole", path: "res://singletons/dev_console.gd" },
  { name: "GifRecorder", path: "res://singletons/gif_recorder.gd" },
  { name: "Screenshotter", path: "res://singletons/screenshotter.gd" },
  { name: "ChaosManager", path: "res://singletons/chaos_manager.gd" },
  { name: "Birthdays", path: "res://singletons/birthdays.gd" },
  { name: "PartyManager", path: "res://singletons/party_manager.gd" },
  { name: "GoldBoard", path: "res://singletons/gold_board.gd" },
  { name: "Casino", path: "res://singletons/casino.gd" },
  // New in the September 2026 build; their place in the game's own order is
  // unknown (encrypted pack). They use Utils/Stats/SaveAndLoad, so they go last.
  { name: "DayNight", path: "res://singletons/day_night.gd" },
  { name: "GhostSpectate", path: "res://singletons/ghost_spectate.gd" },
];

export interface CfgMod {
  id: string;
  name?: string;
  autoloads: AutoloadDecl[];
  extensions: ExtensionDecl[];
}

export interface OverrideInput {
  profile: string;
  mods: CfgMod[]; // code mods, in load order
  vanilla?: { name: string; path: string }[]; // VANILLA_AUTOLOADS plus learned ones
  /** custom_user_dir_name: the edition's modded save folder unless given. */
  userDir?: string;
}

/** An autoload name: a GDScript identifier (SPEC 1.1; sfmodlib NAME_RE). It becomes a key in override.cfg. */
export const AUTOLOAD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** No line breaks or control characters (a profile name may come from a share code). */
function oneLine(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
}

function q(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/**
 * The autoload order (SPEC 6.4; sfmod.py override_cfg must match):
 *   SFBoot; Mod API's early autoloads; every game autoload, pointing at the LAST
 *   link of its chain if mods extend it; then the mods' own autoloads in load
 *   order. v1 stubs: a real autoload of the same name replaces the stub and
 *   goes at the end. Throws (with a message for the user) on an early autoload
 *   outside Mod API, a name the game or the loader uses, or two mods adding one name.
 */
export function autoloadPlan(input: OverrideInput): { name: string; path: string; source: string }[] {
  const vanilla = input.vanilla ?? VANILLA_AUTOLOADS;
  const vanillaNames = new Set(vanilla.map((v) => v.name));
  const early: { name: string; path: string; source: string }[] = [];
  const late = new Map<string, { name: string; path: string; source: string; stub: boolean }>();
  const top = new Map<string, string>(); // game autoload name -> script of its last link
  const label = (m: CfgMod) => m.name || m.id;
  for (const m of input.mods) {
    for (const e of m.extensions) if (e.autoload) top.set(e.autoload, e.script);
    for (const a of m.autoloads) {
      if (typeof a.name !== "string" || !AUTOLOAD_NAME_RE.test(a.name)) {
        throw new Error(`${label(m)} adds an autoload called ${JSON.stringify(a.name)}, which isn't a valid name (letters, digits and _).`);
      }
      if (vanillaNames.has(a.name) || a.name === "SFBoot" || (a.name === "ModAPI" && !(m.id === "modapi" && a.early))) {
        throw new Error(`${label(m)} adds an autoload called ${a.name}, which is the game's or the loader's.`);
      }
      const entry = { name: a.name, path: a.path, source: m.id };
      if (a.early) {
        if (m.id !== "modapi") throw new Error(`${label(m)} has an early autoload (${a.name}); only Sir Fallen Mod API may.`);
        early.push(entry);
        continue;
      }
      const prev = late.get(a.name);
      const stub = !!a.stub;
      if (!prev) late.set(a.name, { ...entry, stub });
      else if (prev.stub && !stub) {
        // a real one replaces the stub, and goes at the end
        late.delete(a.name);
        late.set(a.name, { ...entry, stub });
      } else if (!prev.stub && !stub && prev.source === m.id) {
        // the same mod twice: the later entry wins, at the end (as sfmodlib.autoload_plan)
        late.delete(a.name);
        late.set(a.name, { ...entry, stub });
      } else if (!prev.stub && !stub) {
        const other = input.mods.find((x) => x.id === prev.source);
        throw new Error(`${other ? label(other) : prev.source} and ${label(m)} both add an autoload called ${a.name}. Turn one of them off.`);
      }
      // a stub after a real one (or after another stub): ignored
    }
  }
  const out = [{ name: "SFBoot", path: BOOT_PATH, source: "loader" }, ...early];
  for (const v of vanilla) {
    out.push({ name: v.name, path: top.get(v.name) ?? v.path, source: top.has(v.name) ? "extension" : "game" });
  }
  for (const l of late.values()) out.push({ name: l.name, path: l.path, source: l.source });
  return out;
}

export function overrideCfg(input: OverrideInput): string {
  const vanilla = input.vanilla ?? VANILLA_AUTOLOADS;
  const plan = autoloadPlan(input);
  const lines = [
    `; Written by the Sir Fallen Mod Manager for profile ${q(oneLine(input.profile)).slice(1, -1)}.`,
    "; Rewritten on every Launch; edits here are lost.",
    "",
    "[application]",
    "",
    "config/use_custom_user_dir=true",
    `config/custom_user_dir_name=${q(input.userDir ?? EDITION.moddedDir)}`,
    "",
    "[debug]",
    "",
    "file_logging/enable_file_logging=true",
    "file_logging/enable_file_logging.pc=true",
    "",
    "[autoload]",
    "",
    "; the game's autoloads, erased so they can be added again after SFBoot",
  ];
  for (const v of vanilla) lines.push(`${v.name}=null`);
  lines.push("");
  for (const a of plan) lines.push(`${a.name}=${q("*" + a.path)}`);
  lines.push("");
  return lines.join("\n");
}
