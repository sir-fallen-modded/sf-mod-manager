#!/usr/bin/env python3
"""Everything CI checks on the index repo (SPEC 10.4).

    python3 tools/validate.py [--base REF | --base-dir DIR] [--zips DIR | --offline]
                              [--default-branch] [--summary FILE]

  --base REF       compare with this git ref (a PR's base branch)
  --base-dir DIR   compare with a folder holding the base files (tests)
  --zips DIR       don't download: take <sha256>.zip or <id>-<version>.zip from DIR
  --offline        don't download at all (zip checks are skipped with a warning)
  --default-branch strict mode for the default branch: unreviewed versions fail

Exit 0 = passed, 1 = failed, 2 = couldn't run.

Checks (numbers as in SPEC 10.4):
 1. JSON parses (no duplicate keys) and matches the schemas; file name = id.
 2. Merged version objects only change urls / scan_allow / reviewed_by /
    reviewed_at; versions are only appended; mod files are never deleted.
 3. Version order; equal versions only as same-version rebuilds.
 4. New or changed versions: download (HTTPS, size cap, timeout), size and
    sha256, zip safety, manifest in the zip = manifest in the entry.
 5. Scanner; errors not covered by scan_allow fail.
 6. Packs: the scanner's pack rules.
 7. Ids: not core, not retired, not revoked for every version, no duplicates.
    Revocation list sanity.
 8. site/index-v2.json: signature and content.
 9. Reviewed: reviewed_by names are in reviewers.json.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "scanner"))

import indexlib  # noqa: E402
from indexlib import JsonError  # noqa: E402
import build_index  # noqa: E402
import sfscan  # noqa: E402


class Report:
    def __init__(self):
        self.errors = []
        self.warnings = []
        self.notes = []

    def err(self, where, msg):
        self.errors.append("%s: %s" % (where, msg))

    def warn(self, where, msg):
        self.warnings.append("%s: %s" % (where, msg))

    def note(self, where, msg):
        self.notes.append("%s: %s" % (where, msg))

    def text(self):
        out = []
        for e in self.errors:
            out.append("ERROR " + e)
        for w in self.warnings:
            out.append("WARN  " + w)
        for n in self.notes:
            out.append("note  " + n)
        out.append("validate: %d error(s), %d warning(s)" % (len(self.errors), len(self.warnings)))
        return "\n".join(out)

    def markdown(self):
        out = ["## Index checks", ""]
        out.append("**%s**: %d error(s), %d warning(s)" % (
            "FAILED" if self.errors else "Passed", len(self.errors), len(self.warnings)))
        for title, items in (("Errors", self.errors), ("Warnings", self.warnings), ("Notes", self.notes)):
            if items:
                out += ["", "### " + title, ""] + ["- `%s`" % i.replace("`", "'") for i in items]
        return "\n".join(out) + "\n"


# ---------------------------------------------------------------------------
# Reading the repo now and at the base
# ---------------------------------------------------------------------------

class Tree:
    """Files of the index repo: {relative path: text}."""

    def __init__(self, files):
        self.files = files

    @classmethod
    def from_dir(cls, root):
        files = {}
        for rel in ("revoked.json", "reviewers.json", "index.config.json", "site/index-v2.json",
                    "keys/index_public.pem"):
            p = os.path.join(root, *rel.split("/"))
            if os.path.isfile(p):
                with open(p, "r", encoding="utf-8") as f:
                    files[rel] = f.read()
        md = os.path.join(root, "mods")
        if os.path.isdir(md):
            for name in sorted(os.listdir(md)):
                p = os.path.join(md, name)
                if os.path.isfile(p):
                    with open(p, "r", encoding="utf-8", errors="replace") as f:
                        files["mods/" + name] = f.read()
                else:
                    files["mods/" + name + "/"] = ""
        return cls(files)

    @classmethod
    def from_git(cls, root, ref):
        def git(*args):
            p = subprocess.run(["git", "-C", root] + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            if p.returncode != 0:
                raise RuntimeError("git %s failed: %s" % (" ".join(args), p.stderr.decode(errors="replace").strip()))
            return p.stdout.decode("utf-8", errors="replace")
        names = [n for n in git("ls-tree", "-r", "--name-only", ref).splitlines()
                 if n.startswith("mods/") or n in ("revoked.json", "reviewers.json", "index.config.json",
                                                   "site/index-v2.json", "keys/index_public.pem")]
        # "ref:./name": relative to root, which may be a folder inside the repo (index/).
        return cls({n: git("show", "%s:./%s" % (ref, n)) for n in names})

    def mod_files(self):
        return {k[5:-5]: v for k, v in self.files.items() if k.startswith("mods/") and k.endswith(".json")}


# ---------------------------------------------------------------------------
# Downloads
# ---------------------------------------------------------------------------

class FetchError(Exception):
    pass


class _HttpsOnlyRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.lower().startswith("https://"):
            raise FetchError("redirect to a non-HTTPS URL: %s" % newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url, max_bytes, timeout):
    """The file at url as bytes. HTTPS only, at most max_bytes."""
    if not url.lower().startswith("https://"):
        raise FetchError("not HTTPS")
    opener = urllib.request.build_opener(_HttpsOnlyRedirect)
    req = urllib.request.Request(url, headers={"User-Agent": "sf-mods-index-validate/1"})
    try:
        with opener.open(req, timeout=timeout) as resp:
            n = resp.headers.get("Content-Length")
            if n and n.isdigit() and int(n) > max_bytes:
                raise FetchError("larger than %d bytes" % max_bytes)
            data = resp.read(max_bytes + 1)
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise FetchError(str(e))
    if len(data) > max_bytes:
        raise FetchError("larger than %d bytes" % max_bytes)
    return data


class ZipSource:
    """Where zips come from: a local folder (tests, offline), downloads, or nothing."""

    def __init__(self, zips_dir=None, offline=False, fetcher=None, max_bytes=200 << 20, timeout=30):
        self.zips_dir = zips_dir
        self.offline = offline
        self.fetcher = fetcher or download
        self.max_bytes = max_bytes
        self.timeout = timeout

    def available(self):
        return bool(self.zips_dir) or not self.offline

    def get(self, mod_id, version, sha256, url):
        if self.zips_dir:
            for name in ("%s.zip" % sha256, "%s-%s.zip" % (mod_id, version), os.path.basename(url)):
                p = os.path.join(self.zips_dir, name)
                if name and os.path.isfile(p):
                    with open(p, "rb") as f:
                        data = f.read(self.max_bytes + 1)
                    if len(data) > self.max_bytes:
                        raise FetchError("larger than %d bytes" % self.max_bytes)
                    return data
            raise FetchError("no local zip for %s %s in %s" % (mod_id, version, self.zips_dir))
        return self.fetcher(url, self.max_bytes, self.timeout)


# ---------------------------------------------------------------------------
# The checks
# ---------------------------------------------------------------------------

def _parse(rep, where, text):
    try:
        return indexlib.loads_json(text, where)
    except JsonError as e:
        rep.err(where, str(e))
        return None


def _schema_errors(rep, where, schema, value):
    errs = schema.errors(value)
    for e in errs[:20]:
        rep.err(where, "schema: " + e)
    if len(errs) > 20:
        rep.err(where, "schema: ... and %d more" % (len(errs) - 20))
    return not errs


def check_repo_files(rep, tree):
    """Config files. Returns (reviewers, config, revoked_obj)."""
    reviewers, config, revoked = [], {}, {"revoked": [], "retired": []}
    text = tree.files.get("reviewers.json")
    if text is None:
        rep.err("reviewers.json", "missing")
    else:
        v = _parse(rep, "reviewers.json", text)
        if v is not None:
            if not isinstance(v, list) or not v or not all(isinstance(x, str) and x for x in v):
                rep.err("reviewers.json", "must be a non-empty list of names")
            else:
                reviewers = v
    text = tree.files.get("index.config.json")
    if text is None:
        rep.err("index.config.json", "missing")
    else:
        v = _parse(rep, "index.config.json", text)
        if isinstance(v, dict) and isinstance(v.get("same_version_rebuilds"), bool):
            config = v
        elif v is not None:
            rep.err("index.config.json", "needs \"same_version_rebuilds\": true or false")
    text = tree.files.get("revoked.json")
    if text is None:
        rep.err("revoked.json", "missing")
    else:
        v = _parse(rep, "revoked.json", text)
        if v is not None and _schema_errors(rep, "revoked.json", indexlib.Schema("revoked.schema.json"), v):
            revoked = v
    return reviewers, config, revoked


def trusted_settings(rep, tree, base_tree, default_branch, reviewers, config):
    """On a pull request the BASE branch's reviewers.json and index.config.json
    decide, like its tools and key: otherwise a PR could add its own name as a
    reviewer (scan_allow "by", reviewed_by) or switch same-version rebuilds
    back on, and pass. A change to either file takes effect once it is merged.
    On the default branch (already merged) the files as they are decide."""
    if base_tree is None or default_branch:
        return reviewers, config
    for rel in ("reviewers.json", "index.config.json"):
        if rel in base_tree.files and base_tree.files.get(rel) != tree.files.get(rel):
            rep.warn(rel, "changed in this pull request; the checks use the base branch's copy until it "
                          "is merged. Only Frogorian changes it")
    b_reviewers, b_config, _ = check_repo_files(Report(), base_tree)
    return (b_reviewers if "reviewers.json" in base_tree.files else reviewers,
            b_config if "index.config.json" in base_tree.files else config)


def check_mod_file(rep, mid, mf, ctx):
    """Checks 1, 3, 7 and 9 for one mods/<id>.json. Returns True if usable."""
    where = "mods/%s.json" % mid
    if not indexlib.ID_RE.match(mid):
        rep.err(where, "file name must be a mod id (lowercase letters, digits, _; 2-41 chars)")
        return False
    if not _schema_errors(rep, where, ctx["mod_schema"], mf):
        return False
    if mf["id"] != mid:
        rep.err(where, "id %r is not the file name" % mf["id"])
    if mid == "core":
        rep.err(where, "Core is never listed: it ships inside the manager")
    if mid in ctx["retired"]:
        rep.err(where, "id %r is retired (%s)" % (mid, ctx["retired"][mid]))
    for r in ctx["revoked"]:
        if r.get("id") == mid and r.get("versions", "").strip() == "*":
            rep.err(where, "id %r is revoked for every version (%s)" % (mid, r.get("reason")))
    seen_versions = []
    for i, v in enumerate(mf["versions"]):
        vw = "%s versions[%d] %s" % (where, i, v["version"])
        man = v["manifest"]
        if man.get("id") != mid:
            rep.err(vw, "manifest id %r is not %r" % (man.get("id"), mid))
        if man.get("version") != v["version"]:
            rep.err(vw, "manifest version %r is not %r" % (man.get("version"), v["version"]))
        if man.get("type", "code") != mf["type"]:
            rep.err(vw, "manifest type %r is not %r" % (man.get("type", "code"), mf["type"]))
        if indexlib.norm_repo(man.get("source")) != indexlib.norm_repo(mf["repo"]):
            rep.err(vw, "manifest source %r is not the repo %r" % (man.get("source"), mf["repo"]))
        for dep, rng in (man.get("requires") or {}).items():
            try:
                indexlib.check_range(rng)
            except ValueError as e:
                rep.err(vw, "requires %s: %s" % (dep, e))
        # check 3: versions only go up; equal = same-version rebuild
        cur = indexlib.parse_version(v["version"])
        for j, (pv, psha) in enumerate(seen_versions):
            if cur < pv:
                rep.err(vw, "version is lower than versions[%d] %s" % (j, ".".join(map(str, pv))))
            elif cur == pv:
                if not ctx["config"].get("same_version_rebuilds"):
                    rep.err(vw, "same version as versions[%d]; same-version rebuilds are switched off "
                                "(index.config.json)" % j)
                elif psha == v["sha256"]:
                    rep.err(vw, "same version and same sha256 as versions[%d]" % j)
        seen_versions.append((cur, v["sha256"]))
        # sha256 unique across the whole index
        other = ctx["shas"].get(v["sha256"])
        if other and not v.get("todo"):
            rep.err(vw, "sha256 is also used by %s" % other)
        elif not v.get("todo"):
            ctx["shas"][v["sha256"]] = vw
        for a in v["scan_allow"]:
            if a["by"] not in ctx["reviewers"]:
                rep.err(vw, "scan_allow %r: by %r is not in reviewers.json" % (a["key"], a["by"]))
        # check 9
        if v.get("todo"):
            rep.warn(vw, "placeholder (todo): not checked against a zip and never put in the index")
            continue
        unknown = [r for r in v["reviewed_by"] if r not in ctx["reviewers"]]
        if unknown:
            rep.err(vw, "reviewed_by %s not in reviewers.json" % ", ".join(unknown))
        if not v["reviewed_by"] or not v["reviewed_at"]:
            msg = "not reviewed yet (reviewed_by / reviewed_at are empty)"
            (rep.err if ctx["default_branch"] else rep.warn)(vw, msg)
        r = indexlib.is_revoked(ctx["revoked"], mid, v["version"], v["sha256"])
        if r:
            rep.warn(vw, "is revoked (%s); it will be left out of the index" % r.get("reason"))
    return True


def compare_with_base(rep, mid, mf, base_mf):
    """Check 2. Returns [(index, [urls to check])] for new or changed versions."""
    where = "mods/%s.json" % mid
    todo = []
    if base_mf is None:
        return [(i, list(v["urls"])) for i, v in enumerate(mf["versions"])]
    for k in ("id", "type", "repo"):
        if base_mf.get(k) != mf.get(k):
            rep.err(where, "%s changed from %r to %r" % (k, base_mf.get(k), mf.get(k)))
    old = base_mf.get("versions", [])
    new = mf["versions"]
    if len(new) < len(old):
        rep.err(where, "versions were removed (only appending is allowed; revoke a version instead)")
    for i in range(min(len(old), len(new))):
        a, b = old[i], new[i]
        changed = sorted(k for k in set(a) | set(b) if k not in indexlib.MUTABLE_VERSION_FIELDS
                         and a.get(k) != b.get(k))
        if changed:
            rep.err("%s versions[%d]" % (where, i),
                    "merged version changed (%s); only urls, scan_allow, reviewed_by, reviewed_at may change. "
                    "Append a new version instead" % ", ".join(changed))
            continue
        added = [u for u in b.get("urls", []) if u not in a.get("urls", [])]
        if added:
            todo.append((i, added))
        elif a.get("scan_allow") != b.get("scan_allow"):
            todo.append((i, []))   # new allow list: scan the zip again
    for i in range(len(old), len(new)):
        todo.append((i, list(new[i]["urls"])))
    return todo


def check_zip(rep, mid, mf, i, urls, zsrc, ctx):
    """Checks 4, 5, 6 for one version."""
    v = mf["versions"][i]
    vw = "mods/%s.json versions[%d] %s" % (mid, i, v["version"])
    if v.get("todo"):
        return
    if not zsrc.available():
        rep.warn(vw, "offline: the zip was not downloaded or checked")
        return
    if not urls:
        urls = list(v["urls"][:1])
    good = None
    for url in urls:
        try:
            data = zsrc.get(mid, v["version"], v["sha256"], url)
        except FetchError as e:
            rep.err(vw, "download %s failed: %s" % (url, e))
            continue
        if len(data) != v["size"]:
            rep.err(vw, "%s: size is %d, entry says %d" % (url, len(data), v["size"]))
            continue
        sha = indexlib.sha256_bytes(data)
        if sha != v["sha256"]:
            rep.err(vw, "%s: sha256 is %s, entry says %s" % (url, sha, v["sha256"]))
            continue
        good = good or data
    if good is None:
        return
    with tempfile.TemporaryDirectory(prefix="sfindex-") as d:
        p = os.path.join(d, "mod.zip")
        with open(p, "wb") as f:
            f.write(good)
        try:
            mod = sfscan.read_zip(p)
        except sfscan.ScanError as e:
            rep.err(vw, "zip: %s" % e)
            return
    if mod.id != mid:
        rep.err(vw, "the zip holds sfmods/%s/, not sfmods/%s/" % (mod.id, mid))
        return
    zman = mod.manifest
    if not isinstance(zman, dict) or zman.get("manifest") != 2:
        rep.err(vw, "the zip's manifest is not v2 (\"manifest\": 2)")
        return
    for e in ctx["manifest_schema"].errors(zman)[:20]:
        rep.err(vw, "zip manifest: " + e)
    if indexlib.strip_build_fields(zman) != indexlib.strip_build_fields(v["manifest"]):
        a, b = indexlib.strip_build_fields(zman), indexlib.strip_build_fields(v["manifest"])
        diff = sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k))
        rep.err(vw, "the manifest in the zip differs from the entry's manifest (%s)" % ", ".join(diff))
    if zman.get("type", "code") != mf["type"]:
        rep.err(vw, "the zip is a %s, the entry says %s" % (zman.get("type", "code"), mf["type"]))
    # scanner (zip safety findings are 'layout' errors in the scan)
    r = sfscan.scan_mod(mod, allow=v["scan_allow"])
    ctx["scans"].append((vw, r))
    for f in r["findings"]:
        loc = f["file"] + (":%d" % f["line"] if f["line"] else "")
        if f["severity"] == "error" and not f["allowed_by"]:
            extra = " (never allowed)" if not f["allowable"] else " (add a scan_allow entry if a reviewer accepts it)"
            rep.err(vw, "scan %s %s: %s | %s | key %s%s" % (f["rule"], loc, f["msg"], f["text"], f["key"], extra))
        elif f["severity"] == "warn" and not f["allowed_by"]:
            rep.warn(vw, "scan %s %s: %s | %s" % (f["rule"], loc, f["msg"], f["text"]))
    for k in r["unused_allow"]:
        rep.warn(vw, "scan_allow %r matched nothing" % k)
    rep.note(vw, sfscan.summary_line(r))


def check_revocations(rep, revoked_obj, mods, base_revoked):
    revs = revoked_obj.get("revoked", [])
    seen = set()
    for i, r in enumerate(revs):
        where = "revoked.json revoked[%d]" % i
        key = json.dumps({k: r.get(k) for k in ("sha256", "id", "version", "versions")}, sort_keys=True)
        if key in seen:
            rep.err(where, "listed twice")
        seen.add(key)
        if "versions" in r:
            try:
                indexlib.check_range(r["versions"])
            except ValueError as e:
                rep.err(where, "versions: %s" % e)
            if r.get("id") not in mods:
                rep.warn(where, "id %r is not in mods/ (fine for a mod that was never listed)" % r.get("id"))
        if r.get("sha256"):
            hits = [(mid, v) for mid, mf in mods.items() for v in mf.get("versions", [])
                    if v.get("sha256") == r["sha256"]]
            for mid, v in hits:
                if r.get("id") and r["id"] != mid:
                    rep.err(where, "sha256 belongs to %s, not %s" % (mid, r["id"]))
                if r.get("version") and r["version"] != v.get("version"):
                    rep.err(where, "sha256 is %s %s, not version %s" % (mid, v.get("version"), r["version"]))
            if not hits:
                rep.note(where, "sha256 is not a listed build (fine for local or old builds)")
    retired = {}
    for i, r in enumerate(revoked_obj.get("retired", [])):
        if r["id"] in retired:
            rep.err("revoked.json retired[%d]" % i, "id %r listed twice" % r["id"])
        retired[r["id"]] = r.get("note", "")
    if base_revoked is not None:
        cur = {json.dumps(r, sort_keys=True) for r in revs}
        for r in base_revoked.get("revoked", []):
            if json.dumps(r, sort_keys=True) not in cur:
                rep.warn("revoked.json", "a revocation was removed or changed: %s" % json.dumps(r))
        cur_ret = {r["id"] for r in revoked_obj.get("retired", [])}
        for r in base_revoked.get("retired", []):
            if r.get("id") not in cur_ret:
                rep.err("revoked.json", "retired id %r was removed; ids stay retired forever" % r.get("id"))
    return retired


def check_site_index(rep, root, tree, base_tree, default_branch, key_path=None):
    """Check 8. key_path: the trusted public key (CI passes the base branch's)."""
    text = tree.files.get("site/index-v2.json")
    if text is None:
        rep.note("site/index-v2.json", "not there yet (Frogorian builds it with tools/build_index.py)")
        return
    base_text = base_tree.files.get("site/index-v2.json") if base_tree else None
    changed = base_tree is None or base_text != text
    where = "site/index-v2.json"
    wrapper = _parse(rep, where, text)
    if wrapper is None:
        return
    if not isinstance(wrapper, dict) or not isinstance(wrapper.get("index"), str) \
            or not isinstance(wrapper.get("sig"), str):
        rep.err(where, "must be {\"index\": \"<JSON text>\", \"sig\": \"<base64>\"}")
        return
    key_path = key_path or os.path.join(root, "keys", "index_public.pem")
    if not os.path.isfile(key_path):
        rep.err(where, "%s is missing, so the signature can't be checked" % key_path)
    else:
        with open(key_path, "r", encoding="utf-8") as f:
            pem = f.read()
        if not indexlib.rsa_verify(pem, wrapper["index"].encode("utf-8"), wrapper["sig"]):
            rep.err(where, "the signature does not verify with %s" % key_path)
    index = _parse(rep, where + " (index text)", wrapper["index"])
    if index is None:
        return
    if not _schema_errors(rep, where, indexlib.Schema("index.v2.schema.json"), index):
        return
    if indexlib.canonical(index) != wrapper["index"]:
        rep.err(where, "the index text is not in canonical form (sorted keys, no spaces)")
    try:
        built, _notes = build_index.collect(root)
    except JsonError as e:
        rep.err(where, "can't rebuild for comparison: %s" % e)
        return
    have = {k: v for k, v in index.items() if k not in ("seq", "generated")}
    if have != built:
        msg = "out of date: it differs from what `build_index.py --check` builds from the current files"
        if changed:
            rep.err(where, msg)
        else:
            (rep.err if default_branch else rep.warn)(where, msg + " (Frogorian needs to sign a new one)")
    if base_text and changed:
        try:
            old = json.loads(json.loads(base_text)["index"])
            if index["seq"] <= int(old["seq"]):
                rep.err(where, "seq %d is not higher than the base's %d" % (index["seq"], old["seq"]))
        except (ValueError, KeyError, TypeError):
            pass


def validate(root, base_tree=None, zsrc=None, default_branch=False, tree=None, key_path=None):
    rep = Report()
    tree = tree or Tree.from_dir(root)
    zsrc = zsrc or ZipSource(offline=True)
    reviewers, config, revoked_obj = check_repo_files(rep, tree)
    reviewers, config = trusted_settings(rep, tree, base_tree, default_branch, reviewers, config)
    base_revoked = None
    if base_tree is not None and "revoked.json" in base_tree.files:
        try:
            base_revoked = indexlib.loads_json(base_tree.files["revoked.json"])
        except JsonError:
            base_revoked = None

    for k in tree.files:
        if k.startswith("mods/") and not k.endswith(".json"):
            rep.err(k, "only <id>.json files belong in mods/")

    mods = {}
    for mid, text in sorted(tree.mod_files().items()):
        mf = _parse(rep, "mods/%s.json" % mid, text)
        if mf is not None:
            mods[mid] = mf
    lower = {}
    for mid in mods:
        if mid.lower() in lower:
            rep.err("mods/%s.json" % mid, "same id as mods/%s.json" % lower[mid.lower()])
        lower[mid.lower()] = mid

    retired = check_revocations(rep, revoked_obj, mods, base_revoked)
    ctx = {
        "reviewers": set(reviewers), "config": config, "revoked": revoked_obj.get("revoked", []),
        "retired": retired, "default_branch": default_branch, "shas": {}, "scans": [],
        "mod_schema": indexlib.Schema("mod-file.schema.json"),
        "manifest_schema": indexlib.Schema("manifest.v2.schema.json"),
    }
    usable = {mid: mf for mid, mf in mods.items() if check_mod_file(rep, mid, mf, ctx)}

    base_mods = {}
    if base_tree is not None:
        for mid, text in base_tree.mod_files().items():
            try:
                base_mods[mid] = indexlib.loads_json(text)
            except JsonError:
                pass
        for mid in base_mods:
            if mid not in mods:
                rep.err("mods/%s.json" % mid, "was deleted. Mod files stay; revoke versions instead")

    for mid, mf in sorted(usable.items()):
        for i, urls in compare_with_base(rep, mid, mf, base_mods.get(mid) if base_tree is not None else None):
            check_zip(rep, mid, mf, i, urls, zsrc, ctx)

    # autoload names must be unique across listed mods (newest version of each)
    names = {}
    for mid, mf in sorted(usable.items()):
        man = mf["versions"][-1]["manifest"]
        for a in man.get("autoloads", []) or []:
            if a.get("name") in names:
                rep.warn("mods/%s.json" % mid, "autoload %s is also used by %s; they can't run together"
                         % (a["name"], names[a["name"]]))
            names.setdefault(a.get("name"), mid)

    if base_tree is not None and base_tree.files.get("keys/index_public.pem") != tree.files.get("keys/index_public.pem"):
        rep.err("keys/index_public.pem", "the index key changed. Only Frogorian changes it, in a commit of their own")
    check_site_index(rep, root, tree, base_tree, default_branch, key_path)
    return rep


def main(argv=None):
    ap = argparse.ArgumentParser(description="Check the index repo (SPEC 10.4).")
    ap.add_argument("--root", default=ROOT)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--base", help="git ref to compare with (a PR's base)")
    g.add_argument("--base-dir", help="folder with the base files (tests)")
    g2 = ap.add_mutually_exclusive_group()
    g2.add_argument("--zips", help="take zips from this folder instead of downloading")
    g2.add_argument("--offline", action="store_true", help="don't download; skip zip checks")
    ap.add_argument("--default-branch", action="store_true", help="strict: unreviewed versions fail")
    ap.add_argument("--summary", help="write a Markdown summary here (default: $GITHUB_STEP_SUMMARY)")
    ap.add_argument("--trusted-key", help="public key for site/index-v2.json (default: <root>/keys/index_public.pem)")
    a = ap.parse_args(argv)
    try:
        base = None
        if a.base:
            base = Tree.from_git(a.root, a.base)
        elif a.base_dir:
            base = Tree.from_dir(a.base_dir)
        cfg = {}
        try:
            # download limits: the base branch's (trusted) settings when CI passes them
            cfg = indexlib.load_json(os.path.join(a.base_dir or a.root, "index.config.json"))
        except (JsonError, OSError):
            pass
        if not isinstance(cfg, dict):
            cfg = {}
        zsrc = ZipSource(zips_dir=a.zips, offline=a.offline,
                         max_bytes=int(cfg.get("max_download_bytes", 200 << 20)),
                         timeout=float(cfg.get("download_timeout_seconds", 30)))
        rep = validate(a.root, base, zsrc, a.default_branch, key_path=a.trusted_key)
    except (RuntimeError, OSError) as e:
        print("validate: %s" % e, file=sys.stderr)
        return 2
    print(rep.text())
    summary = a.summary or os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(rep.markdown())
    return 1 if rep.errors else 0


if __name__ == "__main__":
    sys.exit(main())
