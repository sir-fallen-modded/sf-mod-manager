// Withdrawn mods (SPEC 9.4). The signed index lists them; the manager turns
// them off everywhere, deletes their zips and won't take them again, whether
// they came from the index, a zip or a folder.

import { satisfies } from "./semver.ts";

export interface Revocation {
  sha256?: string;
  id?: string;
  /** exact version (with id and no `versions`: that version only) */
  version?: string;
  /** a version range (semver.ts), e.g. "*" */
  versions?: string;
  reason: string;
  at?: string;
}

export interface Retired {
  id: string;
  note: string;
}

/** Retired ids the manager knows by itself (SPEC 4): dropped from profiles with a note once. */
export const BUILT_IN_RETIRED: Retired[] = [{ id: "bhop_fix", note: "Bhop Fix is now part of Sir Fallen Core." }];

/** Does this revocation cover the mod? sha256 equal, or id equal and the version in range. */
export function revokes(r: Revocation, mod: { id: string; version: string; sha256?: string }): boolean {
  if (r.sha256 && mod.sha256 && r.sha256.toLowerCase() === mod.sha256.toLowerCase()) return true;
  if (!r.id || r.id !== mod.id) return false;
  if (typeof r.versions === "string") {
    try {
      return satisfies(mod.version, r.versions);
    } catch {
      return false;
    }
  }
  // an id + exact version without a sha256 (smallest sensible reading, SPEC_NOTES)
  return !r.sha256 && typeof r.version === "string" && r.version === mod.version;
}

export function revocationFor(list: Revocation[], mod: { id: string; version: string; sha256?: string }): Revocation | undefined {
  return list.find((r) => revokes(r, mod));
}
