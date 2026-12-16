# this index

The curated list of Sir Fallen mods. The Sir Fallen Mod Manager reads the
signed list (`site/index-v2.json`).

The list is **fully curated**: a mod is listed only when a reviewer has read
its code and merged its pull request here. Frogorian reviews everything for now;
trusted reviewers may join later (`reviewers.json`, `.github/CODEOWNERS`).
Anyone can still use an unlisted mod by adding it to the manager by hand; it
shows as "Local – not reviewed".

- The rules every listed mod follows: [MOD_RULES.md](MOD_RULES.md)
- Add or update a mod: [SUBMITTING.md](SUBMITTING.md)
- Artists: make a resource pack (new pictures, sounds, fonts; no code):
  [MAKING_A_PACK.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/docs/MAKING_A_PACK.md).
- Review a mod: [REVIEWING.md](REVIEWING.md)
- Change the index itself (tools, scanner, schemas): [CONTRIBUTING.md](CONTRIBUTING.md)
- Report a malicious mod or a security problem: [SECURITY.md](SECURITY.md)
- Formats: the schemas in `schema/`; the mod format and SF API: [sf-sdk/docs/SPEC.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/docs/SPEC.md).

## What is here

| Path | What |
|---|---|
| `mods/<id>.json` | One file per mod: its versions, zips, checksums, review. |
| `revoked.json` | Withdrawn builds. A mod taken out of `mods/` leaves players' profiles and its download is deleted. |
| `reviewers.json` | Who may sign off. |
| `index.config.json` | `same_version_rebuilds` (true until the public release), download limits. |
| `schema/` | JSON Schemas: manifest v2, mod file, index v2, revoked. |
| `scanner/` | The mod scanner, `sfscan` ([its README](scanner/README.md)). |
| `tools/validate.py` | Every CI check. |
| `tools/build_index.py` | Builds and signs `site/index-v2.json` (Frogorian, on their own PC). |
| `keys/index_public.pem` | The public key the signed list must verify with (test key for now). |
| `site/index-v2.json` | The signed list. Not made yet. |
| `tests/` | Unit tests (stdlib `unittest`). |
| `.github/` | CI workflow (`workflows/validate.yml`), pull request template, CODEOWNERS. |

## How a mod gets listed

1. The author tags a release in the mod's own repo and attaches the zip.
2. The author opens a pull request here adding or updating `mods/<id>.json`.
3. CI downloads the zip, checks it against the entry and runs the scanner.
   On pull requests it uses the base branch's tools, so a PR can't change the
   checks to pass itself.
4. A reviewer reads the mod's code, adds `scan_allow` entries for findings they
   accept, sets `reviewed_by` and `reviewed_at`, and merges. The merge is the
   sign-off.
5. Frogorian builds and signs a new `site/index-v2.json` on their own PC. The private key
   never goes to GitHub.

To pull a mod: add it to `revoked.json` and sign a new list. Managers turn it
off and delete it.

## Run

Windows has no Python here; use WSL.

```
wsl.exe -e python3 -m unittest discover -s tests
wsl.exe -e python3 tools/validate.py --offline
wsl.exe -e python3 tools/validate.py --zips <folder with the zips>
wsl.exe -e python3 tools/build_index.py --check
wsl.exe -e python3 tools/build_index.py --key <private key>
wsl.exe -e python3 scanner/sfscan.py <zip or mod folder>
```

## Status (2026-12-12)

- The four entries in `mods/` (Frogorian's mods) are
  placeholders (`"todo"`): the mod repos and releases don't exist on GitHub
  yet. They are never put in the signed list. Their manifests match the
  converted v2 manifests in `public/mods/<id>/`. Level Editor's two
  `net.http` allow entries are pending Frogorian's sign-off (see REVIEWING.md).
- `keys/index_public.pem` is a copy of the **test** key
  `sf-sdk/keys/mods_public.pem` (made by `sfmod keygen`). At launch it becomes
  Frogorian's real public key, in a commit of their own.
- The CI workflow is written but has never run (no GitHub repo yet).
- `.github/CODEOWNERS` (at the repo root): Frogorian (`@jrkernan`) reviews every
  change to `index/` and `.github/`.
- Repo: https://github.com/sir-fallen-modded/sf-mod-manager (this folder is `index/`).

## Licence

MIT. See [LICENSE](LICENSE). Each listed mod has its own licence, given in its
manifest.
