// Profiles and share codes.
// A share code is "SFMP1:" + base64url(JSON {n: name, m: [[id, version], ...]}).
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
  return SHARE_PREFIX + b64url(JSON.stringify({ n: p.name, m }));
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
  const d = data as { n?: unknown; m?: unknown };
  if (typeof d.n !== "string" || !Array.isArray(d.m)) return "That profile code is damaged.";
  const p = newProfile(d.n.slice(0, 60) || "Shared profile");
  for (const row of d.m) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !/^[a-z][a-z0-9_]{1,40}$/.test(row[0])) continue;
    const ver = typeof row[1] === "string" && /^\d+\.\d+\.\d+$/.test(row[1]) ? row[1] : undefined;
    p.mods[row[0]] = { enabled: true, pin: ver };
  }
  return p;
}

export function uniqueName(name: string, taken: string[]): string {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) if (!taken.includes(`${name} (${i})`)) return `${name} (${i})`;
}
