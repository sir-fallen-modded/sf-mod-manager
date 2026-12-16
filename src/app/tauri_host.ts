// Host backed by the Rust commands in src-tauri/src/lib.rs.
import { invoke } from "@tauri-apps/api/core";
import type { DirEntry, Host, HttpResult } from "../core/host.ts";

export class TauriHost implements Host {
  env(name: string) {
    return invoke<string>("env_var", { name });
  }
  steamPathFromRegistry() {
    return invoke<string | null>("steam_path_registry");
  }
  exists(path: string) {
    return invoke<boolean>("path_exists", { path });
  }
  listDir(path: string) {
    return invoke<DirEntry[]>("list_dir", { path });
  }
  readText(path: string) {
    return invoke<string>("read_text", { path });
  }
  writeText(path: string, text: string) {
    return invoke<void>("write_text", { path, text });
  }
  async writeBytes(path: string, data: Uint8Array) {
    // The raw body, not a JSON array of numbers (dev-folder zips can be big).
    // When the page can't reach Tauri's IPC channel, Tauri falls back to
    // postMessage, which turns the body into JSON: then write_bytes_raw refuses
    // it, and the plain JSON command does the write instead.
    try {
      await invoke<void>("write_bytes_raw", data, { headers: { "sf-path": encodeURIComponent(path) } });
    } catch (e) {
      if (!String(e).includes("needs a raw body")) throw e;
      await invoke<void>("write_bytes", { path, data: Array.from(data) });
    }
  }
  async readBytes(path: string) {
    return new Uint8Array(await invoke<ArrayBuffer>("read_bytes", { path }));
  }
  copyFile(src: string, dst: string) {
    return invoke<void>("copy_file", { src, dst });
  }
  copyDir(src: string, dst: string, skipExisting: boolean) {
    return invoke<number>("copy_dir", { src, dst, skipExisting });
  }
  removeDir(path: string) {
    return invoke<void>("remove_dir", { path });
  }
  restoreSave(backupDir: string) {
    return invoke<number>("restore_save", { backup: backupDir });
  }
  moveOldFolders() {
    return invoke<string[]>("move_old_folders");
  }
  removeFile(path: string) {
    return invoke<void>("remove_file", { path });
  }
  sha256File(path: string) {
    return invoke<string>("sha256_file", { path });
  }
  httpGetText(url: string, headers: Record<string, string>) {
    return invoke<HttpResult>("http_get_text", { url, headers });
  }
  download(url: string, dest: string, headers: Record<string, string>, maxBytes?: number) {
    return invoke<{ status: number; sha256: string; size: number }>("download", { url, dest, headers, maxBytes: maxBytes ?? null });
  }
  isProcessRunning(exeName: string) {
    return invoke<boolean>("is_process_running", { exeName });
  }
  spawn(exe: string, args: string[], cwd: string) {
    return invoke<number>("spawn_game", { exe, args, cwd });
  }
  openPath(path: string) {
    return invoke<void>("open_path", { path });
  }
  now() {
    return new Date();
  }
}
