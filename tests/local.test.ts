import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { FakeHost } from "./fakehost.ts";
import { makeZip, man } from "./helpers.ts";
import { Manager } from "../src/core/manager.ts";
import { checkModZip, badEntryName } from "../src/core/zipcheck.ts";
import { writeZip, crc32 } from "../src/core/zipwrite.ts";
import { listZip, readZipEntry, zipManifest } from "../src/core/zipread.ts";
import { isOsJunk, skipDevFile, zipDevFolder } from "../src/core/devzip.ts";

const HOME = "C:\\Users\\t\\AppData\\Local\\SirFallenModManagerNext";
const DL = "C:\\Users\\t\\Downloads";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const v2 = (id: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ manifest: 2, id, name: id.toUpperCase(), version: "1.0.0", description: "A mod.", authors: ["me"], sf_api: 2, requires: { modapi: ">=1.0.0" }, ...extra });

describe("zip checks (SPEC 1.6, 7.2, 8.3)", () => {
  it("refuses zip-slip names", () => {
    expect(badEntryName("../evil.gd")).toMatch(/\.\./);
    expect(badEntryName("a/../../x")).toMatch(/\.\./);
    expect(badEntryName("/abs.gd")).toMatch(/leading/);
    expect(badEntryName("C:/x.gd")).toMatch(/drive/);
    expect(badEntryName("a\\b.gd")).toMatch(/backslash/);
    expect(badEntryName("sfmods/x/manifest.json")).toBe("");
  });
  it("takes a good code mod; refuses traversal, native libraries, Mod API, a bad v2 manifest", async () => {
    expect((await checkModZip(makeZip({ "sfmods/good/manifest.json": v2("good"), "sfmods/good/a.gd": "extends Node" }), { local: true })).problems).toEqual([]);
    const bad = async (files: Record<string, string>, re: RegExp) => expect((await checkModZip(makeZip(files), { local: true })).problems.join("\n")).toMatch(re);
    await bad({ "sfmods/x/manifest.json": v2("x"), "../../evil.gd": "" }, /\.\. or \. part/);
    await bad({ "sfmods/x/manifest.json": v2("x"), "addons/x/hack.dll": "" }, /native library/);
    await bad({ "sfmods/x/manifest.json": v2("x"), "bin/run.ps1": "" }, /native library/);
    await bad({ "sfmods/modapi/manifest.json": v2("modapi") }, /Sir Fallen Mod API/);
    await bad({ "sfmods/x/manifest.json": v2("x", { name: "" }) }, /manifest: name/);
    await bad({ "sfmods/x/manifest.json": v2("y") }, /isn't its folder name/);
    await bad({ "a.gd": "" }, /no sfmods/);
    await bad({ "sfmods/x/manifest.json": v2("x"), ".godot/global_script_class_cache.cfg": "" }, /\.godot\/imported/);
    expect((await checkModZip(makeZip({ "sfmods/xx/manifest.json": v2("xx"), ".godot/imported/a.ctex": "" }), { local: true })).problems).toEqual([]);
  });
  it("lets a pack hold only pictures, sounds and fonts", async () => {
    const pack = (extra: Record<string, string>) => makeZip({ "sfmods/red/manifest.json": v2("red", { type: "pack", requires: {} }), "sfpacks/red/assets/knight.png": "PNG", ...extra });
    expect((await checkModZip(pack({ "sfmods/red/preview.png": "P", "sfpacks/red/music/a.ogg": "O" }), { local: true })).problems).toEqual([]);
    expect((await checkModZip(pack({ "sfpacks/red/player/player.gd": "extends Node" }), { local: true })).problems.join()).toMatch(/isn't a picture/);
    expect((await checkModZip(pack({ "sfpacks/red/sfboot/boot.png": "x" }), { local: true })).problems.join()).toMatch(/loader or mod files/);
    expect((await checkModZip(pack({ "elsewhere/x.png": "x" }), { local: true })).problems.join()).toMatch(/outside/);
    expect((await checkModZip(pack({ "sfmods/red/extra.json": "{}" }), { local: true })).problems.join()).toMatch(/isn't allowed/);
  });
  it("refuses zip64 and garbage", async () => {
    const z = makeZip({ "sfmods/x/manifest.json": v2("x") });
    const z64 = z.slice();
    new DataView(z64.buffer).setUint16(z64.length - 22 + 10, 0xffff, true);
    expect((await checkModZip(z64)).problems.join()).toMatch(/zip64/);
    expect((await checkModZip(new TextEncoder().encode("not a zip"))).problems.join()).toMatch(/readable zip/);
  });
});

describe("zip writer", () => {
  it("writes a stored, sorted, deterministic zip that reads back", async () => {
    const enc = new TextEncoder();
    const files = [
      { name: "b.txt", data: enc.encode("bee") },
      { name: "a/c.gd", data: enc.encode("extends Node\n") },
    ];
    const z = writeZip(files);
    expect(listZip(z).map((e) => e.name)).toEqual(["a/c.gd", "b.txt"]);
    expect(new TextDecoder().decode((await readZipEntry(z, "b.txt"))!)).toBe("bee");
    expect(sha(writeZip([...files].reverse()))).toBe(sha(z));
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
    void inflateRawSync; // (stored entries need no inflating)
  });
});

describe("dev folders (SPEC 8.1)", () => {
  const MOD = "C:\\Users\\t\\Code\\mods\\my_mod";
  function folder(h: FakeHost) {
    h.put(`${MOD}\\manifest.json`, v2("my_mod"));
    h.put(`${MOD}\\README.md`, "not shipped");
    h.put(`${MOD}\\res\\sfmods\\my_mod\\main.gd`, "extends Node");
    h.put(`${MOD}\\res\\sfmods\\my_mod\\main.gd.uid`, "uid://x");
    h.put(`${MOD}\\res\\.godot\\imported\\icon.ctex`, "CTEX");
    h.put(`${MOD}\\res\\.godot\\uid_cache.bin`, "no");
    h.put(`${MOD}\\res\\.git\\config`, "no");
  }
  it("skips dot names (except .godot/imported) and .uid files, like sfmod build", () => {
    expect(skipDevFile("a/.hidden.gd")).toBe(true);
    expect(skipDevFile("x.gd.uid")).toBe(true);
    expect(skipDevFile(".godot/imported/a.ctex")).toBe(false);
    expect(skipDevFile(".godot/editor/a")).toBe(true);
    expect(skipDevFile("sfmods/x/a.gd")).toBe(false);
  });
  it("zips res/ in the 1.6 layout", async () => {
    const h = new FakeHost();
    folder(h);
    const z = await zipDevFolder(h, MOD, "my_mod", "code");
    if (typeof z === "string") throw new Error(z);
    expect(listZip(z).map((e) => e.name)).toEqual([".godot/imported/icon.ctex", "sfmods/my_mod/main.gd", "sfmods/my_mod/manifest.json"]);
    expect((await zipManifest(z))?.id).toBe("my_mod");
  });
  it("zips a pack's pack/ under sfpacks/<id>/ with its preview", async () => {
    const h = new FakeHost();
    const P = "C:\\m\\red";
    h.put(`${P}\\manifest.json`, v2("red", { type: "pack", requires: {} }));
    h.put(`${P}\\pack\\assets\\knight.png`, "PNG");
    h.put(`${P}\\preview.png`, "PRE");
    const z = await zipDevFolder(h, P, "red", "pack");
    if (typeof z === "string") throw new Error(z);
    expect(listZip(z).map((e) => e.name)).toEqual(["sfmods/red/manifest.json", "sfmods/red/preview.png", "sfpacks/red/assets/knight.png"]);
    expect((await checkModZip(z, { local: true })).problems).toEqual([]);
  });
  it("skips OS junk files (Thumbs.db, desktop.ini, .DS_Store) in any folder, any capitals, like sfmod pack", () => {
    for (const n of ["Thumbs.db", "thumbs.db", "THUMBS.DB", "desktop.ini", "Desktop.ini", ".DS_Store", ".ds_store"]) {
      expect(isOsJunk(n)).toBe(true);
      expect(skipDevFile(n)).toBe(true);
      expect(skipDevFile(`assets/art/${n}`)).toBe(true);
      expect(skipDevFile(`.godot/imported/${n}`)).toBe(true);
    }
    expect(isOsJunk("thumbs.png")).toBe(false);
    expect(skipDevFile("assets/thumbs.db.png")).toBe(false);
    expect(skipDevFile("assets/my_desktop.ini.ogg")).toBe(false);
  });
  it("leaves OS junk out of a Windows-made pack folder, so the loader's checks pass", async () => {
    const h = new FakeHost();
    const P = "C:\\m\\red";
    h.put(`${P}\\manifest.json`, v2("red", { type: "pack", requires: {} }));
    h.put(`${P}\\pack\\assets\\knight.png`, "PNG");
    h.put(`${P}\\pack\\assets\\Thumbs.db`, "junk");
    h.put(`${P}\\pack\\Desktop.ini`, "junk");
    h.put(`${P}\\pack\\assets\\sfx\\.DS_Store`, "junk");
    h.put(`${P}\\pack\\assets\\sfx\\jump.ogg`, "OGG");
    const z = await zipDevFolder(h, P, "red", "pack");
    if (typeof z === "string") throw new Error(z);
    expect(listZip(z).map((e) => e.name)).toEqual(["sfmods/red/manifest.json", "sfpacks/red/assets/knight.png", "sfpacks/red/assets/sfx/jump.ogg"]);
    expect((await checkModZip(z, { local: true })).problems).toEqual([]);
  });
  it("leaves OS junk out of a code mod folder too", async () => {
    const h = new FakeHost();
    folder(h);
    h.put(`${MOD}\\res\\sfmods\\my_mod\\Thumbs.db`, "junk");
    h.put(`${MOD}\\res\\desktop.ini`, "junk");
    const z = await zipDevFolder(h, MOD, "my_mod", "code");
    if (typeof z === "string") throw new Error(z);
    expect(listZip(z).map((e) => e.name)).toEqual([".godot/imported/icon.ctex", "sfmods/my_mod/main.gd", "sfmods/my_mod/manifest.json"]);
  });
  it("refuses links/junctions and too-big files", async () => {
    const h = new FakeHost();
    folder(h);
    h.links.add(`${MOD}\\res\\sfmods\\my_mod`.toLowerCase());
    expect(await zipDevFolder(h, MOD, "my_mod", "code")).toMatch(/link or junction/);
    const h2 = new FakeHost();
    folder(h2);
    h2.put(`${MOD}\\res\\big.bin`, new Uint8Array(101 * 1024 * 1024));
    expect(await zipDevFolder(h2, MOD, "my_mod", "code")).toMatch(/over 100 MB/);
  });

  it("Manager: adds a folder, zips it again on Play with the new sha256, and removes it", async () => {
    const h = new FakeHost();
    folder(h);
    const m = new Manager(h, "B");
    const lm = await m.addDevFolder(MOD + "\\");
    if (typeof lm === "string") throw new Error(lm);
    expect(lm).toMatchObject({ id: "my_mod", kind: "dev", devPath: MOD, zipPath: `${HOME}\\dev\\my_mod.zip` });
    const first = lm.sha256;
    expect(first).toBe(sha(await h.readBytes(lm.zipPath)));
    const a = (await m.available(null)).find((x) => x.id === "my_mod")!;
    expect(a.source).toBe("dev");
    h.put(`${MOD}\\res\\sfmods\\my_mod\\main.gd`, "extends Node # changed");
    const r = await m.ensureZip(a);
    expect(r.zip).toBe(`${HOME}\\dev\\my_mod.zip`);
    expect(r.sha256).not.toBe(first);
    expect((await m.localMods())[0].sha256).toBe(r.sha256);
    await m.removeLocalMod("my_mod");
    expect(await m.localMods()).toEqual([]);
    expect(await h.exists(`${HOME}\\dev\\my_mod.zip`)).toBe(false);
  });
  it("Manager: refuses a folder without a manifest, with a bad v2 manifest, or that is Mod API", async () => {
    const h = new FakeHost();
    const m = new Manager(h, "B");
    expect(await m.addDevFolder("C:\\nothing")).toMatch(/no manifest\.json/);
    h.put("C:\\bad\\manifest.json", v2("bad", { description: "" }));
    expect(await m.addDevFolder("C:\\bad")).toMatch(/description/);
    h.put("C:\\core\\manifest.json", v2("modapi"));
    expect(await m.addDevFolder("C:\\core")).toMatch(/built into the manager/);
  });
});

describe("local zips (SPEC 8)", () => {
  it("adds a zip as a v2 local.json entry; refuses an unsafe one; reads old entries as zips", async () => {
    const h = new FakeHost();
    const m = new Manager(h, "B");
    const z = makeZip({ "sfmods/mine/manifest.json": v2("mine"), "sfmods/mine/a.gd": "" });
    h.put(`${DL}\\mine.zip`, z);
    const lm = await m.importLocalZip(`${DL}\\mine.zip`);
    if (typeof lm === "string") throw new Error(lm);
    expect(lm).toMatchObject({ id: "mine", kind: "zip", type: "code", devPath: null, sha256: sha(z), zipPath: `${HOME}\\mods\\mine\\1.0.0-local.zip` });
    h.put(`${DL}\\evil.zip`, makeZip({ "sfmods/evil/manifest.json": v2("evil"), "../../../Roaming/SirFallen/x.dat": "" }));
    expect(await m.importLocalZip(`${DL}\\evil.zip`)).toMatch(/can't be added/);
    // a v1 entry written by the friends-test manager
    h.put(`${HOME}\\mods\\local.json`, JSON.stringify([{ id: "old", version: "1.0.0", sha256: "a".repeat(64), zipPath: "C:\\z.zip", manifest: man("old", "1.0.0") }]));
    expect((await m.localMods())[0]).toMatchObject({ id: "old", kind: "zip", type: "code", devPath: null });
  });
  it("refuses a withdrawn zip, and leaves withdrawn local mods out of what can run", async () => {
    const h = new FakeHost();
    const m = new Manager(h, "B");
    const z = makeZip({ "sfmods/mine/manifest.json": v2("mine") });
    h.put(`${DL}\\mine.zip`, z);
    m.revocations = [{ sha256: sha(z), reason: "Broken" }];
    expect(await m.importLocalZip(`${DL}\\mine.zip`)).toMatch(/MINE 1\.0\.0 was withdrawn: Broken/);
    m.revocations = [];
    expect(typeof (await m.importLocalZip(`${DL}\\mine.zip`))).toBe("object");
    m.revocations = [{ id: "mine", versions: "*", reason: "Malware" }];
    expect((await m.available(null)).some((a) => a.id === "mine")).toBe(false);
  });
});
