// What the loader said about the last launch (sf_report.json, SPEC 9.6), in
// plain lines for the "Last launch" part of Settings.

import type { BootReport } from "./types.ts";

export interface ReportLine {
  severity: "error" | "warn" | "info";
  text: string;
}

export function reportLines(r: BootReport | null): ReportLine[] {
  if (!r) return [];
  const out: ReportLine[] = [];
  if (r.fail) out.push({ severity: "error", text: r.fail });
  for (const f of r.extension_failures ?? []) out.push({ severity: "error", text: `${f.mod}: ${f.script}: ${f.why}` });
  for (const f of r.overlaps?.findings ?? []) if (f.severity !== "info") out.push({ severity: f.severity, text: f.text });
  for (const w of r.warnings ?? []) out.push({ severity: "warn", text: w });
  if (r.packs?.error) out.push({ severity: "error", text: r.packs.error });
  for (const [mod, flags] of Object.entries(r.ignored_flags ?? {})) {
    if (flags.length) out.push({ severity: "info", text: `${mod}: old flags ignored (${flags.join(", ")}).` });
  }
  return out;
}

// --- resource packs (SPEC 7.3) -------------------------------------------------
// What the loader did with each pack's files, so an artist can see why a file
// didn't apply.

export interface PackResult {
  pack: string; // the pack's id
  applied: string[]; // game paths without res://
  inPlace: string[]; // applied files the game had loaded already (changed in place)
  skipped: { path: string; why: string }[]; // why: plain English
  summary: string; // "3 files applied, 1 skipped"
}

export interface PacksReport {
  packs: PackResult[]; // highest priority first
  warnings: string[];
  nodeSwap: boolean;
}

const WHY: Record<string, string> = {
  "not a game file":
    "the game has no file at this path, so it was left out (packs only replace files). Check the folder names and spelling; capitals must match the game's.",
  "a higher pack replaces it": "a pack higher in your list replaces this file.",
};

/** The loader's "why" in plain English. */
export function skipWhy(why: string): string {
  const w = WHY[why] ?? why;
  return w.charAt(0).toUpperCase() + w.slice(1);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const bare = (p: string) => (p.startsWith("res://") ? p.slice("res://".length) : p);

/** Per pack: applied and skipped files, from the report's "packs". null when no pack was on. */
export function packResults(r: BootReport | null): PacksReport | null {
  const p = r?.packs;
  if (!p) return null;
  const order: string[] = [];
  const add = (id: string) => {
    if (id && !order.includes(id)) order.push(id);
  };
  for (const m of r?.mods ?? []) if (m.type === "pack") add(m.id);
  for (const a of p.applied ?? []) add(a.pack);
  for (const s of p.skipped ?? []) add(s.pack);
  const warnings = p.warnings ?? [];
  if (!order.length && !warnings.length) return null;
  const packs = order.map((id): PackResult => {
    const applied = (p.applied ?? []).filter((a) => a.pack === id).map((a) => bare(a.path));
    const inPlace = (p.in_place ?? []).filter((a) => a.pack === id).map((a) => bare(a.path));
    const skipped = (p.skipped ?? []).filter((s) => s.pack === id).map((s) => ({ path: bare(s.path), why: skipWhy(s.why) }));
    let summary = applied.length || skipped.length ? `${plural(applied.length, "file", "files")} applied` : "no files applied";
    if (skipped.length) summary += `, ${skipped.length} skipped`;
    return { pack: id, applied, inPlace, skipped, summary };
  });
  return { packs, warnings, nodeSwap: !!p.node_swap };
}
