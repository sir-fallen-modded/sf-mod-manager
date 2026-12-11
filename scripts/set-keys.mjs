// Copies the two PUBLIC keys into the manager, after you've made the keys once:
//   - sir-fallen-sdk/keys/mods_public.pem         -> src/core/trust.ts (the mod list's signature)
//   - sir-fallen-sdk/keys/manager_updater.key.pub -> src-tauri/tauri.conf.json (the manager's own updates)
//
//   npm run set-keys
//
// The private keys stay in sir-fallen-sdk/keys and never go into the manager.
// Swapping a key that's already set would make every installed manager refuse
// your next mod list or update, so that needs --force.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const keys = resolve(here, "../../sir-fallen-sdk/keys");
const force = process.argv.includes("--force");
let failed = false;

function fail(msg) {
  console.error("  " + msg);
  failed = true;
}

// --- mod list key -> trust.ts ---
{
  const pemPath = resolve(keys, "mods_public.pem");
  const trustPath = resolve(here, "../src/core/trust.ts");
  if (!existsSync(pemPath)) {
    fail(`No ${pemPath}. Make it with: .\\sfmod.ps1 keygen  (in sir-fallen-sdk)`);
  } else {
    const pem = readFileSync(pemPath, "utf8").trim().replace(/\r\n/g, "\n");
    const src = readFileSync(trustPath, "utf8");
    const re = /export const MODS_PUBLIC_KEY_PEM = `[^`]*`;/;
    const cur = src.match(re)?.[0] ?? "";
    const next = "export const MODS_PUBLIC_KEY_PEM = `" + pem + "`;";
    if (!cur) fail("trust.ts has no MODS_PUBLIC_KEY_PEM line.");
    else if (cur === next) console.log("mod list key: already set");
    else if (!cur.includes("REPLACE_WITH") && !force) fail("trust.ts already has a different mod list key. Use --force only if you really mean to replace it.");
    else {
      writeFileSync(trustPath, src.replace(re, () => next));
      console.log("mod list key: set in src/core/trust.ts");
    }
  }
}

// --- updater key -> tauri.conf.json ---
{
  const pubPath = resolve(keys, "manager_updater.key.pub");
  const confPath = resolve(here, "../src-tauri/tauri.conf.json");
  if (!existsSync(pubPath)) {
    fail(`No ${pubPath}. Make it with: npm run tauri signer generate -- -w ..\\sir-fallen-sdk\\keys\\manager_updater.key`);
  } else {
    const pub = readFileSync(pubPath, "utf8").trim();
    const conf = JSON.parse(readFileSync(confPath, "utf8"));
    const cur = conf.plugins?.updater?.pubkey ?? "";
    if (cur === pub) console.log("updater key: already set");
    else if (!cur.startsWith("REPLACE_WITH") && !force) fail("tauri.conf.json already has a different updater key. Use --force only if you really mean to replace it.");
    else {
      conf.plugins.updater.pubkey = pub;
      writeFileSync(confPath, JSON.stringify(conf, null, 2) + "\n");
      console.log("updater key: set in src-tauri/tauri.conf.json");
    }
  }
}

process.exit(failed ? 1 : 0);
