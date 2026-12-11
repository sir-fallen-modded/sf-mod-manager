import { describe, expect, it } from "vitest";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { parseVdf, steamLibraries, parseAppManifest, loginUsers } from "../src/core/vdf.ts";
import { satisfies, compareVersions } from "../src/core/semver.ts";
import { resolveProfile, isError } from "../src/core/resolve.ts";
import { overrideCfg, autoloadPlan, VANILLA_AUTOLOADS } from "../src/core/overridecfg.ts";
import { openIndex, verifySignature } from "../src/core/trust.ts";
import { listZip, zipManifest } from "../src/core/zipread.ts";
import { shareCode, parseShareCode, newProfile, uniqueName, pruneGoneMods } from "../src/core/profiles.ts";
import { serverBase, serverHeaders, BUILT_IN_SERVER, BUILT_IN_GAME_KEY } from "../src/core/server.ts";
import { makeZip, man, av } from "./helpers.ts";
import type { Profile } from "../src/core/types.ts";

// --- vdf --------------------------------------------------------------------
describe("vdf", () => {
  it("parses library folders (new format) and app manifests", () => {
    const lib = `"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t\t"apps" { "228980" "1" }\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"D:\\\\SteamLibrary"\n\t}\n}`;
    expect(steamLibraries(lib)).toEqual(["C:\\Program Files (x86)\\Steam", "D:\\SteamLibrary"]);
    const acf = `"AppState"\n{\n\t"appid"\t\t"2880990"\n\t"name"\t\t"Sir Fallen"\n\t"installdir"\t\t"SirFallen"\n\t"buildid"\t\t"25522898"\n}`;
    expect(parseAppManifest(acf)).toMatchObject({ appid: "2880990", installdir: "SirFallen", buildid: "25522898" });
  });
  it("parses old-format libraries, comments and login users", () => {
    expect(steamLibraries(`"LibraryFolders" { // c\n "TimeNextStatsReport" "1" "1" "E:\\\\Games" }`)).toEqual(["E:\\Games"]);
    const lu = loginUsers(`"users" { "7656119" { "AccountName" "frogorian" "PersonaName" "Frogorian" "MostRecent" "1" } }`);
    expect(lu).toEqual([{ steamId64: "7656119", accountName: "frogorian", personaName: "Frogorian", mostRecent: true }]);
    expect(parseVdf(`"a" { "b" "c" }`)).toEqual({ a: { b: "c" } });
  });
});

// --- semver -----------------------------------------------------------------
describe("semver", () => {
  it("compares and matches ranges", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(satisfies("1.2.0", ">=1.0.0 <2.0.0")).toBe(true);
    expect(satisfies("2.0.0", ">=1.0.0 <2.0.0")).toBe(false);
    expect(satisfies("1.4.0", "^1.2.0")).toBe(true);
    expect(satisfies("0.3.0", "^0.2.0")).toBe(false);
    expect(satisfies("1.2.9", "~1.2.0")).toBe(true);
    expect(satisfies("1.3.0", "~1.2.0")).toBe(false);
    expect(satisfies("0.4.0", "*")).toBe(true);
  });
});

// --- resolve ----------------------------------------------------------------
describe("resolveProfile", () => {
  const core1 = man("core", "1.0.0", { required: true, extensions: [{ target: "res://a.gd", script: "res://sfmods/core/ext/a.gd" }] });
  const core2 = man("core", "1.1.0", { required: true });
  const extra = man("extra_levels", "1.0.0", { requires: { core: ">=1.0.0" } });
  const le = man("level_editor", "0.4.0", { requires: { core: ">=1.0.0", extra_levels: ">=1.0.0" } });
  const tas = man("tas_tools", "1.0.0", { requires: { core: ">=1.0.0" } });

  it("always adds core, turns on dependencies, orders deps first", () => {
    const p = newProfile("x");
    p.mods.level_editor = { enabled: true };
    const r = resolveProfile(p, [core1, core2, extra, le, tas].map(av), "25522898");
    if (isError(r)) throw new Error(r.errors.join());
    expect(r.order.map((a) => a.id)).toEqual(["core", "extra_levels", "level_editor"]);
    expect(r.order[0].version).toBe("1.1.0");
    expect(r.autoEnabled).toEqual(["extra_levels"]);
  });
  it("honours pins and reports impossible ones", () => {
    const p = newProfile("x");
    p.mods.core = { enabled: true, pin: "1.0.0" };
    const r = resolveProfile(p, [core1, core2].map(av), "");
    if (isError(r)) throw new Error(r.errors.join());
    expect(r.order[0].version).toBe("1.0.0");
    p.mods.core.pin = "3.0.0";
    expect(isError(resolveProfile(p, [core1, core2].map(av), ""))).toBe(true);
  });
  it("refuses conflicts, missing deps and non-core extensions", () => {
    const a = man("a", "1.0.0", { conflicts: ["b"] });
    const b = man("b", "1.0.0");
    const p = newProfile("x");
    p.mods.a = { enabled: true };
    p.mods.b = { enabled: true };
    const r = resolveProfile(p, [core2, a, b].map(av), "");
    expect(isError(r) && r.errors[0]).toMatch(/can't run together/);
    const lonely = newProfile("y");
    lonely.mods.level_editor = { enabled: true };
    const r2 = resolveProfile(lonely, [core2, le].map(av), "");
    expect(isError(r2) && r2.errors.join()).toMatch(/extra_levels isn't available/);
    const sneaky = man("sneaky", "1.0.0", { extensions: [{ target: "res://p.gd", script: "res://x.gd" }] });
    const p3 = newProfile("z");
    p3.mods.sneaky = { enabled: true };
    expect(isError(resolveProfile(p3, [core2, sneaky].map(av), ""))).toBe(true);
  });
  it("warns about other game builds", () => {
    const c = man("core", "1.0.0", { game_builds: ["111"] });
    const r = resolveProfile(newProfile("x"), [av(c)], "222");
    expect(!isError(r) && r.warnings[0]).toMatch(/build 111/);
  });
});

// --- override.cfg -------------------------------------------------------------
describe("overrideCfg", () => {
  const mods = [
    {
      id: "core",
      autoloads: [
        { name: "SFCore", path: "res://sfmods/core/sf_core.gd", early: true },
        { name: "TASManager", path: "res://sfmods/core/stubs/tas_manager.gd", stub: true },
      ],
      extensions: [{ target: "res://singletons/utils.gd", script: "res://sfmods/core/ext/singletons/utils.gd", autoload: "Utils" }],
    },
    { id: "tas_tools", autoloads: [{ name: "TASManager", path: "res://addons/tas/src/tas_manager.gd" }], extensions: [] },
  ];
  it("puts SFBoot first, early mods next, then the game, then mods; real replaces stub", () => {
    const plan = autoloadPlan({ profile: "p", mods });
    expect(plan[0].name).toBe("SFBoot");
    expect(plan[1].name).toBe("SFCore");
    expect(plan[2]).toMatchObject({ name: "Utils", path: "res://sfmods/core/ext/singletons/utils.gd" });
    expect(plan.filter((a) => a.name === "TASManager")).toEqual([{ name: "TASManager", path: "res://addons/tas/src/tas_manager.gd", source: "tas_tools" }]);
    expect(plan.length).toBe(2 + VANILLA_AUTOLOADS.length + 1);
  });
  it("keeps the stub when the real mod is off", () => {
    const plan = autoloadPlan({ profile: "p", mods: [mods[0]] });
    expect(plan.find((a) => a.name === "TASManager")!.path).toContain("stubs");
  });
  it("nulls every game autoload before re-adding, and sets the modded user dir", () => {
    const cfg = overrideCfg({ profile: 'My "fun" one', mods });
    expect(cfg).toContain('config/custom_user_dir_name="SirFallenModded"');
    const firstNull = cfg.indexOf("Utils=null");
    const boot = cfg.indexOf('SFBoot="*res://sfboot/boot.gd"');
    const reAdd = cfg.indexOf('Utils="*res://sfmods/core/ext/singletons/utils.gd"');
    expect(firstNull).toBeGreaterThan(0);
    expect(boot).toBeGreaterThan(firstNull);
    expect(reAdd).toBeGreaterThan(boot);
    expect(cfg.split("\n")[0]).toContain('My \\"fun\\" one');
  });
  it("refuses a mod that claims a game autoload name", () => {
    expect(() => autoloadPlan({ profile: "p", mods: [{ id: "bad", autoloads: [{ name: "Stats", path: "res://x.gd" }], extensions: [] }] })).toThrow();
  });
});

// --- trust ------------------------------------------------------------------
describe("signed index", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const index = JSON.stringify({ format: 1, generated: 1, mods: [{ id: "core", version: "1.0.0", sha256: "a".repeat(64), size: 1, manifest: man("core", "1.0.0"), changelog: "" }] });
  const sig = nodeSign("sha256", Buffer.from(index), privateKey).toString("base64");
  it("accepts Frogorian's signature, refuses anything else", async () => {
    expect(await verifySignature(index, sig, pem)).toBe(true);
    expect(await verifySignature(index + " ", sig, pem)).toBe(false);
    const ok = await openIndex({ index, sig }, pem);
    expect(typeof ok).toBe("object");
    expect(await openIndex({ index: index.replace("1.0.0", "9.9.9"), sig }, pem)).toMatch(/isn't signed/);
    expect(await openIndex({ index, sig }, "-----BEGIN PUBLIC KEY-----\nREPLACE_WITH_x\n-----END PUBLIC KEY-----")).toMatch(/no mod-index key/);
    expect(await openIndex({ index, sig })).toMatch(/isn't signed/); // the real built-in key is not this test key
  });
});

// --- zip ------------------------------------------------------------------------
describe("zip", () => {
  it("reads a mod manifest out of a zip", async () => {
    const z = makeZip({ "sfmods/bhop_fix/manifest.json": JSON.stringify(man("bhop_fix", "1.0.0")), "a/b.txt": "hello" });
    expect(listZip(z).map((e) => e.name)).toEqual(["sfmods/bhop_fix/manifest.json", "a/b.txt"]);
    expect(await zipManifest(z)).toMatchObject({ id: "bhop_fix", version: "1.0.0" });
  });
});

// --- profiles ---------------------------------------------------------------
describe("profiles", () => {
  it("round-trips share codes with pinned versions", () => {
    const p = newProfile("Speedrun ✨");
    p.mods.tas_tools = { enabled: true };
    p.mods.bhop_fix = { enabled: false };
    const code = shareCode(p, { tas_tools: "1.0.0" });
    const back = parseShareCode(code);
    expect(back).toEqual({ name: "Speedrun ✨", mods: { tas_tools: { enabled: true, pin: "1.0.0" } }, configs: {} });
    expect(parseShareCode("nope")).toMatch(/isn't/);
    expect(uniqueName("A", ["A", "A (2)"])).toBe("A (3)");
  });
});

// --- server -----------------------------------------------------------------
describe("server", () => {
  it("uses the built-in Pi and its key unless settings.json names another server", () => {
    expect(serverBase({ serverUrl: "", gameKey: "ignored" })).toBe(BUILT_IN_SERVER);
    expect(serverHeaders({ serverUrl: "", gameKey: "ignored" })).toEqual({ "X-Game-Key": BUILT_IN_GAME_KEY });
    expect(serverBase({ serverUrl: " http://pi:8790/ ", gameKey: "" })).toBe("http://pi:8790");
    expect(serverHeaders({ serverUrl: "http://pi:8790", gameKey: "" })).toEqual({});
    expect(serverHeaders({ serverUrl: "http://pi:8790", gameKey: "k" })).toEqual({ "X-Game-Key": "k" });
  });
});

// --- the Core that ships inside the manager ---------------------------------
describe("built-in Core", () => {
  it("is a Sir Fallen Core zip (npm run sync-sdk made src/assets/core_zip.ts)", async () => {
    const { CORE_ZIP_BASE64, CORE_ZIP_FILE } = await import("../src/assets/core_zip.ts");
    const bytes = Uint8Array.from(atob(CORE_ZIP_BASE64), (c) => c.charCodeAt(0));
    const m = await zipManifest(bytes);
    expect(m?.id).toBe("core");
    expect(CORE_ZIP_FILE).toBe(`core-${m?.version}.zip`);
  });
});

describe("pruneGoneMods", () => {
  it("takes mods that exist nowhere out of every profile, keeps the rest", () => {
    const ps: Profile[] = [
      { name: "Modded", mods: { platform_reset_unlocked: { enabled: true }, tas: { enabled: true } }, configs: { platform_reset_unlocked: { x: 1 } } },
      { name: "Plain", mods: { tas: { enabled: false } }, configs: {} },
    ];
    expect(pruneGoneMods(ps, new Set(["core", "tas"]))).toEqual([{ profile: "Modded", id: "platform_reset_unlocked" }]);
    expect(ps[0]).toEqual({ name: "Modded", mods: { tas: { enabled: true } }, configs: {} });
    expect(pruneGoneMods(ps, new Set(["core", "tas"]))).toEqual([]);
  });
});
