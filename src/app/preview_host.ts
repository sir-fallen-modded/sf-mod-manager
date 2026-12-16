// Sample data for looking at the window in a plain browser (`npm run dev`, then
// http://localhost:1420). Everything lives in memory: no real file is read or
// written, nothing is downloaded and Launch starts nothing. main.ts only loads
// this in dev, outside Tauri; it is never part of a build.
import type { DirEntry, Host, HttpResult } from "../core/host.ts";
import type { ModIndex, ModManifest } from "../core/types.ts";
import { EDITION } from "../core/edition.ts";

const norm = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

class PreviewHost implements Host {
  private files = new Map<string, { path: string; data: Uint8Array }>();
  private dirs = new Set<string>();

  put(path: string, data: string | Uint8Array): void {
    this.files.set(norm(path), { path, data: typeof data === "string" ? new TextEncoder().encode(data) : data });
    for (let d = norm(path); d.includes("\\"); ) {
      d = d.slice(0, d.lastIndexOf("\\"));
      this.dirs.add(d);
    }
  }
  async env(name: string) {
    return ({ APPDATA: "C:\\Users\\you\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\you\\AppData\\Local" } as Record<string, string>)[name] ?? "";
  }
  async steamPathFromRegistry() {
    return "C:\\Program Files (x86)\\Steam";
  }
  async exists(path: string) {
    return this.files.has(norm(path)) || this.dirs.has(norm(path));
  }
  async listDir(path: string): Promise<DirEntry[]> {
    const p = norm(path) + "\\";
    const out = new Map<string, DirEntry>();
    for (const [k, v] of this.files) {
      if (!k.startsWith(p)) continue;
      const rest = k.slice(p.length);
      const i = rest.indexOf("\\");
      if (i < 0) out.set(rest, { name: v.path.split(/[\\/]/).pop()!, isDir: false, size: v.data.length });
      else out.set(rest.slice(0, i), { name: rest.slice(0, i), isDir: true, size: 0 });
    }
    return [...out.values()];
  }
  async readBytes(path: string) {
    const f = this.files.get(norm(path));
    if (!f) throw new Error("no file " + path);
    return f.data;
  }
  async readText(path: string) {
    return new TextDecoder().decode(await this.readBytes(path));
  }
  async writeText(path: string, text: string) {
    this.put(path, text);
  }
  async writeBytes(path: string, data: Uint8Array) {
    this.put(path, data.slice());
  }
  async copyFile(src: string, dst: string) {
    this.put(dst, (await this.readBytes(src)).slice());
  }
  async copyDir(src: string, dst: string, skipExisting: boolean) {
    const s = norm(src) + "\\";
    let n = 0;
    for (const [k, v] of [...this.files]) {
      if (!k.startsWith(s)) continue;
      const target = dst + "\\" + v.path.replace(/\//g, "\\").slice(s.length);
      if (skipExisting && (await this.exists(target))) continue;
      this.put(target, v.data.slice());
      n++;
    }
    return n;
  }
  async removeDir(path: string) {
    const p = norm(path);
    for (const k of [...this.files.keys()]) if (k === p || k.startsWith(p + "\\")) this.files.delete(k);
    for (const d of [...this.dirs]) if (d === p || d.startsWith(p + "\\")) this.dirs.delete(d);
  }
  async removeFile(path: string) {
    this.files.delete(norm(path));
  }
  async sha256File(path: string) {
    const d = await crypto.subtle.digest("SHA-256", (await this.readBytes(path)).slice().buffer);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  async httpGetText(): Promise<HttpResult> {
    return { status: 404, text: "" };
  }
  async download() {
    return { status: 404, sha256: "" };
  }
  async restoreSave() {
    return 0; // the preview never touches a real save
  }
  async moveOldFolders() {
    return [];
  }
  async isProcessRunning() {
    return false;
  }
  async spawn() {
    return 0; // the preview starts nothing
  }
  async openPath() {}
  now() {
    return new Date();
  }
}

const STEAM = "C:\\Program Files (x86)\\Steam";
const GAME = `${STEAM}\\steamapps\\common\\SirFallen`;
const ROAM = "C:\\Users\\you\\AppData\\Roaming";
const HOME = `C:\\Users\\you\\AppData\\Local\\${EDITION.homeDir}`;

const h = new PreviewHost();
h.put(`${STEAM}\\steamapps\\libraryfolders.vdf`, `"libraryfolders" { "0" { "path" "C:\\\\Program Files (x86)\\\\Steam" } }`);
h.put(`${STEAM}\\steamapps\\appmanifest_2880990.acf`, `"AppState" { "appid" "2880990" "installdir" "SirFallen" "buildid" "25522898" }`);
h.put(`${GAME}\\sir_fallen.exe`, "");
h.put(`${ROAM}\\SirFallen\\76561190000000000\\game_save_data.dat`, "");
h.put(`${ROAM}\\SirFallenLevelEditor\\settings.cfg`, "");
h.put(`${HOME}\\mods\\level-editor\\1.2.0.zip`, "");
h.put(`${HOME}\\mods\\multiplayer\\0.9.1.zip`, "");
h.put(
  `${HOME}\\profiles.json`,
  JSON.stringify({
    active: "Default",
    profiles: [
      { name: "Default", mods: { "level-editor": { enabled: true }, multiplayer: { enabled: true } }, configs: {} },
      { name: "Speedrun practice", mods: { practice: { enabled: true } }, configs: {} },
    ],
  }),
);
// A last launch with two resource packs, for Settings > Last launch.
const RUNTIME = `${HOME}\\runtime\\25522898`;
h.put(`${HOME}\\last_launch.json`, JSON.stringify({ runtime: RUNTIME, game_build: "25522898", planned_autoloads: [] }));
h.put(
  `${RUNTIME}\\sf_report.json`,
  JSON.stringify({
    format: 2,
    mods: [
      { id: "modapi", version: "1.0.0" },
      { id: "red_knight", version: "1.0.0", type: "pack" },
      { id: "retro_sounds", version: "1.0.0", type: "pack" },
    ],
    packs: {
      ok: true,
      error: "",
      applied: [
        { path: "res://assets/art/player/knight.png", pack: "red_knight" },
        { path: "res://assets/fonts/Outfit-Bold.ttf", pack: "red_knight" },
        { path: "res://assets/audio/sfx/jump.ogg", pack: "retro_sounds" },
      ],
      skipped: [
        { path: "res://assets/art/player/Knight_run.png", pack: "red_knight", why: "not a game file" },
        { path: "res://assets/art/player/knight.png", pack: "retro_sounds", why: "a higher pack replaces it" },
      ],
      in_place: [{ path: "res://assets/fonts/Outfit-Bold.ttf", pack: "red_knight" }],
      warnings: ["red_knight: assets/art/player/knight.png is 32x32; the game's is 16x16."],
      node_swap: false,
    },
  }),
);

const core = { modapi: ">=1.0.0" };
const sample: [ModManifest, string][] = [
  [{ id: "level-editor", name: "Level Editor", version: "1.2.0", description: "Build your own levels, share them and play other people's.", requires: core }, "1.2.0\n- Custom art for tiles\n- Faster level browser"],
  [{ id: "level-editor", name: "Level Editor", version: "1.1.0", description: "Build your own levels, share them and play other people's.", requires: core }, ""],
  [{ id: "multiplayer", name: "Multiplayer", version: "0.9.1", description: "See your friends fall next to you. Up to 8 players in a lobby.", requires: core }, "0.9.1\n- Fixed names overlapping in crowded rooms"],
  [{ id: "practice", name: "Practice Tools", version: "0.4.0", description: "Save states, slow motion and input display for learning hard jumps.", requires: { ...core, "level-editor": ">=1.1.0" }, flags: { assisted: true } }, ""],
  [{ id: "hats-plus", name: "Hats Plus", version: "2.0.0", description: "Forty more hats for the knight.", requires: core }, ""],
];

export const host: Host = h;
export const index: ModIndex = {
  format: 1,
  generated: Math.floor(Date.now() / 1000) - 3600,
  mods: sample.map(([manifest, changelog]) => ({ id: manifest.id, version: manifest.version, sha256: "", size: 0, manifest, changelog })),
};
