// Valve KeyValues (VDF / ACF) parsing: libraryfolders.vdf, appmanifest_*.acf,
// loginusers.vdf. Keys are case-insensitive in Valve's files; we lower-case them.

export type VdfValue = string | VdfObject;
export interface VdfObject {
  [key: string]: VdfValue;
}

export function parseVdf(text: string): VdfObject {
  let i = 0;
  const n = text.length;

  function skip(): void {
    while (i < n) {
      const c = text[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        i++;
      } else if (c === "/" && text[i + 1] === "/") {
        while (i < n && text[i] !== "\n") i++;
      } else {
        break;
      }
    }
  }

  function token(): string | null {
    skip();
    if (i >= n) return null;
    const c = text[i];
    if (c === "{" || c === "}") {
      i++;
      return c;
    }
    if (c === '"') {
      i++;
      let out = "";
      while (i < n && text[i] !== '"') {
        if (text[i] === "\\" && i + 1 < n) {
          const e = text[i + 1];
          out += e === "n" ? "\n" : e === "t" ? "\t" : e;
          i += 2;
        } else {
          out += text[i++];
        }
      }
      i++; // closing quote
      return '"' + out;
    }
    let out = "";
    while (i < n && !/\s/.test(text[i]) && text[i] !== "{" && text[i] !== "}") out += text[i++];
    return '"' + out;
  }

  function obj(): VdfObject {
    const o: VdfObject = {};
    for (;;) {
      const k = token();
      if (k === null || k === "}") return o;
      if (k === "{") continue; // malformed; tolerate
      const key = k.slice(1).toLowerCase();
      const v = token();
      if (v === null) return o;
      if (v === "{") {
        o[key] = obj();
      } else if (v === "}") {
        return o;
      } else {
        o[key] = v.slice(1);
      }
    }
  }

  return obj();
}

function child(o: VdfValue | undefined, key: string): VdfObject | undefined {
  if (o && typeof o === "object") {
    const v = o[key.toLowerCase()];
    if (v && typeof v === "object") return v;
  }
  return undefined;
}

/** Library folder paths from steamapps/libraryfolders.vdf (both old and new formats). */
export function steamLibraries(libraryFoldersVdf: string): string[] {
  const root = child(parseVdf(libraryFoldersVdf), "libraryfolders");
  if (!root) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(root)) {
    if (!/^\d+$/.test(k)) continue;
    if (typeof v === "string") out.push(v);
    else if (typeof v.path === "string") out.push(v.path);
  }
  return out.map((p) => p.replace(/\\\\/g, "\\"));
}

export interface AppManifest {
  appid: string;
  name: string;
  installdir: string;
  buildid: string;
  stateFlags: string;
}

export function parseAppManifest(acf: string): AppManifest | null {
  const st = child(parseVdf(acf), "appstate");
  if (!st) return null;
  const s = (k: string) => (typeof st[k] === "string" ? (st[k] as string) : "");
  return { appid: s("appid"), name: s("name"), installdir: s("installdir"), buildid: s("buildid"), stateFlags: s("stateflags") };
}

export interface LoginUser {
  steamId64: string;
  accountName: string;
  personaName: string;
  mostRecent: boolean;
}

export function loginUsers(vdf: string): LoginUser[] {
  const users = child(parseVdf(vdf), "users");
  if (!users) return [];
  return Object.entries(users)
    .filter(([, v]) => typeof v === "object")
    .map(([id, v]) => {
      const o = v as VdfObject;
      return {
        steamId64: id,
        accountName: String(o.accountname ?? ""),
        personaName: String(o.personaname ?? ""),
        mostRecent: String(o.mostrecent ?? "0") === "1",
      };
    });
}
