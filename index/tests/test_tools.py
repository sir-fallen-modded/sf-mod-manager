"""Tests for tools/validate.py, tools/build_index.py and tools/indexlib.py."""

import copy
import json
import os
import shutil
import unittest

from helpers import ROOT, TempDir, manifest, write_zip, make_test_key, have_openssl

import indexlib
import build_index
import validate


def make_repo(d, mods=None, revoked=None, reviewers=("frogorian",), config=None):
    os.makedirs(os.path.join(d, "mods"), exist_ok=True)
    os.makedirs(os.path.join(d, "keys"), exist_ok=True)
    with open(os.path.join(d, "reviewers.json"), "w") as f:
        json.dump(list(reviewers), f)
    with open(os.path.join(d, "index.config.json"), "w") as f:
        json.dump(config or {"same_version_rebuilds": True}, f)
    with open(os.path.join(d, "revoked.json"), "w") as f:
        json.dump(revoked or {"revoked": []}, f)
    for mid, mf in (mods or {}).items():
        write_mod(d, mid, mf)
    return d


def write_mod(d, mid, mf):
    with open(os.path.join(d, "mods", mid + ".json"), "w") as f:
        json.dump(mf, f, indent=2)


def make_release(zdir, mid="goodmod", version="1.0.0", files=None, man=None, reviewed=True, **vextra):
    """A zip in zdir and the version object that describes it."""
    man = man or manifest(mid, version)
    files = files if files is not None else {"sfmods/%s/main.gd" % mid: "extends Node\nfunc _ready():\n\tpass\n"}
    zman = dict(man, built="2026-12-11")
    p = os.path.join(zdir, "%s-%s.zip" % (mid, version))
    sha, size = write_zip(p, files, zman)
    os.replace(p, os.path.join(zdir, sha + ".zip"))
    v = {
        "version": version, "sha256": sha, "size": size,
        "urls": ["https://github.com/example/%s/releases/download/v%s/%s-%s.zip" % (mid, version, mid, version)],
        "commit": "a" * 40, "tag": "v" + version, "manifest": man, "changelog": "First release.",
        "scan_allow": [], "reviewed_by": ["frogorian"] if reviewed else [], "reviewed_at": "2026-12-11" if reviewed else "",
    }
    v.update(vextra)
    return v


def mod_file(mid, versions, type_="code"):
    return {"id": mid, "type": type_, "repo": "https://github.com/example/%s" % mid, "versions": versions}


def run(root, base=None, zips=None, offline=False, default_branch=False):
    base_tree = validate.Tree.from_dir(base) if base else None
    zsrc = validate.ZipSource(zips_dir=zips, offline=offline and not zips)
    return validate.validate(root, base_tree, zsrc, default_branch)


def rd(path, mode="r"):
    with open(path, mode) as f:
        return f.read()


def wr(path, data, mode="w"):
    with open(path, mode) as f:
        f.write(data)


def load(path):
    return json.loads(rd(path))


def has(items, *words):
    return any(all(w in i for w in words) for i in items)


class Semver(unittest.TestCase):
    def test_ranges(self):
        cases = [("1.2.3", "*", True), ("1.2.3", "1.2.3", True), ("1.2.4", "1.2.3", False),
                 ("1.5.0", ">=1.0.0 <2.0.0", True), ("2.0.0", ">=1.0.0 <2.0.0", False),
                 ("1.9.9", "^1.2.0", True), ("2.0.0", "^1.2.0", False), ("0.2.5", "^0.2.0", True),
                 ("0.3.0", "^0.2.0", False), ("1.2.9", "~1.2.0", True), ("1.3.0", "~1.2.0", False)]
        for v, r, want in cases:
            with self.subTest(v=v, r=r):
                self.assertEqual(indexlib.satisfies(v, r), want)
        with self.assertRaises(ValueError):
            indexlib.check_range(">=1.0")

    def test_duplicate_keys_refused(self):
        with self.assertRaises(indexlib.JsonError):
            indexlib.loads_json('{"a": 1, "a": 2}')


class Schemas(unittest.TestCase):
    def test_manifest_schema(self):
        s = indexlib.Schema("manifest.v2.schema.json")
        self.assertEqual(s.errors(manifest()), [])
        bad = manifest(load_before=["modapi"])
        self.assertTrue(s.errors(bad))
        pack = manifest("crimson", type_="pack")
        self.assertEqual(s.errors(pack), [])
        self.assertTrue(s.errors(dict(pack, autoloads=[{"name": "X", "path": "res://x.gd"}])))
        self.assertTrue(s.errors(dict(pack, requires={"tas": "*"})))
        self.assertTrue(s.errors(dict(manifest(), hidden=True)))
        self.assertEqual(s.errors(dict(manifest("modapi"), hidden=True)), [])
        self.assertTrue(s.errors(dict(manifest(), id="Bad-Id")))
        self.assertTrue(s.errors(dict(manifest(), extensions=[{"target": "res://a.gd"}])))

    def test_listed_manifest_needs_licence_and_source(self):
        s = indexlib.Schema("mod-file.schema.json")
        with TempDir() as d:
            v = make_release(d)
        self.assertEqual(s.errors(mod_file("goodmod", [v])), [])
        m = copy.deepcopy(v)
        del m["manifest"]["licence"]
        self.assertTrue(s.errors(mod_file("goodmod", [m])))
        m["manifest"]["license"] = "MIT"
        self.assertEqual(s.errors(mod_file("goodmod", [m])), [])
        m2 = copy.deepcopy(v)
        m2["urls"] = ["http://example.com/x.zip"]
        self.assertTrue(s.errors(mod_file("goodmod", [m2])))

    def test_seed_entries_valid(self):
        s = indexlib.Schema("mod-file.schema.json")
        files = sorted(os.listdir(os.path.join(ROOT, "mods")))
        self.assertEqual(files, ["level_editor.json", "practice.json", "tas.json", "uncapped_fps.json"])
        for name in files:
            mf = indexlib.load_json(os.path.join(ROOT, "mods", name))
            self.assertEqual(s.errors(mf), [], name)
            self.assertTrue(mf["repo"].startswith("https://github.com/sir-fallen-modded/"), name)
            for v in mf["versions"]:
                if v.get("todo"):
                    continue
                # released: reviewed, a real zip, allow entries signed off
                self.assertEqual(v["reviewed_by"], ["frogorian"], name)
                self.assertTrue(v["reviewed_at"], name)
                self.assertNotEqual(v["sha256"], "0" * 64, name)
                self.assertTrue(v["urls"][0].startswith(mf["repo"] + "/releases/download/v%s/" % v["version"]), name)
                for a in v["scan_allow"]:
                    self.assertNotIn("PENDING", a["why"], name)

    def test_seed_manifests_match_the_mod_repos(self):
        """Each entry's manifest is the mod repo's manifest.json (plus the
        fields sfmod build adds to the zip's copy)."""
        mods = os.path.join(ROOT, "..", "mods")
        if not os.path.isdir(mods):
            self.skipTest("no workspace mods folder next to the index")
        for name in sorted(os.listdir(os.path.join(ROOT, "mods"))):
            mid = name[:-5]
            path = os.path.join(mods, mid, "manifest.json")
            if not os.path.exists(path):
                continue
            mf = indexlib.load_json(os.path.join(ROOT, "mods", name))
            want = indexlib.load_json(path)
            want["source"] = mf["repo"]
            self.assertEqual(indexlib.strip_build_fields(mf["versions"][-1]["manifest"]), indexlib.strip_build_fields(want), mid)
            self.assertEqual(mf["type"], want.get("type", "code"), mid)

    def test_revoked_schema(self):
        s = indexlib.Schema("revoked.schema.json")
        self.assertEqual(s.errors(indexlib.load_json(os.path.join(ROOT, "revoked.json"))), [])
        ok = {"revoked": [{"sha256": "a" * 64, "id": "x_mod", "version": "1.0.0", "reason": "Crashes", "at": "2026-12-12"},
                          {"id": "evil", "versions": "*", "reason": "Malware", "at": "2026-12-12"}]}
        self.assertEqual(s.errors(ok), [])
        bad = {"revoked": [{"id": "evil", "reason": "Malware", "at": "2026-12-12"}]}
        self.assertTrue(s.errors(bad))
        both = {"revoked": [{"sha256": "a" * 64, "id": "evil", "versions": "*", "reason": "x y", "at": "2026-12-12"}]}
        self.assertTrue(s.errors(both))


class Validate(unittest.TestCase):
    def setUp(self):
        self.tmp = TempDir()
        self.d = self.tmp.__enter__()
        self.root = os.path.join(self.d, "repo")
        self.zips = os.path.join(self.d, "zips")
        os.makedirs(self.zips)

    def tearDown(self):
        self.tmp.__exit__(None, None, None)

    def test_good_mod_passes(self):
        v = make_release(self.zips)
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        rep = run(self.root, zips=self.zips, default_branch=True)
        self.assertEqual(rep.errors, [], rep.text())

    def test_real_repo_passes_offline(self):
        rep = validate.validate(ROOT, None, validate.ZipSource(offline=True))
        self.assertEqual(rep.errors, [], rep.text())

    def test_file_name_and_id_rules(self):
        v = make_release(self.zips)
        make_repo(self.root, {"othername": mod_file("goodmod", [v])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "not the file name"))
        for bad in ("modapi",):
            with self.subTest(bad=bad):
                shutil.rmtree(self.root)
                vb = make_release(self.zips, bad)
                make_repo(self.root, {bad: mod_file(bad, [vb])})
                self.assertTrue(run(self.root, zips=self.zips).errors)
        shutil.rmtree(self.root)
        make_repo(self.root, {"evil": mod_file("evil", [make_release(self.zips, "evil")])},
                  revoked={"revoked": [{"id": "evil", "versions": "*", "reason": "Malware", "at": "2026-12-12"}]})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "revoked for every version"))

    def test_stray_file_in_mods(self):
        make_repo(self.root)
        with open(os.path.join(self.root, "mods", "notes.txt"), "w") as f:
            f.write("x")
        self.assertTrue(has(run(self.root, offline=True).errors, "only <id>.json"))

    def test_sha_mismatch_and_size(self):
        v = make_release(self.zips)
        v["sha256"] = "b" * 64
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        shutil.copy(os.path.join(self.zips, os.listdir(self.zips)[0]), os.path.join(self.zips, "goodmod-1.0.0.zip"))
        rep = run(self.root, zips=self.zips)
        self.assertTrue(has(rep.errors, "sha256 is"), rep.text())
        v2 = make_release(self.zips, "sizemod")
        v2["size"] += 1
        make_repo(self.root, {"goodmod": mod_file("goodmod", [make_release(self.zips)]),
                              "sizemod": mod_file("sizemod", [v2])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "size is"))

    def test_download_used_when_no_zip_dir(self):
        v = make_release(self.zips)
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        data = rd(os.path.join(self.zips, v["sha256"] + ".zip"), "rb")
        seen = []

        def fetch(url, max_bytes, timeout):
            seen.append((url, max_bytes, timeout))
            return data
        rep = validate.validate(self.root, None, validate.ZipSource(fetcher=fetch))
        self.assertEqual(rep.errors, [], rep.text())
        self.assertEqual(seen[0][0], v["urls"][0])

        def fail(url, max_bytes, timeout):
            raise validate.FetchError("404")
        rep = validate.validate(self.root, None, validate.ZipSource(fetcher=fail))
        self.assertTrue(has(rep.errors, "download", "404"))

    def test_download_refuses_http(self):
        with self.assertRaises(validate.FetchError):
            validate.download("http://example.com/x.zip", 10, 1)

    def test_manifest_mismatch(self):
        v = make_release(self.zips)
        v["manifest"] = dict(v["manifest"], description="Something else.")
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "differs", "description"))

    def test_built_and_vanilla_methods_ignored(self):
        ext = [{"target": "res://items/spring.gd", "script": "res://sfmods/goodmod/ext/items/spring.gd",
                "overrides": ["_ready"], "replaces": []}]
        man = manifest("goodmod", extensions=ext)
        zman = copy.deepcopy(man)
        zman["extensions"][0]["vanilla_methods"] = ["_ready", "_on_body_entered"]
        files = {"sfmods/goodmod/ext/items/spring.gd": 'extends "res://items/spring.gd"\nfunc _ready():\n\tsuper()\n'}
        v = make_release(self.zips, man=zman, files=files)
        v["manifest"] = man
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        rep = run(self.root, zips=self.zips)
        self.assertEqual(rep.errors, [], rep.text())

    def test_source_must_equal_repo(self):
        v = make_release(self.zips, man=manifest("goodmod", source="https://github.com/someone/else"))
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "manifest source"))

    def test_scanner_errors_and_allow(self):
        files = {"sfmods/netmod/net.gd": "extends Node\nfunc _ready():\n\tvar h = HTTPRequest.new()\n"}
        v = make_release(self.zips, "netmod", files=files)
        make_repo(self.root, {"netmod": mod_file("netmod", [v])})
        rep = run(self.root, zips=self.zips)
        self.assertTrue(has(rep.errors, "scan net.http"), rep.text())
        v["scan_allow"] = [{"key": "net.http:sfmods/netmod/*", "by": "frogorian", "why": "Talks to its own server"}]
        write_mod(self.root, "netmod", mod_file("netmod", [v]))
        rep = run(self.root, zips=self.zips)
        self.assertEqual(rep.errors, [], rep.text())
        v["scan_allow"][0]["by"] = "stranger"
        write_mod(self.root, "netmod", mod_file("netmod", [v]))
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "not in reviewers.json"))

    def test_pr_cant_change_its_own_reviewers_or_config(self):
        # A PR that adds its own name to reviewers.json and uses it in scan_allow
        # still fails: on a PR the base branch's reviewers.json decides.
        files = {"sfmods/netmod/net.gd": "extends Node\nfunc _ready():\n\tvar h = HTTPRequest.new()\n"}
        v = make_release(self.zips, "netmod", files=files,
                         scan_allow=[{"key": "net.http:sfmods/netmod/*", "by": "stranger", "why": "trust me"}])
        base = os.path.join(self.d, "base")
        make_repo(base)
        make_repo(self.root, {"netmod": mod_file("netmod", [v])}, reviewers=("frogorian", "stranger"))
        rep = run(self.root, base=base, zips=self.zips)
        self.assertTrue(has(rep.errors, "not in reviewers.json"), rep.text())
        self.assertTrue(has(rep.warnings, "reviewers.json", "base branch's copy"), rep.text())
        # Once merged (default branch), the merged reviewers.json decides.
        v["reviewed_by"] = ["frogorian"]
        write_mod(self.root, "netmod", mod_file("netmod", [v]))
        rep = run(self.root, base=base, zips=self.zips, default_branch=True)
        self.assertFalse(has(rep.errors, "not in reviewers.json"), rep.text())
        # Same for index.config.json: a PR can't switch same-version rebuilds on.
        a = make_release(self.zips)
        b = make_release(self.zips, files={"sfmods/goodmod/main.gd": "extends Node\n# rebuilt\nvar x = 1\n"})
        shutil.rmtree(base)
        shutil.rmtree(self.root)
        make_repo(base, {"goodmod": mod_file("goodmod", [a])}, config={"same_version_rebuilds": False})
        make_repo(self.root, {"goodmod": mod_file("goodmod", [a, b])}, config={"same_version_rebuilds": True})
        rep = run(self.root, base=base, zips=self.zips)
        self.assertTrue(has(rep.errors, "same-version rebuilds are switched off"), rep.text())
        self.assertTrue(has(rep.warnings, "index.config.json", "base branch's copy"), rep.text())

    def test_never_allowable_fails_even_with_allow(self):
        files = {"sfmods/dlcmod/x.gd": 'extends Node\nfunc _ready():\n\tStats.save_data["phoenix_dlc"] = true\n'}
        v = make_release(self.zips, "dlcmod", files=files,
                         scan_allow=[{"key": "dlc:*", "by": "frogorian", "why": "please"}])
        make_repo(self.root, {"dlcmod": mod_file("dlcmod", [v])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "scan dlc", "never allowed"))

    def test_pack_rules(self):
        man = manifest("crimson", type_="pack")
        v = make_release(self.zips, "crimson", man=man, files={"sfpacks/crimson/a.gd": "extends Node\n"})
        make_repo(self.root, {"crimson": mod_file("crimson", [v], type_="pack")})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "pack.file"))

    def test_zip_must_hold_this_mod(self):
        v = make_release(self.zips, "goodmod", man=manifest("other_mod"),
                         files={"sfmods/other_mod/a.gd": "extends Node\n"})
        v["manifest"] = manifest("goodmod")
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "holds sfmods/other_mod/"))

    def test_version_order(self):
        v1 = make_release(self.zips, version="1.1.0")
        v0 = make_release(self.zips, version="1.0.0", files={"sfmods/goodmod/b.gd": "extends Node\n"})
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v1, v0])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "lower than"))

    def test_same_version_rebuilds(self):
        a = make_release(self.zips)
        b = make_release(self.zips, files={"sfmods/goodmod/main.gd": "extends Node\n# rebuilt\nvar x = 1\n"})
        make_repo(self.root, {"goodmod": mod_file("goodmod", [a, b])})
        self.assertEqual(run(self.root, zips=self.zips).errors, [])
        shutil.rmtree(self.root)
        make_repo(self.root, {"goodmod": mod_file("goodmod", [a, b])}, config={"same_version_rebuilds": False})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "same-version rebuilds are switched off"))
        shutil.rmtree(self.root)
        make_repo(self.root, {"goodmod": mod_file("goodmod", [a, copy.deepcopy(a)])})
        self.assertTrue(has(run(self.root, zips=self.zips).errors, "same version and same sha256"))

    def test_review_needed_on_default_branch(self):
        v = make_release(self.zips, reviewed=False)
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        rep = run(self.root, zips=self.zips)
        self.assertEqual(rep.errors, [])
        self.assertTrue(has(rep.warnings, "not reviewed yet"))
        self.assertTrue(has(run(self.root, zips=self.zips, default_branch=True).errors, "not reviewed yet"))

    def base_and_head(self, base_mods, head_mods, base_revoked=None, head_revoked=None):
        base = os.path.join(self.d, "base")
        make_repo(base, base_mods, revoked=base_revoked)
        make_repo(self.root, head_mods, revoked=head_revoked)
        return base

    def test_merged_versions_frozen(self):
        v = make_release(self.zips)
        changed = dict(v, changelog="Rewritten history.")
        base = self.base_and_head({"goodmod": mod_file("goodmod", [v])}, {"goodmod": mod_file("goodmod", [changed])})
        self.assertTrue(has(run(self.root, base=base, zips=self.zips).errors, "merged version changed", "changelog"))

    def test_placeholder_may_change_until_filled_in(self):
        ph = make_release(self.zips, todo="placeholder")
        ph2 = dict(ph, changelog="Teleport mode is on N now.")
        base = self.base_and_head({"goodmod": mod_file("goodmod", [ph])}, {"goodmod": mod_file("goodmod", [ph2])})
        self.assertFalse(has(run(self.root, base=base, zips=self.zips).errors, "merged version changed"))
        filled = make_release(self.zips)
        base = self.base_and_head({"goodmod": mod_file("goodmod", [ph])}, {"goodmod": mod_file("goodmod", [filled])})
        rep = run(self.root, base=base, zips=self.zips)
        self.assertFalse(has(rep.errors, "merged version changed"), rep.text())
        self.assertEqual(len([n for n in rep.notes if "sfscan" in n]), 1)   # checked like a new version

    def test_mutable_fields_and_append(self):
        v = make_release(self.zips)
        v2 = dict(v, urls=v["urls"] + ["https://mirror.example/goodmod.zip"], reviewed_at="2026-12-12")
        new = make_release(self.zips, version="1.0.1", files={"sfmods/goodmod/c.gd": "extends Node\n"})
        base = self.base_and_head({"goodmod": mod_file("goodmod", [v])}, {"goodmod": mod_file("goodmod", [v2, new])})
        rep = run(self.root, base=base, zips=self.zips)
        self.assertEqual(rep.errors, [], rep.text())
        self.assertEqual(len([n for n in rep.notes if "sfscan" in n]), 2)

    def test_only_new_versions_checked(self):
        v = make_release(self.zips)
        os.remove(os.path.join(self.zips, v["sha256"] + ".zip"))   # old zip gone: not needed
        new = make_release(self.zips, version="1.0.1", files={"sfmods/goodmod/c.gd": "extends Node\n"})
        base = self.base_and_head({"goodmod": mod_file("goodmod", [v])}, {"goodmod": mod_file("goodmod", [v, new])})
        rep = run(self.root, base=base, zips=self.zips)
        self.assertEqual(rep.errors, [], rep.text())

    def test_versions_removed_or_file_deleted(self):
        a = make_release(self.zips)
        b = make_release(self.zips, version="1.0.1", files={"sfmods/goodmod/c.gd": "extends Node\n"})
        base = self.base_and_head({"goodmod": mod_file("goodmod", [a, b])}, {"goodmod": mod_file("goodmod", [a])})
        self.assertTrue(has(run(self.root, base=base, zips=self.zips).errors, "versions were removed"))
        shutil.rmtree(self.root)
        make_repo(self.root, {})
        self.assertTrue(has(run(self.root, base=base, zips=self.zips).errors, "was deleted"))

    def test_revocation_sanity(self):
        v = make_release(self.zips)
        rev = {"revoked": [
            {"sha256": v["sha256"], "id": "wrong_mod", "version": "1.0.0", "reason": "Crashes", "at": "2026-12-12"},
            {"id": "goodmod", "versions": ">=1.0", "reason": "Bad range", "at": "2026-12-12"},
        ]}
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])}, revoked=rev)
        rep = run(self.root, zips=self.zips)
        self.assertTrue(has(rep.errors, "belongs to goodmod"))
        self.assertTrue(has(rep.errors, "versions:"))
        self.assertTrue(has(rep.warnings, "is revoked"))

    def test_offline_skips_zip_checks(self):
        v = make_release(self.zips)
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        rep = run(self.root, offline=True)
        self.assertEqual(rep.errors, [])
        self.assertTrue(has(rep.warnings, "offline"))

    def test_cli_and_summary(self):
        v = make_release(self.zips)
        make_repo(self.root, {"goodmod": mod_file("goodmod", [v])})
        summ = os.path.join(self.d, "summary.md")
        import io
        from contextlib import redirect_stdout
        with redirect_stdout(io.StringIO()):
            code = validate.main(["--root", self.root, "--zips", self.zips, "--summary", summ])
        self.assertEqual(code, 0)
        self.assertIn("Passed", rd(summ))


@unittest.skipUnless(have_openssl(), "openssl not installed")
class BuildAndSign(unittest.TestCase):
    def setUp(self):
        self.tmp = TempDir()
        self.d = self.tmp.__enter__()
        self.root = os.path.join(self.d, "repo")
        self.zips = os.path.join(self.d, "zips")
        os.makedirs(self.zips)
        self.priv, self.pub = make_test_key(self.d)
        good = make_release(self.zips)
        unreviewed = make_release(self.zips, "later_mod", reviewed=False)
        todo = make_release(self.zips, "todo_mod", todo="placeholder")
        revoked = make_release(self.zips, "gone_mod")
        make_repo(self.root, {"goodmod": mod_file("goodmod", [good]),
                              "later_mod": mod_file("later_mod", [unreviewed]),
                              "todo_mod": mod_file("todo_mod", [todo]),
                              "gone_mod": mod_file("gone_mod", [revoked])},
                  revoked={"revoked": [{"sha256": revoked["sha256"], "id": "gone_mod", "version": "1.0.0",
                                        "reason": "Crashes on load", "at": "2026-12-12"}]})
        shutil.copy(self.pub, os.path.join(self.root, "keys", "index_public.pem"))
        self.out = os.path.join(self.root, "site", "index-v2.json")

    def tearDown(self):
        self.tmp.__exit__(None, None, None)

    def build(self):
        import io
        from contextlib import redirect_stdout
        with redirect_stdout(io.StringIO()):
            return build_index.main(["--root", self.root, "--key", self.priv, "--generated", "2026-12-11T12:00:00Z"])

    def test_build_sign_verify(self):
        self.assertEqual(self.build(), 0)
        w = load(self.out)
        self.assertTrue(indexlib.rsa_verify(rd(self.pub), w["index"].encode(), w["sig"]))
        self.assertFalse(indexlib.rsa_verify(rd(self.pub), (w["index"] + " ").encode(), w["sig"]))
        idx = json.loads(w["index"])
        self.assertEqual(w["index"], indexlib.canonical(idx))
        self.assertEqual(idx["format"], 2)
        self.assertEqual(idx["seq"], 1)
        self.assertEqual([m["id"] for m in idx["mods"]], ["goodmod"])
        self.assertEqual(idx["revoked"][0]["id"], "gone_mod")
        self.assertNotIn("retired", idx)
        e = idx["mods"][0]
        self.assertEqual(e["source"], {"repo": "https://github.com/example/goodmod", "commit": "a" * 40, "tag": "v1.0.0"})
        self.assertEqual(indexlib.Schema("index.v2.schema.json").errors(idx), [])
        # seq goes up on every build
        self.assertEqual(self.build(), 0)
        self.assertEqual(json.loads(load(self.out)["index"])["seq"], 2)

    def test_openssl_agrees_with_pure_python(self):
        import subprocess
        data = b"hello index"
        sig = indexlib.openssl_sign(self.priv, data)
        self.assertTrue(indexlib.rsa_verify(rd(self.pub), data, sig))
        sigf = os.path.join(self.d, "sig.bin")
        import base64
        wr(sigf, base64.b64decode(sig), "wb")
        datf = os.path.join(self.d, "data.bin")
        wr(datf, data, "wb")
        p = subprocess.run(["openssl", "dgst", "-sha256", "-verify", self.pub, "-signature", sigf, datf],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(p.returncode, 0)

    def test_wrong_pubkey_refused(self):
        other = os.path.join(self.d, "keys2")
        os.makedirs(other)
        _other_priv, other_pub = make_test_key(other)
        with self.assertRaises(SystemExit):
            build_index.build_signed(self.root, self.priv, self.out, pubkey=other_pub)

    def test_validate_checks_site_index(self):
        self.assertEqual(self.build(), 0)
        rep = run(self.root, zips=self.zips)
        self.assertFalse([e for e in rep.errors if "site/index-v2.json" in e], rep.text())
        # tamper with the signed text
        w = load(self.out)
        idx = json.loads(w["index"])
        idx["mods"][0]["urls"] = ["https://evil.example/x.zip"]
        w["index"] = indexlib.canonical(idx)
        wr(self.out, json.dumps(w))
        rep = run(self.root, zips=self.zips)
        self.assertTrue(has(rep.errors, "signature does not verify"))
        self.assertTrue(has(rep.errors, "out of date"))

    def test_stale_index_warns_when_unchanged(self):
        self.assertEqual(self.build(), 0)
        base = os.path.join(self.d, "base")
        shutil.copytree(self.root, base)
        newer = make_release(self.zips, "newmod")
        write_mod(self.root, "newmod", mod_file("newmod", [newer]))
        rep = run(self.root, base=base, zips=self.zips)
        self.assertFalse([e for e in rep.errors if "site/index-v2.json" in e], rep.text())
        self.assertTrue(has(rep.warnings, "out of date"))

    def test_key_change_and_trusted_key(self):
        self.assertEqual(self.build(), 0)
        base = os.path.join(self.d, "base")
        shutil.copytree(self.root, base)
        # A PR swaps in its own key and its own signed index.
        other = os.path.join(self.d, "attacker")
        os.makedirs(other)
        evil_priv, evil_pub = make_test_key(other)
        shutil.copy(evil_pub, os.path.join(self.root, "keys", "index_public.pem"))
        os.remove(self.out)
        import io
        from contextlib import redirect_stdout
        with redirect_stdout(io.StringIO()):
            build_index.main(["--root", self.root, "--key", evil_priv])
        rep = validate.validate(self.root, validate.Tree.from_dir(base), validate.ZipSource(zips_dir=self.zips),
                                key_path=os.path.join(base, "keys", "index_public.pem"))
        self.assertTrue(has(rep.errors, "the index key changed"))
        self.assertTrue(has(rep.errors, "signature does not verify"))

    def test_seq_must_rise(self):
        self.assertEqual(self.build(), 0)
        base = os.path.join(self.d, "base")
        shutil.copytree(self.root, base)
        # re-sign with the same seq by removing the old file first
        os.remove(self.out)
        write_mod(self.root, "newmod", mod_file("newmod", [make_release(self.zips, "newmod")]))
        self.assertEqual(self.build(), 0)
        rep = run(self.root, base=base, zips=self.zips)
        self.assertTrue(has(rep.errors, "seq 1 is not higher"))


if __name__ == "__main__":
    unittest.main()
