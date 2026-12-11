import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import type { Available, ModManifest } from "../src/core/types.ts";

// --- helpers ----------------------------------------------------------------
export function makeZip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = enc.encode(text);
    const comp = deflateRawSync(data);
    const nameB = enc.encode(name);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(8, 8, true);
    lh.setUint32(18, comp.length, true);
    lh.setUint32(22, data.length, true);
    lh.setUint16(26, nameB.length, true);
    const local = new Uint8Array([...new Uint8Array(lh.buffer), ...nameB, ...comp]);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(10, 8, true);
    ch.setUint32(20, comp.length, true);
    ch.setUint32(24, data.length, true);
    ch.setUint16(28, nameB.length, true);
    ch.setUint32(42, offset, true);
    centrals.push(new Uint8Array([...new Uint8Array(ch.buffer), ...nameB]));
    locals.push(local);
    offset += local.length;
  }
  const cd = centrals.reduce((a, b) => new Uint8Array([...a, ...b]), new Uint8Array());
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, centrals.length, true);
  eocd.setUint16(10, centrals.length, true);
  eocd.setUint32(12, cd.length, true);
  eocd.setUint32(16, offset, true);
  return new Uint8Array([...locals.reduce((a, b) => new Uint8Array([...a, ...b]), new Uint8Array()), ...cd, ...new Uint8Array(eocd.buffer)]);
}

export function man(id: string, version: string, extra: Partial<ModManifest> = {}): ModManifest {
  return { id, name: id.toUpperCase(), version, description: "", ...extra };
}
export function av(m: ModManifest): Available {
  return { id: m.id, version: m.version, sha256: createHash("sha256").update(m.id + m.version).digest("hex"), manifest: m, source: "index" };
}

