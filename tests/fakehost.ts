// In-memory Host for tests. Paths are case-insensitive like Windows.
import { createHash } from "node:crypto";
import type { DirEntry, Host, HttpResult } from "../src/core/host.ts";
import { EDITION } from "../src/core/edition.ts";

const norm = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

export class FakeHost implements Host {
  files = new Map<string, { path: string; data: Uint8Array; modified: number }>();
  private writeCount = 1; // each write gets a later "modified" time
  dirs = new Set<string>();
  /** paths that list as links/junctions */
  links = new Set<string>();
  envs: Record<string, string> = { APPDATA: "C:\\Users\\t\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\t\\AppData\\Local" };
  registry: string | null = "C:\\Steam";
  writes: string[] = [];
  spawned: { exe: string; args: string[]; cwd: string }[] = [];
  opened: string[] = [];
  running = false;
  http = new Map<string, HttpResult>();
  blobs = new Map<string, Uint8Array>();
  clock = new Date(2026, 11, 5, 12, 0, 0);

  put(path: string, data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.files.set(norm(path), { path, data: bytes, modified: this.writeCount++ });
    let d = norm(path);
    while (d.includes("\\")) {
      d = d.slice(0, d.lastIndexOf("\\"));
      this.dirs.add(d);
    }
  }
  text(path: string): string {
    return new TextDecoder().decode(this.files.get(norm(path))!.data);
  }

  async env(name: string) {
    return this.envs[name] ?? "";
  }
  async steamPathFromRegistry() {
    return this.registry;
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
      if (i < 0) out.set(rest, { name: v.path.split(/[\\/]/).pop()!, isDir: false, size: v.data.length, modified: v.modified, isLink: this.links.has(p + rest) });
      else out.set(rest.slice(0, i), { name: rest.slice(0, i), isDir: true, size: 0, isLink: this.links.has(p + rest.slice(0, i)) });
    }
    for (const d of this.dirs) {
      if (d.startsWith(p) && !d.slice(p.length).includes("\\") && d.length > p.length) {
        const n = d.slice(p.length);
        if (!out.has(n)) out.set(n, { name: n, isDir: true, size: 0 });
      }
    }
    return [...out.values()];
  }
  async readText(path: string) {
    const f = this.files.get(norm(path));
    if (!f) throw new Error("no file " + path);
    return new TextDecoder().decode(f.data);
  }
  async writeText(path: string, text: string) {
    this.writes.push(path);
    this.put(path, text);
  }
  async writeBytes(path: string, data: Uint8Array) {
    this.writes.push(path);
    this.put(path, data.slice());
  }
  async readBytes(path: string) {
    const f = this.files.get(norm(path));
    if (!f) throw new Error("no file " + path);
    return f.data;
  }
  async copyFile(src: string, dst: string) {
    this.writes.push(dst);
    this.put(dst, (await this.readBytes(src)).slice());
  }
  async copyDir(src: string, dst: string, skipExisting: boolean) {
    const s = norm(src) + "\\";
    let n = 0;
    for (const [k, v] of [...this.files]) {
      if (!k.startsWith(s)) continue;
      const target = dst + "\\" + v.path.replace(/\//g, "\\").slice(s.length);
      if (skipExisting && (await this.exists(target))) continue;
      this.writes.push(target);
      this.put(target, v.data.slice());
      n++;
    }
    return n;
  }
  async removeDir(path: string) {
    this.writes.push(path);
    const p = norm(path);
    for (const k of [...this.files.keys()]) if (k === p || k.startsWith(p + "\\")) this.files.delete(k);
    for (const d of [...this.dirs]) if (d === p || d.startsWith(p + "\\")) this.dirs.delete(d);
  }
  async removeFile(path: string) {
    this.writes.push(path);
    this.files.delete(norm(path));
  }
  async sha256File(path: string) {
    return createHash("sha256").update(await this.readBytes(path)).digest("hex");
  }
  httpCalls: { url: string; headers: Record<string, string> }[] = [];
  async httpGetText(url: string, headers: Record<string, string> = {}): Promise<HttpResult> {
    this.httpCalls.push({ url, headers });
    const r = this.http.get(url);
    if (r && r.status === -1) throw new Error("connection refused");
    return r ?? { status: 404, text: "" };
  }
  /** url -> bytes, or an HTTP status (checked before blobs) */
  urls = new Map<string, Uint8Array | number>();
  downloads: { url: string; headers: Record<string, string> }[] = [];
  async download(url: string, dest: string, headers: Record<string, string> = {}, maxBytes?: number) {
    this.downloads.push({ url, headers });
    const u = this.urls.get(url);
    if (typeof u === "number") return { status: u, sha256: "" };
    const b = u ?? this.blobs.get(url.split("/").pop()!);
    if (!b) return { status: 404, sha256: "" };
    if (maxBytes !== undefined && b.length > maxBytes) throw new Error("download is bigger than expected");
    this.writes.push(dest);
    this.put(dest, b);
    return { status: 200, sha256: createHash("sha256").update(b).digest("hex"), size: b.length };
  }
  /** The Rust rules (move_old_folders): only the edition's two old names, never over a new folder. */
  async moveOldFolders() {
    if (this.running) throw new Error("Close Sir Fallen first.");
    const out: string[] = [];
    for (const [root, oldName, newName] of [
      [this.envs.LOCALAPPDATA, EDITION.oldHomeDir, EDITION.homeDir],
      [this.envs.APPDATA, EDITION.oldModdedDir, EDITION.moddedDir],
    ]) {
      const from = `${root}\\${oldName}`;
      const to = `${root}\\${newName}`;
      if (!this.dirs.has(norm(from))) continue;
      if (await this.exists(to)) {
        out.push(`both\t${from}\t${to}`);
        continue;
      }
      const f = norm(from);
      const t = norm(to);
      const move = (k: string) => (k === f ? t : k.startsWith(f + "\\") ? t + k.slice(f.length) : k);
      this.files = new Map([...this.files].map(([k, v]) => [move(k), move(k) === k ? v : { ...v, path: to + v.path.slice(from.length) }]));
      this.dirs = new Set([...this.dirs].map(move));
      out.push(`moved\t${from}\t${to}`);
    }
    return out;
  }
  /** The Rust rules: only <home>\save_backups\<name>, only the save's own parts. */
  async restoreSave(backupDir: string) {
    const b = norm(backupDir);
    const m = /^(.*)\\save_backups\\[^\\]+$/.exec(b);
    if (!m || b.includes("..") || !m[1].endsWith("\\" + EDITION.homeDir.toLowerCase())) throw new Error("not one of the manager's save backups: " + backupDir);
    const save = (this.envs.APPDATA ?? "") + "\\SirFallen";
    let n = 0;
    for (const e of await this.listDir(backupDir)) {
      const dst = save + "\\" + e.name;
      if (e.isDir && (/^\d+$/.test(e.name) || e.name === "custom_player_texture")) {
        for (const k of [...this.files.keys()]) if (k.startsWith(norm(dst) + "\\")) this.files.delete(k);
        n += await this.copyDir(backupDir + "\\" + e.name, dst, false);
      } else if (!e.isDir && e.name === "settings.cfg") {
        await this.copyFile(backupDir + "\\" + e.name, dst);
        n++;
      }
    }
    return n;
  }
  async isProcessRunning() {
    return this.running;
  }
  async spawn(exe: string, args: string[], cwd: string) {
    this.spawned.push({ exe, args, cwd });
    return 4242;
  }
  async openPath(path: string) {
    this.opened.push(path);
  }
  now() {
    return this.clock;
  }
}
