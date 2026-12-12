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

- A malicious mod that isn't listed but is being passed around. Its sha256 can
  be revoked, so managers refuse to add it, even as a local mod.
- A listed mod that is malicious, unlocks paid DLC, sends modded runs to Steam
  leaderboards, or breaks the [mod rules](MOD_RULES.md) in another way.
- Ways to get a mod past review: tricking `tools/validate.py`, the CI
  workflow, or the scanner (`scanner/`).
- Ways to make the scanner miss something it should catch.
- Problems with building or signing the list (`tools/build_index.py`).

## Not in scope

- The scanner not catching everything. A static scanner can't; a person reads
  every listed mod. Tell us anyway if you find a trick that hides something
  common.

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

Mod rules: [MOD_RULES.md](MOD_RULES.md).
