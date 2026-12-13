// The mod index is signed with the mod-index key (sfmod keygen), RSA PKCS#1
// v1.5 / SHA-256 like the level editor's updates. The manager only trusts an
// index this key signed, and only runs a zip whose SHA-256 the signed index
// lists -- so whoever runs or breaks into the server still can't send anyone code.
//
// One key per edition (edition.ts): the next edition trusts the TEST key from
// public/sf-sdk/keys/mods_public.pem (`npm run set-keys` puts it here); the
// live edition trusts Frogorian's current key, so friends' managers keep working.

import { EDITION, type Edition } from "./edition.ts";
import { allowedUrl } from "./server.ts";
import { ID_RE, VERSION_RE } from "./manifest.ts";
import type { ModIndex } from "./types.ts";

// The TEST key. TODO while it says REPLACE_WITH: the test key pair
// (public/sf-sdk/keys, area A's `sfmod keygen`) didn't exist yet; once it
// does, run `npm run set-keys`. Until then the next edition shows "no mod-index key".
export const NEXT_MODS_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAraDc494ld4oy3JvopkaU
0ZPGPga31GqrrMQEdohdNfgRujkkBiFRNEv/Ayn37cQrDVk/LXQQrUTqMuW5+D1K
nFAWqCtMWrhJNrw7cHCHwJIASfoCE9nK02n0LG2QPTJH+On8pVneJ2ze1DKCVWZb
Ye0AaRNgSG8MWZQczZZZEONf3bmRgnWl6iN86L5uT54zrHGTSYoLuO3FqCFYx8Ip
dDwUXRSUKfm5qk3SufB6t7aTJvlcGFTWnETNLKnEWy0t9Vj53jNHrNSmJKLqdYsO
ug8baZ9FV+ZJZ6kHnO+WlRXw34pAjPsmFn5+69Ufavpy6pgb4yDBcq3S07r5lyg5
0LKgj1PpLiqpNGxqjLIKHk4fgAYRaZytBM12+ZMdM7cs1aMfMAT7wtBAkitKPal1
eUt9FrymTN7K6MpazY599gQP7q/atMHBVfLBVHlJPMLKFPrYjynVyJ5lKjzcS+Sv
NhomXdJKdmkzTFV72z8a3sX8O3PWBBGdIa/8TK5E0Al7AgMBAAE=
-----END PUBLIC KEY-----`;

// Frogorian's real mod-index key (the friends-test build's). Never changed by set-keys.
export const LIVE_MODS_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAsnMLDZ1wO8Qh6DiNf+/Z
Z9kJ3UFTzxwHV8BR7wWT/+EnLsCpMR5+Jlu0UV5JM+lkBGhEsnG7zjZXyyEqkvdO
Eeaon/hO0xZda4FbnfCMAENM3q8/2HijEiV9r7rmZRvikpvawA7/hdKaXMN4cjek
yOww+emXR8Ke3qH790UIVTca6Dv1U5+32oqxFNN0yHviB2mpu/T7dZ1eTSka2nag
DcRZikXWH8xhtiS0e0TCpEaKmxSpY9i5kWJ7rZZJap4XDqr3VHm1ARgmKup49oj+
j3OQiTyeF+n97hDgl/obdfrokMYcvxdmvTpknzhSxxx8ZOjURIH8IkwOp0yh4BK7
w9OqEUxdw9dfg1tt+gkaMP0Q6fqm2MHZ99zaI57eT1KLHQp1VNEf8MwY7ixZAVz3
fVLzqKYHkHJGWzxj9VdSL6UbpBxjICcoByMWOMClo0QXfP0co3lKt6ONjEdV7/rA
lVzd8sRfJ81Tz71W86otH/0ObQ3dJsFsVIcRyYCwMjX/AgMBAAE=
-----END PUBLIC KEY-----`;

export const MODS_PUBLIC_KEY_PEM = EDITION.name === "live" ? LIVE_MODS_PUBLIC_KEY_PEM : NEXT_MODS_PUBLIC_KEY_PEM;

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemBody(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, "");
  return b64ToBytes(body);
}

export function keyConfigured(pem = MODS_PUBLIC_KEY_PEM): boolean {
  return !pem.includes("REPLACE_WITH");
}

export async function verifySignature(text: string, sigB64: string, pem = MODS_PUBLIC_KEY_PEM): Promise<boolean> {
  if (!keyConfigured(pem)) return false;
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      pemBody(pem) as BufferSource,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64ToBytes(sigB64) as BufferSource, new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

/**
 * The server's {index, sig} -> the index, or an error saying why not. The
 * signature is checked over the text exactly as received (never re-serialised).
 * Format 2 (SPEC 9.2) and the friends-test format 1 are read; for v2 every
 * entry is checked (sha256, id, version, manifest v2, type) and download URLs
 * the edition doesn't allow are dropped.
 */
export async function openIndex(payload: unknown, pem = MODS_PUBLIC_KEY_PEM, ed: Edition = EDITION): Promise<ModIndex | string> {
  if (!payload || typeof payload !== "object") return "The server's answer isn't a mod list.";
  const p = payload as { index?: unknown; sig?: unknown };
  if (typeof p.index !== "string" || typeof p.sig !== "string") return "The server's answer isn't a mod list.";
  if (!keyConfigured(pem)) return "This manager has no mod-index key built in yet (MODS_PUBLIC_KEY_PEM).";
  if (!(await verifySignature(p.index, p.sig, pem))) return "The mod list isn't signed by the mod-index key; ignoring it.";
  let idx: ModIndex;
  try {
    idx = JSON.parse(p.index) as ModIndex;
  } catch {
    return "The mod list is signed but isn't valid JSON.";
  }
  if (!idx || typeof idx !== "object" || (idx.format !== 1 && idx.format !== 2) || !Array.isArray(idx.mods)) {
    return "The mod list is in a format this manager doesn't know; update the manager.";
  }
  for (const m of idx.mods) {
    if (!m || typeof m.id !== "string" || typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256) || m.manifest?.id !== m.id) {
      return `The mod list has a bad entry (${m?.id}).`;
    }
  }
  if (idx.format === 1) return idx;

  if (typeof idx.seq !== "number" || !Number.isInteger(idx.seq) || idx.seq < 0) return "The mod list has no valid seq number.";
  for (const m of idx.mods) {
    const type = m.type ?? "code";
    // id and version become a path (mods\<id>\<version>.zip)
    if (!ID_RE.test(m.id) || typeof m.version !== "string" || !VERSION_RE.test(m.version)) return `The mod list has a bad entry (${m.id} ${m.version}).`;
    if (m.manifest.version !== m.version || m.manifest.manifest !== 2 || (m.manifest.type ?? "code") !== type || (type !== "code" && type !== "pack")) {
      return `The mod list has a bad entry (${m.id} ${m.version}).`;
    }
    if (typeof m.size !== "number" || m.size < 0) return `The mod list has a bad entry (${m.id} ${m.version}: size).`;
    m.urls = (Array.isArray(m.urls) ? m.urls : []).filter((u) => typeof u === "string" && allowedUrl(u, ed));
  }
  // every field a revocation has must be text (revoke.ts compares them as text)
  const textOrNone = (v: unknown) => v === undefined || typeof v === "string";
  idx.revoked = (Array.isArray(idx.revoked) ? idx.revoked : []).filter(
    (r) => r && typeof r === "object" && typeof r.reason === "string" && textOrNone(r.sha256) && textOrNone(r.id) && textOrNone(r.version) && textOrNone(r.versions),
  );
  idx.retired = (Array.isArray(idx.retired) ? idx.retired : []).filter((r) => r && typeof r.id === "string");
  return idx;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
