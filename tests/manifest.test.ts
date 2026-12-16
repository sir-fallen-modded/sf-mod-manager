import { describe, expect, it } from "vitest";
import { readManifest, checkManifest, manifestVersion, modType, sfApi, ignoredFlags } from "../src/core/manifest.ts";

const tasV2 = {
  manifest: 2,
  id: "tas",
  name: "TAS",
  version: "1.0.0",
  type: "code",
  description: "Tool-assisted speedruns.",
  authors: ["Frogorian"],
  licence: "MIT",
  source: "https://github.com/sir-fallen-modded/sir-fallen-tas",
  sf_api: 2,
  game_builds: ["25522898"],
  requires: { modapi: ">=1.0.0" },
  conflicts: [],
  load_after: [],
  load_before: [],
  autoloads: [{ name: "TASManager", path: "res://addons/tas/src/tas_manager.gd" }],
  extensions: [],
  hooks: ["input_provider", "mode", "pause_button"],
  claims: [],
  reserved_actions: ["ghost_online", "controller_ghost_online"],
  flags: { hud_toggle: true },
  marks_runs_assisted: true,
};

const packV2 = {
  manifest: 2,
  id: "crimson_knight",
  name: "Crimson Knight",
  version: "1.0.0",
  type: "pack",
  description: "A red knight and red springs.",
  authors: ["someone"],
  licence: "CC-BY-4.0",
  source: "https://github.com/someone/crimson_knight",
  sf_api: 2,
  game_builds: [],
  conflicts: [],
  pack: { preview: "preview.png" },
};

describe("manifest v2", () => {
  it("reads the spec's examples as they are, and they pass the checks", () => {
    expect(checkManifest(tasV2)).toEqual([]);
    expect(checkManifest(packV2)).toEqual([]);
    const m = readManifest(tasV2);
    expect(manifestVersion(m)).toBe(2);
    expect(modType(m)).toBe("code");
    expect(sfApi(m)).toBe(2);
    expect(m.reserved_actions).toEqual(["ghost_online", "controller_ghost_online"]);
    expect(modType(readManifest(packV2))).toBe("pack");
  });

  it("takes `license` when there is no `licence`, and `licence` wins when both", () => {
    expect(readManifest({ ...tasV2, licence: undefined, license: "Apache-2.0" }).licence).toBe("Apache-2.0");
    expect(readManifest({ ...tasV2, license: "Apache-2.0" }).licence).toBe("MIT");
  });

  it("refuses what 1.1 forbids", () => {
    const bad = (extra: Record<string, unknown>, re: RegExp, local = false) => expect(checkManifest({ ...tasV2, ...extra }, { local }).join("\n")).toMatch(re);
    bad({ id: "Bad-Id" }, /id must/);
    bad({ id: "a" }, /id must/);
    bad({ autoloads: [{ name: "Bad Name", path: "res://sfmods/tas/x.gd" }] }, /letters, digits and _/);
    bad({ version: "1.0" }, /MAJOR/);
    bad({ name: "x".repeat(41) }, /name/);
    bad({ description: "" }, /description/);
    bad({ authors: [] }, /authors/);
    bad({ licence: undefined }, /licence is missing/);
    bad({ source: "http://x" }, /https/);
    bad({ sf_api: undefined }, /sf_api/);
    bad({ load_before: ["modapi"] }, /modapi/);
    bad({ requires: { modapi: "banana" } }, /range/);
    bad({ hidden: true }, /Mod API only/);
    bad({ protected: ["res://p.gd:f"] }, /Mod API only/);
    bad({ autoloads: [{ name: "X", path: "res://x.gd", early: true }] }, /early/);
    bad({ autoloads: [{ name: "X", path: "res://x.gd", stub: true }] }, /stub is v1/);
    bad({ extensions: [{ target: "res://p.gd", script: "res://sfmods/tas/ext/p.gd" }] }, /overrides is missing/);
    bad({ extensions: [{ target: "res://p.gd", script: "res://x.gd", overrides: [], replace: "res://y.gd" }] }, /Mod API only/);
    // local mods may leave licence and source out
    expect(checkManifest({ ...tasV2, licence: undefined, source: undefined }, { local: true })).toEqual([]);
  });

  it("refuses a pack with code fields", () => {
    expect(checkManifest({ ...packV2, autoloads: [{ name: "X", path: "res://x.gd" }] }).join()).toMatch(/pack can't have autoloads/);
    expect(checkManifest({ ...packV2, requires: { modapi: ">=1.0.0", tas: "*" } }).join()).toMatch(/only require core/);
    expect(checkManifest({ ...packV2, load_after: [], flags: {} })).toEqual([]); // empty is fine
  });
});

describe("manifest v1 (SPEC 1.3)", () => {
  const v1 = { id: "practice", name: "Practice", version: "1.0.0", description: "d", order: 2, flags: { practice_keys: true, tas_keys: true, bhop_fix: true, hud_toggle: true } };
  it("reads as code, sf_api 1, flags turned into claims and reserved actions", () => {
    const m = readManifest(v1);
    expect(manifestVersion(m)).toBe(1);
    expect(modType(m)).toBe("code");
    expect(sfApi(m)).toBe(1);
    expect(m.claims).toEqual(["dev_console_key"]);
    expect(m.reserved_actions).toEqual(["ghost_online", "controller_ghost_online", "countdown", "controller_countdown"]);
    expect(m.flags).toEqual({ hud_toggle: true });
    expect(m.order).toBe(2);
    expect(ignoredFlags(v1)).toEqual(["bhop_fix", "practice_keys", "tas_keys"]);
  });
  it("needs only id, name and version to pass, and a type field doesn't make it a pack", () => {
    expect(checkManifest({ id: "old_mod", version: "1.0.0" })).toEqual([]);
    expect(modType(readManifest({ id: "old_mod", version: "1.0.0", type: "pack" }))).toBe("code");
    expect(readManifest({ id: "old_mod", version: "1.0.0" }).name).toBe("old_mod");
    expect(() => readManifest({ name: "x" })).toThrow();
  });
});

describe("Mod API's old id", () => {
  it("reads requires / load_after naming core as Mod API", () => {
    const m = readManifest({ id: "old", version: "1.0.0", requires: { core: ">=1.0.0", tas: "*" }, load_after: ["core", "tas"] });
    expect(m.requires).toEqual({ modapi: ">=1.0.0", tas: "*" });
    expect(m.load_after).toEqual(["modapi", "tas"]);
  });
});
