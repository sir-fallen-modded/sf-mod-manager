// MAJOR.MINOR.PATCH versions and the ranges mod manifests use:
//   "*"  "1.2.3"  ">=1.0.0"  "<2.0.0"  ">=1.0.0 <2.0.0"  "^1.2.0"  "~1.2.0"
// Space-separated parts must all hold.

export type Version = [number, number, number];

export function parseVersion(v: string): Version | null {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)\s*$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return a < b ? -1 : a > b ? 1 : 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function one(v: string, part: string): boolean {
  if (part === "*" || part === "") return true;
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(\d+\.\d+\.\d+)$/.exec(part);
  if (!m) throw new Error(`bad version range "${part}"`);
  const op = m[1] ?? "=";
  const want = m[2];
  const c = compareVersions(v, want);
  const w = parseVersion(want)!;
  const have = parseVersion(v);
  if (!have) return false;
  switch (op) {
    case ">=": return c >= 0;
    case "<=": return c <= 0;
    case ">": return c > 0;
    case "<": return c < 0;
    case "=": return c === 0;
    case "^":
      if (c < 0) return false;
      if (w[0] > 0) return have[0] === w[0];
      if (w[1] > 0) return have[0] === 0 && have[1] === w[1];
      return have[0] === 0 && have[1] === 0 && have[2] === w[2];
    case "~":
      return c >= 0 && have[0] === w[0] && have[1] === w[1];
  }
  return false;
}

export function satisfies(v: string, range: string): boolean {
  return range.trim().split(/\s+/).every((p) => one(v, p));
}

export function validRange(range: string): boolean {
  try {
    satisfies("0.0.0", range);
    return true;
  } catch {
    return false;
  }
}
