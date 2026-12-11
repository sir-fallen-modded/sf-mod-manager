// The mod index is signed with Frogorian's mod-index key (sir-fallen-sdk/keys,
// `sfmod keygen`), RSA PKCS#1 v1.5 / SHA-256 like the level editor's updates.
// The manager only trusts an index this key signed, and only runs a zip whose
// SHA-256 the signed index lists -- so whoever runs or breaks into the server
// still can't send anyone code.

import type { ModIndex } from "./types.ts";

// `npm run set-keys` puts keys/mods_public.pem here after `sfmod keygen`.
export const MODS_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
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

/** The server's {index, sig} -> the index, or an error saying why not. */
export async function openIndex(payload: unknown, pem = MODS_PUBLIC_KEY_PEM): Promise<ModIndex | string> {
  if (!payload || typeof payload !== "object") return "The server's answer isn't a mod list.";
  const p = payload as { index?: unknown; sig?: unknown };
  if (typeof p.index !== "string" || typeof p.sig !== "string") return "The server's answer isn't a mod list.";
  if (!keyConfigured(pem)) return "This manager has no mod-index key built in yet (MODS_PUBLIC_KEY_PEM).";
  if (!(await verifySignature(p.index, p.sig, pem))) return "The mod list isn't signed by Frogorian's key; ignoring it.";
  let idx: ModIndex;
  try {
    idx = JSON.parse(p.index) as ModIndex;
  } catch {
    return "The mod list is signed but isn't valid JSON.";
  }
  if (idx.format !== 1 || !Array.isArray(idx.mods)) return "The mod list is in a format this manager doesn't know; update the manager.";
  for (const m of idx.mods) {
    if (!/^[0-9a-f]{64}$/.test(m.sha256) || m.manifest?.id !== m.id) return `The mod list has a bad entry (${m.id}).`;
  }
  return idx;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
