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
  for (const w of r.packs?.warnings ?? []) out.push({ severity: "warn", text: w });
  if (r.packs?.error) out.push({ severity: "error", text: r.packs.error });
  for (const [mod, flags] of Object.entries(r.ignored_flags ?? {})) {
    if (flags.length) out.push({ severity: "info", text: `${mod}: old flags ignored (${flags.join(", ")}).` });
  }
  return out;
}
