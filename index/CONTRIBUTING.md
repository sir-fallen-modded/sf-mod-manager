# Contributing to the index

There are two kinds of pull request here.

## 1. Adding or updating a mod

Follow [SUBMITTING.md](SUBMITTING.md). In short:
- Your mod follows the [mod rules](MOD_RULES.md).
- The pull request changes only `mods/<id>.json`, one mod at a time.
- Leave `scan_allow`, `reviewed_by` and `reviewed_at` empty. The reviewer fills
  them.
- Explain every scanner error in the pull request template.

How review works:
- A reviewer (Frogorian for now) reads your mod's code: all of it for a new mod, the
  diff since the last listed commit for an update. CI and the scanner help;
  the reading is the real check ([REVIEWING.md](REVIEWING.md)).
- The reviewer may ask questions or for changes. Small, clear commits in your
  mod's repo get reviewed faster.
- Merging is the approval. The mod appears in managers once Frogorian signs the
  next list.

Test your mod in the game before you ask for a listing. Add it to the manager
with **Add mod folder** or **Add mod from file**. Modded play has its own save;
see "Testing in the game safely" in
[sf-sdk/CONTRIBUTING.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/CONTRIBUTING.md).

## 2. Changing the index itself

The tools, scanner, schemas, CI workflow, `reviewers.json`, `revoked.json` and
`keys/`. These get read line by line.

- Open an issue first for anything bigger than a small fix.
- Add tests in `tests/` and run them in WSL:
  `python3 -m unittest discover -s tests`.
- The scanner is copied into `sf-sdk` (`sfmod vendor-scanner`). Keep it stdlib
  only, Python 3.9 or newer.
- A new scanner trick to catch? Add a fixture that shows it and a test.
- Never change `keys/index_public.pem` in a normal pull request (CI fails it).
  Only Frogorian changes keys.
- Revocations are added, not removed. Removing one needs a
  reason in the pull request.
- If you found a way to fool the checks, report it privately first
  ([SECURITY.md](SECURITY.md)).

Commit style and the rest: [sf-sdk/CONTRIBUTING.md](https://github.com/sir-fallen-modded/sf-sdk/blob/main/CONTRIBUTING.md).
[Code of conduct](https://github.com/sir-fallen-modded/sf-sdk/blob/main/CODE_OF_CONDUCT.md).
