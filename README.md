# sf-mods-index

The curated list of Sir Fallen mods. Only mods Frogorian has reviewed and merged
are listed. The Sir Fallen Mod Manager reads the signed list
(`site/index-v2.json`).

- Add or update a mod: [SUBMITTING.md](SUBMITTING.md)
- Review a mod: [REVIEWING.md](REVIEWING.md)
- Formats: `SPEC.md` sections 9 to 11 in the workspace.

## What is here

| Path | What |
|---|---|
| `mods/<id>.json` | One file per mod: its versions, zips, checksums, review. |
| `revoked.json` | Withdrawn builds and retired ids. |
| `reviewers.json` | Who may sign off. |
| `index.config.json` | `same_version_rebuilds` (true until the public release), download limits. |
| `schema/` | JSON Schemas: manifest v2, mod file, index v2, revoked. |
| `scanner/` | The mod scanner, `sfscan` ([its README](scanner/README.md)). |
| `tools/validate.py` | Every CI check. |
| `tools/build_index.py` | Builds and signs `site/index-v2.json` (Frogorian, on his PC). |
| `keys/index_public.pem` | The public key the signed list must verify with (test key for now). |
| `site/index-v2.json` | The signed list. Not made yet. |
| `tests/` | Unit tests (stdlib `unittest`). |

## Run

Windows has no Python here; use WSL.

```
wsl.exe -e python3 -m unittest discover -s tests
wsl.exe -e python3 tools/validate.py --offline
wsl.exe -e python3 tools/validate.py --zips <folder with the zips>
wsl.exe -e python3 tools/build_index.py --check
wsl.exe -e python3 tools/build_index.py --key <private key>
```

## Status (2026-12-11)

- The five entries in `mods/` are placeholders (`"todo"`): the mod repos and
  releases don't exist on GitHub yet. They are never put in the signed list.
- `keys/index_public.pem` is a copy of the **test** key
  `sf-sdk/keys/mods_public.pem` (made by `sfmod keygen`). At launch it becomes
  Frogorian's real public key, in a commit of his own.
- The CI workflow is written but has never run (no GitHub repo yet).

## Licence

MIT. See [LICENSE](LICENSE).
