import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { FakeHost } from "./fakehost.ts";
import { makeZip, man } from "./helpers.ts";
import { Manager } from "../src/core/manager.ts";
import { computeOverlap } from "../src/core/overlap.ts";
import type { ModIndex } from "../src/core/types.ts";

const STEAM = "C:\\Steam";
const GAME = "D:\\SteamLibrary\\steamapps\\common\\SirFallen";
const ROAM = "C:\\Users\\t\\AppData\\Roaming";
const HOME = "C:\\Users\\t\\AppData\\Local\\SirFallenModsNext";
const MODDED = `${ROAM}\\SirFallenModdedNext`;

function world(): FakeHost {
  const h = new FakeHost();
  h.put(`${STEAM}\\steamapps\\libraryfolders.vdf`, `"libraryfolders" { "0" { "path" "C:\\\\Steam" } "1" { "path" "D:\\\\SteamLibrary" } }`);
  h.put(`D:\\SteamLibrary\\steamapps\\appmanifest_2880990.acf`, `"AppState" { "appid" "2880990" "installdir" "SirFallen" "buildid" "25522898" }`);
  h.put(`${GAME}\\sir_fallen.exe`, "EXE-v1");
  h.put(`${GAME}\\steam_api64.dll`, "DLL");
  h.put(`${GAME}\\godotsteam.x86_64.dll`, "DLL2");
  h.put(`${GAME}\\readme.txt`, "not copied");
  h.put(`${ROAM}\\SirFallen\\7656119\\game_save_data.dat`, "REAL SAVE");
  h.put(`${ROAM}\\SirFallen\\7656119\\additional_resources\\save_1.dat`, "BACKUP");
  h.put(`${ROAM}\\SirFallen\\settings.cfg`, "[settings]");
  return h;
}

function index(zips: Record<string, Uint8Array>): ModIndex {
  return {
    format: 1,
    generated: 0,
    mods: Object.entries(zips).map(([key, z]) => {
      const [id, version] = key.split("@");
      return { id, version, sha256: createHash("sha256").update(z).digest("hex"), size: z.length, manifest: man(id, version, id === "core" ? { autoloads: [{ name: "SFCore", path: "res://sfmods/core/sf_core.gd", early: true }] } : { requires: { core: ">=1.0.0" } }), changelog: "" };
    }),
  };
}

// Core as the manager ships it (src/assets/core_zip.ts).
const CORE_ZIP = makeZip({
  "sfmods/core/manifest.json": JSON.stringify(man("core", "1.0.0", { autoloads: [{ name: "SFCore", path: "res://sfmods/core/sf_core.gd", early: true }] })),
});

describe("Manager", () => {
  it("finds the game in a second Steam library", async () => {
    const m = new Manager(world(), "BOOT");
    expect(await m.detectGame()).toEqual({ steamPath: STEAM, gameDir: GAME, exe: `${GAME}\\sir_fallen.exe`, buildId: "25522898" });
  });

  it("Browse: takes the game's own folder, remembers its library, and auto-detect still backs it up", async () => {
    const h = world();
    h.registry = null; // auto-detect finds nothing (no Steam in the registry, none at the default path)
    const m = new Manager(h, "BOOT");
    expect(await m.detectGame()).toMatch(/Use Browse/);
    expect(await m.useInstallFolder("C:\\Users\\t\\Documents")).toMatch(/isn't in that folder/);
    const g = await m.useInstallFolder(GAME + "\\");
    expect(g).toEqual({ steamPath: "D:\\SteamLibrary", gameDir: GAME, exe: `${GAME}\\sir_fallen.exe`, buildId: "25522898" });
    expect((await m.settings()).steamPathOverride).toBe("D:\\SteamLibrary");
    expect(await m.detectGame()).toEqual(g);
    // a chosen folder that's gone: auto-detect takes over again
    h.registry = STEAM;
    await m.saveSettings({ ...(await m.settings()), steamPathOverride: "E:\\Gone" });
    expect(await m.detectGame()).toMatchObject({ steamPath: STEAM, gameDir: GAME });
  });

  it("copies exe + DLLs into runtime\\<build>, writes the loader, recopies when Steam updates the exe", async () => {
    const h = world();
    const m = new Manager(h, "BOOT SOURCE");
    const g = await m.detectGame();
    if (typeof g === "string") throw new Error(g);
    const dir = await m.ensureRuntime(g);
    expect(dir).toBe(`${HOME}\\runtime\\25522898`);
    expect(h.text(`${dir}\\sir_fallen.exe`)).toBe("EXE-v1");
    expect(h.text(`${dir}\\sfboot\\boot.gd`)).toBe("BOOT SOURCE");
    expect(await h.exists(`${dir}\\readme.txt`)).toBe(false);
    // nothing changed: no copy, and no hashing of the (in real life ~800 MB) exe
    const before = h.writes.length;
    let hashed = 0;
    const sha = h.sha256File.bind(h);
    h.sha256File = async (p: string) => (hashed++, sha(p));
    await m.ensureRuntime(g);
    expect(h.writes.slice(before).some((w) => w.toLowerCase().endsWith("sir_fallen.exe"))).toBe(false);
    expect(hashed).toBe(0);
    // Steam replaced the exe (newer modified time): copied again
    h.put(`${GAME}\\sir_fallen.exe`, "EXE-v2");
    await m.ensureRuntime(g);
    expect(h.text(`${dir}\\sir_fallen.exe`)).toBe("EXE-v2");
  });

  it("seeds the modded save once, then backs it up before each launch, keeping the newest N", async () => {
    const h = world();
    const m = new Manager(h, "B");
    expect(await m.seedModdedSave()).toEqual(["7656119", "settings.cfg"]);
    expect(h.text(`${MODDED}\\7656119\\game_save_data.dat`)).toBe("REAL SAVE");
    expect(await m.seedModdedSave()).toEqual([]);
    await m.saveSettings({ ...(await m.settings()), saveBackups: 2 });
    for (let i = 0; i < 4; i++) {
      h.clock = new Date(2026, 11, 5, 12, i, 0);
      await m.backupModdedSave();
    }
    const backups = (await h.listDir(`${HOME}\\save_backups`)).map((e) => e.name).sort();
    expect(backups).toEqual(["20261205_120200", "20261205_120300"]);
  });

  it("imports the standalone level editor's levels and identity, not its progress", async () => {
    const h = world();
    h.put(`${ROAM}\\SirFallenLevelEditor\\le_levels\\a.tscn`, "LEVEL");
    h.put(`${ROAM}\\SirFallenLevelEditor\\le_online.cfg`, "user");
    h.put(`${ROAM}\\SirFallenLevelEditor\\local_scores.json`, "{}");
    h.put(`${ROAM}\\SirFallenLevelEditor\\7656119\\game_save_data.dat`, "LE PROGRESS");
    h.put(`${MODDED}\\le_levels\\a.tscn`, "ALREADY HERE");
    const m = new Manager(h, "B");
    expect(await m.saveInfo()).toMatchObject({ standaloneLEExists: true, standaloneLEImported: false });
    const r = await m.importStandaloneLE();
    expect((await m.saveInfo()).standaloneLEImported).toBe(true);
    expect(r.items.sort()).toEqual(["le_levels\\", "le_online.cfg", "local_scores.json"]);
    expect(h.text(`${MODDED}\\le_levels\\a.tscn`)).toBe("ALREADY HERE");
    expect(await h.exists(`${MODDED}\\7656119\\game_save_data.dat`)).toBe(false);
  });

  it("plays a profile: downloads and checks zips, writes override.cfg + launch file, starts the copy -- never touching Steam's folders", async () => {
    const h = world();
    const tasZip = makeZip({ "sfmods/tas/manifest.json": JSON.stringify(man("tas", "1.0.0")) });
    const idx = index({ "tas@1.0.0": tasZip });
    for (const e of idx.mods) h.blobs.set(e.sha256, tasZip);
    const m = new Manager(h, "BOOT", CORE_ZIP);
    await m.saveSettings({ ...(await m.settings()), serverUrl: "http://pi:8790", gameKey: "k" });
    const p = { name: "Test", mods: { tas: { enabled: true } }, configs: {} };
    const r = await m.play(p, idx);
    if ("errors" in r) throw new Error(r.errors.join());
    const rt = `${HOME}\\runtime\\25522898`;
    expect(h.spawned).toEqual([{ exe: `${rt}\\sir_fallen.exe`, args: ["++", `--sf-launch=${rt}\\sf_launch.json`], cwd: rt }]);
    const cfg = h.text(`${rt}\\override.cfg`);
    expect(cfg).toContain('SFBoot="*res://sfboot/boot.gd"');
    expect(cfg.indexOf("SFCore=")).toBeLessThan(cfg.indexOf('Utils="*'));
    const launch = JSON.parse(h.text(`${rt}\\sf_launch.json`));
    expect(launch.mods.map((x: { id: string }) => x.id)).toEqual(["core", "tas"]);
    expect(launch).toMatchObject({ format: 2, edition: "next", user_dir: "SirFallenModdedNext", server: "http://pi:8790" });
    expect(launch.mods.map((x: { type: string; source: string }) => [x.type, x.source])).toEqual([["code", "builtin"], ["code", "index"]]);
    expect(cfg).toContain('config/custom_user_dir_name="SirFallenModdedNext"');
    expect(launch.mods[0].zip).toBe(`${HOME}\\mods\\core\\1.0.0-builtin.zip`);
    expect(await h.readBytes(`${HOME}\\mods\\core\\1.0.0-builtin.zip`)).toEqual(CORE_ZIP);
    expect(r.notes.join()).toMatch(/modded save from a copy/);
    for (const w of h.writes) {
      expect(w.toLowerCase().startsWith(`${ROAM}\\SirFallen\\`.toLowerCase())).toBe(false);
      expect(w.toLowerCase().startsWith("d:\\steamlibrary")).toBe(false);
      expect(w.toLowerCase().startsWith("c:\\steam\\")).toBe(false);
    }
  });

  it("refuses a download that isn't the signed file, and refuses to start twice", async () => {
    const h = world();
    const tasZip = makeZip({ "sfmods/tas/manifest.json": JSON.stringify(man("tas", "1.0.0")) });
    const idx = index({ "tas@1.0.0": tasZip });
    h.blobs.set(idx.mods[0].sha256, makeZip({ evil: "x" }));
    const m = new Manager(h, "B", CORE_ZIP);
    await m.saveSettings({ ...(await m.settings()), serverUrl: "http://pi" });
    await expect(m.play({ name: "p", mods: { tas: { enabled: true } }, configs: {} }, idx)).rejects.toThrow(/isn't the file/);
    h.running = true;
    expect(await m.play({ name: "p", mods: {}, configs: {} }, idx)).toEqual({ errors: ["Sir Fallen is already running. Close it first."] });
  });

  it("takes Core only from inside the manager: not from the Pi's list, not from a file", async () => {
    const h = world();
    const m = new Manager(h, "B", CORE_ZIP);
    const otherCore = makeZip({ "sfmods/core/manifest.json": JSON.stringify(man("core", "9.9.9")) });
    h.put(`${ROAM}\\core-9.9.9.zip`, otherCore);
    expect(await m.importLocalZip(`${ROAM}\\core-9.9.9.zip`)).toMatch(/built into the manager/);
    const av = await m.available(index({ "core@9.9.9": otherCore }));
    expect(av.filter((a) => a.id === "core").map((a) => [a.version, a.source])).toEqual([["1.0.0", "builtin"]]);
  });

  it("with localZips off (the app), zips added from a file earlier don't stand in for the Pi's", async () => {
    const h = world();
    const m = new Manager(h, "B", CORE_ZIP);
    const tasLocal = makeZip({ "sfmods/tas/manifest.json": JSON.stringify(man("tas", "1.0.0")) });
    h.put(`${ROAM}\\tas-1.0.0.zip`, tasLocal);
    expect(typeof (await m.importLocalZip(`${ROAM}\\tas-1.0.0.zip`))).toBe("object");
    const idx = index({ "tas@1.0.0": makeZip({ "sfmods/tas/manifest.json": "{}" }) });
    expect((await m.available(idx)).find((a) => a.id === "tas")?.source).toBe("local");
    m.localZips = false;
    expect((await m.available(idx)).filter((a) => a.id === "tas").map((a) => a.source)).toEqual(["index"]);
  });

  it("keeps running the old build when the mods were made for it", async () => {
    const h = world();
    const m = new Manager(h, "B");
    const g = await m.detectGame();
    if (typeof g === "string") throw new Error(g);
    await m.ensureRuntime(g); // runtime for 25522898 exists
    h.put(`D:\\SteamLibrary\\steamapps\\appmanifest_2880990.acf`, `"AppState" { "installdir" "SirFallen" "buildid" "26000000" }`);
    const g2 = await m.detectGame();
    if (typeof g2 === "string") throw new Error(g2);
    const c = man("core", "1.0.0", { game_builds: ["25522898"] });
    const r = await m.chooseBuild(g2, { order: [{ id: "core", version: "1.0.0", sha256: "x", manifest: c, source: "index" }], packs: [], autoEnabled: [], warnings: [], overlap: computeOverlap([]) });
    expect(r.buildId).toBe("25522898");
    expect(r.note).toMatch(/until they are updated/);
  });

  it("learns new game autoloads from the loader's report", async () => {
    const h = world();
    const m = new Manager(h, "B");
    const fresh = await m.learnFromReport("1", { autoloads: [{ name: "SFBoot", path: "res://sfboot/boot.gd" }, { name: "NewThing", path: "res://singletons/new.gd" }] }, ["SFBoot"]);
    expect(fresh).toEqual(["NewThing"]);
    expect(await m.learnedAutoloads("1")).toEqual([{ name: "NewThing", path: "res://singletons/new.gd" }]);
  });
});

describe("Manager: packs in the launch file (SPEC 7.5, 9.5)", () => {
  it("puts packs after the code mods, highest priority first, with their type and source", async () => {
    const h = world();
    const pk = (id: string) =>
      makeZip({ [`sfmods/${id}/manifest.json`]: JSON.stringify(man(id, "1.0.0", { manifest: 2, type: "pack", sf_api: 1, description: "Red.", authors: ["me"] })), [`sfpacks/${id}/assets/knight.png`]: "PNG" });
    h.put("C:\\dl\\p1.zip", pk("p_one"));
    h.put("C:\\dl\\p2.zip", pk("p_two"));
    const m = new Manager(h, "BOOT", CORE_ZIP);
    for (const z of ["p1", "p2"]) expect(typeof (await m.importLocalZip(`C:\\dl\\${z}.zip`))).toBe("object");
    const r = await m.play({ name: "P", mods: {}, configs: {}, packs: ["p_two", "p_one"] }, null);
    if ("errors" in r) throw new Error(r.errors.join());
    const launch = JSON.parse(h.text(`${HOME}\\runtime\\25522898\\sf_launch.json`));
    expect(launch.mods.map((x: { id: string; type: string; source: string }) => [x.id, x.type, x.source])).toEqual([
      ["core", "code", "builtin"],
      ["p_two", "pack", "local"],
      ["p_one", "pack", "local"],
    ]);
    // packs never get autoloads in override.cfg
    expect(h.text(`${HOME}\\runtime\\25522898\\override.cfg`)).not.toContain("p_one");
  });
});
