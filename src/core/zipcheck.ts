// What the manager refuses in a mod zip before it takes it (SPEC 1.6, 7.2, 8.3).
// The manager never unpacks mod zips (the loader mounts them), but it checks
// every zip it takes from a file, makes from a folder, or downloads, so a
// zip-slip name, a native library or a code file in a pack never gets as far
// as the game. The loader checks again at boot.

import { listZip, isZip64, readZipEntry, type ZipEntry } from "./zipread.ts";
import { checkManifest, CORE_ID } from "./manifest.ts";

export const MAX_ENTRIES = 20_000;
export const MAX_TOTAL = 500 * 1024 * 1024; // uncompressed
export const MAX_FILE = 100 * 1024 * 1024; // one file (dev folders)

/** Native libraries and other code no mod may ship (SPEC 7.4). */
export const NATIVE_EXT = [".dll", ".so", ".dylib", ".gdextension", ".gdnlib", ".pck", ".exe", ".bat", ".cmd", ".ps1", ".sh"];

/** What a pack may hold (SPEC 7.2). */
export const PACK_META_FILES = ["manifest.json", "preview.png", "LICENSE", "LICENSE.txt", "README.md", "CREDITS.txt"];
export const PACK_EXT = [".png", ".jpg", ".jpeg", ".webp", ".ogg", ".wav", ".mp3", ".ttf", ".otf", ".woff", ".woff2"];

function ext(name: string): string {
  const base = name.split("/").pop()!.toLowerCase();
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i) : "";
}

/** Why an entry name is unsafe, or "" (zip-slip and friends, SPEC 1.6). */
export function badEntryName(name: string): string {
  if (!name) return "an empty name";
  if (name.includes("\\")) return "a backslash";
  if (name.startsWith("/")) return "a leading /";
  if (/^[A-Za-z]:/.test(name)) return "a drive letter";
  if (name.includes("\0")) return "a NUL character";
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.some((p) => p === ".." || p === ".")) return "a .. or . part";
  if (parts.some((p) => p === "")) return "an empty folder name";
  return "";
}

function isSymlink(e: ZipEntry): boolean {
  return e.madeBy === 3 && ((e.externalAttr >>> 16) & 0o170000) === 0o120000;
}

export interface ZipCheck {
  /** The manifest as written in the zip (raw JSON), when there is exactly one. */
  manifest: Record<string, unknown> | null;
  problems: string[];
}

/**
 * Checks a mod zip. `local`: added by the user (licence/source may be missing).
 * Returns the problems; [] = fine to take.
 */
export async function checkModZip(buf: Uint8Array, opts: { local?: boolean } = {}): Promise<ZipCheck> {
  const problems: string[] = [];
  let entries: ZipEntry[];
  try {
    if (isZip64(buf)) return { manifest: null, problems: ["it's a zip64 file (mod zips must be plain zips)"] };
    entries = listZip(buf);
  } catch (e) {
    return { manifest: null, problems: [`it isn't a readable zip (${e instanceof Error ? e.message : e})`] };
  }
  if (entries.length > MAX_ENTRIES) return { manifest: null, problems: [`it has ${entries.length} files (at most ${MAX_ENTRIES})`] };
  let total = 0;
  for (const e of entries) total += e.size;
  if (total > MAX_TOTAL) problems.push(`it unpacks to ${Math.round(total / 1048576)} MB (at most ${MAX_TOTAL / 1048576} MB)`);

  const seen = new Set<string>();
  for (const e of entries) {
    const why = badEntryName(e.name);
    if (why) {
      problems.push(`${JSON.stringify(e.name)} has ${why}`);
      continue;
    }
    if (seen.has(e.name)) problems.push(`${e.name} is in it twice`);
    seen.add(e.name);
    if (isSymlink(e)) problems.push(`${e.name} is a symbolic link`);
    if (e.name.endsWith("/")) continue;
    if (NATIVE_EXT.includes(ext(e.name)) || e.name.split("/").some((p) => p.toLowerCase().endsWith(".framework"))) {
      problems.push(`${e.name} is a native library or program; mods can't ship those`);
    }
    if (e.name.startsWith(".godot/") && !e.name.startsWith(".godot/imported/")) problems.push(`${e.name}: only .godot/imported/ may ship`);
    if (e.name.startsWith(`sfmods/${CORE_ID}/`)) problems.push("it contains Sir Fallen Mod API's files (Mod API is built into the manager)");
  }

  const manifests = entries.filter((e) => /^sfmods\/[^/]+\/manifest\.json$/.test(e.name));
  if (manifests.length !== 1) {
    problems.push(manifests.length ? "it has more than one sfmods/<id>/manifest.json" : "it has no sfmods/<id>/manifest.json");
    return { manifest: null, problems: dedupe(problems) };
  }
  let manifest: Record<string, unknown> | null = null;
  try {
    const bytes = await readZipEntry(buf, manifests[0].name);
    const parsed = JSON.parse(new TextDecoder().decode(bytes!));
    manifest = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    manifest = null;
  }
  if (!manifest) return { manifest: null, problems: dedupe([...problems, "its manifest.json isn't valid JSON"]) };
  const id = manifests[0].name.split("/")[1];
  if (manifest.id !== id) problems.push(`its manifest's id (${String(manifest.id)}) isn't its folder name (${id})`);
  if (manifest.id === CORE_ID) problems.push("it is Sir Fallen Mod API, which is built into the manager");
  for (const p of checkManifest(manifest, { local: opts.local })) problems.push(`manifest: ${p}`);

  if (manifest.manifest === 2 && manifest.type === "pack") {
    for (const e of entries) {
      if (e.name.endsWith("/")) continue;
      if (e.name.startsWith(`sfmods/${id}/`)) {
        const rest = e.name.slice(`sfmods/${id}/`.length);
        if (!PACK_META_FILES.includes(rest)) problems.push(`${e.name} isn't allowed in a resource pack`);
      } else if (e.name.startsWith(`sfpacks/${id}/`)) {
        const rest = e.name.slice(`sfpacks/${id}/`.length);
        if (/^(sfmods|sfpacks|sfboot)\//.test(rest)) problems.push(`${e.name}: a pack can't replace loader or mod files`);
        else if (rest.startsWith(".godot/") || !PACK_EXT.includes(ext(rest))) problems.push(`${e.name} isn't a picture, sound or font; packs may only hold those`);
      } else {
        problems.push(`${e.name} is outside sfmods/${id}/ and sfpacks/${id}/`);
      }
    }
  }
  return { manifest, problems: dedupe(problems) };
}

function dedupe(a: string[]): string[] {
  return [...new Set(a)];
}
