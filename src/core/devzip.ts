// Dev folder mode (SPEC 8.1): a mod repo folder (manifest.json + res/ or
// pack/) is zipped again on every Play, in the layout `sfmod build` uses
// (SPEC 1.6), so the loader always gets a zip.
//
// OS junk files (Thumbs.db, desktop.ini, .DS_Store) are left out.
// Read through Host; symlinks/junctions, files over 100 MB, more than 20,000
// files and totals over 500 MB are refused.

import { join, type Host } from "./host.ts";
import { writeZip } from "./zipwrite.ts";
import { MAX_ENTRIES, MAX_FILE, MAX_TOTAL } from "./zipcheck.ts";

/** Files Windows and macOS drop into folders by themselves. `sfmod pack` leaves them out
 *  too (sf-sdk/tools/sfpack.py JUNK); the loader would refuse a pack that has one. */
export const OS_JUNK = ["thumbs.db", "desktop.ini", ".ds_store"];

/** True for an OS junk file name (any capitals), e.g. "Thumbs.db". */
export function isOsJunk(name: string): boolean {
  return OS_JUNK.includes(name.toLowerCase());
}

/** Skipped like `sfmod build` / `sfmod pack` do: names starting with "." (except .godot/imported/),
 *  *.uid, and OS junk files (Thumbs.db, desktop.ini, .DS_Store) in any folder. */
export function skipDevFile(rel: string): boolean {
  const parts = rel.split("/");
  if (isOsJunk(parts[parts.length - 1])) return true;
  if (rel.startsWith(".godot/imported/")) return rel.slice(".godot/imported/".length).split("/").some((p) => p.startsWith("."));
  return parts.some((p) => p.startsWith(".")) || rel.toLowerCase().endsWith(".uid");
}

interface Found {
  rel: string; // inside res/ or pack/, with /
  path: string;
  size: number;
}

/** The files under dir (relative paths with /), or why not. */
async function walk(host: Host, dir: string, out: Found[], rel = "", budget = { n: 0, total: 0 }): Promise<string> {
  for (const e of await host.listDir(join(dir, rel))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isLink) return `${r} is a link or junction; dev folders can't have those.`;
    if (e.isDir) {
      if (skipDevFile(r) && !".godot/imported".startsWith(r)) continue;
      const why = await walk(host, dir, out, r, budget);
      if (why) return why;
      continue;
    }
    if (skipDevFile(r)) continue;
    if (e.size > MAX_FILE) return `${r} is over ${MAX_FILE / 1048576} MB.`;
    budget.n++;
    budget.total += e.size;
    if (budget.n > MAX_ENTRIES) return `the folder has more than ${MAX_ENTRIES} files.`;
    if (budget.total > MAX_TOTAL) return `the folder holds more than ${MAX_TOTAL / 1048576} MB.`;
    out.push({ rel: r, path: join(dir, ...r.split("/")), size: e.size });
  }
  return "";
}

/**
 * Zips a mod folder. type: the manifest's (code: res/<path> -> <path>;
 * pack: pack/<path> -> sfpacks/<id>/<path>, preview.png -> sfmods/<id>/preview.png).
 * The manifest goes in as written. Returns the zip bytes, or why not.
 */
export async function zipDevFolder(host: Host, folder: string, id: string, type: "code" | "pack"): Promise<Uint8Array | string> {
  const manifestPath = join(folder, "manifest.json");
  if (!(await host.exists(manifestPath))) return "the folder has no manifest.json.";
  const files: { name: string; data: Uint8Array }[] = [{ name: `sfmods/${id}/manifest.json`, data: await host.readBytes(manifestPath) }];
  const sub = type === "pack" ? "pack" : "res";
  const src = join(folder, sub);
  if (!(await host.exists(src))) return `the folder has no ${sub}\\ folder.`;
  const found: Found[] = [];
  const why = await walk(host, src, found);
  if (why) return why;
  for (const f of found) {
    files.push({ name: type === "pack" ? `sfpacks/${id}/${f.rel}` : f.rel, data: await host.readBytes(f.path) });
  }
  if (type === "pack" && (await host.exists(join(folder, "preview.png")))) {
    files.push({ name: `sfmods/${id}/preview.png`, data: await host.readBytes(join(folder, "preview.png")) });
  }
  return writeZip(files);
}
