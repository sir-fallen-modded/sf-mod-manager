// Profiles and share codes.
// A share code is "SFMP1:" + base64url(JSON {n: name, m: [[id, version], ...], p?: [pack ids]}).
// p (resource packs, highest priority first) is new; older managers ignore it.
// It lists mods and the versions the sharer ran; whoever imports it gets the
// same mods pinned to those versions (they can unpin them).

import type { Profile } from "./types.ts";

export const SHARE_PREFIX = "SFMP1:";

export function newProfile(name: string): Profile {
  return { name, mods: {}, configs: {} };
}

/**
 * Takes mods that no longer exist anywhere (not in the mod list, not a local
 * zip) out of every profile, with their settings, e.g. a mod that was merged
 * into another one. Call it only with a mod list fresh from the server: with an
 * old or missing list, a mod could look gone when it isn't. Changes `profiles`
 * in place; returns what it took out.
 */
export function pruneGoneMods(profiles: Profile[], existing: Set<string>): { profile: string; id: string }[] {
  const removed: { profile: string; id: string }[] = [];
  for (const p of profiles) {
    for (const id of p.packs ?? []) {
      if (existing.has(id) || id in p.mods) continue;
      p.packs = p.packs!.filter((x) => x !== id);
      removed.push({ profile: p.name, id });
    }
    for (const id of Object.keys(p.mods)) {
      if (existing.has(id)) continue;
      delete p.mods[id];
      delete p.configs[id];
      if (p.packs) p.packs = p.packs.filter((x) => x !== id);
      removed.push({ profile: p.name, id });
    }
  }
  return removed;
}

function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string): string {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "=".repeat((4 - (b.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** versions: the version each enabled mod resolved to when shared. */
export function shareCode(p: Profile, versions: Record<string, string>): string {
  const m = Object.entries(p.mods)
    .filter(([, v]) => v.enabled)
    .map(([id]) => [id, versions[id] ?? p.mods[id].pin ?? ""])
    .sort((a, b) => a[0].localeCompare(b[0]));
  const packs = p.packs ?? [];
  return SHARE_PREFIX + b64url(JSON.stringify(packs.length ? { n: p.name, m, p: packs } : { n: p.name, m }));
}

export function parseShareCode(code: string): Profile | string {
  const c = code.trim();
  if (!c.startsWith(SHARE_PREFIX)) return "That isn't a Sir Fallen mod profile code.";
  let data: unknown;
  try {
    data = JSON.parse(unb64url(c.slice(SHARE_PREFIX.length)));
  } catch {
    return "That profile code is damaged.";
  }
  const d = data as { n?: unknown; m?: unknown; p?: unknown };
  if (typeof d.n !== "string" || !Array.isArray(d.m)) return "That profile code is damaged.";
  // no line breaks or control characters: the name goes into override.cfg's header comment
  const p = newProfile(d.n.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").trim().slice(0, 60) || "Shared profile");
  for (const row of d.m) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !/^[a-z][a-z0-9_]{1,40}$/.test(row[0])) continue;
    const ver = typeof row[1] === "string" && /^\d+\.\d+\.\d+$/.test(row[1]) ? row[1] : undefined;
    p.mods[row[0]] = { enabled: true, pin: ver };
  }
  if (Array.isArray(d.p)) {
    const packs = d.p.filter((x): x is string => typeof x === "string" && /^[a-z][a-z0-9_]{1,40}$/.test(x));
    if (packs.length) p.packs = [...new Set(packs)];
  }
  return p;
}

export function uniqueName(name: string, taken: string[]): string {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) if (!taken.includes(`${name} (${i})`)) return `${name} (${i})`;
}

// --- resource packs (SPEC 7.5): Profile.packs = the packs that are on, highest priority first ---

/** Switches a pack on (it goes to the top: highest priority) or off. */
export function togglePack(p: Profile, id: string): boolean {
  const list = p.packs ?? [];
  const on = !list.includes(id);
  p.packs = on ? [id, ...list] : list.filter((x) => x !== id);
  return on;
}

/** Moves a pack up (-1, higher priority) or down (+1) in the profile's list. */
export function movePack(p: Profile, id: string, by: -1 | 1): void {
  const list = [...(p.packs ?? [])];
  const i = list.indexOf(id);
  const j = i + by;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  p.packs = list;
}
