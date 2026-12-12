// Shapes shared by the manager: mod manifests (as sf-sdk's sfmod builds
// them), the signed index, profiles, and the loader's report.

import type { OverlapReport } from "./overlap.ts";
import type { Revocation, Retired } from "./revoke.ts";

export interface AutoloadDecl {
  name: string;
  path: string;
  early?: boolean; // right after SFBoot, before the game's own autoloads
  stub?: boolean; // a stand-in another mod may replace (same name)
}

export interface ExtensionDecl {
  target: string;
  script: string;
  autoload?: string; // the game autoload this extends: override.cfg points it at the chain's top `script`
  overrides?: string[]; // functions that exist further down the chain and call super()
  replaces?: string[]; // functions that exist further down and deliberately don't call super()
  vanilla_methods?: string[];
  replace?: string; // Core only: full replacement of a class_name script
  manual?: boolean; // Core only
}

/** manifest.json, v2 (SPEC 1.1). v1 manifests are read through manifest.ts readManifest. */
export interface ModManifest {
  /** 2 for v2; absent (or anything else) = v1. */
  manifest?: number;
  id: string;
  name: string;
  version: string;
  type?: "code" | "pack";
  description: string;
  authors?: string[];
  licence?: string;
  license?: string;
  source?: string;
  /** The SF API level the mod is written for (Core: the level it provides). v1 reads as 1. */
  sf_api?: number;
  /** Legacy (v1): only a tiebreak in the load order; also where the manager lists it. */
  order?: number;
  hidden?: boolean;
  required?: boolean;
  requires?: Record<string, string>;
  conflicts?: string[];
  load_after?: string[];
  load_before?: string[];
  game_builds?: string[];
  autoloads?: AutoloadDecl[];
  extensions?: ExtensionDecl[];
  hooks?: string[];
  claims?: string[];
  reserved_actions?: string[];
  flags?: Record<string, boolean>;
  marks_runs_assisted?: boolean;
  help?: unknown;
  config?: Record<string, unknown>;
  /** Core only: "<target>:<method>" no mod may replace. */
  protected?: string[];
  pack?: { preview?: string };
  built?: string;
}

/** One mod version in the signed index (SPEC 9.2; v1 entries have no type/urls). */
export interface IndexEntry {
  id: string;
  version: string;
  type?: "code" | "pack";
  sha256: string;
  size: number;
  /** Download URLs, tried in order (then the server's blob URL). Only allowed ones are kept (server.ts allowedUrl). */
  urls?: string[];
  source?: { repo?: string; commit?: string; tag?: string };
  manifest: ModManifest;
  changelog: string;
  reviewed_by?: string[];
  reviewed_at?: string;
}

/** The signed mod list: format 2 (SPEC 9.2), or the friends-test format 1. */
export interface ModIndex {
  format: number;
  /** v2: +1 on every signed build; the manager refuses a lower one than it accepted. */
  seq?: number;
  /** v2: ISO time; v1: unix seconds. */
  generated: number | string;
  mods: IndexEntry[];
  revoked?: Revocation[];
  retired?: Retired[];
}

/** A mod version the manager can use: from the index, or a zip on disk. */
export interface Available {
  id: string;
  version: string;
  sha256: string;
  manifest: ModManifest;
  zipPath?: string; // present once downloaded / imported
  /** index: where to download it (SPEC 9.2) and its size. */
  urls?: string[];
  size?: number;
  /**
   * builtin: Sir Fallen Core, shipped inside the manager (src/assets/core_zip.ts).
   * local: a zip added from a file. dev: a mod folder, zipped again on Play (SPEC 8).
   */
  source: "index" | "local" | "dev" | "builtin";
}

export interface ProfileMod {
  enabled: boolean;
  pin?: string; // exact version, or undefined for "newest that fits"
  /** When the index and a local copy both have this mod: which one (SPEC 8.2). Default index. */
  source?: "index" | "local";
}

export interface Profile {
  name: string;
  mods: Record<string, ProfileMod>;
  configs: Record<string, Record<string, unknown>>;
  /** Resource packs that are on, highest priority first (SPEC 7.5). */
  packs?: string[];
}

/** sf_report.json, written by the loader (SPEC 9.6). Every key may be missing (old loaders, a failed boot). */
export interface BootReport {
  format?: number;
  edition?: string;
  /** Core's SF API level. */
  api?: number;
  loader?: string;
  boot?: string;
  fail?: string;
  engine?: string;
  user_dir?: string;
  boot_first?: boolean;
  mods?: { id: string; version: string; type?: string; manifest?: number }[];
  gated?: string[];
  extensions?: string[];
  extension_failures?: { mod: string; script: string; why: string }[];
  drift?: Record<string, { new_in_game: string[]; gone_from_game: string[]; overrides_of_gone: string[] }>;
  autoloads?: { name: string; path: string }[];
  blocked_total?: number;
  blocked_calls?: string[];
  after_startup?: Record<string, unknown>;
  chains?: Record<string, { mod: string; script: string; overrides?: string[]; replaces?: string[]; added?: string[] }[]>;
  overlaps?: OverlapReport;
  claims?: Record<string, string[]>;
  reserved_actions?: Record<string, string[]>;
  ignored_flags?: Record<string, string[]>;
  packs?: {
    ok?: boolean;
    error?: string;
    applied?: { path: string; pack: string }[];
    skipped?: { path: string; pack: string; why: string }[];
    warnings?: string[];
    /** Applied files the game had loaded before packs ran; changed in place (SPEC_NOTES [E] 7.3). */
    in_place?: { path: string; pack: string }[];
    /** The node-swap fallback was on (SF_PACK_NODE_SWAP=1). */
    node_swap?: boolean;
  };
  registrations?: Record<string, string[]>;
  warnings?: string[];
}
