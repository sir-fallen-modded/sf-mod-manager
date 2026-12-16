// Which mod versions a profile runs, and in what order.
//
// Mod API is always on. Dependencies are switched on automatically; conflicts,
// missing dependencies and impossible version ranges are errors. For each mod
// the newest version that every constraint allows is picked (or the profile's
// pinned one).
//
// Load order (SPEC 6, must match sfmod.py exactly): code mods only, Mod API
// first, then by requires / load_after / load_before; ties by legacy `order`,
// then id. Resource packs aren't in it: their order is the profile's pack list
// (highest priority first, SPEC 7.5).

import { compareVersions, satisfies } from "./semver.ts";
import { CORE_ID, PACK_FORBIDDEN, manifestVersion, modType, sfApi } from "./manifest.ts";
import { computeOverlap, type OverlapReport } from "./overlap.ts";
import { autoloadPlan } from "./overridecfg.ts";
import type { Available, Profile } from "./types.ts";

export { CORE_ID };

export interface Resolved {
  /** Code mods in load order (Mod API first). */
  order: Available[];
  /** Resource packs, highest priority first. */
  packs: Available[];
  autoEnabled: string[]; // switched on because something needs them
  warnings: string[];
  overlap: OverlapReport;
}

export interface ResolveError {
  errors: string[];
}

// --- load order (SPEC 6.1) ----------------------------------------------------

export interface OrderInput {
  id: string;
  name?: string;
  requires?: Record<string, string>;
  load_after?: string[];
  load_before?: string[];
  order?: number;
}

/** The SPEC 6.1 algorithm. Returns ids in load order, or the errors. */
export function loadOrder(mods: OrderInput[]): string[] | { errors: string[] } {
  const ids = new Set(mods.map((m) => m.id));
  const byId = new Map(mods.map((m) => [m.id, m]));
  const errors: string[] = [];
  const succ = new Map<string, Set<string>>();
  const pred = new Map<string, Set<string>>();
  for (const id of ids) {
    succ.set(id, new Set());
    pred.set(id, new Set());
  }
  const edge = (x: string, y: string) => {
    if (x === y || !ids.has(x) || !ids.has(y)) return;
    succ.get(x)!.add(y);
    pred.get(y)!.add(x);
  };
  for (const m of mods) {
    if (m.id !== CORE_ID) edge(CORE_ID, m.id);
    for (const d of Object.keys(m.requires ?? {})) edge(d, m.id);
    for (const x of m.load_after ?? []) edge(x, m.id);
    for (const x of m.load_before ?? []) {
      if (x === CORE_ID) {
        errors.push(`${m.name || m.id} can't load before Sir Fallen Mod API.`);
        continue;
      }
      edge(m.id, x);
    }
  }
  if (errors.length) return { errors };

  const legacy = (id: string) => {
    const o = byId.get(id)!.order;
    return typeof o === "number" && Number.isFinite(o) ? o : 1e9;
  };
  const before = (a: string, b: string) => {
    const ka = a === CORE_ID ? 0 : 1;
    const kb = b === CORE_ID ? 0 : 1;
    if (ka !== kb) return ka < kb;
    if (legacy(a) !== legacy(b)) return legacy(a) < legacy(b);
    return a < b;
  };
  const indeg = new Map([...ids].map((id) => [id, pred.get(id)!.size]));
  const ready = [...ids].filter((id) => indeg.get(id) === 0);
  const out: string[] = [];
  while (ready.length) {
    let best = 0;
    for (let i = 1; i < ready.length; i++) if (before(ready[i], ready[best])) best = i;
    const id = ready.splice(best, 1)[0];
    out.push(id);
    for (const s of succ.get(id)!) {
      indeg.set(s, indeg.get(s)! - 1);
      if (indeg.get(s) === 0) ready.push(s);
    }
  }
  if (out.length === ids.size) return out;

  // A cycle: walk predecessors from the smallest remaining id until one repeats.
  const placed = new Set(out);
  const remaining = [...ids].filter((id) => !placed.has(id)).sort();
  const walk: string[] = [];
  let cur = remaining[0];
  while (!walk.includes(cur)) {
    walk.push(cur);
    cur = [...pred.get(cur)!].filter((p) => !placed.has(p)).sort()[0];
  }
  const cycle = walk.slice(walk.indexOf(cur)).reverse(); // "loads before" direction
  const start = cycle.indexOf([...cycle].sort()[0]);
  const rot = [...cycle.slice(start), ...cycle.slice(0, start)];
  return { errors: [`Mods must load in a circle: ${[...rot, rot[0]].join(" -> ")}. Remove one of their load_after / load_before / requires.`] };
}

// --- the profile ------------------------------------------------------------

export interface ResolveOptions {
  /** id -> why, for mods the index withdrew (SPEC 9.4): a clearer error than "isn't available". */
  withdrawn?: Record<string, string>;
}

/**
 * Which copies of a mod the profile may use: the source it chose (SPEC 8.2:
 * index unless it picked "local"), falling back to whatever exists.
 */
function preferredCopies(list: Available[], wantLocal: boolean): Available[] {
  const isLocal = (a: Available) => a.source === "local" || a.source === "dev";
  const local = list.filter(isLocal);
  const other = list.filter((a) => !isLocal(a));
  if (wantLocal) return local.length ? local : other;
  return other.length ? other : local;
}

export function resolveProfile(profile: Profile, available: Available[], gameBuild: string, opts: ResolveOptions = {}): Resolved | ResolveError {
  const byId = new Map<string, Available[]>();
  for (const a of available) {
    const list = byId.get(a.id) ?? [];
    list.push(a);
    byId.set(a.id, list);
  }
  for (const [id, list] of byId) {
    const pick = preferredCopies(list, profile.mods[id]?.source === "local");
    pick.sort((x, y) => compareVersions(y.version, x.version));
    byId.set(id, pick);
  }
  const isPack = (id: string) => {
    const l = byId.get(id);
    return !!l && l.length > 0 && modType(l[0].manifest) === "pack";
  };

  const errors: string[] = [];
  const warnings: string[] = [];
  const wanted = new Set<string>([CORE_ID]);
  for (const [id, pm] of Object.entries(profile.mods)) if (pm.enabled) wanted.add(id);
  for (const id of profile.packs ?? []) wanted.add(id);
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
    for (const [, a] of chosen) {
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
      if (pick && (!prev || prev.version !== pick.version || prev.sha256 !== pick.sha256 || prev.source !== pick.source)) {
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
      if (opts.withdrawn?.[id]) {
        errors.push(`${id} was withdrawn: ${opts.withdrawn[id]}`);
        continue;
      }
      const who = [...(constraints.get(id) ?? [])].map(([, w]) => w);
      errors.push(`${id} isn't available${who.length ? ` (needed by ${who.join(", ")})` : ""}.`);
      continue;
    }
    if (!chosen.has(id)) {
      const cs = (constraints.get(id) ?? []).map(([r, w]) => `${r} (${w})`).join(", ");
      errors.push(`No version of ${list[0].manifest.name} fits ${cs}.`);
    }
  }

  const core = chosen.get(CORE_ID);
  const coreApi = core ? sfApi(core.manifest) : 0;
  for (const [id, a] of chosen) {
    const m = a.manifest;
    for (const c of m.conflicts ?? []) {
      if (chosen.has(c)) errors.push(`${m.name} can't run together with ${chosen.get(c)!.manifest.name}.`);
    }
    const builds = m.game_builds ?? [];
    if (gameBuild && builds.length > 0 && !builds.includes(gameBuild)) {
      warnings.push(`${m.name} ${a.version} was made for Steam build ${builds.join(", ")}; you have ${gameBuild}.`);
    }
    if (id === CORE_ID) continue;
    if (manifestVersion(m) === 1) {
      warnings.push(`${m.name}: made for the old Core (before Mod API); may not work.`);
      if ((m.extensions ?? []).length > 0) errors.push(`${m.name} extends game scripts; with an old (v1) manifest only Mod API may.`);
    }
    if (core && sfApi(m) > coreApi) errors.push(`${m.name} needs a newer Sir Fallen Mod API (SF API ${sfApi(m)}; this manager has ${coreApi}). Update the manager.`);
    if (modType(m) === "pack") {
      const bad = PACK_FORBIDDEN.filter((k) => {
        const v = (m as unknown as Record<string, unknown>)[k];
        return v !== undefined && !(Array.isArray(v) && v.length === 0) && !(k === "flags" && v && typeof v === "object" && Object.keys(v).length === 0);
      });
      if (Object.keys(m.requires ?? {}).some((d) => d !== CORE_ID)) bad.push("requires" as never);
      if (bad.length) errors.push(`${m.name} is a resource pack but has code fields (${bad.join(", ")}).`);
    }
  }
  if (errors.length) return { errors: [...new Set(errors)] };

  // code mods: load order
  const code = [...chosen.values()].filter((a) => a.id === CORE_ID || modType(a.manifest) === "code");
  const lo = loadOrder(code.map((a) => ({ id: a.id, name: a.manifest.name, requires: a.manifest.requires, load_after: a.manifest.load_after, load_before: a.manifest.load_before, order: a.manifest.order })));
  if (!Array.isArray(lo)) return lo;
  const order = lo.map((id) => chosen.get(id)!);

  const overlap = computeOverlap(order.map((a) => ({ id: a.id, manifest: a.manifest })));
  for (const f of overlap.findings) if (f.severity === "error") errors.push(f.text);
  if (!errors.length) {
    try {
      autoloadPlan({ profile: profile.name, mods: order.map((a) => ({ id: a.id, name: a.manifest.name, autoloads: a.manifest.autoloads ?? [], extensions: a.manifest.extensions ?? [] })) });
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (errors.length) return { errors: [...new Set(errors)] };

  // packs: the profile's list first (highest first), then packs switched on some other way
  const packIds = [...(profile.packs ?? []).filter((id) => chosen.has(id) && isPack(id))];
  for (const id of chosen.keys()) if (isPack(id) && !packIds.includes(id)) packIds.push(id);
  const packs = packIds.map((id) => chosen.get(id)!);

  const autoEnabled = [...chosen.keys()].filter((id) => !explicit.has(id)).sort();
  return { order, packs, autoEnabled, warnings, overlap };
}

export function isError(r: Resolved | ResolveError): r is ResolveError {
  return (r as ResolveError).errors !== undefined;
}
