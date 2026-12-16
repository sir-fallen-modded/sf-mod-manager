// The overlap report (SPEC 5): which mods change the same game functions, and
// whether those changes all run. The manager makes it from the manifests of
// the resolved profile, before Play; the loader (boot.gd) and `sfmod check`
// write the same JSON object, the loader with more (it reads the real scripts).
//
// Errors block Play (resolve.ts adds their text to the profile's errors);
// warnings put a yellow "Overlaps" badge on the mods they name.

import { CORE_ID } from "./manifest.ts";
import type { ModManifest } from "./types.ts";

export type Severity = "error" | "warn" | "info";

export interface Finding {
  severity: Severity;
  kind: string;
  target?: string;
  method?: string;
  mods: string[];
  text: string;
}

export interface OverlapReport {
  format: 1;
  targets: Record<string, { chain: string[]; methods: Record<string, { mod: string; how: "override" | "replace" }[]> }>;
  claims: Record<string, string[]>;
  reserved_actions: Record<string, string[]>;
  findings: Finding[];
}

export const STEAM_SCRIPT = "res://singletons/steam.gd";

/** Game scripts with a class_name (December decompile, SPEC 2.5). Mods can't extend them. */
export const CLASS_NAME_SCRIPTS = new Set(
  [
    "characters/enemy/enemy.gd",
    "characters/npc_controller.gd",
    "cosmetic_resources/armor/armor_data.gd",
    "cosmetic_resources/auras.gd",
    "cosmetic_resources/cosmetics.gd",
    "cosmetic_resources/dog_cosmetics.gd",
    "items/interactable.gd",
    "items/projectile.gd",
    "levels/level.gd",
    "levels/level_base.gd",
    "levels/other_levels/sir_downwell/generation.gd",
    "levels/other_levels/sir_downwell/hitbox.gd",
    "levels/other_levels/sir_downwell/hurtbox.gd",
    "levels/other_levels/sir_downwell/rooms/all_rooms.gd",
    "levels/other_levels/sir_procedural/rooms/all_procedural_rooms.gd",
    "levels/other_levels/sir_procedural/s_p_generator.gd",
    "menus/sticker_paint.gd",
    "singletons/steam.gd",
    "ui/comms/countdown_label.gd",
    "ui/comms/stickers.gd",
    "ui/comms/sticker_bubble.gd",
  ].map((p) => "res://" + p),
);

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warn: 1, info: 2 };

/** "A", "A and B", "A, B and C". */
export function nameList(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}

/** res://items/moving_platform.gd + _ready -> moving_platform._ready */
function fn(target: string, method?: string): string {
  const stem = target.split("/").pop()!.replace(/\.gd$/, "");
  return method ? `${stem}.${method}` : stem;
}

export interface OverlapMod {
  id: string;
  manifest: ModManifest;
}

/** mods: the code mods in load order (Mod API first). */
export function computeOverlap(mods: OverlapMod[]): OverlapReport {
  const name = new Map(mods.map((m) => [m.id, m.manifest.name || m.id]));
  const N = (id: string) => name.get(id) ?? id;
  const report: OverlapReport = { format: 1, targets: {}, claims: {}, reserved_actions: {}, findings: [] };
  const add = (f: Finding) => report.findings.push(f);
  const core = mods.find((m) => m.id === CORE_ID);
  const protectedSet = new Set(core?.manifest.protected ?? []);

  // links per target, in load order
  for (const m of mods) {
    for (const e of m.manifest.extensions ?? []) {
      if (m.id === CORE_ID && (e.replace || e.target === STEAM_SCRIPT)) continue;
      if (m.id !== CORE_ID) {
        if (e.target === STEAM_SCRIPT) {
          add({ severity: "error", kind: "steam_target", target: e.target, mods: [m.id], text: `${N(m.id)} changes steam.gd. Only Sir Fallen Mod API may.` });
          continue;
        }
        if (CLASS_NAME_SCRIPTS.has(e.target)) {
          add({
            severity: "error",
            kind: "class_name_target",
            target: e.target,
            mods: [m.id],
            text: `${N(m.id)} changes ${fn(e.target)}.gd, which mods can't change (it has a class_name). It needs a Sir Fallen Mod API hook instead.`,
          });
          continue;
        }
      }
      const t = (report.targets[e.target] ??= { chain: [], methods: {} });
      if (!t.chain.includes(m.id)) t.chain.push(m.id);
      for (const f of e.overrides ?? []) (t.methods[f] ??= []).push({ mod: m.id, how: "override" });
      for (const f of e.replaces ?? []) (t.methods[f] ??= []).push({ mod: m.id, how: "replace" });
    }
  }

  for (const [target, t] of Object.entries(report.targets)) {
    for (const [method, links] of Object.entries(t.methods)) {
      const ids = links.map((l) => l.mod);
      const repl = links.filter((l) => l.how === "replace");
      const where = fn(target, method);
      for (const r of repl) {
        if (r.mod !== CORE_ID && protectedSet.has(`${target}:${method}`)) {
          add({
            severity: "error",
            kind: "replace_protected",
            target,
            method,
            mods: [r.mod],
            text: `${N(r.mod)} replaces ${where}, which Sir Fallen Mod API protects (everyone must get Mod API's fix there).`,
          });
        }
      }
      if (repl.length >= 2) {
        const rm = repl.map((r) => r.mod);
        add({ severity: "error", kind: "replace_twice", target, method, mods: rm, text: `${nameList(rm.map(N))} both replace ${where}. Only one mod may replace it.` });
        continue;
      }
      if (repl.length === 1) {
        const i = links.indexOf(repl[0]);
        const below = ids.slice(0, i);
        const above = ids.slice(i + 1);
        const who = N(repl[0].mod);
        if (below.length) {
          add({
            severity: "warn",
            kind: "replace_hides",
            target,
            method,
            mods: [repl[0].mod, ...below],
            text: `${who} replaces ${where}, so ${nameList(below.map(N))}'s change to it doesn't run.`,
          });
        }
        if (above.length) {
          add({
            severity: "info",
            kind: "replace_under",
            target,
            method,
            mods: [repl[0].mod, ...above],
            text: `${who} replaces ${where}; ${nameList(above.map(N))}'s change runs on top of it.`,
          });
        }
        continue;
      }
      if (ids.length >= 2) {
        add({
          severity: "info",
          kind: "shared",
          target,
          method,
          mods: ids,
          text: ids.length === 2 ? `${nameList(ids.map(N))} both change ${where}; both changes run.` : `${nameList(ids.map(N))} all change ${where}; all the changes run.`,
        });
      }
    }
  }

  // claims, reserved actions, autoload names
  const autoloads = new Map<string, string[]>();
  for (const m of mods) {
    for (const c of new Set(m.manifest.claims ?? [])) (report.claims[c] ??= []).push(m.id);
    for (const a of new Set(m.manifest.reserved_actions ?? [])) (report.reserved_actions[a] ??= []).push(m.id);
    for (const a of m.manifest.autoloads ?? []) {
      if (a.stub) continue;
      const l = autoloads.get(a.name) ?? [];
      if (!l.includes(m.id)) l.push(m.id);
      autoloads.set(a.name, l);
    }
  }
  for (const [c, ids] of Object.entries(report.claims)) {
    if (ids.length >= 2) add({ severity: "error", kind: "claim_twice", mods: ids, text: `${nameList(ids.map(N))} both need ${c} for themselves. Turn one of them off.` });
  }
  for (const [a, ids] of Object.entries(report.reserved_actions)) {
    if (ids.length >= 2) add({ severity: "info", kind: "reserved_shared", mods: ids, text: `${nameList(ids.map(N))} both free the ${a} keys for their own hotkeys.` });
  }
  for (const [a, ids] of autoloads) {
    if (ids.length >= 2) add({ severity: "error", kind: "autoload_twice", mods: ids, text: `${nameList(ids.map(N))} both add an autoload called ${a}. Turn one of them off.` });
  }

  report.findings.sort(
    (x, y) =>
      SEVERITY_RANK[x.severity] - SEVERITY_RANK[y.severity] ||
      cmp(x.target ?? "", y.target ?? "") ||
      cmp(x.method ?? "", y.method ?? "") ||
      cmp(x.kind, y.kind),
  );
  return report;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Findings that name a mod, worst first. */
export function findingsFor(r: OverlapReport | undefined, id: string): Finding[] {
  return (r?.findings ?? []).filter((f) => f.mods.includes(id));
}
