// The level server the manager talks to: the edition's (edition.ts), built in,
// so nobody types an address. settings.json may name another one for testing.
//
// The game key only keeps strangers who find the address out. What makes mods
// and manager updates safe is the signatures (trust.ts, and the updater's
// pubkey in src-tauri/tauri.live.conf.json), not this key.

import { EDITION, editionFor, type Edition } from "./edition.ts";

/** settings.json may name another server (for testing), with its own key. Empty means the edition's. */
export interface ServerSettings {
  serverUrl: string;
  gameKey: string;
}

export function serverBase(s: ServerSettings, ed: Edition = EDITION): string {
  return (s.serverUrl.trim() || ed.server).replace(/\/+$/, "");
}

export function serverHeaders(s: ServerSettings, ed: Edition = EDITION): Record<string, string> {
  const key = s.serverUrl.trim() ? s.gameKey : ed.gameKey;
  return key ? { "X-Game-Key": key } : {};
}

function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return "";
  }
}

/** The game key goes only to the server's own host (SPEC 9.2), never to a mirror. */
export function headersFor(url: string, s: ServerSettings, ed: Edition = EDITION): Record<string, string> {
  const h = hostOf(url);
  return h && h === hostOf(serverBase(s, ed)) ? serverHeaders(s, ed) : {};
}

/** Download URLs the index may name: https only; in the next edition also local http. */
export function allowedUrl(url: string, ed: Edition = EDITION): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  // The next edition never contacts the friends' server (SPEC 12); Rust refuses it too.
  if (ed.name === "next" && u.host.toLowerCase() === new URL(editionFor("live").server).host.toLowerCase()) return false;
  if (u.protocol === "https:") return true;
  return ed.name === "next" && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
}

/** Plain words for an HTTP status that isn't 200. */
export function httpProblem(status: number): string {
  if (status === 429 || status === 503) return "The server is busy. Try again later.";
  return `The server answered ${status}.`;
}
