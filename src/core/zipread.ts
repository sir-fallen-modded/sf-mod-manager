// Just enough of the zip format to read a mod's manifest out of its zip
// (central directory; stored or deflated entries). No zip64: mod zips are small.

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  /** Upper byte of "version made by": 3 = Unix (then externalAttr >>> 16 is the file mode). */
  madeBy: number;
  externalAttr: number;
}

/** True if the zip uses zip64 (mod zips must not, SPEC 1.6). */
export function isZip64(buf: Uint8Array): boolean {
  const eocd = findEocd(buf);
  if (eocd < 0) return false;
  if (eocd >= 20 && u32(buf, eocd - 20) === 0x07064b50) return true; // zip64 end locator
  return u16(buf, eocd + 8) === 0xffff || u16(buf, eocd + 10) === 0xffff || u32(buf, eocd + 12) === 0xffffffff || u32(buf, eocd + 16) === 0xffffffff;
}

function findEocd(buf: Uint8Array): number {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (u32(buf, i) === 0x06054b50) return i;
  }
  return -1;
}

function u16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

export function listZip(buf: Uint8Array): ZipEntry[] {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error("not a zip file");
  const count = u16(buf, eocd + 10);
  let p = u32(buf, eocd + 16);
  const out: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || u32(buf, p) !== 0x02014b50) throw new Error("broken zip directory");
    const madeBy = buf[p + 5];
    const attr = u32(buf, p + 38);
    const method = u16(buf, p + 10);
    const csize = u32(buf, p + 20);
    const size = u32(buf, p + 24);
    const nlen = u16(buf, p + 28);
    const xlen = u16(buf, p + 30);
    const clen = u16(buf, p + 32);
    const off = u32(buf, p + 42);
    out.push({ name: dec.decode(buf.subarray(p + 46, p + 46 + nlen)), method, compressedSize: csize, size, localOffset: off, madeBy, externalAttr: attr });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function readZipEntry(buf: Uint8Array, name: string): Promise<Uint8Array | null> {
  const e = listZip(buf).find((x) => x.name === name);
  if (!e) return null;
  const p = e.localOffset;
  if (u32(buf, p) !== 0x04034b50) throw new Error("broken zip entry");
  const start = p + 30 + u16(buf, p + 26) + u16(buf, p + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return data.slice();
  if (e.method === 8) return inflateRaw(data);
  throw new Error(`zip method ${e.method} not supported`);
}

/** The manifest inside a mod zip (sfmods/<id>/manifest.json). */
export async function zipManifest(buf: Uint8Array): Promise<Record<string, unknown> | null> {
  const entry = listZip(buf).find((x) => /^sfmods\/[a-z][a-z0-9_]*\/manifest\.json$/.test(x.name));
  if (!entry) return null;
  const bytes = await readZipEntry(buf, entry.name);
  if (!bytes) return null;
  const m = JSON.parse(new TextDecoder().decode(bytes));
  return m && typeof m === "object" ? m : null;
}
