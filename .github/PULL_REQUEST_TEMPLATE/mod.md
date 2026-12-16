<!-- Adding or updating a mod? Follow index/SUBMITTING.md. -->

## Mod

- Id:
- Version:
- Mod repo:
- Release tag / commit:

## What changed

<!-- New mod: what it does, in a few lines. Update: a short summary. -->

## Checklist (author)

- [ ] Only `index/mods/<id>.json` changes (one mod per pull request).
- [ ] New mod: one version. Update: one version object added at the end of `versions`.
- [ ] `sha256` and `size` are of the exact zip at the first URL.
- [ ] `manifest` is a copy of the zip's `sfmods/<id>/manifest.json` (`built` may be left in).
- [ ] `commit` is the full 40-character commit the zip was built from, and `tag` points at it.
- [ ] I ran the scanner on my mod: `python3 index/scanner/sfscan.py <my mod folder or zip>`.
- [ ] I left `scan_allow`, `reviewed_by` and `reviewed_at` empty (the reviewer fills them).
- [ ] If the scanner shows errors, I explained each one below.
- [ ] The mod doesn't unlock paid DLC and doesn't send runs to leaderboards it shouldn't.

## Scanner findings explained

<!-- For each error the scanner shows: what the line does and why the mod needs it.
     Example: net.http in my_mod/online.gd: downloads level lists from <server>. -->
