import { describe, expect, it } from "vitest";
import { loadOrder, resolveProfile, isError, type OrderInput } from "../src/core/resolve.ts";
import { computeOverlap, findingsFor } from "../src/core/overlap.ts";
import { autoloadPlan, overrideCfg, VANILLA_AUTOLOADS } from "../src/core/overridecfg.ts";
import { newProfile } from "../src/core/profiles.ts";
import { man, av } from "./helpers.ts";
import type { ModManifest } from "../src/core/types.ts";

// SPEC 6.2: both implementations (this and sfmod.py) must pass all of these.
describe("load order: SPEC 6.2 test vectors", () => {
  const m = (id: string, extra: Partial<OrderInput> = {}): OrderInput => ({ id, name: id.toUpperCase(), ...extra });
  const vectors: [number, OrderInput[], string[] | string][] = [
    [1, [m("modapi"), m("a", { order: 1 }), m("b", { order: 2 })], ["modapi", "a", "b"]],
    [2, [m("modapi"), m("b"), m("a")], ["modapi", "a", "b"]],
    [3, [m("modapi"), m("a", { order: 1, load_after: ["b"] }), m("b", { order: 2 })], ["modapi", "b", "a"]],
    [4, [m("modapi"), m("a", { order: 1, requires: { c: "*" } }), m("c", { order: 5 }), m("d", { order: 2 })], ["modapi", "d", "c", "a"]],
    [5, [m("modapi"), m("a", { load_before: ["b"] }), m("b", { load_before: ["a"] })], "Mods must load in a circle: a -> b -> a. Remove one of their load_after / load_before / requires."],
    [6, [m("modapi"), m("a", { load_after: ["x"] })], ["modapi", "a"]],
    [
      7,
      [m("modapi"), m("tas", { order: 4 }), m("practice", { order: 2 }), m("uncapped_fps", { order: 1.5 }), m("unlock_everything", { order: 1 }), m("level_editor", { order: 3 })],
      ["modapi", "unlock_everything", "uncapped_fps", "practice", "level_editor", "tas"],
    ],
    [8, [m("modapi"), m("a", { load_before: ["modapi"] })], "A can't load before Sir Fallen Mod API."],
    [9, [m("modapi"), m("a", { load_after: ["c"] }), m("b", { load_after: ["a"] }), m("c", { load_after: ["b"] }), m("d")], "Mods must load in a circle: a -> b -> c -> a. Remove one of their load_after / load_before / requires."],
    [10, [m("modapi"), m("z", { order: 1 }), m("y"), m("x", { load_before: ["z"] })], ["modapi", "x", "z", "y"]],
  ];
  for (const [n, mods, want] of vectors) {
    it(`vector ${n}`, () => {
      const got = loadOrder(mods);
      if (typeof want === "string") expect(got).toEqual({ errors: [want] });
      else expect(got).toEqual(want);
      // the input's order doesn't matter
      expect(loadOrder([...mods].reverse())).toEqual(got);
    });
  }
  it("counts duplicate edges once and ignores self-edges", () => {
    expect(loadOrder([m("modapi"), m("a", { requires: { modapi: "*" }, load_after: ["modapi", "modapi"] }), m("b", { load_after: ["a", "b"], requires: { a: "*" } })])).toEqual(["modapi", "a", "b"]);
  });
});

describe("resolveProfile: load order and SPEC 6.3 errors", () => {
  const core = man("modapi", "1.0.0", { manifest: 2, sf_api: 2, protected: ["res://player/player.gd:jump_check"] });
  const v2 = (id: string, extra: Partial<ModManifest> = {}) => man(id, "1.0.0", { manifest: 2, sf_api: 2, requires: { modapi: ">=1.0.0" }, ...extra });
  const on = (...ids: string[]) => {
    const p = newProfile("p");
    for (const id of ids) p.mods[id] = { enabled: true };
    return p;
  };
  const errs = (r: ReturnType<typeof resolveProfile>) => (isError(r) ? r.errors.join("\n") : "");

  it("orders by load_after / load_before, not by id", () => {
    const r = resolveProfile(on("a", "b"), [core, v2("a", { load_after: ["b"] }), v2("b")].map(av), "");
    if (isError(r)) throw new Error(r.errors.join());
    expect(r.order.map((x) => x.id)).toEqual(["modapi", "b", "a"]);
  });
  it("refuses a cycle and load_before core", () => {
    expect(errs(resolveProfile(on("a", "b"), [core, v2("a", { load_before: ["b"] }), v2("b", { load_before: ["a"] })].map(av), ""))).toMatch(/circle: a -> b -> a/);
    expect(errs(resolveProfile(on("a"), [core, v2("a", { name: "Alpha", load_before: ["modapi"] })].map(av), ""))).toMatch(/^Alpha can't load before Sir Fallen Mod API\.$/);
  });
  it("refuses two mods claiming one thing, or adding one autoload", () => {
    expect(errs(resolveProfile(on("a", "b"), [core, v2("a", { claims: ["player_tick"] }), v2("b", { claims: ["player_tick"] })].map(av), ""))).toMatch(/both need player_tick/);
    const al = [{ name: "Thing", path: "res://sfmods/x/t.gd" }];
    expect(errs(resolveProfile(on("a", "b"), [core, v2("a", { autoloads: al }), v2("b", { autoloads: al })].map(av), ""))).toMatch(/both add an autoload called Thing/);
  });
  it("refuses replace_twice, replace_protected, class_name and steam targets", () => {
    const ext = (target: string, extra = {}) => [{ target, script: "res://sfmods/x/ext.gd", overrides: [], ...extra }];
    expect(errs(resolveProfile(on("a", "b"), [core, v2("a", { extensions: ext("res://items/spring.gd", { replaces: ["_ready"] }) }), v2("b", { extensions: ext("res://items/spring.gd", { replaces: ["_ready"] }) })].map(av), ""))).toMatch(/both replace spring\._ready/);
    expect(errs(resolveProfile(on("a"), [core, v2("a", { extensions: ext("res://player/player.gd", { replaces: ["jump_check"] }) })].map(av), ""))).toMatch(/Mod API protects/);
    expect(errs(resolveProfile(on("a"), [core, v2("a", { extensions: ext("res://levels/level_base.gd") })].map(av), ""))).toMatch(/class_name/);
    expect(errs(resolveProfile(on("a"), [core, v2("a", { extensions: ext("res://singletons/steam.gd") })].map(av), ""))).toMatch(/steam\.gd/);
  });
  it("lets v2 mods extend game scripts, but not v1 ones", () => {
    const ok = resolveProfile(on("a"), [core, v2("a", { extensions: [{ target: "res://items/spring.gd", script: "res://sfmods/a/ext/items/spring.gd", overrides: ["_ready"] }] })].map(av), "");
    expect(isError(ok)).toBe(false);
    expect(errs(resolveProfile(on("old"), [core, man("old", "1.0.0", { extensions: [{ target: "res://items/spring.gd", script: "res://x.gd" }] })].map(av), ""))).toMatch(/old \(v1\) manifest/);
  });
  it("refuses a mod that needs a newer SF API than Mod API has, and warns about v1 mods", () => {
    expect(errs(resolveProfile(on("a"), [core, v2("a", { sf_api: 3 })].map(av), ""))).toMatch(/needs a newer Sir Fallen Mod API/);
    const r = resolveProfile(on("old"), [core, man("old", "1.0.0")].map(av), "");
    expect(!isError(r) && r.warnings.join()).toMatch(/made for the old Core \(before Mod API\)/);
  });
  it("keeps packs out of the load order, in the profile's priority order", () => {
    const pack = (id: string, extra: Partial<ModManifest> = {}) => man(id, "1.0.0", { manifest: 2, sf_api: 2, type: "pack", ...extra });
    const p = on("a");
    p.packs = ["p2", "p1"];
    const r = resolveProfile(p, [core, v2("a"), pack("p1"), pack("p2")].map(av), "");
    if (isError(r)) throw new Error(r.errors.join());
    expect(r.order.map((x) => x.id)).toEqual(["modapi", "a"]);
    expect(r.packs.map((x) => x.id)).toEqual(["p2", "p1"]);
    p.packs = ["bad"];
    expect(errs(resolveProfile(p, [core, v2("a"), pack("bad", { autoloads: [{ name: "X", path: "res://x.gd" }] })].map(av), ""))).toMatch(/resource pack but has code fields \(autoloads\)/);
  });
  it("names a withdrawn mod instead of saying it isn't available", () => {
    expect(errs(resolveProfile(on("gone"), [core].map(av), "", { withdrawn: { gone: "Crashes on load" } }))).toMatch(/gone was withdrawn: Crashes on load/);
  });
  it("uses the local copy only when the profile chose it", () => {
    const idx = { ...av(v2("a", { version: "1.0.0" })), source: "index" as const };
    const loc = { ...av(v2("a", { version: "1.0.0", description: "mine" })), sha256: "f".repeat(64), source: "local" as const };
    const p = on("a");
    let r = resolveProfile(p, [av(core), idx, loc], "");
    expect(!isError(r) && r.order[1].source).toBe("index");
    p.mods.a.source = "local";
    r = resolveProfile(p, [av(core), idx, loc], "");
    expect(!isError(r) && r.order[1].source).toBe("local");
    // only a local copy: used whatever the switch says
    p.mods.a.source = "index";
    r = resolveProfile(p, [av(core), loc], "");
    expect(!isError(r) && r.order[1].source).toBe("local");
  });
});

describe("overlap report (SPEC 5)", () => {
  const core = man("modapi", "1.0.0", {
    name: "Sir Fallen Mod API",
    manifest: 2,
    extensions: [{ target: "res://items/moving_platform.gd", script: "res://sfmods/modapi/ext/items/moving_platform.gd", overrides: ["_ready", "_physics_process"] }],
  });
  const ue = man("unlock_everything", "1.0.0", {
    name: "Unlock Everything",
    manifest: 2,
    extensions: [{ target: "res://items/moving_platform.gd", script: "res://sfmods/unlock_everything/ext/items/moving_platform.gd", overrides: ["_ready"], replaces: [] }],
  });
  it("matches the spec's example", () => {
    const r = computeOverlap([core, ue].map((m) => ({ id: m.id, manifest: m })));
    expect(r.format).toBe(1);
    expect(r.targets["res://items/moving_platform.gd"]).toEqual({
      chain: ["modapi", "unlock_everything"],
      methods: {
        _ready: [
          { mod: "modapi", how: "override" },
          { mod: "unlock_everything", how: "override" },
        ],
        _physics_process: [{ mod: "modapi", how: "override" }],
      },
    });
    expect(r.findings).toEqual([
      {
        severity: "info",
        kind: "shared",
        target: "res://items/moving_platform.gd",
        method: "_ready",
        mods: ["modapi", "unlock_everything"],
        text: "Sir Fallen Mod API and Unlock Everything both change moving_platform._ready; both changes run.",
      },
    ]);
  });
  it("warns when a replace hides a change below it, sorts worst first", () => {
    const hider = man("hider", "1.0.0", {
      name: "Hider",
      manifest: 2,
      extensions: [{ target: "res://items/moving_platform.gd", script: "res://sfmods/hider/ext/items/moving_platform.gd", overrides: [], replaces: ["_ready"] }],
      reserved_actions: ["countdown"],
    });
    const top = man("top", "1.0.0", { name: "Top", manifest: 2, extensions: [{ target: "res://items/moving_platform.gd", script: "res://sfmods/top/ext/x.gd", overrides: ["_ready"] }], reserved_actions: ["countdown"] });
    const r = computeOverlap([core, ue, hider, top].map((m) => ({ id: m.id, manifest: m })));
    expect(r.findings.map((f) => [f.severity, f.kind])).toEqual([
      ["warn", "replace_hides"],
      ["info", "reserved_shared"], // no target sorts before a target (SPEC 5.1 sort)
      ["info", "replace_under"],
    ]);
    expect(r.findings[0].text).toBe("Hider replaces moving_platform._ready, so Sir Fallen Mod API and Unlock Everything's change to it doesn't run.");
    expect(r.findings[2].text).toBe("Hider replaces moving_platform._ready; Top's change runs on top of it.");
    expect(findingsFor(r, "unlock_everything").map((f) => f.kind)).toEqual(["replace_hides"]);
    expect(r.reserved_actions).toEqual({ countdown: ["hider", "top"] });
  });
});

describe("override.cfg autoload plan (SPEC 6.4)", () => {
  const core = {
    id: "modapi",
    autoloads: [
      { name: "ModAPI", path: "res://sfmods/modapi/mod_api.gd", early: true },
      { name: "TASManager", path: "res://sfmods/modapi/stubs/tas_manager.gd", stub: true },
    ],
    extensions: [{ target: "res://singletons/utils.gd", script: "res://sfmods/modapi/ext/singletons/utils.gd", autoload: "Utils" }],
  };
  it("points a game autoload at the LAST link of its chain", () => {
    const b = { id: "b", autoloads: [], extensions: [{ target: "res://singletons/utils.gd", script: "res://sfmods/b/ext/singletons/utils.gd", autoload: "Utils" }] };
    const plan = autoloadPlan({ profile: "p", mods: [core, b] });
    expect(plan.find((a) => a.name === "Utils")!.path).toBe("res://sfmods/b/ext/singletons/utils.gd");
    expect(plan.length).toBe(2 + VANILLA_AUTOLOADS.length + 1);
  });
  it("refuses early autoloads outside Mod API, ModAPI from a mod, and two real autoloads of one name", () => {
    expect(() => autoloadPlan({ profile: "p", mods: [core, { id: "x", name: "X", autoloads: [{ name: "Early", path: "res://e.gd", early: true }], extensions: [] }] })).toThrow(/only Sir Fallen Mod API/);
    expect(() => autoloadPlan({ profile: "p", mods: [core, { id: "x", autoloads: [{ name: "ModAPI", path: "res://e.gd" }], extensions: [] }] })).toThrow(/loader's/);
    const real = (id: string) => ({ id, name: id.toUpperCase(), autoloads: [{ name: "Thing", path: `res://sfmods/${id}/t.gd` }], extensions: [] });
    expect(() => autoloadPlan({ profile: "p", mods: [core, real("a"), real("b")] })).toThrow(/A and B both add an autoload called Thing/);
  });
  it("keeps the v1 stub rules: a real one replaces the stub and goes last; a later stub is ignored", () => {
    const tas = { id: "tas", autoloads: [{ name: "TASManager", path: "res://addons/tas/src/tas_manager.gd" }, { name: "Other", path: "res://o.gd" }], extensions: [] };
    const plan = autoloadPlan({ profile: "p", mods: [core, tas] });
    expect(plan.slice(-2).map((a) => a.name)).toEqual(["TASManager", "Other"]);
    const late = { id: "zz", autoloads: [{ name: "TASManager", path: "res://zz.gd", stub: true }], extensions: [] };
    expect(autoloadPlan({ profile: "p", mods: [core, tas, late] }).find((a) => a.name === "TASManager")!.path).toBe("res://addons/tas/src/tas_manager.gd");
  });
  it("writes the edition's user dir", () => {
    expect(overrideCfg({ profile: "p", mods: [core] })).toContain('config/custom_user_dir_name="SirFallenModdedNext"');
  });
});

describe("last launch report lines (SPEC 9.6)", () => {
  it("lists the loader's failure, warn/error findings, warnings and ignored flags; skips info", async () => {
    const { reportLines } = await import("../src/core/report.ts");
    const lines = reportLines({
      format: 2,
      fail: "Mod API failed",
      overlaps: { format: 1, targets: {}, claims: {}, reserved_actions: {}, findings: [
        { severity: "warn", kind: "undeclared_override", mods: ["a"], text: "A overrides x._ready without saying so." },
        { severity: "info", kind: "shared", mods: ["a", "b"], text: "both run" },
      ] },
      warnings: ["something odd"],
      packs: { warnings: ["knight.png is 32x32, the game's is 16x16"] },
      ignored_flags: { tas: ["tas_keys"] },
    });
    // Pack warnings are shown with the packs (packResults), not here.
    expect(lines.map((l) => l.severity)).toEqual(["error", "warn", "warn", "info"]);
    expect(lines.map((l) => l.text).join("\n")).not.toMatch(/both run|knight\.png/);
    expect(reportLines(null)).toEqual([]);
  });
  it("per pack: files applied, skipped with a plain reason, and warnings, highest priority first", async () => {
    const { packResults } = await import("../src/core/report.ts");
    const r = packResults({
      mods: [
        { id: "modapi", version: "1.0.0" },
        { id: "blue", version: "1.0.0", type: "pack" },
        { id: "red", version: "1.0.0", type: "pack" },
        { id: "empty", version: "1.0.0", type: "pack" },
      ],
      packs: {
        ok: true,
        applied: [
          { path: "res://assets/knight.png", pack: "blue" },
          { path: "res://assets/fonts/Outfit-Bold.ttf", pack: "red" },
          { path: "res://assets/sfx/jump.ogg", pack: "red" },
        ],
        skipped: [
          { path: "res://assets/knight.png", pack: "red", why: "a higher pack replaces it" },
          { path: "res://assets/Knight2.png", pack: "red", why: "not a game file" },
          { path: "res://assets/bg.png", pack: "red", why: "not a picture Godot can read (PNG, JPG or WebP)" },
        ],
        in_place: [{ path: "res://assets/fonts/Outfit-Bold.ttf", pack: "red" }],
        warnings: ["blue: knight.png is 32x32, the game's is 16x16"],
      },
    })!;
    expect(r.packs.map((p) => p.pack)).toEqual(["blue", "red", "empty"]);
    expect(r.packs.map((p) => p.summary)).toEqual(["1 file applied", "2 files applied, 3 skipped", "no files applied"]);
    const red = r.packs[1];
    expect(red.applied).toEqual(["assets/fonts/Outfit-Bold.ttf", "assets/sfx/jump.ogg"]);
    expect(red.inPlace).toEqual(["assets/fonts/Outfit-Bold.ttf"]);
    expect(red.skipped.map((s) => s.path)).toEqual(["assets/knight.png", "assets/Knight2.png", "assets/bg.png"]);
    expect(red.skipped[0].why).toMatch(/higher in your list/);
    expect(red.skipped[1].why).toMatch(/^The game has no file at this path.*capitals/);
    expect(red.skipped[2].why).toBe("Not a picture Godot can read (PNG, JPG or WebP)");
    expect(r.warnings).toEqual(["blue: knight.png is 32x32, the game's is 16x16"]);
    expect(r.nodeSwap).toBe(false);
  });
  it("no packs section without packs", async () => {
    const { packResults } = await import("../src/core/report.ts");
    expect(packResults(null)).toBeNull();
    expect(packResults({ mods: [{ id: "modapi", version: "1.0.0" }] })).toBeNull();
    expect(packResults({ mods: [{ id: "modapi", version: "1.0.0" }], packs: { applied: [], skipped: [], warnings: [] } })).toBeNull();
  });
});

describe("resource packs in a profile (SPEC 7.5)", () => {
  it("switching on puts a pack on top; up/down reorder; the launch order follows", async () => {
    const { togglePack, movePack } = await import("../src/core/profiles.ts");
    const p = newProfile("p");
    togglePack(p, "a");
    togglePack(p, "b");
    expect(p.packs).toEqual(["b", "a"]);
    movePack(p, "a", -1);
    expect(p.packs).toEqual(["a", "b"]);
    movePack(p, "a", -1); // already on top
    expect(p.packs).toEqual(["a", "b"]);
    movePack(p, "a", 1);
    expect(p.packs).toEqual(["b", "a"]);
    expect(togglePack(p, "b")).toBe(false);
    expect(p.packs).toEqual(["a"]);
  });
});

describe("share codes carry packs", () => {
  it("round-trips the pack list in order", async () => {
    const { shareCode, parseShareCode } = await import("../src/core/profiles.ts");
    const p = newProfile("Red");
    p.mods.tas = { enabled: true };
    p.packs = ["crimson_knight", "red_springs"];
    const back = parseShareCode(shareCode(p, { tas: "1.0.0" }));
    expect(typeof back !== "string" && back.packs).toEqual(["crimson_knight", "red_springs"]);
  });
});
