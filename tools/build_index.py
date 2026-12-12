#!/usr/bin/env python3
"""Build and sign the mod index (SPEC 10.5).

    python3 tools/build_index.py --key PATH [--out site/index-v2.json]
    python3 tools/build_index.py --check

Frogorian runs this on his own PC with the private key. CI never has the key: it
only checks the signature (tools/validate.py).

What goes in: every reviewed version in mods/*.json (reviewed_by names are in
reviewers.json), except placeholders ("todo") and revoked builds. For the same
id and version only the newest build (last in the file) is listed. Plus the
revoked and retired lists from revoked.json.

seq is the old file's seq + 1, so managers refuse an older list.
"""

import argparse
import datetime
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "scanner"))

import indexlib  # noqa: E402
from indexlib import JsonError  # noqa: E402

try:
    import sfscan  # noqa: E402
    SCANNER_VERSION = sfscan.VERSION
except Exception:  # pragma: no cover - the scanner sits next to us in this repo
    SCANNER_VERSION = "unknown"

DEFAULT_OUT = os.path.join("site", "index-v2.json")


def read_mod_files(root):
    """{id: mod file object} for mods/*.json. Raises JsonError."""
    out = {}
    d = os.path.join(root, "mods")
    if not os.path.isdir(d):
        return out
    for name in sorted(os.listdir(d)):
        if not name.endswith(".json"):
            continue
        out[name[:-5]] = indexlib.load_json(os.path.join(d, name))
    return out


def is_reviewed(v, reviewers):
    rb = v.get("reviewed_by") or []
    return bool(rb) and all(r in reviewers for r in rb) and indexlib.is_date(v.get("reviewed_at", ""))


def collect(root):
    """The index object without seq and generated, and notes about what was left out."""
    mods = read_mod_files(root)
    rev = indexlib.load_json(os.path.join(root, "revoked.json"))
    reviewers = set(indexlib.load_json(os.path.join(root, "reviewers.json")))
    revoked = rev.get("revoked", [])
    notes = []
    entries = {}
    for mid, mf in sorted(mods.items()):
        if mid == "core":
            notes.append("core: never listed (it ships in the manager)")
            continue
        for v in mf.get("versions", []):
            ver = v.get("version")
            label = "%s %s (%s)" % (mid, ver, (v.get("sha256") or "?")[:12])
            if v.get("todo"):
                notes.append("%s: placeholder, left out (%s)" % (label, v["todo"]))
                continue
            if not is_reviewed(v, reviewers):
                notes.append("%s: not reviewed yet, left out" % label)
                continue
            r = indexlib.is_revoked(revoked, mid, ver, v.get("sha256"))
            if r:
                notes.append("%s: revoked (%s), left out" % (label, r.get("reason")))
                continue
            entries[(mid, ver)] = {   # later builds of the same version replace earlier ones
                "id": mid,
                "version": ver,
                "type": mf.get("type", "code"),
                "sha256": v["sha256"],
                "size": v["size"],
                "urls": list(v["urls"]),
                "source": {"repo": mf["repo"], "commit": v["commit"], "tag": v["tag"]},
                "manifest": v["manifest"],
                "changelog": v.get("changelog", ""),
                "reviewed_by": list(v["reviewed_by"]),
                "reviewed_at": v["reviewed_at"],
                "scan": {"scanner": SCANNER_VERSION, "allowed": [a["key"] for a in v.get("scan_allow", [])]},
            }
    ordered = sorted(entries.values(), key=lambda e: (e["id"], indexlib.parse_version(e["version"])))
    index = {"format": 2, "mods": ordered, "revoked": revoked, "retired": rev.get("retired", [])}
    return index, notes


def previous_seq(path):
    if not os.path.isfile(path):
        return 0
    try:
        wrapper = indexlib.load_json(path)
        return int(json.loads(wrapper["index"])["seq"])
    except (JsonError, KeyError, ValueError, TypeError) as e:
        raise SystemExit("build_index: can't read the old %s to get its seq: %s" % (path, e))


def build_signed(root, key, out, pubkey=None, generated=None):
    index, notes = collect(root)
    index["seq"] = previous_seq(out) + 1
    index["generated"] = generated or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    errs = indexlib.Schema("index.v2.schema.json").errors(index)
    if errs:
        raise SystemExit("build_index: the built index doesn't match its schema:\n  " + "\n  ".join(errs))
    text = indexlib.canonical(index)
    sig = indexlib.openssl_sign(key, text.encode("utf-8"))
    if pubkey:
        with open(pubkey, "r", encoding="utf-8") as f:
            pem = f.read()
        if not indexlib.rsa_verify(pem, text.encode("utf-8"), sig):
            raise SystemExit("build_index: the signature doesn't verify with %s. Wrong key?" % pubkey)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps({"index": text, "sig": sig}, indent=2) + "\n")
    os.replace(tmp, out)
    return index, notes


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build and sign site/index-v2.json.")
    ap.add_argument("--key", help="private key (PEM). Frogorian's own PC only; agents use a test key")
    ap.add_argument("--out", help="output file (default site/index-v2.json)")
    ap.add_argument("--root", default=os.path.dirname(HERE), help="the index repo (default: this one)")
    ap.add_argument("--pubkey", help="public key to check the signature with (default keys/index_public.pem if it exists)")
    ap.add_argument("--generated", help="fixed 'generated' time (YYYY-MM-DDTHH:MM:SSZ), for tests")
    ap.add_argument("--check", action="store_true", help="build without signing and print it")
    a = ap.parse_args(argv)
    try:
        if a.check:
            index, notes = collect(a.root)
            print(json.dumps(index, indent=2, sort_keys=True))
            for n in notes:
                print("note: " + n, file=sys.stderr)
            return 0
        if not a.key:
            ap.error("--key is required (or use --check)")
        out = a.out or os.path.join(a.root, DEFAULT_OUT)
        pub = a.pubkey
        if pub is None:
            p = os.path.join(a.root, "keys", "index_public.pem")
            pub = p if os.path.isfile(p) else None
            if pub is None:
                print("warning: keys/index_public.pem is missing; the signature is not checked", file=sys.stderr)
        index, notes = build_signed(a.root, a.key, out, pub, a.generated)
    except (JsonError, RuntimeError) as e:
        print("build_index: %s" % e, file=sys.stderr)
        return 2
    for n in notes:
        print("note: " + n)
    print("Signed %s: seq %d, %d build(s): %s" % (
        out, index["seq"], len(index["mods"]),
        ", ".join("%s %s" % (m["id"], m["version"]) for m in index["mods"]) or "none"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
