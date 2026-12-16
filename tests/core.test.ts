import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { parseVdf, steamLibraries, parseAppManifest, loginUsers } from "../src/core/vdf.ts";
import { satisfies, compareVersions } from "../src/core/semver.ts";
import { resolveProfile, isError } from "../src/core/resolve.ts";
import { overrideCfg, autoloadPlan, VANILLA_AUTOLOADS } from "../src/core/overridecfg.ts";
import { openIndex, verifySignature, LIVE_MODS_PUBLIC_KEY_PEM } from "../src/core/trust.ts";
import { listZip, zipManifest } from "../src/core/zipread.ts";
import { shareCode, parseShareCode, newProfile, uniqueName, pruneGoneMods } from "../src/core/profiles.ts";
import { serverBase, serverHeaders, headersFor, allowedUrl, httpProblem } from "../src/core/server.ts";
import { EDITION, editionFor } from "../src/core/edition.ts";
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
  const core1 = man("modapi", "1.0.0", { required: true, extensions: [{ target: "res://a.gd", script: "res://sfmods/modapi/ext/a.gd" }] });
  const core2 = man("modapi", "1.1.0", { required: true });
  const extra = man("extra_levels", "1.0.0", { requires: { modapi: ">=1.0.0" } });
  const le = man("level_editor", "0.4.0", { requires: { modapi: ">=1.0.0", extra_levels: ">=1.0.0" } });
  const tas = man("tas_tools", "1.0.0", { requires: { modapi: ">=1.0.0" } });

  it("always adds core, turns on dependencies, orders deps first", () => {
    const p = newProfile("x");
    p.mods.level_editor = { enabled: true };
    const r = resolveProfile(p, [core1, core2, extra, le, tas].map(av), "25522898");
    if (isError(r)) throw new Error(r.errors.join());
    expect(r.order.map((a) => a.id)).toEqual(["modapi", "extra_levels", "level_editor"]);
    expect(r.order[0].version).toBe("1.1.0");
    expect(r.autoEnabled).toEqual(["extra_levels"]);
  });
  it("honours pins and reports impossible ones", () => {
    const p = newProfile("x");
    p.mods.modapi = { enabled: true, pin: "1.0.0" };
    const r = resolveProfile(p, [core1, core2].map(av), "");
    if (isError(r)) throw new Error(r.errors.join());
    expect(r.order[0].version).toBe("1.0.0");
    p.mods.modapi.pin = "3.0.0";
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
    const c = man("modapi", "1.0.0", { game_builds: ["111"] });
    const r = resolveProfile(newProfile("x"), [av(c)], "222");
    expect(!isError(r) && r.warnings[0]).toMatch(/build 111/);
  });
});

// --- override.cfg -------------------------------------------------------------
describe("overrideCfg", () => {
  const mods = [
    {
      id: "modapi",
      autoloads: [
        { name: "ModAPI", path: "res://sfmods/modapi/mod_api.gd", early: true },
        { name: "TASManager", path: "res://sfmods/modapi/stubs/tas_manager.gd", stub: true },
      ],
      extensions: [{ target: "res://singletons/utils.gd", script: "res://sfmods/modapi/ext/singletons/utils.gd", autoload: "Utils" }],
    },
    { id: "tas_tools", autoloads: [{ name: "TASManager", path: "res://addons/tas/src/tas_manager.gd" }], extensions: [] },
  ];
  it("puts SFBoot first, early mods next, then the game, then mods; real replaces stub", () => {
    const plan = autoloadPlan({ profile: "p", mods });
    expect(plan[0].name).toBe("SFBoot");
    expect(plan[1].name).toBe("ModAPI");
    expect(plan[2]).toMatchObject({ name: "Utils", path: "res://sfmods/modapi/ext/singletons/utils.gd" });
    expect(plan.filter((a) => a.name === "TASManager")).toEqual([{ name: "TASManager", path: "res://addons/tas/src/tas_manager.gd", source: "tas_tools" }]);
    expect(plan.length).toBe(2 + VANILLA_AUTOLOADS.length + 1);
  });
  it("keeps the stub when the real mod is off", () => {
    const plan = autoloadPlan({ profile: "p", mods: [mods[0]] });
    expect(plan.find((a) => a.name === "TASManager")!.path).toContain("stubs");
  });
  it("nulls every game autoload before re-adding, and sets the modded user dir", () => {
    const cfg = overrideCfg({ profile: 'My "fun" one', mods });
    expect(cfg).toContain('config/custom_user_dir_name="SirFallenModsNext"');
    expect(overrideCfg({ profile: "p", mods, userDir: "SirFallenMods" })).toContain('config/custom_user_dir_name="SirFallenMods"');
    const firstNull = cfg.indexOf("Utils=null");
    const boot = cfg.indexOf('SFBoot="*res://sfboot/boot.gd"');
    const reAdd = cfg.indexOf('Utils="*res://sfmods/modapi/ext/singletons/utils.gd"');
    expect(firstNull).toBeGreaterThan(0);
    expect(boot).toBeGreaterThan(firstNull);
    expect(reAdd).toBeGreaterThan(boot);
    expect(cfg.split("\n")[0]).toContain('My \\"fun\\" one');
  });
  it("refuses a mod that claims a game autoload name", () => {
    expect(() => autoloadPlan({ profile: "p", mods: [{ id: "bad", autoloads: [{ name: "Stats", path: "res://x.gd" }], extensions: [] }] })).toThrow();
  });
  it("can't be given extra lines by a profile name or an autoload name", () => {
    const evil = 'x\n[application]\nconfig/custom_user_dir_name="SirFallen"\n[autoload]\nEvil="*res://e.gd"';
    const cfg = overrideCfg({ profile: evil, mods });
    expect(cfg.split("\n")[0]).toContain("x [application]");
    expect(cfg).not.toMatch(/^config\/custom_user_dir_name="SirFallen"$/m);
    expect(cfg).not.toMatch(/^Evil=/m);
    expect(() => autoloadPlan({ profile: "p", mods: [{ id: "bad", autoloads: [{ name: "A\n[application]\nX", path: "res://x.gd" }], extensions: [] }] })).toThrow(/valid name/);
    expect(() => autoloadPlan({ profile: "p", mods: [{ id: "bad", autoloads: [{ name: "A=1", path: "res://x.gd" }], extensions: [] }] })).toThrow(/valid name/);
  });
});

// --- trust ------------------------------------------------------------------
describe("signed index", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const index = JSON.stringify({ format: 1, generated: 1, mods: [{ id: "modapi", version: "1.0.0", sha256: "a".repeat(64), size: 1, manifest: man("modapi", "1.0.0"), changelog: "" }] });
  const sig = nodeSign("sha256", Buffer.from(index), privateKey).toString("base64");
  it("accepts Frogorian's signature, refuses anything else", async () => {
    expect(await verifySignature(index, sig, pem)).toBe(true);
    expect(await verifySignature(index + " ", sig, pem)).toBe(false);
    const ok = await openIndex({ index, sig }, pem);
    expect(typeof ok).toBe("object");
    expect(await openIndex({ index: index.replace("1.0.0", "9.9.9"), sig }, pem)).toMatch(/isn't signed/);
    expect(await openIndex({ index, sig }, "-----BEGIN PUBLIC KEY-----\nREPLACE_WITH_x\n-----END PUBLIC KEY-----")).toMatch(/no mod-index key/);
    expect(await openIndex({ index, sig }, LIVE_MODS_PUBLIC_KEY_PEM)).toMatch(/isn't signed/); // Frogorian's real key is not this test key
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
    const evil = parseShareCode(shareCode(newProfile("a\n[autoload]\r\nX=1"), {}));
    expect(typeof evil !== "string" && evil.name).toBe("a [autoload]  X=1");
    expect(uniqueName("A", ["A", "A (2)"])).toBe("A (3)");
  });
});

// --- server -----------------------------------------------------------------
describe("server", () => {
  it("uses the edition's server and key unless settings.json names another server", () => {
    expect(serverBase({ serverUrl: "", gameKey: "ignored" })).toBe("http://127.0.0.1:8790");
    expect(serverHeaders({ serverUrl: "", gameKey: "ignored" })).toEqual({}); // next: no key
    const live = editionFor("live");
    expect(serverBase({ serverUrl: "", gameKey: "" }, live)).toBe(live.server);
    expect(serverHeaders({ serverUrl: "", gameKey: "ignored" }, live)).toEqual({ "X-Game-Key": live.gameKey });
    expect(serverBase({ serverUrl: " http://pi:8790/ ", gameKey: "" })).toBe("http://pi:8790");
    expect(serverHeaders({ serverUrl: "http://pi:8790", gameKey: "" })).toEqual({});
    expect(serverHeaders({ serverUrl: "http://pi:8790", gameKey: "k" })).toEqual({ "X-Game-Key": "k" });
  });
  it("sends the game key only to the server's own host", () => {
    const live = editionFor("live");
    const s = { serverUrl: "", gameKey: "" };
    expect(headersFor(live.server + "/api/mods/blob/abc", s, live)).toEqual({ "X-Game-Key": live.gameKey });
    expect(headersFor("https://github.com/x/y.zip", s, live)).toEqual({});
    expect(headersFor("https://computa.taildbdf60.ts.net.evil.com:8443/x", s, live)).toEqual({});
  });
  it("allows https download URLs, and local http only in the next edition", () => {
    expect(allowedUrl("https://github.com/a.zip")).toBe(true);
    expect(allowedUrl("http://127.0.0.1:8790/api/mods/blob/x")).toBe(true);
    expect(allowedUrl("http://localhost:8790/x")).toBe(true);
    expect(allowedUrl("http://example.com/a.zip")).toBe(false);
    expect(allowedUrl("file:///C:/a.zip")).toBe(false);
    expect(allowedUrl("http://127.0.0.1:8790/x", editionFor("live"))).toBe(false);
    expect(allowedUrl("https://computa.taildbdf60.ts.net:8443/api/mods/blob/x")).toBe(false); // next edition: never the Pi
    expect(allowedUrl("https://computa.taildbdf60.ts.net:8443/api/mods/blob/x", editionFor("live"))).toBe(true);
    expect(httpProblem(429)).toMatch(/busy/);
    expect(httpProblem(503)).toMatch(/busy/);
    expect(httpProblem(500)).toMatch(/500/);
  });
});

// --- edition (SPEC 12) ------------------------------------------------------
describe("edition", () => {
  it("defaults to next, with its own names, local server and no updater", () => {
    expect(EDITION.name).toBe("next");
    expect(EDITION).toMatchObject({
      identifier: "com.sirfallen.modmanager.next",
      homeDir: "SirFallenModManagerNext",
      moddedDir: "SirFallenModsNext",
      server: "http://127.0.0.1:8790",
      gameKey: "",
      indexUrls: ["http://127.0.0.1:8790/api/mods/index-v2"],
      updater: false,
    });
    expect(editionFor("live")).toMatchObject({ identifier: "com.sirfallen.modmanager", homeDir: "SirFallenModManager", moddedDir: "SirFallenMods", updater: true });
    expect(() => editionFor("beta")).toThrow();
  });
  it("is the only file in src/ that names a data folder", () => {
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|js)$/.test(e.name) && !p.replace(/\\/g, "/").endsWith("core/edition.ts") && /SirFallenMod(s|ded)/.test(readFileSync(p, "utf8"))) bad.push(p);
      }
    };
    walk(join(__dirname, "..", "src"));
    expect(bad).toEqual([]);
  });
  it("tauri.conf.json holds the next values and no updater; the live overlay the real ones", () => {
    const conf = JSON.parse(readFileSync(join(__dirname, "..", "src-tauri", "tauri.conf.json"), "utf8"));
    expect(conf.identifier).toBe(EDITION.identifier);
    expect(conf.productName).toBe(EDITION.productName);
    expect(conf.plugins?.updater).toBeUndefined();
    expect(conf.bundle.createUpdaterArtifacts).toBeUndefined();
    const live = JSON.parse(readFileSync(join(__dirname, "..", "src-tauri", "tauri.live.conf.json"), "utf8"));
    const ed = editionFor("live");
    expect(live.identifier).toBe(ed.identifier);
    expect(live.productName).toBe(ed.productName);
    expect(live.plugins.updater.endpoints).toEqual([ed.server + "/api/manager/latest"]);
    expect(live.bundle.createUpdaterArtifacts).toBe(true);
  });
});

// --- the Mod API that ships inside the manager ---------------------------------
describe("built-in Mod API", () => {
  it("is a Sir Fallen Mod API zip (npm run sync-sdk made src/assets/core_zip.ts)", async () => {
    const { CORE_ZIP_BASE64, CORE_ZIP_FILE } = await import("../src/assets/core_zip.ts");
    const bytes = Uint8Array.from(atob(CORE_ZIP_BASE64), (c) => c.charCodeAt(0));
    const m = await zipManifest(bytes);
    expect(m?.id).toBe("modapi");
    expect(CORE_ZIP_FILE).toBe(`modapi-${m?.version}.zip`);
  });
});

describe("pruneGoneMods", () => {
  it("takes mods that exist nowhere out of every profile, keeps the rest", () => {
    const ps: Profile[] = [
      { name: "Modded", mods: { platform_reset_unlocked: { enabled: true }, tas: { enabled: true } }, configs: { platform_reset_unlocked: { x: 1 } } },
      { name: "Plain", mods: { tas: { enabled: false } }, configs: {} },
    ];
    expect(pruneGoneMods(ps, new Set(["modapi", "tas"]))).toEqual([{ profile: "Modded", id: "platform_reset_unlocked" }]);
    expect(ps[0]).toEqual({ name: "Modded", mods: { tas: { enabled: true } }, configs: {} });
    expect(pruneGoneMods(ps, new Set(["modapi", "tas"]))).toEqual([]);
  });
});
