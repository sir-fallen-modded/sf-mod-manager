// Reading mod manifests (SPEC 1): v2 as written, v1 through the table in 1.3,
// so the rest of the manager only sees one shape. And the v2 checks (1.1) the
// manager makes before it accepts a local mod.

import { validRange } from "./semver.ts";
import type { ModManifest } from "./types.ts";

export const ID_RE = /^[a-z][a-z0-9_]{1,40}$/;
export const VERSION_RE = /^\d+\.\d+\.\d+$/;
export const CORE_ID = "modapi";
/** Mod API's id before it was renamed: older mods still name it in requires / load_after. */
export const OLD_CORE_ID = "core";

/** requires / load_after / load_before naming the old id mean Mod API. */
function oldCoreToModApi(m: ModManifest): void {
  const req = m.requires as Record<string, string> | undefined;
  if (req && typeof req === "object" && OLD_CORE_ID in req) {
    if (!(CORE_ID in req)) req[CORE_ID] = req[OLD_CORE_ID];
    delete req[OLD_CORE_ID];
  }
  for (const k of ["load_after", "load_before"] as const) {
    const l = m[k] as unknown;
    if (Array.isArray(l)) m[k] = l.map((x) => (x === OLD_CORE_ID ? CORE_ID : x)) as never;
  }
}

/** The SF API level a v1 manifest is read as. */
export const V1_SF_API = 1;

/** Fields a pack must not have (1.1). `requires` is allowed with only `core`. */
export const PACK_FORBIDDEN = [
  "autoloads",
  "extensions",
  "hooks",
  "claims",
  "reserved_actions",
  "flags",
  "config",
  "marks_runs_assisted",
  "load_after",
  "load_before",
  "protected",
] as const;

/** The only manifest flag left (1.1, closed set). */
export const KNOWN_FLAGS = ["hud_toggle"];

const TAS_RESERVED = ["ghost_online", "controller_ghost_online", "countdown", "controller_countdown"];

export function manifestVersion(m: { manifest?: unknown }): 1 | 2 {
  return m.manifest === 2 ? 2 : 1;
}

export function modType(m: ModManifest): "code" | "pack" {
  return m.type === "pack" ? "pack" : "code";
}

export function sfApi(m: ModManifest): number {
  return typeof m.sf_api === "number" ? m.sf_api : V1_SF_API;
}

/** Flags the loader ignores (anything but hud_toggle), for display. */
export function ignoredFlags(raw: { flags?: unknown }): string[] {
  const f = raw.flags && typeof raw.flags === "object" ? Object.keys(raw.flags as object) : [];
  return f.filter((k) => !KNOWN_FLAGS.includes(k)).sort();
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Any manifest as the manager uses it. v2 is kept as written (licence/license
 * merged). v1 gets SPEC 1.3: type code, sf_api 1, tas_keys -> reserved
 * actions, practice_keys -> the dev_console_key claim, other flags dropped
 * except hud_toggle. Throws if it isn't even a manifest (no id/version).
 */
export function readManifest(raw: unknown): ModManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the manifest isn't a JSON object");
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.version !== "string") throw new Error("the manifest has no id or version");
  const m = { ...r } as unknown as ModManifest;
  if (m.requires && typeof m.requires === "object") m.requires = { ...(m.requires as Record<string, string>) };
  oldCoreToModApi(m);
  if (typeof m.name !== "string" || !m.name) m.name = m.id;
  if (typeof m.description !== "string") m.description = "";
  if (m.licence === undefined && typeof r.license === "string") m.licence = r.license;
  if (manifestVersion(r) === 2) return m;

  m.type = "code";
  m.sf_api = V1_SF_API;
  const flags = (r.flags && typeof r.flags === "object" ? r.flags : {}) as Record<string, unknown>;
  const reserved = new Set(strList(r.reserved_actions));
  const claims = new Set(strList(r.claims));
  if (flags.tas_keys === true) TAS_RESERVED.forEach((a) => reserved.add(a));
  if (flags.practice_keys === true) claims.add("dev_console_key");
  m.reserved_actions = [...reserved];
  m.claims = [...claims];
  m.flags = flags.hud_toggle === true ? { hud_toggle: true } : {};
  return m;
}

/**
 * SPEC 1.1 checks for a v2 manifest. `local`: a mod added from a file or a
 * folder (licence/source may be missing). Returns the problems, [] = fine.
 * v1 manifests only need an id, a name and a version (they're read by 1.3).
 */
export function checkManifest(raw: unknown, opts: { local?: boolean } = {}): string[] {
  const p: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["the manifest isn't a JSON object"];
  const m = raw as Record<string, unknown>;
  const isStr = (k: string) => typeof m[k] === "string";
  const isList = (k: string) => m[k] === undefined || (Array.isArray(m[k]) && (m[k] as unknown[]).every((x) => typeof x === "string"));
  if (!isStr("id") || !ID_RE.test(m.id as string)) p.push("id must be 2-41 lowercase letters, digits or _, starting with a letter");
  if (!isStr("version") || !VERSION_RE.test(m.version as string)) p.push("version must be MAJOR.MINOR.PATCH");
  if (manifestVersion(m) !== 2) {
    if (m.name !== undefined && !isStr("name")) p.push("name must be text");
    return p;
  }
  const id = m.id as string;
  const isCore = id === CORE_ID;
  if (!isStr("name") || !(m.name as string).trim() || (m.name as string).length > 40) p.push("name must be 1-40 characters");
  if (m.type !== undefined && m.type !== "code" && m.type !== "pack") p.push('type must be "code" or "pack"');
  if (!isStr("description") || !(m.description as string).trim() || (m.description as string).length > 300) p.push("description must be 1-300 characters");
  if (!Array.isArray(m.authors) || m.authors.length === 0 || !m.authors.every((a) => typeof a === "string" && a.trim())) p.push("authors must list at least one name");
  const licence = m.licence ?? m.license;
  if (licence !== undefined && typeof licence !== "string") p.push("licence must be an SPDX id");
  if (!opts.local && !licence) p.push("licence is missing");
  if (m.source !== undefined && (typeof m.source !== "string" || !/^https:\/\//.test(m.source))) p.push("source must be an https:// URL");
  if (!opts.local && !m.source) p.push("source is missing");
  if (typeof m.sf_api !== "number" || !Number.isInteger(m.sf_api) || m.sf_api < 1) p.push("sf_api must be a whole number");
  for (const k of ["game_builds", "conflicts", "load_after", "load_before", "hooks", "claims", "reserved_actions", "protected"]) {
    if (!isList(k)) p.push(`${k} must be a list of text`);
  }
  if (m.requires !== undefined) {
    if (!m.requires || typeof m.requires !== "object" || Array.isArray(m.requires)) p.push("requires must be {id: range}");
    else for (const [d, r] of Object.entries(m.requires)) if (typeof r !== "string" || !validRange(r)) p.push(`requires ${d}: bad version range`);
  }
  if (Array.isArray(m.load_before) && m.load_before.includes(CORE_ID)) p.push("load_before must not contain modapi");
  if (m.order !== undefined && typeof m.order !== "number") p.push("order must be a number");
  if (!isCore) {
    for (const k of ["hidden", "required", "protected"]) if (m[k] !== undefined) p.push(`${k} is for Sir Fallen Mod API only`);
  }
  if (m.type === "pack") {
    for (const k of PACK_FORBIDDEN) if (m[k] !== undefined && !(Array.isArray(m[k]) && (m[k] as unknown[]).length === 0) && !(k === "flags" && m[k] && typeof m[k] === "object" && Object.keys(m[k] as object).length === 0)) p.push(`a resource pack can't have ${k}`);
    if (m.requires && typeof m.requires === "object" && Object.keys(m.requires).some((d) => d !== CORE_ID)) p.push("a resource pack may only require core");
  }
  if (m.autoloads !== undefined) {
    if (!Array.isArray(m.autoloads)) p.push("autoloads must be a list");
    else
      for (const a of m.autoloads as Record<string, unknown>[]) {
        if (!a || typeof a.name !== "string" || typeof a.path !== "string" || !a.path.startsWith("res://")) p.push("each autoload needs a name and a res:// path");
        else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.name)) p.push(`autoload ${JSON.stringify(a.name)}: the name must be letters, digits and _`);
        else if (a.early && !isCore) p.push(`autoload ${a.name}: early is for Sir Fallen Mod API only`);
        else if (a.stub) p.push(`autoload ${a.name}: stub is v1 only`);
      }
  }
  if (m.extensions !== undefined) {
    if (!Array.isArray(m.extensions)) p.push("extensions must be a list");
    else
      for (const e of m.extensions as Record<string, unknown>[]) {
        if (!e || typeof e.target !== "string" || !e.target.startsWith("res://") || typeof e.script !== "string" || !e.script.startsWith("res://")) {
          p.push("each extension needs a res:// target and script");
          continue;
        }
        if (!Array.isArray(e.overrides)) p.push(`extension of ${e.target}: overrides is missing (may be [])`);
        if (e.replaces !== undefined && !Array.isArray(e.replaces)) p.push(`extension of ${e.target}: replaces must be a list`);
        if (!isCore && (e.replace !== undefined || e.manual !== undefined)) p.push(`extension of ${e.target}: replace/manual are for Sir Fallen Mod API only`);
      }
  }
  if (m.flags !== undefined && (typeof m.flags !== "object" || m.flags === null || Array.isArray(m.flags))) p.push("flags must be {name: true/false}");
  if (m.pack !== undefined && m.type !== "pack") p.push("pack is for resource packs only");
  return p;
}
