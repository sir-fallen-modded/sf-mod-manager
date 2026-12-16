// Everything the manager does to the outside world goes through Host: the Tauri
// app implements it with Rust commands (src/app/tauri_host.ts), the tests with
// an in-memory fake. Paths are Windows paths.

export interface DirEntry {
  name: string;
  isDir: boolean;
  size: number;
  /** Last write time, ms since 1970 (0 if unknown). */
  modified?: number;
  /** A symbolic link or junction (not followed). Dev folders refuse them. */
  isLink?: boolean;
}

export interface HttpResult {
  status: number;
  text: string;
}

export interface Host {
  env(name: string): Promise<string>;
  steamPathFromRegistry(): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  listDir(path: string): Promise<DirEntry[]>; // [] if missing
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>; // makes parent folders; atomic
  readBytes(path: string): Promise<Uint8Array>;
  writeBytes(path: string, data: Uint8Array): Promise<void>; // makes parent folders; atomic
  copyFile(src: string, dst: string): Promise<void>; // makes parent folders; overwrites
  /** Copies a folder; with skipExisting, files already at the destination are kept. Returns files copied. */
  copyDir(src: string, dst: string, skipExisting: boolean): Promise<number>;
  removeDir(path: string): Promise<void>;
  /**
   * Puts one of the manager's save backups (<home>\save_backups\<name>) back
   * into the real save (%APPDATA%\SirFallen): its account folders (each
   * replaces the save's), custom_player_texture\ and settings.cfg. The only
   * write the manager may make in the real save. Returns files copied.
   */
  restoreSave(backupDir: string): Promise<number>;
  /**
   * Renames the edition's two folders from their old names (oldHomeDir in
   * %LOCALAPPDATA%, oldModdedDir in %APPDATA%) when the new one isn't there.
   * Lines: "moved\t<from>\t<to>", "both\t<old>\t<new>", "failed\t<from>\t<to>\t<error>".
   */
  moveOldFolders(): Promise<string[]>;
  removeFile(path: string): Promise<void>;
  sha256File(path: string): Promise<string>;
  httpGetText(url: string, headers: Record<string, string>): Promise<HttpResult>;
  /**
   * Downloads to dest (streamed through a temp file, never all in memory);
   * returns the HTTP status, the file's SHA-256 and size. With maxBytes, a
   * longer download is stopped and fails.
   */
  download(url: string, dest: string, headers: Record<string, string>, maxBytes?: number): Promise<{ status: number; sha256: string; size?: number }>;
  isProcessRunning(exeName: string): Promise<boolean>;
  spawn(exe: string, args: string[], cwd: string): Promise<number>;
  openPath(path: string): Promise<void>;
  now(): Date;
}

export function join(...parts: string[]): string {
  return parts
    .filter((p) => p !== "")
    .map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, "") : p.replace(/^[\\/]+|[\\/]+$/g, "")))
    .join("\\")
    .replace(/\//g, "\\");
}

export function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
