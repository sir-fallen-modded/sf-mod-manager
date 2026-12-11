// Copies the TEST mod-index public key into the manager's next edition:
//   ../sf-sdk/keys/mods_public.pem -> src/core/trust.ts (NEXT_MODS_PUBLIC_KEY_PEM)
//
//   npm run set-keys
//
// Make the test key pair first (in ../sf-sdk): wsl.exe -e python3 tools/sfmod.py keygen
//
// Only the next edition's key is written (SPEC 12). The live edition keeps
// Frogorian's current mod-index key (LIVE_MODS_PUBLIC_KEY_PEM in trust.ts) and
// updater key (src-tauri/tauri.live.conf.json), so friends' managers keep
// trusting it; this script never touches either. Private keys never go into
// the manager.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pemPath = resolve(here, "../../sf-sdk/keys/mods_public.pem");
const trustPath = resolve(here, "../src/core/trust.ts");

if (!existsSync(pemPath)) {
  console.error(`No ${pemPath}. Make the test keys with: cd ..\\sf-sdk; wsl.exe -e python3 tools/sfmod.py keygen`);
  process.exit(1);
}
const pem = readFileSync(pemPath, "utf8").trim().replace(/\r\n/g, "\n");
if (!/^-----BEGIN PUBLIC KEY-----\n[\s\S]+\n-----END PUBLIC KEY-----$/.test(pem)) {
  console.error(`${pemPath} isn't a PEM public key.`);
  process.exit(1);
}
const src = readFileSync(trustPath, "utf8");
const re = /export const NEXT_MODS_PUBLIC_KEY_PEM = `[^`]*`;/;
const cur = src.match(re)?.[0] ?? "";
const next = "export const NEXT_MODS_PUBLIC_KEY_PEM = `" + pem + "`;";
if (!cur) {
  console.error("trust.ts has no NEXT_MODS_PUBLIC_KEY_PEM line.");
  process.exit(1);
}
if (src.includes("LIVE_MODS_PUBLIC_KEY_PEM = `" + pem + "`")) {
  console.error("That is the live key, not a test key. Not using it.");
  process.exit(1);
}
if (cur === next) {
  console.log("next edition mod list key: already set");
} else {
  if (!cur.includes("REPLACE_WITH")) console.log("(replacing the previous test key)");
  writeFileSync(trustPath, src.replace(re, () => next));
  console.log("next edition mod list key: set in src/core/trust.ts");
}
