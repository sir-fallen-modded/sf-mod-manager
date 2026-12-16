// The manager's window. Plain TypeScript: state in `S`, render() redraws the
// active page, clicks are handled by data-act attributes.

import "./style.css";
import { CORE_ZIP_BASE64 } from "../assets/core_zip.ts";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { check as checkForUpdate, type Update } from "@tauri-apps/plugin-updater";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { EDITION } from "../core/edition.ts";
import { TauriHost } from "./tauri_host.ts";
import { Manager, KEEP_BACKUPS, type GameInfo, type LocalMod, type SaveBackup, type SaveInfo, type Settings } from "../core/manager.ts";
import { resolveProfile, isError, CORE_ID } from "../core/resolve.ts";
import { shareCode, parseShareCode, newProfile, uniqueName, togglePack, movePack } from "../core/profiles.ts";
import { compareVersions } from "../core/semver.ts";
import { modType } from "../core/manifest.ts";
import { keyConfigured } from "../core/trust.ts";
import { findingsFor, type OverlapReport } from "../core/overlap.ts";
import { packResults, reportLines, type PacksReport, type ReportLine } from "../core/report.ts";
import type { Available, ModIndex, Profile } from "../core/types.ts";

// `npm run dev` opened in a plain browser (no Tauri): sample data, so the window
// can be looked at without touching real files. Never part of a build.
const preview = import.meta.env.DEV && !("__TAURI_INTERNALS__" in window) ? await import("./preview_host.ts") : null;

let APP_VERSION = "?"; // from tauri.conf.json, read at start
// When this build was made (src-tauri build_info; 0 in a dev build). While friends
// test, every release is 1.0.0, so this is what tells builds apart.
let BUILD_TIME = 0;
const host = preview ? preview.host : new TauriHost();
// Sir Fallen Mod API ships inside the manager, next to the bootstrap (npm run sync-sdk).
const coreZip = Uint8Array.from(atob(CORE_ZIP_BASE64), (c) => c.charCodeAt(0));
// The loader: every sfboot/*.gd the SDK has (npm run sync-sdk), written into each runtime folder.
const loaderFiles = Object.fromEntries(
  Object.entries(import.meta.glob<string>("../assets/sfboot/*.gd", { query: "?raw", import: "default", eager: true })).map(([p, src]) => [p.split("/").pop()!, src]),
);
const mgr = new Manager(host, loaderFiles, coreZip);
document.title = EDITION.productName;
// Mods you add yourself (a zip or a mod folder) count too, shown as "Local – not reviewed" (SPEC 8).
mgr.localZips = true;

type Tab = "home" | "mods" | "settings";
const TABS: [Tab, string][] = [
  ["home", "Home"],
  ["mods", "Mods"],
  ["settings", "Settings"],
];
const S = {
  tab: "home" as Tab,
  loaded: false,
  game: null as GameInfo | string | null,
  saves: null as SaveInfo | null,
  backups: [] as SaveBackup[],
  settings: null as Settings | null,
  profiles: { active: "", profiles: [] as Profile[] },
  index: null as ModIndex | null,
  indexError: "",
  available: [] as Available[],
  status: "",
  busy: false,
  lastRuntime: "", // the runtime folder of the last Launch (Settings: Open runtime folder)
  lastReport: [] as ReportLine[], // what the loader said about the last launch (Settings)
  lastPacks: null as PacksReport | null, // what the loader did with each resource pack (Settings)
  localPaths: {} as Record<string, string>, // dev folders by mod id (Mods page)
  notices: [] as string[], // withdrawn mods (red, until closed)
  managerUpdate: null as null | {
    version: string;
    state: "found" | "downloading" | "installing" | "failed";
    done: number;
    total: number;
    error: string;
  },
};
let pendingUpdate: Update | null = null;

const h = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function active(): Profile {
  return S.profiles.profiles.find((p) => p.name === S.profiles.active)!;
}

function buildId(): string {
  return typeof S.game === "object" && S.game ? S.game.buildId : "";
}

async function loadSaves() {
  S.saves = await mgr.saveInfo();
  S.backups = await mgr.saveBackups();
}

async function saveProfiles() {
  await mgr.saveProfiles(S.profiles);
}

function setStatus(s: string) {
  S.status = s;
  const el = document.getElementById("status");
  if (el) el.textContent = s;
}

// --- loading -----------------------------------------------------------------

/** Withdrawn mods (SPEC 9.4): turned off, notices shown once; mods no longer listed: gone. */
async function applyIndexRules() {
  const fresh = await mgr.applyIndexRules(S.index);
  S.notices.push(...fresh);
  S.profiles = await mgr.profiles(); // it may also have taken mods the list dropped out of them
  await refreshAvailable();
}

async function refreshAvailable() {
  S.available = await mgr.available(S.index);
  S.localPaths = Object.fromEntries((await mgr.localMods()).filter((l) => l.kind === "dev" && l.devPath).map((l) => [l.id, l.devPath!]));
}

/** The one-time warning before the first local mod (SPEC 8.2). */
async function localWarningOk(): Promise<boolean> {
  if (S.settings!.localWarningSeen) return true;
  const r = await ask({
    title: "Add a mod yourself?",
    body: "Mods you add yourself haven't been reviewed. A mod can do anything a program on your PC can do. Only add mods from people you trust.",
    ok: "Add it",
  });
  if (!r) return false;
  S.settings = { ...S.settings!, localWarningSeen: true };
  await mgr.saveSettings(S.settings);
  return true;
}

/** After adding a local copy: on in this profile, using the local copy. */
async function useLocalCopy(lm: LocalMod) {
  const p = active();
  if (lm.type === "pack") {
    p.packs = [lm.id, ...(p.packs ?? []).filter((x) => x !== lm.id)];
    p.mods[lm.id] = { ...(p.mods[lm.id] ?? { enabled: false }), source: "local" };
  } else {
    p.mods[lm.id] = { ...(p.mods[lm.id] ?? {}), enabled: true, source: "local" };
  }
  await saveProfiles();
  await refreshAvailable();
}

async function loadAll() {
  if (!preview) S.notices.push(...(await mgr.moveOldFolders()));
  APP_VERSION = await getVersion().catch(() => (preview ? "preview" : "?"));
  BUILD_TIME = preview ? 0 : await invoke<number>("build_info").catch(() => 0);
  S.settings = await mgr.settings();
  S.profiles = await mgr.profiles();
  S.game = await mgr.detectGame();
  await loadSaves();
  S.index = preview ? preview.index : await mgr.cachedIndex();
  if (preview) await refreshAvailable();
  else await applyIndexRules();
  await learnFromLastRun();
  S.loaded = true;
  render();
  if (preview) return;
  void refreshIndex(false);
  if (!updateCheckedAtStart) void checkManagerUpdate(); // dev builds, or the start-up check failed
}

// Start-up. The window starts hidden (tauri.conf.json). When the Pi has a newer
// build, it's installed before the window ever shows: the installer runs
// silently and opens the new version, so it only looks like a slower start.
// Otherwise (no update, the Pi didn't answer in time, a dev build) the window
// shows as soon as the check is done. (Rust shows it anyway after 15 s.)
let updateCheckedAtStart = false;

async function startUp() {
  render(); // "Loading..." behind the hidden window
  if (!preview) await checkEdition();
  if (!preview && !import.meta.env.DEV && EDITION.updater) {
    try {
      const upd = await checkForUpdate({ headers: UPDATE_HEADERS, timeout: 6000 });
      updateCheckedAtStart = true;
      if (upd) {
        await upd.downloadAndInstall(undefined, { headers: UPDATE_HEADERS, timeout: 120000 });
        return; // Windows: the installer has taken over and closes this process
      }
    } catch (e) {
      // the Pi is offline or slow, or the download failed: open normally;
      // loadAll checks again and shows the update notice if there is one
      console.warn("start-up update check failed:", e);
      updateCheckedAtStart = false;
    }
  }
  await showWindow();
  await loadAll();
}

// The page and the Rust side are built with the same SF_EDITION, or the write
// guard would protect other folders than the page uses: refuse to start.
async function checkEdition() {
  const rust = await invoke<string>("edition").catch(() => "?");
  if (rust !== EDITION.name) {
    throw new Error(`This build is mixed up: the window is the "${EDITION.name}" edition but its Rust side is "${rust}". Rebuild it with one SF_EDITION.`);
  }
}

async function showWindow() {
  if (preview) return;
  const w = getCurrentWindow();
  await w.show().catch(() => {});
  await w.setFocus().catch(() => {});
}

async function refreshIndex(loud: boolean) {
  const r = await mgr.fetchIndex();
  if (typeof r === "string") {
    S.indexError = r;
    if (loud) setStatus(r);
  } else {
    S.index = r.index;
    S.indexError = r.note; // "Offline: using the mod list from ..." (or "" when fresh)
    if (loud) setStatus(r.note || `Mod list updated: ${r.index.mods.length} mod version(s).`);
  }
  await applyIndexRules();
  render();
}

// The loader's report of the last run: game autoloads the manager didn't know
// about are learned from it, so the next Launch orders them right.
async function learnFromLastRun() {
  const r = await mgr.lastReport();
  S.lastRuntime = r.runtime;
  S.lastReport = reportLines(r.report);
  S.lastPacks = packResults(r.report);
  if (r.report && r.buildId) await mgr.learnFromReport(r.buildId, r.report, r.planned);
}

// The manager's own updates: Tauri's updater, from the built-in Pi
// (tauri.conf.json plugins.updater.endpoints). The installer it downloads must
// carry a signature from Frogorian's updater key (the pubkey there), or it's refused.
// Found at start, it installs right away: the installer closes the manager,
// updates it and opens it again. Under `tauri dev` it only shows the notice.
// The next edition has no updater at all (SPEC 12): no plugin, no check.
// The game key goes with the check (the Pi's /api/manager/latest) but never
// with the installer download: that may be redirected to another host (a
// release download), and the updater forwards headers on redirects. The Pi
// serves /api/manager/blob/<sha> without a key; the updater's signature check
// is what makes the installer safe.
const UPDATE_HEADERS: Record<string, string> = EDITION.gameKey ? { "X-Game-Key": EDITION.gameKey } : {};

async function checkManagerUpdate() {
  if (!EDITION.updater) return;
  let upd: Update | null;
  try {
    upd = await checkForUpdate({ headers: UPDATE_HEADERS, timeout: 20000 });
  } catch (e) {
    console.warn("manager update check failed:", e); // no release published yet, or the Pi is offline
    return;
  }
  if (!upd) return;
  pendingUpdate = upd;
  S.managerUpdate = { version: upd.version, state: "found", done: 0, total: 0, error: "" };
  render();
  if (!import.meta.env.DEV && !S.busy) await installManagerUpdate();
}

async function installManagerUpdate() {
  const u = S.managerUpdate;
  if (!pendingUpdate || !u || u.state === "downloading" || u.state === "installing") return;
  Object.assign(u, { state: "downloading", done: 0, total: 0, error: "" });
  render();
  try {
    await pendingUpdate.downloadAndInstall(
      (ev) => {
        if (ev.event === "Started") u.total = ev.data.contentLength ?? 0;
        else if (ev.event === "Progress") u.done += ev.data.chunkLength;
        else u.state = "installing";
        const el = document.getElementById("update-notice");
        if (el) el.innerHTML = updateNotice();
      },
      { timeout: 300000 },
    );
    // On Windows the installer has taken over by now and closes this window.
  } catch (e) {
    Object.assign(u, { state: "failed", error: String(e) });
    render();
  }
}

function updateNotice(): string {
  const u = S.managerUpdate!;
  const pct = u.total ? ` ${Math.floor((100 * u.done) / u.total)}%` : "";
  switch (u.state) {
    case "found":
      return `<span>Mod Manager ${h(u.version)} is out. The manager restarts to update.</span> <button class="btn" data-act="get-update">Update now</button>`;
    case "downloading":
      return `<span>Downloading Mod Manager ${h(u.version)}...${pct}</span>`;
    case "installing":
      return `<span>Installing Mod Manager ${h(u.version)}. The manager will close and open again.</span>`;
    case "failed":
      return `<span>Updating to ${h(u.version)} failed: ${h(u.error)}</span> <button class="btn" data-act="get-update">Try again</button>`;
  }
}

// --- dialogs ------------------------------------------------------------------

/**
 * A small in-window dialog. Resolves to the typed text ("" without an input)
 * and the checkbox's state, or null when cancelled. noCancel: only the OK button.
 */
function ask(o: {
  title: string;
  body?: string;
  input?: string;
  checkbox?: string;
  ok: string;
  danger?: boolean;
  noCancel?: boolean;
}): Promise<{ value: string; checked: boolean } | null> {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.innerHTML = `
      <form method="dialog">
        <h2>${h(o.title)}</h2>
        ${o.body ? `<p>${h(o.body)}</p>` : ""}
        ${o.input !== undefined ? `<input name="v" value="${h(o.input)}" aria-label="${h(o.title)}" autocomplete="off" spellcheck="false">` : ""}
        ${o.checkbox ? `<label class="check"><input type="checkbox" name="c">${h(o.checkbox)}</label>` : ""}
        <div class="actions">
          ${o.noCancel ? "" : `<button type="button" class="btn" data-cancel>Cancel</button>`}
          <button class="btn ${o.danger ? "danger" : "primary"}" value="ok">${h(o.ok)}</button>
        </div>
      </form>`;
    const input = d.querySelector<HTMLInputElement>('input[name="v"]');
    const box = d.querySelector<HTMLInputElement>('input[name="c"]');
    // Answer from the buttons (and Escape) directly, not from the dialog's
    // "close" event: some webviews don't deliver it.
    let done = false;
    const finish = (r: { value: string; checked: boolean } | null) => {
      if (done) return;
      done = true;
      if (d.open) d.close();
      d.remove();
      resolve(r);
    };
    d.querySelector("form")!.addEventListener("submit", (e) => {
      e.preventDefault();
      finish({ value: input ? input.value : "", checked: !!box?.checked });
    });
    d.querySelector("[data-cancel]")?.addEventListener("click", () => finish(null));
    d.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    d.addEventListener("keydown", (e) => {
      if (e.key === "Escape") finish(null);
    });
    d.addEventListener("close", () => finish(null)); // closed some other way
    document.body.append(d);
    d.showModal();
    input?.select();
  });
}

// --- rendering --------------------------------------------------------------

function render() {
  const app = document.getElementById("app")!;
  if (!S.loaded) {
    app.innerHTML = `<main class="page-home"><p class="muted">Loading...</p></main><footer id="status" role="status">${h(S.status)}</footer>`;
    return;
  }
  // The page is rebuilt on every change: keep the keyboard focus and the scroll where they were.
  const f = document.activeElement as HTMLElement | null;
  const focusKey = f?.dataset?.act ? `[data-act="${f.dataset.act}"]` + (f.dataset.id ? `[data-id="${CSS.escape(f.dataset.id)}"]` : "") + (f.dataset.tab ? `[data-tab="${f.dataset.tab}"]` : "") : "";
  const scroll = window.scrollY;
  const sv = S.saves;
  app.innerHTML = `
    <header class="top">
      <a class="brand" href="#" data-act="tab" data-tab="home"><b>Sir Fallen</b><span>Mod Manager</span></a>
      <nav class="tabs" aria-label="Pages">
        ${TABS.map(([t, label]) => `<button data-act="tab" data-tab="${t}" ${S.tab === t ? `aria-current="page"` : ""}>${label}</button>`).join("")}
      </nav>
      <div class="top-right">
        ${S.tab === "home" ? "" : launchButton("launch")}
        <button class="info" data-act="about" aria-label="About the Mod Manager" title="About"><svg viewBox="0 0 8 8" width="18" height="18" aria-hidden="true" shape-rendering="crispEdges"><rect x="3" y="0" width="2" height="2" fill="currentColor"/><rect x="2" y="3" width="3" height="1" fill="currentColor"/><rect x="3" y="3" width="2" height="4" fill="currentColor"/><rect x="2" y="7" width="4" height="1" fill="currentColor"/></svg></button>
      </div>
    </header>
    ${S.managerUpdate ? `<div class="notice" id="update-notice">${updateNotice()}</div>` : ""}
    ${S.notices.map((n, i) => `<div class="notice bad"><span>${h(n)}</span> <button class="btn" data-act="close-notice" data-i="${i}">OK</button></div>`).join("")}
    ${!keyConfigured() ? `<div class="notice warn"><span>This build has no mod-index key yet, so it can't use the online mod list.</span></div>` : ""}
    ${
      sv?.standaloneLEExists && !sv.standaloneLEImported
        ? `<div class="notice"><span>Found your standalone Level Editor. Bring its levels, custom art, TAS movies and settings into modded play?</span>
           <button class="btn" data-act="import-le">Import</button></div>`
        : ""
    }
    <main class="page-${S.tab}">${{ home: homePage, mods: modsPage, settings: settingsPage }[S.tab]()}</main>
    <footer id="status" role="status">${h(S.status)}</footer>`;
  window.scrollTo(0, scroll);
  if (focusKey) app.querySelector<HTMLElement>(focusKey)?.focus();
}

function launchButton(cls: string): string {
  const ready = !S.busy && typeof S.game === "object" && S.game !== null;
  return `<button class="btn primary ${cls}" data-act="play" ${ready ? "" : "disabled"}
    title="Starts Sir Fallen with the mods of &quot;${h(S.profiles.active)}&quot;">${S.busy ? "Starting..." : "Launch"}</button>`;
}

function profilePicker(): string {
  const cur = S.profiles.active;
  return `<select data-act="pick-profile" aria-label="Profile">
    ${S.profiles.profiles.map((p) => `<option ${p.name === cur ? "selected" : ""}>${h(p.name)}</option>`).join("")}
  </select>`;
}

function homePage(): string {
  const g = S.game;
  const r = resolveProfile(active(), S.available, buildId());
  let below: string;
  if (typeof g === "string") {
    below = `<p class="trouble">${h(g)} <a href="#" data-act="tab" data-tab="settings">Open Settings</a></p>`;
  } else if (isError(r)) {
    below = `<p class="trouble">This profile can't start yet: ${h(r.errors[0])} <a href="#" data-act="tab" data-tab="mods">Open Mods</a></p>`;
  } else {
    const n = r.order.filter((a) => a.id !== CORE_ID && !a.manifest.hidden).length;
    below = `<p class="summary muted">${n === 0 ? "No mods on yet." : n === 1 ? "1 mod on." : `${n} mods on.`}
      <a href="#" data-act="tab" data-tab="mods">${n === 0 ? "Pick some" : "Change mods"}</a></p>`;
  }
  return `
    <div class="knight" aria-hidden="true"></div>
    <h1 class="wordmark">Sir Fallen</h1>
    <p class="tagline">Mod Manager</p>
    <div class="pick"><span class="muted">Profile</span>${profilePicker()}</div>
    ${launchButton("big")}
    ${below}`;
}

function newestPerId(): Map<string, Available> {
  const m = new Map<string, Available>();
  for (const a of S.available) {
    const cur = m.get(a.id);
    if (!cur || compareVersions(a.version, cur.version) > 0) m.set(a.id, a);
  }
  return m;
}

const LOCAL_BADGE = "Local – not reviewed";

/** The copies of a mod the profile can use: the index's and/or a local one (SPEC 8.2). */
function copiesOf(id: string, p: Profile) {
  const all = S.available.filter((x) => x.id === id);
  const isLocal = (x: Available) => x.source === "local" || x.source === "dev";
  const local = all.filter(isLocal);
  const index = all.filter((x) => !isLocal(x));
  const usesLocal = local.length > 0 && (p.mods[id]?.source === "local" || index.length === 0);
  return { local, index, usesLocal, chosen: usesLocal ? local : index };
}

function localControls(id: string, c: ReturnType<typeof copiesOf>): string {
  if (!c.local.length) return "";
  const pick =
    c.index.length > 0
      ? `<label>Copy
          <select data-act="pick-source" data-id="${h(id)}">
            <option value="index" ${c.usesLocal ? "" : "selected"}>reviewed</option>
            <option value="local" ${c.usesLocal ? "selected" : ""}>local</option>
          </select>
        </label>`
      : "";
  const dev = S.localPaths[id];
  const folder = dev ? `<span class="path" title="Zipped again on every Launch">${h(dev)}</span>` : "";
  return `${pick}${folder}<a href="#" data-act="remove-local" data-id="${h(id)}">Remove local copy</a>`;
}

// Resource packs (SPEC 7.5): the ones that are on, top = highest priority (it
// wins when two packs replace the same file), then the ones that are off.
function packsSection(p: Profile, newest: Map<string, Available>): string {
  const packs = [...newest.values()].filter((a) => modType(a.manifest) === "pack");
  if (!packs.length) return "";
  const onIds = (p.packs ?? []).filter((id) => newest.has(id));
  const off = packs.filter((a) => !onIds.includes(a.id)).sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  const row = (a: Available, i: number) => {
    const on = i >= 0;
    const local = copiesOf(a.id, p).usesLocal;
    return `
      <li class="mod">
        <button class="switch" role="switch" aria-checked="${on}" aria-label="${h(a.manifest.name)}"
          title="${on ? "Turn this pack off" : "Turn this pack on (it goes to the top)"}" data-act="toggle-pack" data-id="${h(a.id)}"></button>
        <div class="body">
          <h3>${h(a.manifest.name)}<span class="ver">${h(a.version)}</span></h3>
          ${a.manifest.description ? `<p class="desc">${h(a.manifest.description)}</p>` : ""}
          ${local ? `<div class="tags"><span class="tag bad" title="You added this yourself. Nobody has reviewed it.">${LOCAL_BADGE}</span></div>` : ""}
          ${local ? `<div class="meta">${localControls(a.id, copiesOf(a.id, p))}</div>` : ""}
        </div>
        ${
          on
            ? `<div class="order">
                <button class="btn" data-act="pack-up" data-id="${h(a.id)}" ${i === 0 ? "disabled" : ""} aria-label="Higher priority" title="Higher priority">&#9650;</button>
                <button class="btn" data-act="pack-down" data-id="${h(a.id)}" ${i === onIds.length - 1 ? "disabled" : ""} aria-label="Lower priority" title="Lower priority">&#9660;</button>
              </div>`
            : ""
        }
      </li>`;
  };
  return `
    <h2 class="packs-head">Resource packs</h2>
    <p class="muted small">Pictures, sounds and fonts. When two packs change the same file, the higher one wins.</p>
    <ul class="mods packs">${onIds.map((id, i) => row(newest.get(id)!, i)).join("")}${off.map((a) => row(a, -1)).join("")}</ul>`;
}

function modsPage(): string {
  const p = active();
  const newest = newestPerId();
  const r = resolveProfile(p, S.available, buildId());
  const resolvedVer = new Map<string, string>();
  const auto = new Set<string>();
  let overlap: OverlapReport | undefined;
  let problems = "";
  if (isError(r)) {
    problems = `<div class="problems bad">${r.errors.map((e) => `<p>${h(e)}</p>`).join("")}</div>`;
  } else {
    r.order.forEach((a) => resolvedVer.set(a.id, a.version));
    r.autoEnabled.forEach((x) => auto.add(x));
    overlap = r.overlap;
    if (r.warnings.length) problems = `<div class="problems">${r.warnings.map((e) => `<p>${h(e)}</p>`).join("")}</div>`;
  }
  const rows = [...newest.values()]
    .filter((a) => a.id !== CORE_ID && !a.manifest.hidden && modType(a.manifest) === "code")
    // LIST_ORDER first (display only: the load order is separate), then any others by name
    .sort((a, b) => listRank(a.id) - listRank(b.id) || a.manifest.name.localeCompare(b.manifest.name))
    .map((a) => {
      const on = !!p.mods[a.id]?.enabled;
      const isAuto = auto.has(a.id);
      const ver = resolvedVer.get(a.id) ?? a.version;
      const pin = p.mods[a.id]?.pin;
      const copies = copiesOf(a.id, p);
      const versions = copies.chosen.sort((x, y) => compareVersions(y.version, x.version));
      const needs = Object.keys(a.manifest.requires ?? {}).filter((x) => x !== CORE_ID).map((x) => newest.get(x)?.manifest.name ?? x);
      const tags = [
        isAuto && !on ? "on because another mod needs it" : "",
      ].filter(Boolean);
      // SPEC 5.4: other mods that change the same game functions (only among mods that are on)
      const overlaps = findingsFor(overlap, a.id).filter((f) => f.severity !== "error");
      const warnTags = overlaps.some((f) => f.severity === "warn") ? ["Overlaps"] : [];
      const badTags = copies.usesLocal ? [LOCAL_BADGE] : [];
      return `
      <li class="mod">
        <button class="switch" role="switch" aria-checked="${on || isAuto}" aria-label="${h(a.manifest.name)}"
          title="${on ? "Remove from this profile" : "Add to this profile"}" data-act="toggle-mod" data-id="${h(a.id)}"></button>
        <div class="body">
          <h3>${h(a.manifest.name)}<span class="ver">${h(ver)}</span></h3>
          ${a.manifest.description ? `<p class="desc">${h(a.manifest.description)}</p>` : ""}
          ${
            tags.length || warnTags.length || badTags.length
              ? `<div class="tags">${tags.map((t) => `<span class="tag">${t}</span>`).join("")}${warnTags.map((t) => `<span class="tag warn">${t}</span>`).join("")}${badTags
                  .map((t) => `<span class="tag bad" title="You added this yourself. Nobody has reviewed it.">${t}</span>`)
                  .join("")}</div>`
              : ""
          }
          ${
            overlaps.length
              ? `<details class="overlaps"><summary>Changes the same game code as other mods (${overlaps.length})</summary>${overlaps
                  .map((f) => `<p class="${f.severity}">${h(f.text)}</p>`)
                  .join("")}</details>`
              : ""
          }
          <div class="meta">
            ${needs.length ? `<span>Needs ${h(needs.join(", "))}</span>` : ""}
            <label>Version
              <select data-act="pin" data-id="${h(a.id)}">
                <option value="" ${!pin ? "selected" : ""}>newest</option>
                ${versions.map((v) => `<option ${pin === v.version ? "selected" : ""}>${h(v.version)}</option>`).join("")}
              </select>
            </label>
            ${localControls(a.id, copies)}
          </div>
        </div>
      </li>`;
    })
    .join("");
  const cur = S.profiles.active;
  const only = S.profiles.profiles.length < 2;
  return `
    <div class="page-head">
      <h1>Mods</h1>
      <button class="btn" data-act="refresh">Refresh</button>
      <button class="btn" data-act="add-zip" title="Add a mod zip you have (not reviewed)">Add mod from file</button>
      <button class="btn" data-act="add-folder" title="Use a mod's folder while you make it: zipped again on every Launch">Add mod folder</button>
    </div>
    <div class="profile-row">
      <span class="muted">Profile</span>
      ${profilePicker()}
      <button class="btn" data-act="new-profile">New</button>
      <button class="btn" data-act="rename-profile" data-name="${h(cur)}">Rename</button>
      <button class="btn danger" data-act="delete-profile" data-name="${h(cur)}" ${only ? `disabled title="You need at least one profile"` : ""}>Delete</button>
      <span class="links small">
        <a href="#" data-act="share-profile" data-name="${h(cur)}">Copy share code</a>
        <a href="#" data-act="import-code">Import a code</a>
      </span>
    </div>
    ${problems}
    ${rows ? `<ul class="mods">${rows}</ul>` : `<p class="empty muted">No mods yet. Press Refresh.</p>`}
    ${packsSection(p, newest)}
    ${S.indexError ? `<p class="footnote muted small">${h(S.indexError)}</p>` : ""}`;
}

function backupWhen(b: SaveBackup): string {
  const d = new Date(b.made);
  return isNaN(d.getTime()) ? b.name : d.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** How the Mods page lists these mods (display only; not the load order). Others follow by name. */
const LIST_ORDER = ["level_editor", "practice", "uncapped_fps", "tas"];
function listRank(id: string): number {
  const i = LIST_ORDER.indexOf(id);
  return i < 0 ? LIST_ORDER.length : i;
}

// The saves part of Settings.
function savesSections(): string {
  const s = S.saves;
  if (!s) return "";
  return `
    <section class="section">
      <h2>Your save</h2>
      <p class="muted small path">${h(s.steamSave)}</p>
      <p>Modded play uses your real save: progress, unlocks and achievements count. Leaderboards are off while mods are on, and runs with the TAS or practice tools on don't count at all. Your save is backed up before every Launch.</p>
      <div class="actions"><button class="btn" data-act="open" data-path="${h(s.steamSave)}">Open folder</button></div>
    </section>
    <section class="section">
      <h2>Save backups</h2>
      <p class="muted small">The last ${KEEP_BACKUPS} are kept, and the very first one for good.</p>
      ${
        S.backups.length
          ? `<ul class="backups">${S.backups
              .map(
                (b) => `<li><span>${h(backupWhen(b))}</span> <span class="muted small">${b.first ? "first backup, kept" : b.reason === "restore" ? "before a restore" : "before Launch"}</span>
                  <a href="#" data-act="restore-backup" data-name="${h(b.name)}">Restore</a></li>`,
              )
              .join("")}</ul>`
          : `<p class="muted small">None yet: the first one is made at your next Launch.</p>`
      }
      <div class="actions"><button class="btn" data-act="open-backups">Open backups folder</button></div>
    </section>
    <section class="section">
      <h2>Mods' files</h2>
      <p class="muted small path">${h(s.modsData)}</p>
      <p>Levels, TAS movies, mod settings and the game's logs while modded, kept apart from your save.${
        s.oldModdedAccounts.length ? " The separate modded save from older versions of the manager is still in this folder; it isn't used any more." : ""
      }</p>
      <div class="actions"><button class="btn" data-act="open" data-path="${h(s.modsData)}">Open folder</button></div>
    </section>
    ${
      s.standaloneLEExists
        ? `<section class="section">
             <h2>Standalone Level Editor ${s.standaloneLEImported ? `<span class="tag">imported</span>` : ""}</h2>
             <p class="muted small path">${h(s.standaloneLE)}</p>
             <p>Copies your levels, downloaded levels, custom art, TAS movies, settings and level-server name into the mods' files. Files already there are kept, so importing again only brings what's new. Your progress in that copy isn't brought over.</p>
             <div class="actions"><button class="btn ${s.standaloneLEImported ? "" : "primary"}" data-act="import-le">${s.standaloneLEImported ? "Import again" : "Import"}</button></div>
           </section>`
        : ""
    }`;
}

function settingsPage(): string {
  const g = S.game;
  return `
    <div class="page-head"><h1>Settings</h1></div>
    <section class="section">
      <div class="field pathrow">
        <h2>Steam folder</h2>
        <span class="path ${typeof g === "string" ? "bad" : "muted"}" title="${typeof g === "object" && g ? h(g.exe) : ""}">${
          typeof g === "object" && g ? h(g.gameDir) : typeof g === "string" ? h(g) : "Looking for the game..."
        }</span>
        <button class="btn" data-act="browse-game" title="Choose where Sir Fallen is installed">Browse...</button>
      </div>
    </section>
    ${savesSections()}
    <section class="section">
      <h2>Troubleshooting</h2>
      <p class="muted">The runtime folder holds the copy of the game that modded play runs. The game logs say what went wrong if a mod misbehaves.</p>
      <div class="actions">
        <button class="btn" data-act="open-runtime">Open runtime folder</button>
        <button class="btn" data-act="open-logs">Open game logs</button>
      </div>
      ${
        S.lastReport.length || S.lastPacks
          ? `<h2>Last launch</h2>${
              S.lastReport.length
                ? `<div class="problems">${S.lastReport.map((l) => `<p class="${l.severity === "error" ? "bad" : ""}">${h(l.text)}</p>`).join("")}</div>`
                : ""
            }${lastPacksHtml()}`
          : ""
      }
    </section>`;
}

// Last launch: each resource pack's files, applied or skipped and why (SPEC 7.3).
function lastPacksHtml(): string {
  const r = S.lastPacks;
  if (!r) return "";
  const packs = r.packs
    .map((p) => {
      const skipped = p.skipped.map((s) => `<p class="warn">Skipped ${h(s.path)}: ${h(s.why)}</p>`).join("");
      const applied = p.applied
        .map((a) => `<p>Applied ${h(a)}${p.inPlace.includes(a) ? " (the game had loaded it already; changed in place)" : ""}</p>`)
        .join("");
      return `<details class="pack-files"${p.skipped.length ? " open" : ""}><summary><strong>${h(p.pack)}</strong>: ${h(p.summary)}</summary>${skipped}${applied}</details>`;
    })
    .join("");
  const warnings = r.warnings.map((w) => `<p class="warn">${h(w)}</p>`).join("");
  const swap = r.nodeSwap ? `<p>The node swap fallback was on (SF_PACK_NODE_SWAP=1).</p>` : "";
  return `<div class="pack-report"><h3>Resource packs</h3><p class="muted">Highest priority first. Click a pack to see its files.</p>${packs}${warnings}${swap}</div>`;
}

// --- actions ----------------------------------------------------------------

async function act(el: HTMLElement) {
  const a = el.dataset.act!;
  const p = active();
  switch (a) {
    case "tab":
      S.tab = el.dataset.tab as Tab;
      if (S.tab === "settings") await loadSaves();
      render();
      window.scrollTo(0, 0);
      return;
    case "toggle-mod": {
      const id = el.dataset.id!;
      const on = !p.mods[id]?.enabled;
      p.mods[id] = { ...(p.mods[id] ?? {}), enabled: on };
      await saveProfiles();
      break;
    }
    case "pin": {
      const id = el.dataset.id!;
      const v = (el as HTMLSelectElement).value;
      p.mods[id] = { ...(p.mods[id] ?? { enabled: false }), pin: v || undefined };
      await saveProfiles();
      break;
    }
    case "refresh":
      setStatus("Checking the level server...");
      await refreshIndex(true);
      return;
    case "pick-profile":
      S.profiles.active = (el as HTMLSelectElement).value;
      await saveProfiles();
      break;
    case "new-profile": {
      const name = (await ask({ title: "Name for the new profile", input: "New profile", ok: "Create" }))?.value.trim();
      if (!name) return;
      const n = uniqueName(name.slice(0, 60), S.profiles.profiles.map((x) => x.name));
      S.profiles.profiles.push(newProfile(n));
      S.profiles.active = n;
      await saveProfiles();
      break;
    }
    case "rename-profile": {
      const old = el.dataset.name!;
      const name = (await ask({ title: `Rename "${old}"`, input: old, ok: "Rename" }))?.value.trim();
      if (!name || name === old) return;
      const n = uniqueName(name.slice(0, 60), S.profiles.profiles.map((x) => x.name));
      const prof = S.profiles.profiles.find((x) => x.name === old)!;
      prof.name = n;
      if (S.profiles.active === old) S.profiles.active = n;
      await saveProfiles();
      break;
    }
    case "delete-profile": {
      const n = el.dataset.name!;
      if (S.profiles.profiles.length < 2) return;
      if ((await ask({ title: `Delete the profile "${n}"?`, body: "Your saves and mods stay.", ok: "Delete", danger: true })) === null) return;
      S.profiles.profiles = S.profiles.profiles.filter((x) => x.name !== n);
      await saveProfiles();
      S.profiles = await mgr.profiles();
      break;
    }
    case "share-profile": {
      const prof = S.profiles.profiles.find((x) => x.name === el.dataset.name)!;
      const r = resolveProfile(prof, S.available, buildId());
      const versions: Record<string, string> = {};
      if (!isError(r)) r.order.forEach((x) => (versions[x.id] = x.version));
      await navigator.clipboard.writeText(shareCode(prof, versions));
      setStatus(`Copied the share code for "${prof.name}".`);
      return;
    }
    case "import-code": {
      const code = (await ask({ title: "Paste a profile code", body: "It starts with SFMP1:", input: "", ok: "Import" }))?.value.trim();
      if (!code) return;
      const r = parseShareCode(code);
      if (typeof r === "string") {
        setStatus(r);
        return;
      }
      r.name = uniqueName(r.name, S.profiles.profiles.map((x) => x.name));
      S.profiles.profiles.push(r);
      S.profiles.active = r.name;
      await saveProfiles();
      setStatus(`Imported "${r.name}". Its mods are pinned to the versions the sharer had.`);
      break;
    }
    case "open":
      if (el.dataset.path) await host.openPath(el.dataset.path).catch((e) => setStatus(String(e)));
      return;
    case "open-runtime":
      // The last Launch's build folder; before any Launch, the folder of all builds.
      await host.openPath(S.lastRuntime || (await mgr.home()) + "\\runtime").catch(() => setStatus("No runtime folder yet: Launch once first."));
      return;
    case "open-logs":
      await host.openPath((S.saves?.modsData ?? "") + "\\logs").catch(() => setStatus("No game logs yet: Launch once first."));
      return;
    case "open-backups":
      await host.openPath((await mgr.home()) + "\\save_backups").catch(() => setStatus("No backups yet."));
      return;
    case "restore-backup": {
      const b = S.backups.find((x) => x.name === el.dataset.name);
      if (!b) return;
      if (
        (await ask({
          title: `Put your save back to ${backupWhen(b)}?`,
          body:
            "Your save as it is now is backed up first, so you can undo this. Sir Fallen must be closed.\n\n" +
            "If you play on another PC too, Steam Cloud may ask which copy to keep the next time you play: choose this PC's.",
          ok: "Restore",
          danger: true,
        })) === null
      )
        return;
      const r = await mgr.restoreSaveBackup(b.name);
      setStatus(typeof r === "string" ? r : `Restored your save to ${backupWhen(b)}. The save from before is in the list too.`);
      await loadSaves();
      break;
    }
    case "import-le": {
      const r = await mgr.importStandaloneLE();
      setStatus(`Imported ${r.copied} file(s) from the standalone Level Editor: ${r.items.join(", ") || "nothing new"}.`);
      await loadSaves(); // marks it imported: the notice goes away
      break;
    }
    case "browse-game": {
      const picked = await openDialog({ directory: true, title: "Choose where Sir Fallen is installed" }).catch(() => null);
      if (typeof picked !== "string") return;
      const g = await mgr.useInstallFolder(picked);
      if (typeof g === "string") {
        setStatus(g);
        return;
      }
      S.settings = await mgr.settings();
      S.game = g;
      setStatus(`Found Sir Fallen in ${g.gameDir}.`);
      break;
    }
    case "add-zip": {
      if (!(await localWarningOk())) return;
      const picked = await openDialog({ title: "Choose a mod zip", filters: [{ name: "Mod zip", extensions: ["zip"] }] }).catch(() => null);
      if (typeof picked !== "string") return;
      const r = await mgr.importLocalZip(picked);
      if (typeof r === "string") {
        setStatus(r);
        return;
      }
      await useLocalCopy(r);
      setStatus(`Added ${r.manifest.name ?? r.id} ${r.version} from a file. It's on in "${p.name}".`);
      break;
    }
    case "add-folder": {
      if (!(await localWarningOk())) return;
      const picked = await openDialog({ directory: true, title: "Choose the mod's folder (with manifest.json)" }).catch(() => null);
      if (typeof picked !== "string") return;
      setStatus("Zipping the folder...");
      const r = await mgr.addDevFolder(picked);
      if (typeof r === "string") {
        setStatus(r);
        return;
      }
      await useLocalCopy(r);
      setStatus(`Added the folder ${r.devPath}. It's zipped again every time you Launch.`);
      break;
    }
    case "pick-source": {
      const id = el.dataset.id!;
      const v = (el as HTMLSelectElement).value === "local" ? "local" : "index";
      p.mods[id] = { ...(p.mods[id] ?? { enabled: false }), source: v, pin: undefined };
      await saveProfiles();
      break;
    }
    case "remove-local": {
      const id = el.dataset.id!;
      if ((await ask({ title: "Remove your local copy?", body: "The zip you added (or the link to your folder) goes. Your folder itself isn't touched.", ok: "Remove", danger: true })) === null) return;
      await mgr.removeLocalMod(id);
      if (p.mods[id]) p.mods[id] = { ...p.mods[id], source: undefined, pin: undefined };
      await refreshAvailable();
      // With no other copy (none in the mod list), it leaves the profiles too,
      // instead of blocking Launch with "isn't available".
      const none = !S.available.some((a) => a.id === id);
      if (none) {
        for (const q of S.profiles.profiles) {
          delete q.mods[id];
          if (q.packs) q.packs = q.packs.filter((x) => x !== id);
        }
      }
      await saveProfiles();
      setStatus(none ? "Removed the local copy. There's no other copy, so it's out of your profiles too." : "Removed the local copy.");
      break;
    }
    case "toggle-pack":
      togglePack(p, el.dataset.id!);
      await saveProfiles();
      break;
    case "pack-up":
    case "pack-down":
      movePack(p, el.dataset.id!, a === "pack-up" ? -1 : 1);
      await saveProfiles();
      break;
    case "close-notice":
      S.notices.splice(Number(el.dataset.i), 1);
      break;
    case "get-update":
      await installManagerUpdate();
      return;
    case "about":
      await ask({
        title: EDITION.productName,
        body:
          "Plays Sir Fallen with mods, on your own save: progress and achievements count, and your save is backed up before every Launch.\n\n" +
          "While mods are on, leaderboards are turned off. Runs with the TAS or practice tools on don't count at all.\n\n" +
          `Version ${APP_VERSION}` +
          (BUILD_TIME
            ? ` (build ${new Date(BUILD_TIME * 1000).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" })})`
            : " (dev build)"),
        ok: "OK",
        noCancel: true,
      });
      return;
    case "play": {
      // A profile that can't start says why first, before the notice below.
      const pre = resolveProfile(p, S.available, buildId());
      if (isError(pre)) {
        setStatus(pre.errors.join(" "));
        break;
      }
      const wiped = await mgr.saveLooksWiped();
      if (wiped) {
        const w = await ask({
          title: "Check your save before playing",
          body: `${wiped}\n\nTo put it back, close this and restore a backup in Settings > Save backups.`,
          ok: "Launch anyway",
          danger: true,
        });
        if (!w) {
          S.tab = "settings";
          await loadSaves();
          break;
        }
      }
      if (!S.settings!.hideLaunchNotice) {
        const r = await ask({
          title: "Playing with mods",
          body: "You play on your own save: progress and achievements count. Leaderboards are turned off while you play with mods, and runs with the TAS or practice tools on don't count at all. Your save is backed up first.",
          checkbox: "Don't show this again",
          ok: "Launch",
        });
        if (!r) return;
        if (r.checked) {
          S.settings = { ...S.settings!, hideLaunchNotice: true };
          await mgr.saveSettings(S.settings);
        }
      }
      S.busy = true;
      render();
      try {
        await learnFromLastRun(); // a run since the manager opened may have taught it new game autoloads
        const r = await mgr.play(p, S.index, setStatus);
        if ("errors" in r) setStatus(r.errors.join(" "));
        else {
          setStatus(["Sir Fallen started with your mods.", ...r.notes].join(" "));
          await refreshAvailable();
          S.lastRuntime = r.runtime;
        }
      } catch (e) {
        setStatus(String(e instanceof Error ? e.message : e));
      } finally {
        S.busy = false;
      }
      break;
    }
  }
  render();
}

document.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!el || el.tagName === "SELECT") return;
  e.preventDefault();
  void act(el);
});
document.addEventListener("change", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (el && el.tagName === "SELECT") void act(el);
});

void startUp().catch(async (e) => {
  setStatus(String(e));
  await showWindow();
});
