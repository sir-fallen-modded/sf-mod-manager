// Frogorian's level server on the Pi ("computa"), on its public Tailscale Funnel
// address. The same server and key the level editor uses (le_online.gd SERVER
// and GAME_KEY): change them together. Built in, so nobody types an address.
//
// The key only keeps strangers who find the address out; the Level Editor mod
// carries the same one. (The standalone editor's older key is refused by the
// Pi since 2026-12-08: everyone plays through the manager.) What makes mods and manager
// updates safe is the signatures (trust.ts, and the updater's pubkey in
// src-tauri/tauri.conf.json), not this key.

export const BUILT_IN_SERVER = "https://computa.taildbdf60.ts.net:8443";
export const BUILT_IN_GAME_KEY = "e44f8645724b614719d174fa7cbf6585";

/** settings.json may name another server (for testing), with its own key. Empty means the built-in one. */
export interface ServerSettings {
  serverUrl: string;
  gameKey: string;
}

export function serverBase(s: ServerSettings): string {
  return (s.serverUrl.trim() || BUILT_IN_SERVER).replace(/\/+$/, "");
}

export function serverHeaders(s: ServerSettings): Record<string, string> {
  const key = s.serverUrl.trim() ? s.gameKey : BUILT_IN_GAME_KEY;
  return key ? { "X-Game-Key": key } : {};
}
