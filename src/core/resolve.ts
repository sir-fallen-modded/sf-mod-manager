// Which mod versions a profile runs, and in what order.
//
// Core is always on. Dependencies are switched on automatically; conflicts,
// missing dependencies and impossible version ranges are errors. For each mod
// the newest version that every constraint allows is picked (or the profile's
// pinned one). Order: Core first, then dependencies before the mods that need
// them, ties by id -- the loader mounts zips and installs extensions in it.

import { compareVersions, satisfies } from "./semver.ts";
import type { Available, Profile } from "./types.ts";

export const CORE_ID = "core";

export interface Resolved {
  order: Available[];
  autoEnabled: string[]; // switched on because something needs them
  warnings: string[];
}

export interface ResolveError {
  errors: string[];
}

export function resolveProfile(
  profile: Profile,
  available: Available[],
  gameBuild: string,
): Resolved | ResolveError {
  const byId = new Map<string, Available[]>();
  for (const a of available) {
    const list = byId.get(a.id) ?? [];
    list.push(a);
    byId.set(a.id, list);
  }
  for (const list of byId.values()) list.sort((x, y) => compareVersions(y.version, x.version));

  const errors: string[] = [];
  const warnings: string[] = [];
  const wanted = new Set<string>([CORE_ID]);
  for (const [id, pm] of Object.entries(profile.mods)) if (pm.enabled) wanted.add(id);
  const explicit = new Set(wanted);

  // constraints[id] = list of [range, who asked]
  const constraints = new Map<string, [string, string][]>();
  const chosen = new Map<string, Available>();

  for (let round = 0; round < 50; round++) {
    let changed = false;
    constraints.clear();
    for (const id of wanted) {
      const pin = profile.mods[id]?.pin;
      if (pin) (constraints.get(id) ?? constraints.set(id, []).get(id)!).push(["=" + pin, "your profile"]);
    }
    for (const [id, a] of chosen) {
      for (const [dep, range] of Object.entries(a.manifest.requires ?? {})) {
        if (!wanted.has(dep)) {
          wanted.add(dep);
          changed = true;
        }
        (constraints.get(dep) ?? constraints.set(dep, []).get(dep)!).push([range, `${a.manifest.name} ${a.version}`]);
      }
    }
    for (const id of wanted) {
      const list = byId.get(id);
      if (!list || list.length === 0) continue;
      const cs = constraints.get(id) ?? [];
      const pick = list.find((a) => cs.every(([r]) => satisfies(a.version, r))) ?? null;
      const prev = chosen.get(id);
      if (pick && (!prev || prev.version !== pick.version || prev.sha256 !== pick.sha256)) {
        chosen.set(id, pick);
        changed = true;
      }
      if (!pick && prev) {
        chosen.delete(id);
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (const id of wanted) {
    const list = byId.get(id);
    if (!list || list.length === 0) {
      const who = [...(constraints.get(id) ?? [])].map(([, w]) => w);
      errors.push(`${id} isn't available${who.length ? ` (needed by ${who.join(", ")})` : ""}.`);
      continue;
    }
    if (!chosen.has(id)) {
      const cs = (constraints.get(id) ?? []).map(([r, w]) => `${r} (${w})`).join(", ");
      errors.push(`No version of ${list[0].manifest.name} fits ${cs}.`);
    }
  }

  for (const [id, a] of chosen) {
    for (const c of a.manifest.conflicts ?? []) {
      if (chosen.has(c)) errors.push(`${a.manifest.name} can't run together with ${chosen.get(c)!.manifest.name}.`);
    }
    const builds = a.manifest.game_builds ?? [];
    if (gameBuild && builds.length > 0 && !builds.includes(gameBuild)) {
      warnings.push(`${a.manifest.name} ${a.version} was made for Steam build ${builds.join(", ")}; you have ${gameBuild}.`);
    }
    if (id !== CORE_ID && (a.manifest.extensions ?? []).length > 0) {
      errors.push(`${a.manifest.name} extends game scripts; only Core may (one owner per file).`);
    }
  }
  if (errors.length) return { errors: [...new Set(errors)] };

  // Topological order, Core first, ties by id.
  const order: Available[] = [];
  const state = new Map<string, number>(); // 1 visiting, 2 done
  const visit = (id: string, path: string[]): void => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) {
      errors.push(`Mods depend on each other in a circle: ${[...path, id].join(" -> ")}.`);
      return;
    }
    state.set(id, 1);
    const a = chosen.get(id)!;
    for (const dep of Object.keys(a.manifest.requires ?? {}).sort()) visit(dep, [...path, id]);
    state.set(id, 2);
    order.push(a);
  };
  visit(CORE_ID, []);
  for (const id of [...chosen.keys()].sort()) visit(id, []);
  if (errors.length) return { errors };

  const autoEnabled = [...chosen.keys()].filter((id) => !explicit.has(id)).sort();
  return { order, autoEnabled, warnings };
}

export function isError(r: Resolved | ResolveError): r is ResolveError {
  return (r as ResolveError).errors !== undefined;
}
