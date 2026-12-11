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
import { openIndex, sha256Hex } from "./trust.ts";
import { serverBase, serverHeaders } from "./server.ts";
import { zipManifest } from "./zipread.ts";
import { readManifest, checkManifest, modType } from "./manifest.ts";
import { checkModZip, MAX_TOTAL } from "./zipcheck.ts";
import { zipDevFolder } from "./devzip.ts";
import { revocationFor, type Revocation } from "./revoke.ts";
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
  saveBackups: number;
  /** "Don't show this again" on the Launch notice (Steam achievements and leaderboards are off while modded). */
  hideLaunchNotice: boolean;
  /** The one-time "mods you add yourself haven't been reviewed" warning was shown (SPEC 8.2). */
  localWarningSeen: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  serverUrl: "",
  gameKey: "",
  steamPathOverride: "",
  keepBuilds: 2,
  saveBackups: 10,
  hideLaunchNotice: false,
  localWarningSeen: false,
};

export interface GameInfo {
  steamPath: string;
  gameDir: string;
  exe: string;
  buildId: string;
}

export interface SaveInfo {
  steamSave: string;
  steamAccounts: string[];
  modded: string;
  moddedAccounts: string[];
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

export class Manager {
  /** The loader's files, name -> source (src/assets/sfboot/*.gd: boot.gd, packs.gd, ...). */
  loaderFiles: Record<string, string>;

  /**
   * loader: the loader's files (src/assets/sfboot/*.gd), or just boot.gd's source.
   * coreZip: Sir Fallen Core's zip (src/assets/core_zip.ts). Core ships inside the
   * manager, like the loader, because the two only work as a pair. A Core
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

  private coreInfo: Promise<{ version: string; sha256: string; manifest: ModManifest } | null> | null = null;

  /** The built-in Core's version, hash and manifest (null in a build without one). */
  builtinCore(): Promise<{ version: string; sha256: string; manifest: ModManifest } | null> {
    this.coreInfo ??= (async () => {
      if (!this.coreZip.length) return null;
      const man = await zipManifest(this.coreZip);
      if (!man || man.id !== CORE_ID || typeof man.version !== "string") throw new Error("The built-in Core zip has no sfmods/core/manifest.json.");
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
    const modded = join(ad, this.edition.moddedDir);
    const le = join(ad, STANDALONE_LE_DIR);
    return {
      steamSave,
      steamAccounts: await accounts(steamSave),
      modded,
      moddedAccounts: await accounts(modded),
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

  /** First modded launch: copy the Steam save's account folders and settings into the modded save. */
  async seedModdedSave(): Promise<string[]> {
    const si = await this.saveInfo();
    if (si.moddedAccounts.length > 0) return [];
    const copied: string[] = [];
    for (const acc of si.steamAccounts) {
      await this.host.copyDir(join(si.steamSave, acc), join(si.modded, acc), true);
      copied.push(acc);
    }
    const cfg = join(si.steamSave, "settings.cfg");
    if ((await this.host.exists(cfg)) && !(await this.host.exists(join(si.modded, "settings.cfg")))) {
      await this.host.copyFile(cfg, join(si.modded, "settings.cfg"));
      copied.push("settings.cfg");
    }
    return copied;
  }

  async backupModdedSave(): Promise<string | null> {
    const si = await this.saveInfo();
    if (si.moddedAccounts.length === 0) return null;
    const root = join(await this.home(), "save_backups");
    const dest = join(root, stamp(this.host.now()));
    for (const acc of si.moddedAccounts) await this.host.copyDir(join(si.modded, acc), join(dest, acc), false);
    if (await this.host.exists(join(si.modded, "settings.cfg"))) await this.host.copyFile(join(si.modded, "settings.cfg"), join(dest, "settings.cfg"));
    const keep = (await this.settings()).saveBackups;
    const all = (await this.host.listDir(root)).filter((e) => e.isDir).map((e) => e.name).sort().reverse();
    for (const old of all.slice(keep)) await this.host.removeDir(join(root, old));
    return dest;
  }

  /** "Reset modded save from Steam save": backs up the modded save, then copies the Steam save over it. */
  async resetModdedSave(): Promise<string | null> {
    const backup = await this.backupModdedSave();
    const si = await this.saveInfo();
    for (const acc of si.moddedAccounts) await this.host.removeDir(join(si.modded, acc));
    await this.seedModdedSave();
    return backup;
  }

  /** Brings the standalone Level Editor's levels, art, TAS movies and online name over (never its game progress). */
  async importStandaloneLE(): Promise<{ copied: number; items: string[] }> {
    const si = await this.saveInfo();
    if (!si.standaloneLEExists) return { copied: 0, items: [] };
    let copied = 0;
    const items: string[] = [];
    for (const e of await this.host.listDir(si.standaloneLE)) {
      const src = join(si.standaloneLE, e.name);
      const dst = join(si.modded, e.name);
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
    return serverHeaders(s);
  }

  async fetchIndex(): Promise<ModIndex | string> {
    const s = await this.settings();
    let r;
    try {
      r = await this.host.httpGetText(serverBase(s) + "/api/mods/index", this.headers(s));
    } catch (e) {
      return `Couldn't reach the server: ${e}`;
    }
    if (r.status !== 200) return `The server answered ${r.status}.`;
    let payload: unknown;
    try {
      payload = JSON.parse(r.text);
    } catch {
      return "The server's answer isn't JSON.";
    }
    const idx = await openIndex(payload);
    if (typeof idx !== "string") await this.writeJson(join(await this.home(), "index_cache.json"), payload);
    return idx;
  }

  async cachedIndex(): Promise<ModIndex | null> {
    const payload = await this.readJson<unknown>(join(await this.home(), "index_cache.json"), null);
    if (!payload) return null;
    const idx = await openIndex(payload);
    return typeof idx === "string" ? null : idx;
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
        zipPath: l.zipPath ?? "",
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
   * zip64, too many or too big files, native libraries, Core, a v2 manifest
   * that fails 1.1, a pack with anything but pictures/sounds/fonts, a withdrawn mod.
   */
  async importLocalZip(path: string): Promise<LocalMod | string> {
    const slash = path.replace(/\//g, "\\").lastIndexOf("\\");
    const entry = (await this.host.listDir(path.slice(0, slash))).find((e) => e.name.toLowerCase() === path.slice(slash + 1).toLowerCase());
    if (entry && entry.size > MAX_TOTAL) return `That zip is over ${MAX_TOTAL / 1048576} MB.`;
    const bytes = await this.host.readBytes(path);
    const check = await checkModZip(bytes, { local: true });
    const man = check.manifest;
    if (man && man.id === CORE_ID) return "Sir Fallen Core is built into the manager, so it isn't added from a file. To try a new Core: sfmod build core, then npm run sync-sdk.";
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
    if (m.id === CORE_ID) return "Sir Fallen Core is built into the manager, so it can't be added as a folder.";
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
   * Every mod version we could run: the built-in Core, the signed index's mods,
   * plus local zips and dev folders when localZips is on. Core only ever comes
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
      out.push({ id: e.id, version: e.version, sha256: e.sha256, manifest: readManifest(e.manifest), zipPath: (await this.host.exists(p)) ? p : undefined, source: "index" });
    }
    return out;
  }

  /** The zip to run for this mod version: written out (Core), checked (local), zipped again (dev) or downloaded (index). */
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
      if ((await this.host.sha256File(p)) !== a.sha256) throw new Error(`Couldn't write Sir Fallen Core to ${p}.`);
      return p;
    }
    if (a.source === "local" || a.source === "dev") throw new Error(`${a.manifest.name}'s local zip changed or is gone; add it again.`);
    const s = await this.settings();
    const r = await this.host.download(serverBase(s) + "/api/mods/blob/" + a.sha256, p, this.headers(s));
    if (r.status !== 200) throw new Error(`Downloading ${a.manifest.name} failed (HTTP ${r.status}).`);
    if (r.sha256 !== a.sha256) {
      await this.host.removeFile(p);
      throw new Error(`${a.manifest.name} downloaded, but it isn't the file the signed mod list names. Not using it.`);
    }
    return p;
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
    const r = resolveProfile(profile, await this.available(index), game.buildId);
    if (isError(r)) return r;
    const { buildId, note } = await this.chooseBuild(game, r);
    return { resolved: r, game, buildId, notes: [...r.warnings, ...(note ? [note] : [])] };
  }

  async play(profile: Profile, index: ModIndex | null, onStep: (s: string) => void = () => {}): Promise<{ pid: number; runtime: string; notes: string[] } | { errors: string[] }> {
    const prep = await this.prepare(profile, index);
    if ("errors" in prep) return prep;
    const { resolved, game, buildId, notes } = prep;
    if (await this.host.isProcessRunning(GAME_EXE)) return { errors: ["Sir Fallen is already running. Close it first."] };

    onStep("Checking mods");
    const mods = [];
    for (const a of resolved.order) {
      onStep(`Getting ${a.manifest.name} ${a.version}`);
      const { zip, sha256 } = await this.ensureZip(a);
      mods.push({ id: a.id, version: a.version, zip, sha256 });
    }

    onStep("Preparing the modded game");
    const runtime = buildId === game.buildId ? await this.ensureRuntime(game, onStep) : await this.runtimeDir(buildId);
    if (buildId !== game.buildId) await this.writeLoader(runtime);

    onStep("Backing up the modded save");
    const seeded = await this.seedModdedSave();
    if (seeded.length) notes.push(`Made your modded save from a copy of your Steam save (${seeded.join(", ")}).`);
    else await this.backupModdedSave();

    const vanilla = [...VANILLA_AUTOLOADS, ...(await this.learnedAutoloads(buildId))];
    const cfgMods = resolved.order.map((a) => ({ id: a.id, autoloads: a.manifest.autoloads ?? [], extensions: a.manifest.extensions ?? [] }));
    await this.host.writeText(join(runtime, "override.cfg"), overrideCfg({ profile: profile.name, mods: cfgMods, vanilla, userDir: this.edition.moddedDir }));
    const reportPath = join(runtime, "sf_report.json");
    await this.host.removeFile(reportPath);
    const launch = {
      format: 1,
      profile: profile.name,
      game_build: buildId,
      mods,
      configs: profile.configs,
      report: reportPath,
      planned_autoloads: autoloadPlan({ profile: profile.name, mods: cfgMods, vanilla }).map((a) => a.name),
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
    const report = await this.readJson<BootReport | null>(join(last.runtime, "sf_report.json"), null);
    return { report, runtime: last.runtime, buildId: last.game_build ?? "", planned: last.planned_autoloads ?? [] };
  }
}
