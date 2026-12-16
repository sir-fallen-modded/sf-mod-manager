// The manager's work, independent of the UI: find the game and the saves, keep
// the modded runtime folder, fetch and check mods, and launch a profile.
//
// What it never does: write anything in the Steam folder or in the Steam save
// (%APPDATA%\SirFallen). Both are only read. Its own folders are the
// edition's (edition.ts).

import { join, stamp, type Host } from "./host.ts";
import { parseAppManifest, steamLibraries } from "./vdf.ts";
import { overrideCfg, VANILLA_AUTOLOADS, autoloadPlan } from "./overridecfg.ts";
import { EDITION, type Edition } from "./edition.ts";
import { resolveProfile, isError, CORE_ID, type Resolved } from "./resolve.ts";
import { openIndex, sha256Hex, MODS_PUBLIC_KEY_PEM } from "./trust.ts";
import { serverBase, serverHeaders, headersFor, httpProblem, allowedUrl } from "./server.ts";
import { zipManifest } from "./zipread.ts";
import { readManifest, checkManifest, modType } from "./manifest.ts";
import { checkModZip, MAX_TOTAL } from "./zipcheck.ts";
import { zipDevFolder } from "./devzip.ts";
import { revocationFor, type Revocation } from "./revoke.ts";
import { pruneGoneMods } from "./profiles.ts";
import { compareVersions } from "./semver.ts";
import type { Available, BootReport, ModIndex, ModManifest, Profile } from "./types.ts";

export const APP_ID = "2880990";
export const GAME_EXE = "sir_fallen.exe";
export const STEAM_SAVE_DIR = "SirFallen";
export const STANDALONE_LE_DIR = "SirFallenLevelEditor";

export interface Settings {
  /** Empty: the built-in Pi (server.ts). Set only by hand in settings.json, to test against another server. */
  serverUrl: string;
  /** The key for serverUrl; not used with the built-in server. */
  gameKey: string;
  steamPathOverride: string;
  keepBuilds: number;
  /** "Don't show this again" on the Launch notice (leaderboards are off while modded). */
  hideLaunchNotice: boolean;
  /** The one-time "mods you add yourself haven't been reviewed" warning was shown (SPEC 8.2). */
  localWarningSeen: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  serverUrl: "",
  gameKey: "",
  steamPathOverride: "",
  keepBuilds: 2,
  hideLaunchNotice: false,
  localWarningSeen: false,
};

export interface GameInfo {
  steamPath: string;
  gameDir: string;
  exe: string;
  buildId: string;
}

/** Save backups kept besides the very first one (which is kept for good). */
export const KEEP_BACKUPS = 20;
/** In each backup folder: what it is (only folders with it are offered for restore). */
export const BACKUP_INFO = "backup.json";

export interface SaveBackup {
  name: string;
  path: string;
  /** ISO time */
  made: string;
  reason: "launch" | "restore";
  /** the first backup ever: kept for good */
  first: boolean;
  accounts: string[];
}

export interface SaveInfo {
  /** The player's real save (%APPDATA%\SirFallen): modded play saves here too. */
  steamSave: string;
  steamAccounts: string[];
  /** The mods' data folder (user:// while modded). */
  modsData: string;
  /** Account folders left in the mods' folder by the old separate modded save (no longer used). */
  oldModdedAccounts: string[];
  standaloneLE: string;
  standaloneLEExists: boolean;
  /** Imported once already (le_imported.json in the manager's folder): the manager stops suggesting it. */
  standaloneLEImported: boolean;
}

/** A mod the user added themselves (<home>\mods\local.json, SPEC 8.2). */
export interface LocalMod {
  id: string;
  version: string;
  type: "code" | "pack";
  /** zip: added from a file. dev: a mod folder, zipped again on every Play. */
  kind: "zip" | "dev";
  /** The zip's (for dev: of the last zip made from the folder). */
  sha256: string;
  zipPath: string;
  devPath: string | null;
  /** As written in the mod (read through readManifest when used). */
  manifest: ModManifest;
  added: string;
}

/** The day a list was made, for "Offline: using the mod list from ...". */
export function listDate(idx: ModIndex): string {
  const d = typeof idx.generated === "number" ? new Date(idx.generated * 1000) : new Date(idx.generated);
  return isNaN(d.getTime()) ? "before" : d.toISOString().slice(0, 10);
}

/** One mod in sf_launch.json (SPEC 9.5). */
export interface LaunchMod {
  id: string;
  version: string;
  type: "code" | "pack";
  source: "builtin" | "index" | "local" | "dev";
  zip: string;
  sha256: string;
}

export class Manager {
  /** The loader's files, name -> source (src/assets/sfboot/*.gd: boot.gd, packs.gd, ...). */
  loaderFiles: Record<string, string>;

  /**
   * loader: the loader's files (src/assets/sfboot/*.gd), or just boot.gd's source.
   * coreZip: Sir Fallen Mod API's zip (src/assets/core_zip.ts). Mod API ships inside the
   * manager, like the loader, because the two only work as a pair. A Mod API
   * from the server's list or from a file is ignored.
   */
  constructor(public host: Host, loader: string | Record<string, string>, public coreZip: Uint8Array = new Uint8Array()) {
    this.loaderFiles = typeof loader === "string" ? { "boot.gd": loader } : { ...loader };
  }

  /**
   * Whether mod zips added from a file (local.json) count. The app turns this
   * off: for now it only runs mods from the Pi's signed list, and zips added
   * earlier must not stand in for the Pi's copies.
   */
  localZips = true;

  /** Which copy of the manager this is: folder names, server (edition.ts). */
  edition: Edition = EDITION;

  /** The public key the signed mod list must verify with (trust.ts; tests use their own). */
  indexKey: string = MODS_PUBLIC_KEY_PEM;

  private coreInfo: Promise<{ version: string; sha256: string; manifest: ModManifest } | null> | null = null;

  /** The built-in Mod API's version, hash and manifest (null in a build without one). */
  builtinCore(): Promise<{ version: string; sha256: string; manifest: ModManifest } | null> {
    this.coreInfo ??= (async () => {
      if (!this.coreZip.length) return null;
      const man = await zipManifest(this.coreZip);
      if (!man || man.id !== CORE_ID || typeof man.version !== "string") throw new Error("The built-in Mod API zip has no sfmods/modapi/manifest.json.");
      return { version: man.version, sha256: await sha256Hex(this.coreZip), manifest: readManifest(man) };
    })();
    return this.coreInfo;
  }

  // --- folders --------------------------------------------------------------

  async home(): Promise<string> {
    return join(await this.host.env("LOCALAPPDATA"), this.edition.homeDir);
  }
  async appData(): Promise<string> {
    return this.host.env("APPDATA");
  }

  /**
   * The folders' old names (before 2026-12-16) -> the new ones, once, at
   * start. Returns notices for the player (none when nothing needed moving).
   */
  async moveOldFolders(): Promise<string[]> {
    let lines: string[];
    try {
      lines = await this.host.moveOldFolders();
    } catch (e) {
      return [`The manager's folders have new names, but they couldn't be renamed yet: ${e instanceof Error ? e.message : e} Then restart the manager.`];
    }
    const out: string[] = [];
    for (const l of lines) {
      const [what, a, b, error] = l.split("\t");
      if (what === "both") out.push(`${a} is still there next to ${b}, which the manager uses now. Copy anything you still need (levels, TAS movies) from the old folder, then delete it.`);
      if (what === "failed") out.push(`Couldn't rename ${a} to ${b} (${error}). Close anything that has files open in it, then restart the manager.`);
    }
    return out;
  }

  /** A path inside the manager's folder under its old name -> the same path under the new one. */
  private async fromOldHome(p: string): Promise<string> {
    const old = join(await this.host.env("LOCALAPPDATA"), this.edition.oldHomeDir);
    if (!p || old.toLowerCase() === (await this.home()).toLowerCase()) return p;
    return p.toLowerCase().startsWith(old.toLowerCase() + "\\") ? join(await this.home(), p.slice(old.length + 1)) : p;
  }

  private async readJson<T>(path: string, fallback: T): Promise<T> {
    if (!(await this.host.exists(path))) return fallback;
    try {
      return JSON.parse(await this.host.readText(path)) as T;
    } catch {
      return fallback;
    }
  }
  private async writeJson(path: string, data: unknown): Promise<void> {
    await this.host.writeText(path, JSON.stringify(data, null, 2));
  }

  async settings(): Promise<Settings> {
    return { ...DEFAULT_SETTINGS, ...(await this.readJson(join(await this.home(), "settings.json"), {})) };
  }
  async saveSettings(s: Settings): Promise<void> {
    await this.writeJson(join(await this.home(), "settings.json"), s);
  }

  async profiles(): Promise<{ active: string; profiles: Profile[] }> {
    const p = await this.readJson(join(await this.home(), "profiles.json"), { active: "", profiles: [] as Profile[] });
    if (p.profiles.length === 0) p.profiles.push({ name: "Default", mods: {}, configs: {} });
    if (!p.profiles.some((x) => x.name === p.active)) p.active = p.profiles[0].name;
    return p;
  }
  async saveProfiles(p: { active: string; profiles: Profile[] }): Promise<void> {
    await this.writeJson(join(await this.home(), "profiles.json"), p);
  }

  // --- the game -----------------------------------------------------------

  /**
   * Finds the Steam copy of Sir Fallen. A folder chosen with Browse
   * (steamPathOverride) is tried first; auto-detect (Steam's folder from the
   * registry, and all its libraries) always runs too.
   */
  async detectGame(): Promise<GameInfo | string> {
    const s = await this.settings();
    if (s.steamPathOverride) {
      const g = await this.findInSteam(s.steamPathOverride);
      if (typeof g !== "string") return g;
    }
    const auto = await this.findInSteam((await this.host.steamPathFromRegistry()) || "C:\\Program Files (x86)\\Steam");
    return typeof auto === "string" ? "Sir Fallen wasn't found. Use Browse in Settings to show where it's installed." : auto;
  }

  /**
   * Browse: the user picked a folder. It may be the game's own folder
   * (...\steamapps\common\SirFallen), the Steam library above it, or Steam
   * itself: walks up to the library that has Sir Fallen's Steam manifest and
   * remembers that. Returns the game, or why that folder won't do.
   */
  async useInstallFolder(picked: string): Promise<GameInfo | string> {
    let dir = picked.replace(/\//g, "\\").replace(/\\+$/, "");
    for (let i = 0; i < 6 && dir; i++) {
      if (await this.host.exists(join(dir, "steamapps", `appmanifest_${APP_ID}.acf`))) {
        const g = await this.findInSteam(dir);
        if (typeof g === "string") return g;
        await this.saveSettings({ ...(await this.settings()), steamPathOverride: dir });
        return g;
      }
      const up = dir.lastIndexOf("\\");
      if (up < 0) break;
      dir = dir.slice(0, up);
    }
    return "Sir Fallen isn't in that folder. Pick the SirFallen folder in your Steam library (...\\steamapps\\common\\SirFallen).";
  }

  /** Sir Fallen in this Steam folder or library (and, for Steam's own folder, its other libraries). */
  private async findInSteam(steamPath: string): Promise<GameInfo | string> {
    if (!(await this.host.exists(steamPath))) return `There's no folder ${steamPath}.`;
    const libs = [steamPath];
    const vdf = join(steamPath, "steamapps", "libraryfolders.vdf");
    if (await this.host.exists(vdf)) libs.push(...steamLibraries(await this.host.readText(vdf)));
    for (const lib of [...new Set(libs.map((l) => l.replace(/\//g, "\\")))]) {
      const acf = join(lib, "steamapps", `appmanifest_${APP_ID}.acf`);
      if (!(await this.host.exists(acf))) continue;
      const m = parseAppManifest(await this.host.readText(acf));
      if (!m || !m.installdir) continue;
      const gameDir = join(lib, "steamapps", "common", m.installdir);
      const exe = join(gameDir, GAME_EXE);
      if (!(await this.host.exists(exe))) return `Sir Fallen's folder (${gameDir}) has no ${GAME_EXE}. Is it fully installed?`;
      return { steamPath, gameDir, exe, buildId: m.buildid || "unknown" };
    }
    return "Sir Fallen isn't installed in any of your Steam libraries.";
  }

  async saveInfo(): Promise<SaveInfo> {
    const ad = await this.appData();
    const accounts = async (dir: string) =>
      (await this.host.listDir(dir)).filter((e) => e.isDir && /^\d+$/.test(e.name)).map((e) => e.name);
    const steamSave = join(ad, STEAM_SAVE_DIR);
    const modsData = join(ad, this.edition.moddedDir);
    const le = join(ad, STANDALONE_LE_DIR);
    return {
      steamSave,
      steamAccounts: await accounts(steamSave),
      modsData,
      oldModdedAccounts: await accounts(modsData),
      standaloneLE: le,
      standaloneLEExists: await this.host.exists(le),
      standaloneLEImported: await this.host.exists(join(await this.home(), "le_imported.json")),
    };
  }

  // --- the runtime folder ---------------------------------------------------
  // runtime\<buildid>\: a copy of the Steam game's exe and DLLs, plus the
  // loader. The Steam folder is only read. One folder per Steam build, so the
  // build your mods were made for stays playable after Steam updates the game.

  async runtimeDir(buildId: string): Promise<string> {
    return join(await this.home(), "runtime", buildId);
  }

  async runtimeBuilds(): Promise<string[]> {
    return (await this.host.listDir(join(await this.home(), "runtime"))).filter((e) => e.isDir).map((e) => e.name);
  }

  /**
   * The runtime folder for this Steam build: a copy of the game's exe and DLLs.
   * A file is copied again only when Steam's one changed: its size and modified
   * time are kept in copied_from.json. (Not by hashing: the exe holds the whole
   * game, ~800 MB, and hashing it on every Launch took most of a minute.)
   */
  async ensureRuntime(game: GameInfo, onStep: (s: string) => void = () => {}): Promise<string> {
    const dir = await this.runtimeDir(game.buildId);
    const stampPath = join(dir, "copied_from.json");
    const stamps = await this.readJson<Record<string, { size: number; modified: number }>>(stampPath, {});
    const next: Record<string, { size: number; modified: number }> = {};
    for (const e of await this.host.listDir(game.gameDir)) {
      if (e.isDir) continue;
      const lower = e.name.toLowerCase();
      if (!(lower.endsWith(".exe") || lower.endsWith(".dll") || lower === "steam_appid.txt")) continue;
      const src = join(game.gameDir, e.name);
      const dst = join(dir, e.name);
      const was = stamps[e.name];
      const same = e.modified
        ? !!was && was.size === e.size && was.modified === e.modified && (await this.host.exists(dst))
        : (await this.host.exists(dst)) && (await this.host.sha256File(dst)) === (await this.host.sha256File(src)); // no time known: compare contents
      if (!same) {
        if (e.size > 50_000_000) onStep(`Copying the game (${Math.round(e.size / 1_000_000)} MB). Only after a Steam update...`);
        await this.host.copyFile(src, dst);
      }
      next[e.name] = { size: e.size, modified: e.modified ?? 0 };
    }
    await this.writeJson(stampPath, next);
    await this.writeLoader(dir);
    await this.host.writeText(join(dir, "steam_build.txt"), game.buildId);
    await this.pruneRuntimes(game.buildId);
    return dir;
  }

  /** Every loader file into runtime\<build>\sfboot\; old ones the SDK dropped are removed. */
  async writeLoader(runtime: string): Promise<void> {
    const dir = join(runtime, "sfboot");
    for (const e of await this.host.listDir(dir)) {
      if (!e.isDir && e.name.endsWith(".gd") && !(e.name in this.loaderFiles)) await this.host.removeFile(join(dir, e.name));
    }
    for (const [name, src] of Object.entries(this.loaderFiles)) await this.host.writeText(join(dir, name), src);
  }

  async pruneRuntimes(current: string): Promise<void> {
    const keep = (await this.settings()).keepBuilds;
    const builds = (await this.runtimeBuilds()).filter((b) => b !== current).sort((a, b) => Number(b) - Number(a));
    for (const b of builds.slice(Math.max(0, keep - 1))) await this.host.removeDir(await this.runtimeDir(b));
  }

  /** Which build to run: the current one, unless the mods were made for an older one we still have. */
  async chooseBuild(game: GameInfo, resolved: Resolved): Promise<{ buildId: string; note: string }> {
    const wanted = new Set<string>();
    let pinned = false;
    for (const a of resolved.order) {
      const b = a.manifest.game_builds ?? [];
      if (b.length) {
        pinned = true;
        b.forEach((x) => wanted.add(x));
      }
    }
    if (!pinned || wanted.has(game.buildId)) return { buildId: game.buildId, note: "" };
    const have = (await this.runtimeBuilds()).filter((b) => wanted.has(b)).sort((a, b) => Number(b) - Number(a));
    if (have.length) {
      return {
        buildId: have[0],
        note: `Steam updated Sir Fallen (build ${game.buildId}); your mods were made for build ${have[0]}, so the modded game runs that build until they are updated.`,
      };
    }
    return { buildId: game.buildId, note: `Your mods were made for Steam build ${[...wanted].join(", ")}; you have ${game.buildId}. They may not work.` };
  }

  // --- saves ----------------------------------------------------------------

  // Modded play uses the player's real save (%APPDATA%\SirFallen): progress,
  // unlocks and achievements count; leaderboards stay off (the loader's gate).
  // So the save is backed up before every Launch: the last KEEP_BACKUPS, plus
  // the very first backup for good. A backup holds the save's own parts: the
  // account folders, custom_player_texture\ and settings.cfg.

  private async saveParts(dir: string): Promise<{ dirs: string[]; files: string[]; accounts: string[] }> {
    const dirs: string[] = [];
    const files: string[] = [];
    for (const e of await this.host.listDir(dir)) {
      if (e.isDir && (/^\d+$/.test(e.name) || e.name === "custom_player_texture")) dirs.push(e.name);
      else if (!e.isDir && e.name === "settings.cfg") files.push(e.name);
    }
    return { dirs, files, accounts: dirs.filter((d) => /^\d+$/.test(d)) };
  }

  /** The backups of the real save, newest first. */
  async saveBackups(): Promise<SaveBackup[]> {
    const root = join(await this.home(), "save_backups");
    const out: SaveBackup[] = [];
    for (const e of await this.host.listDir(root)) {
      if (!e.isDir) continue;
      const path = join(root, e.name);
      const info = await this.readJson<Partial<SaveBackup> & { save?: string }>(join(path, BACKUP_INFO), {});
      if (info.save !== STEAM_SAVE_DIR) continue; // the old separate modded save's backups: never restored into the real save
      out.push({
        name: e.name,
        path,
        made: String(info.made ?? ""),
        reason: info.reason === "restore" ? "restore" : "launch",
        first: info.first === true,
        accounts: Array.isArray(info.accounts) ? info.accounts.map(String) : [],
      });
    }
    return out.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  }

  /** Backs up the real save; null when there is nothing to back up yet (never played). */
  async backupSave(reason: "launch" | "restore", spare = ""): Promise<string | null> {
    const si = await this.saveInfo();
    const parts = await this.saveParts(si.steamSave);
    if (parts.accounts.length === 0) return null;
    const root = join(await this.home(), "save_backups");
    const first = (await this.saveBackups()).length === 0;
    let name = stamp(this.host.now());
    for (let i = 2; await this.host.exists(join(root, name)); i++) name = `${stamp(this.host.now())}-${i}`;
    const dest = join(root, name);
    for (const d of parts.dirs) await this.host.copyDir(join(si.steamSave, d), join(dest, d), false);
    for (const f of parts.files) await this.host.copyFile(join(si.steamSave, f), join(dest, f));
    await this.writeJson(join(dest, BACKUP_INFO), { save: STEAM_SAVE_DIR, made: this.host.now().toISOString(), reason, first, accounts: parts.accounts });
    const rolling = (await this.saveBackups()).filter((b) => !b.first && b.name !== spare);
    for (const old of rolling.slice(KEEP_BACKUPS)) await this.host.removeDir(old.path);
    return dest;
  }

  /**
   * Puts a backup back into the real save, after backing up what is there now.
   * Sir Fallen must be closed. Returns the "before" backup, or why not.
   */
  async restoreSaveBackup(name: string): Promise<{ restored: number; before: string | null } | string> {
    if (await this.host.isProcessRunning(GAME_EXE)) return "Close Sir Fallen first.";
    const b = (await this.saveBackups()).find((x) => x.name === name);
    if (!b) return "That backup isn't there any more.";
    const before = await this.backupSave("restore", name);
    const restored = await this.host.restoreSave(b.path);
    return { restored, before };
  }

  /**
   * A warning when an account's save is much smaller than in the newest backup
   * (or gone): a sign it was wiped. Asked before Launch; "" when it looks fine.
   */
  async saveLooksWiped(): Promise<string> {
    const newest = (await this.saveBackups())[0];
    if (!newest) return "";
    const si = await this.saveInfo();
    for (const acc of newest.accounts) {
      const size = async (dir: string) => (await this.host.listDir(join(dir, acc))).find((e) => !e.isDir && e.name === "game_save_data.dat")?.size ?? 0;
      const was = await size(newest.path);
      const now = await size(si.steamSave);
      if (was > 4096 && now < was / 2) return `Your save is much smaller than at your last Launch (${Math.round(was / 1024)} KB then, ${Math.round(now / 1024)} KB now). It may have been wiped.`;
    }
    return "";
  }

  /** Brings the standalone Level Editor's levels, art, TAS movies and online name over (never its game progress). */
  async importStandaloneLE(): Promise<{ copied: number; items: string[] }> {
    const si = await this.saveInfo();
    if (!si.standaloneLEExists) return { copied: 0, items: [] };
    let copied = 0;
    const items: string[] = [];
    for (const e of await this.host.listDir(si.standaloneLE)) {
      const src = join(si.standaloneLE, e.name);
      const dst = join(si.modsData, e.name);
      if (e.isDir && ["le_levels", "le_cache", "custom_art", "tas"].includes(e.name)) {
        copied += await this.host.copyDir(src, dst, true);
        items.push(e.name + "\\");
      } else if (!e.isDir && (/^le_.*\.(cfg|json)$/.test(e.name) || e.name === "local_scores.json")) {
        if (!(await this.host.exists(dst))) {
          await this.host.copyFile(src, dst);
          copied++;
          items.push(e.name);
        }
      }
    }
    await this.writeJson(join(await this.home(), "le_imported.json"), { at: this.host.now().toISOString(), copied, items });
    return { copied, items };
  }

  // --- mods -------------------------------------------------------------------

  private headers(s: Settings): Record<string, string> {
    return serverHeaders(s, this.edition);
  }

  // --- the signed mod list (SPEC 9) --------------------------------------------

  /** Where the v2 list is fetched from, in order: a server named in settings.json, then the edition's. */
  async indexUrls(): Promise<string[]> {
    const s = await this.settings();
    const urls = s.serverUrl.trim() ? [serverBase(s, this.edition) + "/api/mods/index-v2"] : [];
    return [...new Set([...urls, ...this.edition.indexUrls])];
  }

  /** The highest v2 `seq` this manager accepted (<home>\index_seq.json), or null if none yet. */
  async storedSeq(): Promise<number | null> {
    const j = await this.readJson<{ seq?: unknown }>(join(await this.home(), "index_seq.json"), {});
    return typeof j.seq === "number" ? j.seq : null;
  }

  /** v2 lists only: refuses one older than the newest accepted (a replayed list could hide a withdrawal). */
  private async seqProblem(idx: ModIndex): Promise<string> {
    const stored = await this.storedSeq();
    if (idx.format !== 2) return stored === null ? "" : "The server sent an old-format mod list; ignoring it.";
    if (stored !== null && (idx.seq ?? -1) < stored) return "The mod list is older than the list you have; ignoring it.";
    return "";
  }

  private async accept(payload: unknown, idx: ModIndex): Promise<void> {
    const home = await this.home();
    await this.writeJson(join(home, "index_cache.json"), payload);
    if (idx.format === 2 && (idx.seq ?? 0) >= ((await this.storedSeq()) ?? -1)) await this.writeJson(join(home, "index_seq.json"), { seq: idx.seq });
    this.revocations = idx.revoked ?? [];
  }

  /**
   * Fetches the signed list: every v2 URL in order; if none works and this
   * manager has never accepted a v2 list, the old v1 endpoint; otherwise the
   * cached copy (signature and seq checked again). Returns the list and a note
   * for the window ("Offline: ...", "server busy"), or why there is none.
   */
  async fetchIndex(): Promise<{ index: ModIndex; note: string; fresh: boolean } | string> {
    const s = await this.settings();
    const problems: string[] = [];
    let busy = false;
    const tryUrl = async (url: string, v1: boolean): Promise<ModIndex | null> => {
      let r;
      try {
        r = await this.host.httpGetText(url, headersFor(url, s, this.edition));
      } catch (e) {
        problems.push(`Couldn't reach the server: ${e}`);
        return null;
      }
      if (r.status === 429 || r.status === 503) busy = true;
      if (r.status !== 200) {
        problems.push(httpProblem(r.status));
        return null;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(r.text);
      } catch {
        problems.push("The server's answer isn't JSON.");
        return null;
      }
      const idx = await openIndex(payload, this.indexKey, this.edition);
      if (typeof idx === "string") {
        problems.push(idx);
        return null;
      }
      if (!v1 && idx.format !== 2) {
        problems.push("The v2 address sent a v1 mod list; ignoring it.");
        return null;
      }
      const seq = await this.seqProblem(idx);
      if (seq) {
        problems.push(seq);
        return null;
      }
      await this.accept(payload, idx);
      return idx;
    };
    for (const url of await this.indexUrls()) {
      const idx = await tryUrl(url, false);
      if (idx) return { index: idx, note: "", fresh: true };
    }
    // The friends-test endpoint, only until this manager has seen a v2 list.
    if ((await this.storedSeq()) === null) {
      const idx = await tryUrl(serverBase(s, this.edition) + "/api/mods/index", true);
      if (idx) return { index: idx, note: "", fresh: true };
    }
    const cached = await this.cachedIndex();
    const why = busy ? "The server is busy. Try again later." : problems.find((p) => !p.startsWith("Couldn't reach")) ?? "Couldn't reach the server.";
    if (cached) return { index: cached, note: `${busy ? why + " " : ""}Offline: using the mod list from ${listDate(cached)}.`, fresh: false };
    return why;
  }

  /** The last accepted list, checked again (signature, format, seq). */
  async cachedIndex(): Promise<ModIndex | null> {
    const payload = await this.readJson<unknown>(join(await this.home(), "index_cache.json"), null);
    if (!payload) return null;
    const idx = await openIndex(payload, this.indexKey, this.edition);
    if (typeof idx === "string" || (await this.seqProblem(idx))) return null;
    this.revocations = idx.revoked ?? [];
    return idx;
  }

  /**
   * After a list is accepted (fresh or cached) and at start: withdrawn mods
   * (SPEC 9.4) are turned off in every profile, their zips deleted and local
   * copies removed. Mods the list no longer has (taken out of it, like Unlock
   * Everything) leave every profile and their downloads are deleted, without a
   * notice; local copies stay. Returns the notices to show; each is returned
   * only once (<home>\notices_seen.json).
   */
  async applyIndexRules(idx: ModIndex | null): Promise<string[]> {
    const home = await this.home();
    const seenPath = join(home, "notices_seen.json");
    const seen = new Set(await this.readJson<string[]>(seenPath, []));
    const notices: string[] = [];
    const notice = (key: string, text: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      notices.push(text);
    };
    const revs = idx?.revoked ?? this.revocations;
    this.revocations = revs;
    const noticed = new Set<string>(); // ids already named in this pass
    const said = (r: Revocation, id: string, name: string, version: string) => {
      noticed.add(id);
      notice(`revoked:${r.sha256 ?? r.id}:${id}:${version}`, `${name}${version ? " " + version : ""} was withdrawn: ${r.reason}. It has been turned off.`);
    };

    // local copies
    for (const lm of await this.localMods()) {
      const r = revocationFor(revs, { id: lm.id, version: lm.version, sha256: lm.kind === "zip" ? lm.sha256 : undefined });
      if (!r) continue;
      await this.removeLocalMod(lm.id, lm.version);
      said(r, lm.id, readManifest(lm.manifest).name, lm.version);
    }
    // downloaded zips
    const shaRevs = revs.some((r) => r.sha256);
    for (const d of await this.host.listDir(join(home, "mods"))) {
      if (!d.isDir || d.name === CORE_ID) continue;
      for (const f of await this.host.listDir(join(home, "mods", d.name))) {
        const m = /^(\d+\.\d+\.\d+)\.zip$/.exec(f.name);
        if (f.isDir || !m) continue;
        const path = join(home, "mods", d.name, f.name);
        const sha = shaRevs ? await this.host.sha256File(path) : undefined;
        const r = revocationFor(revs, { id: d.name, version: m[1], sha256: sha });
        if (!r) continue;
        await this.host.removeFile(path);
        said(r, d.name, d.name, m[1]);
      }
    }
    // profiles: off when nothing that can run is left; pins to a withdrawn version go
    const { profiles, active } = await this.profiles();
    const avail = await this.available(idx);
    let changed = false;
    if (idx) {
      const keep = new Set([CORE_ID, ...idx.mods.map((m) => m.id), ...(await this.localMods()).map((l) => l.id)]);
      for (const d of await this.host.listDir(join(home, "mods"))) {
        if (d.isDir && !keep.has(d.name)) await this.host.removeDir(join(home, "mods", d.name));
      }
      if (pruneGoneMods(profiles, keep).length) changed = true;
    }
    for (const p of profiles) {
      for (const [id, pm] of Object.entries(p.mods)) {
        const versions = avail.filter((a) => a.id === id);
        if (pm.pin && revocationFor(revs, { id, version: pm.pin }) && !versions.some((a) => a.version === pm.pin)) {
          delete pm.pin;
          changed = true;
        }
        const r = revs.find((x) => x.id === id);
        if (!r || versions.length) continue;
        if (pm.enabled || p.packs?.includes(id)) {
          pm.enabled = false;
          p.packs = p.packs?.filter((x) => x !== id);
          changed = true;
          if (!noticed.has(id)) said(r, id, id, r.version ?? "");
        }
      }
    }
    if (changed) await this.saveProfiles({ active, profiles });
    if (notices.length) await this.writeJson(seenPath, [...seen]);
    return notices;
  }

  /** id -> why, for the resolver's error about a withdrawn mod. */
  withdrawnReasons(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.revocations) if (r.id && !out[r.id]) out[r.id] = r.reason;
    return out;
  }

  zipPathFor(home: string, id: string, version: string, local = false): string {
    return join(home, "mods", id, `${version}${local ? "-local" : ""}.zip`);
  }

  /** Withdrawn mods from the last signed index the manager accepted (SPEC 9.4). */
  revocations: Revocation[] = [];

  async localMods(): Promise<LocalMod[]> {
    const raw = await this.readJson<Partial<LocalMod>[]>(join(await this.home(), "mods", "local.json"), []);
    const out: LocalMod[] = [];
    for (const l of Array.isArray(raw) ? raw : []) {
      if (!l || typeof l.id !== "string" || typeof l.version !== "string" || !l.manifest) continue;
      let type: "code" | "pack" = "code";
      try {
        type = modType(readManifest(l.manifest));
      } catch {
        continue;
      }
      out.push({
        id: l.id,
        version: l.version,
        type: l.type === "pack" || l.type === "code" ? l.type : type,
        kind: l.kind === "dev" ? "dev" : "zip", // old entries (no kind) are zips
        sha256: l.sha256 ?? "",
        zipPath: await this.fromOldHome(l.zipPath ?? ""),
        devPath: l.devPath ?? null,
        manifest: l.manifest,
        added: l.added ?? "",
      });
    }
    return out;
  }

  private async saveLocalMods(list: LocalMod[]): Promise<void> {
    await this.writeJson(join(await this.home(), "mods", "local.json"), list);
  }

  /** One local copy per mod: a new one replaces the old (its zip is deleted). */
  private async putLocalMod(lm: LocalMod): Promise<void> {
    const list = await this.localMods();
    for (const old of list.filter((m) => m.id === lm.id)) {
      if (old.zipPath && old.zipPath.toLowerCase() !== lm.zipPath.toLowerCase()) await this.host.removeFile(old.zipPath);
    }
    await this.saveLocalMods([...list.filter((m) => m.id !== lm.id), lm]);
  }

  private withdrawnText(name: string, version: string, r: Revocation): string {
    return `${name} ${version} was withdrawn: ${r.reason}. It can't be added.`;
  }

  /**
   * "Add mod from file": an unreviewed zip (SPEC 8). Refused: zip-slip names,
   * zip64, too many or too big files, native libraries, Mod API, a v2 manifest
   * that fails 1.1, a pack with anything but pictures/sounds/fonts, a withdrawn mod.
   */
  async importLocalZip(path: string): Promise<LocalMod | string> {
    const slash = path.replace(/\//g, "\\").lastIndexOf("\\");
    const entry = (await this.host.listDir(path.slice(0, slash))).find((e) => e.name.toLowerCase() === path.slice(slash + 1).toLowerCase());
    if (entry && entry.size > MAX_TOTAL) return `That zip is over ${MAX_TOTAL / 1048576} MB.`;
    const bytes = await this.host.readBytes(path);
    const check = await checkModZip(bytes, { local: true });
    const man = check.manifest;
    if (man && man.id === CORE_ID) return "Sir Fallen Mod API is built into the manager, so it isn't added from a file. To try a new Mod API: sfmod build modapi, then npm run sync-sdk.";
    if (check.problems.length || !man) return `That zip can't be added: ${check.problems.slice(0, 3).join("; ")}.`;
    const m = readManifest(man);
    const sha = await sha256Hex(bytes);
    const r = revocationFor(this.revocations, { id: m.id, version: m.version, sha256: sha });
    if (r) return this.withdrawnText(m.name, m.version, r);
    const dst = this.zipPathFor(await this.home(), m.id, m.version, true);
    await this.host.copyFile(path, dst);
    if ((await this.host.sha256File(dst)) !== sha) return "Copying the zip went wrong; try again.";
    const lm: LocalMod = { id: m.id, version: m.version, type: modType(m), kind: "zip", sha256: sha, zipPath: dst, devPath: null, manifest: man as unknown as ModManifest, added: this.host.now().toISOString() };
    await this.putLocalMod(lm);
    return lm;
  }

  /** "Add mod folder" (SPEC 8.1): remembers the folder; it's zipped now (to check it) and again on every Play. */
  async addDevFolder(folder: string): Promise<LocalMod | string> {
    const dir = folder.replace(/\//g, "\\").replace(/\\+$/, "");
    const mp = join(dir, "manifest.json");
    if (!(await this.host.exists(mp))) return "That folder has no manifest.json. Pick the mod's own folder (with manifest.json and res\\ or pack\\).";
    let raw: unknown;
    try {
      raw = JSON.parse(await this.host.readText(mp));
    } catch {
      return "That folder's manifest.json isn't valid JSON.";
    }
    const problems = checkManifest(raw, { local: true });
    if (problems.length) return `That mod's manifest has problems: ${problems.slice(0, 3).join("; ")}.`;
    const m = readManifest(raw);
    if (m.id === CORE_ID) return "Sir Fallen Mod API is built into the manager, so it can't be added as a folder.";
    const lm: LocalMod = { id: m.id, version: m.version, type: modType(m), kind: "dev", sha256: "", zipPath: "", devPath: dir, manifest: raw as ModManifest, added: this.host.now().toISOString() };
    const built = await this.rebuildDev(lm);
    if (typeof built === "string") return built;
    await this.putLocalMod(built);
    return built;
  }

  /** Zips a dev folder again into <home>\dev\<id>.zip; returns the updated entry, or why not. */
  async rebuildDev(lm: LocalMod): Promise<LocalMod | string> {
    if (!lm.devPath) return `${lm.id} has no folder.`;
    let raw: unknown;
    try {
      raw = JSON.parse(await this.host.readText(join(lm.devPath, "manifest.json")));
    } catch {
      return `${lm.devPath}\\manifest.json is missing or isn't valid JSON.`;
    }
    let m: ModManifest;
    try {
      m = readManifest(raw);
    } catch (e) {
      return `${lm.devPath}\\manifest.json: ${e instanceof Error ? e.message : e}`;
    }
    if (m.id !== lm.id) return `${lm.devPath}\\manifest.json now says id ${m.id}, not ${lm.id}. Add the folder again.`;
    const rv = revocationFor(this.revocations, { id: m.id, version: m.version });
    if (rv) return this.withdrawnText(m.name, m.version, rv);
    const zip = await zipDevFolder(this.host, lm.devPath, m.id, modType(m));
    if (typeof zip === "string") return `Can't use the folder ${lm.devPath}: ${zip}`;
    const check = await checkModZip(zip, { local: true });
    if (check.problems.length) return `Can't use the folder ${lm.devPath}: ${check.problems.slice(0, 3).join("; ")}.`;
    const sha = await sha256Hex(zip);
    const rs = revocationFor(this.revocations, { id: m.id, version: m.version, sha256: sha });
    if (rs) return this.withdrawnText(m.name, m.version, rs);
    const zipPath = join(await this.home(), "dev", `${m.id}.zip`);
    await this.host.writeBytes(zipPath, zip);
    return { ...lm, version: m.version, type: modType(m), sha256: sha, zipPath, manifest: raw as ModManifest };
  }

  async removeLocalMod(id: string, version?: string): Promise<void> {
    const list = await this.localMods();
    const gone = list.filter((m) => m.id === id && (version === undefined || m.version === version));
    for (const m of gone) if (m.zipPath) await this.host.removeFile(m.zipPath);
    await this.saveLocalMods(list.filter((m) => !gone.includes(m)));
  }

  /**
   * Every mod version we could run: the built-in Mod API, the signed index's mods,
   * plus local zips and dev folders when localZips is on. Mod API only ever comes
   * from inside the manager. Withdrawn versions are left out.
   */
  async available(index: ModIndex | null): Promise<Available[]> {
    const home = await this.home();
    const out: Available[] = [];
    const core = await this.builtinCore();
    if (core) out.push({ id: CORE_ID, version: core.version, sha256: core.sha256, manifest: core.manifest, zipPath: join(home, "mods", CORE_ID, `${core.version}-builtin.zip`), source: "builtin" });
    const local = this.localZips ? (await this.localMods()).filter((l) => l.id !== CORE_ID) : [];
    for (const l of local) {
      if (revocationFor(this.revocations, { id: l.id, version: l.version, sha256: l.kind === "zip" ? l.sha256 : undefined })) continue;
      out.push({ id: l.id, version: l.version, sha256: l.sha256, manifest: readManifest(l.manifest), zipPath: l.zipPath || undefined, source: l.kind === "dev" ? "dev" : "local" });
    }
    for (const e of index?.mods ?? []) {
      if (e.id === CORE_ID) continue;
      if (revocationFor(this.revocations, e)) continue;
      const p = this.zipPathFor(home, e.id, e.version);
      out.push({ id: e.id, version: e.version, sha256: e.sha256, manifest: readManifest(e.manifest), zipPath: (await this.host.exists(p)) ? p : undefined, source: "index", urls: e.urls ?? [], size: e.size });
    }
    return out;
  }

  /** The zip to run for this mod version: written out (Mod API), checked (local), zipped again (dev) or downloaded (index). */
  async ensureZip(a: Available): Promise<{ zip: string; sha256: string }> {
    if (a.source === "dev") {
      const lm = (await this.localMods()).find((m) => m.id === a.id && m.kind === "dev");
      if (!lm) throw new Error(`${a.manifest.name}'s folder isn't in the manager any more; add it again.`);
      const built = await this.rebuildDev(lm);
      if (typeof built === "string") throw new Error(built);
      await this.putLocalMod(built);
      return { zip: built.zipPath, sha256: built.sha256 };
    }
    return { zip: await this.ensureDownloaded(a), sha256: a.sha256 };
  }

  async ensureDownloaded(a: Available): Promise<string> {
    const home = await this.home();
    const p = a.zipPath ?? this.zipPathFor(home, a.id, a.version);
    if ((await this.host.exists(p)) && (await this.host.sha256File(p)) === a.sha256) return p;
    if (a.source === "builtin") {
      // Written out of the manager on first use (and again if it changed on disk).
      await this.host.writeBytes(p, this.coreZip);
      if ((await this.host.sha256File(p)) !== a.sha256) throw new Error(`Couldn't write Sir Fallen Mod API to ${p}.`);
      return p;
    }
    if (a.source === "local" || a.source === "dev") throw new Error(`${a.manifest.name}'s local zip changed or is gone; add it again.`);
    // SPEC 9.2: the entry's URLs in order, then the server's blob address. Each
    // download must have the signed sha256 and size, or it's deleted and the
    // next one is tried. The game key goes only to the server's own host.
    const s = await this.settings();
    const urls = [...new Set([...(a.urls ?? []).filter((u) => allowedUrl(u, this.edition)), serverBase(s, this.edition) + "/api/mods/blob/" + a.sha256])];
    let busy = false;
    const why: string[] = [];
    for (const url of urls) {
      let r;
      try {
        r = await this.host.download(url, p, headersFor(url, s, this.edition), a.size ? a.size : undefined);
      } catch (e) {
        why.push(String(e instanceof Error ? e.message : e));
        await this.host.removeFile(p).catch(() => {});
        continue;
      }
      if (r.status === 429 || r.status === 503) busy = true;
      if (r.status !== 200) {
        why.push(`HTTP ${r.status}`);
        continue;
      }
      if (r.sha256 !== a.sha256 || (a.size && r.size !== undefined && r.size !== a.size)) {
        await this.host.removeFile(p);
        why.push("not the file the signed mod list names");
        continue;
      }
      // the right file; still never take an unsafe zip (SPEC 8.3)
      const check = await checkModZip(await this.host.readBytes(p), { local: true });
      const unsafe = check.problems.filter((x) => !x.startsWith("manifest:"));
      if (unsafe.length) {
        await this.host.removeFile(p);
        throw new Error(`${a.manifest.name} ${a.version} isn't a safe mod zip (${unsafe[0]}). Not using it.`);
      }
      return p;
    }
    if (busy) throw new Error(`Couldn't download ${a.manifest.name}: the server is busy. Try again later.`);
    if (why.includes("not the file the signed mod list names")) throw new Error(`${a.manifest.name} downloaded, but it isn't the file the signed mod list names. Not using it.`);
    throw new Error(`Downloading ${a.manifest.name} failed (${why.join("; ") || "no address"}).`);
  }

  /** Newer index versions than what each profile mod resolved to. */
  updatesFor(resolved: Resolved, index: ModIndex | null): { id: string; from: string; to: string }[] {
    const out = [];
    for (const a of resolved.order) {
      const newest = (index?.mods ?? []).filter((m) => m.id === a.id).sort((x, y) => compareVersions(y.version, x.version))[0];
      if (newest && compareVersions(newest.version, a.version) > 0) out.push({ id: a.id, from: a.version, to: newest.version });
    }
    return out;
  }

  // --- launching ------------------------------------------------------------

  async learnedAutoloads(buildId: string): Promise<{ name: string; path: string }[]> {
    const all = await this.readJson<Record<string, { name: string; path: string }[]>>(join(await this.home(), "learned_autoloads.json"), {});
    return all[buildId] ?? [];
  }

  /** After a launch: game autoloads the loader saw that the manager didn't put in override.cfg (new in this Steam build). */
  async learnFromReport(buildId: string, report: BootReport, planned: string[]): Promise<string[]> {
    const plannedSet = new Set(planned);
    const fresh = (report.autoloads ?? []).filter((a) => !plannedSet.has(a.name) && !a.path.includes("/sfmods/"));
    if (fresh.length === 0) return [];
    const path = join(await this.home(), "learned_autoloads.json");
    const all = await this.readJson<Record<string, { name: string; path: string }[]>>(path, {});
    const list = all[buildId] ?? [];
    for (const f of fresh) if (!list.some((x) => x.name === f.name)) list.push(f);
    all[buildId] = list;
    await this.writeJson(path, all);
    return fresh.map((f) => f.name);
  }

  async prepare(profile: Profile, index: ModIndex | null): Promise<{ resolved: Resolved; game: GameInfo; buildId: string; notes: string[] } | { errors: string[] }> {
    const game = await this.detectGame();
    if (typeof game === "string") return { errors: [game] };
    const r = resolveProfile(profile, await this.available(index), game.buildId, { withdrawn: this.withdrawnReasons() });
    if (isError(r)) return r;
    const { buildId, note } = await this.chooseBuild(game, r);
    return { resolved: r, game, buildId, notes: [...r.warnings, ...(note ? [note] : [])] };
  }

  async play(profile: Profile, index: ModIndex | null, onStep: (s: string) => void = () => {}): Promise<{ pid: number; runtime: string; notes: string[] } | { errors: string[] }> {
    const prep = await this.prepare(profile, index);
    if ("errors" in prep) return prep;
    const { resolved, game, buildId, notes } = prep;
    if (await this.host.isProcessRunning(GAME_EXE)) return { errors: ["Sir Fallen is already running. Close it first."] };
    // Levels, TAS movies and the level-server login are still under the old
    // name: the game would start with an empty mods' folder. Try once more.
    const ad = await this.appData();
    const oldMods = join(ad, this.edition.oldModdedDir);
    if ((await this.host.exists(oldMods)) && !(await this.host.exists(join(ad, this.edition.moddedDir)))) {
      const why = (await this.moveOldFolders()).join(" ");
      if (await this.host.exists(oldMods) && !(await this.host.exists(join(ad, this.edition.moddedDir))))
        return { errors: [`Your mods' folder (${oldMods}) has to be renamed to ${this.edition.moddedDir} first. ${why}`.trim()] };
    }

    // Launch file v2 (SPEC 9.5): code mods in load order, then packs, highest priority first.
    onStep("Checking mods");
    const mods: LaunchMod[] = [];
    for (const a of [...resolved.order, ...resolved.packs]) {
      onStep(`Getting ${a.manifest.name} ${a.version}`);
      const { zip, sha256 } = await this.ensureZip(a);
      const r = revocationFor(this.revocations, { id: a.id, version: a.version, sha256 });
      if (r) return { errors: [`${a.manifest.name} ${a.version} was withdrawn: ${r.reason}.`] };
      mods.push({ id: a.id, version: a.version, type: modType(a.manifest), source: a.source, zip, sha256 });
    }

    onStep("Preparing the modded game");
    const runtime = buildId === game.buildId ? await this.ensureRuntime(game, onStep) : await this.runtimeDir(buildId);
    if (buildId !== game.buildId) await this.writeLoader(runtime);

    onStep("Backing up your save");
    await this.backupSave("launch");

    const vanilla = [...VANILLA_AUTOLOADS, ...(await this.learnedAutoloads(buildId))];
    const cfgMods = resolved.order.map((a) => ({ id: a.id, autoloads: a.manifest.autoloads ?? [], extensions: a.manifest.extensions ?? [] }));
    await this.host.writeText(join(runtime, "override.cfg"), overrideCfg({ profile: profile.name, mods: cfgMods, vanilla, userDir: this.edition.moddedDir }));
    const reportPath = join(runtime, "sf_report.json");
    await this.host.removeFile(reportPath);
    const launch = {
      format: 2,
      profile: profile.name,
      edition: this.edition.name,
      user_dir: this.edition.moddedDir,
      // the game's own save is the player's real one; achievements and stats
      // reach Steam (not in assisted runs); leaderboards stay off
      game_save: STEAM_SAVE_DIR,
      steam_progress: true,
      game_build: buildId,
      server: serverBase(await this.settings(), this.edition),
      mods,
      configs: profile.configs,
      report: reportPath,
      planned_autoloads: autoloadPlan({ profile: profile.name, mods: cfgMods, vanilla, userDir: this.edition.moddedDir }).map((a) => a.name),
    };
    const launchPath = join(runtime, "sf_launch.json");
    await this.host.writeText(launchPath, JSON.stringify(launch, null, 2));
    await this.writeJson(join(await this.home(), "last_launch.json"), { ...launch, runtime, time: this.host.now().toISOString() });

    onStep("Starting Sir Fallen");
    const pid = await this.host.spawn(join(runtime, GAME_EXE), ["++", `--sf-launch=${launchPath}`], runtime);
    return { pid, runtime, notes };
  }

  async lastReport(): Promise<{ report: BootReport | null; runtime: string; buildId: string; planned: string[] }> {
    const last = await this.readJson<{ runtime?: string; game_build?: string; planned_autoloads?: string[] }>(join(await this.home(), "last_launch.json"), {});
    if (!last.runtime) return { report: null, runtime: "", buildId: "", planned: [] };
    const runtime = await this.fromOldHome(last.runtime);
    const report = await this.readJson<BootReport | null>(join(runtime, "sf_report.json"), null);
    return { report, runtime, buildId: last.game_build ?? "", planned: last.planned_autoloads ?? [] };
  }
}
