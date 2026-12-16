# Security

## Reporting a problem

**Don't open a public issue** for a security problem or a malicious mod.
Report it privately:

- Contact: TODO (Frogorian to choose a private address).
- Or, once the repo is on GitHub: the repo's **Security** tab, "Report a
  vulnerability" (TODO: turn on private vulnerability reporting).

Please include:
- what you found and where (repo, file, version, or the mod's id and version);
- how to reproduce it, if you can;
- what someone could do with it.

We'll reply, keep you posted while it's fixed, and credit you if you want.
Please give us time to fix it before you tell anyone else.

### A malicious or broken mod

Send the mod's id and version (or the zip's sha256), where you got it, and
what it does. A listed mod can be withdrawn for everyone (see "Revocation"
below). If you added the mod yourself ("Local – not reviewed"), say where it
came from.

## In scope

- Checking the mod list's signature, `seq` and revocations.
- Downloads: sha256/size checks, which URLs are used, where the game key is
  sent.
- Zip handling: zip-slip (`../` names), zip64, size limits, native libraries.
- The write guard (the Rust side only writes inside the manager's own folders).
- The updater and its signature.
- Anything that lets a web page, a mod or a share code run code in the manager.

## Not in scope

- Mods you add yourself ("Local – not reviewed"). The manager warns before the
  first one; they can do anything a program on your PC can do.
- The game key being visible in the source (it isn't a secret).
- Bugs in Sir Fallen itself. Report those to the game's developer.

## How downloads are protected

- **Mod list:** signed on the maintainer's PC (RSA-3072, PKCS#1 v1.5 with
  SHA-256). The manager checks the signature with a public key built into it,
  and refuses a list older than the newest one it has seen (`seq`), so an old
  list can't be replayed.
- **Mod zips:** the signed list gives each zip's sha256 and size. A download
  that doesn't match is deleted. The manager and the loader also check every
  zip for unsafe names and native libraries before using it.
- **Manager updates:** signed with Tauri's updater key and checked by the
  installed manager before installing.
- **Private keys** stay on the maintainer's PC, never on the server or in a
  repo. A copy of the server can't push code to anyone.
- **Revocation:** the signed list has a `revoked` section (by sha256, or by id
  and versions). Managers turn matching mods off, delete them and won't add
  them again, including local copies.
- **Game key:** the `X-Game-Key` the game and manager send only keeps casual
  visitors out. It ships inside the game, so it isn't a secret.

Mod rules: [MOD_RULES.md](../sf-mod-manager/index/MOD_RULES.md).
