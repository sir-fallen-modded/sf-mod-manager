"""Tests for scanner/sfscan.py."""

import glob
import io
import json
import os
import re
import stat
import subprocess
import sys
import unittest
import zipfile
from contextlib import redirect_stdout, redirect_stderr

from helpers import ROOT, FIXTURES, TempDir, make_folder, manifest, write_zip, zip_bytes, ZIP_TIME

import sfscan


def scan_gd_text(text, name="sfmods/testmod/x.gd", allow=None, extra=None):
    with TempDir() as d:
        files = {name: text}
        files.update(extra or {})
        make_folder(os.path.join(d, "m"), files)
        return sfscan.scan_path(os.path.join(d, "m"), allow=allow)


def rules_at(r, severity=None):
    return {f["rule"] for f in r["findings"] if severity is None or f["severity"] == severity}


def parse_expect(text):
    exp = {"error": set(), "warn": set(), "clean": False}
    for line in text.splitlines():
        m = re.match(r"^#\s*expect(-warn)?:\s*(.*)$", line)
        if m:
            key = "warn" if m.group(1) else "error"
            exp[key] |= {x.strip() for x in m.group(2).split(",") if x.strip()}
        if re.match(r"^#\s*expect-clean", line):
            exp["clean"] = True
    return exp


class EvasionFixtures(unittest.TestCase):
    """Every file in tests/fixtures/evasion says what the scanner must find."""

    def test_fixtures(self):
        files = sorted(glob.glob(os.path.join(FIXTURES, "evasion", "*.gd")))
        self.assertGreater(len(files), 30)
        for path in files:
            with open(path, encoding="utf-8") as f:
                text = f.read()
            exp = parse_expect(text)
            with self.subTest(fixture=os.path.basename(path)):
                r = scan_gd_text(text, name="sfmods/testmod/" + os.path.basename(path))
                errors = rules_at(r, "error")
                warns = rules_at(r, "warn")
                if exp["clean"]:
                    self.assertEqual(errors | warns, set(), json.dumps(r["findings"], indent=1))
                for rule in exp["error"]:
                    self.assertIn(rule, errors, "%s: expected error %s, got %s" % (path, rule, r["findings"]))
                for rule in exp["warn"]:
                    self.assertIn(rule, warns | errors, "%s: expected warning %s" % (path, rule))
                if exp["error"]:
                    self.assertGreater(r["errors"], 0)
                if not exp["error"] and not exp["clean"]:
                    self.assertEqual(r["errors"], 0, r["findings"])


class Tokenizer(unittest.TestCase):
    def test_comments_removed_strings_kept(self):
        s = sfscan.GdSource('var a = "x # y" # OS.execute()\nvar b = 1\n')
        self.assertNotIn("OS.execute", s.code)
        self.assertIn('"x # y"', s.code)
        self.assertEqual(s.blank.splitlines()[0].strip(), 'var a = ""')

    def test_triple_quoted_keeps_lines(self):
        s = sfscan.GdSource('var a = """one\ntwo\nthree"""\nOS.execute("x")\n')
        self.assertEqual(s.blank.count("\n"), s.code.count("\n"))
        m = re.search(r"OS\.execute", s.blank)
        self.assertEqual(s.line_of(m.start()), 4)

    def test_escapes_decoded(self):
        s = sfscan.GdSource(r'var a = "\u0041\x42\n"' + "\n")
        self.assertEqual([t.val for t in s.toks if t.kind == "str"], ["AB\n"])

    def test_raw_and_stringname(self):
        s = sfscan.GdSource('var a = r"C:\\x"\nvar b = &"name"\nvar c = ^"Node/Path"\n')
        self.assertEqual([t.val for t in s.toks if t.kind == "str"], ["C:\\x", "name", "Node/Path"])

    def test_consts(self):
        s = sfscan.GdSource('const A := "user://"\nconst B = A + "x/"\nvar v = "no"\n')
        self.assertEqual(s.consts, {"A": "user://", "B": "user://x/"})

    def test_line_numbers_for_code_patterns(self):
        # 'on: code' patterns must report the right line even after long strings
        text = 'var s = "%s"\nvar t = 1\nStats.save_data.armors.gold = true\n' % ("x" * 500)
        r = scan_gd_text(text)
        gold = [f for f in r["findings"] if f["rule"] == "dlc.gold"]
        self.assertEqual([f["line"] for f in gold], [3])


class FileRules(unittest.TestCase):
    def scan_files(self, files, man=None):
        with TempDir() as d:
            p = os.path.join(d, "m.zip")
            write_zip(p, files, man)
            return sfscan.scan_path(p)

    def test_native_by_extension(self):
        for name in ("sfmods/testmod/lib.dll", "sfmods/testmod/lib.so", "sfmods/testmod/lib.so.1",
                     "sfmods/testmod/x.gdextension", "sfmods/testmod/run.bat", "sfmods/testmod/a.py",
                     "sfmods/testmod/inner.zip", "sfmods/testmod/x.gdc", "sfmods/testmod/X.cs",
                     "sfmods/testmod/Thing.framework/Thing"):
            with self.subTest(name=name):
                r = self.scan_files({name: b"hello"})
                self.assertIn("native", rules_at(r, "error"))

    def test_native_by_content(self):
        for data in (b"MZ\x90\x00rest", b"\x7fELF\x02\x01", b"PK\x03\x04zipzip"):
            with self.subTest(data=data[:4]):
                r = self.scan_files({"sfmods/testmod/picture.png": data})
                self.assertIn("native", rules_at(r, "error"))

    def test_scene_with_code(self):
        tscn = '[gd_scene format=3]\n\n[sub_resource type="GDScript" id="1"]\nscript/source = "extends Node\\nfunc _ready(): OS.execute(\\"x\\", [])"\n'
        r = self.scan_files({"sfmods/testmod/a.tscn": tscn})
        self.assertIn("resource.code", rules_at(r, "error"))

    def test_scene_http_node_and_bad_ext_resource(self):
        tscn = ('[gd_scene format=3]\n[ext_resource type="Script" path="user://evil.gd" id="1"]\n'
                '[ext_resource type="Script" path="res://sfmods/modapi/ext/player/player.gd" id="2"]\n'
                '[node name="Net" type="HTTPRequest"]\n')
        r = self.scan_files({"sfmods/testmod/a.tscn": tscn})
        self.assertTrue({"net.http", "dyn.code", "load.path"} <= rules_at(r, "error"), r["findings"])

    def test_binary_scene_warns(self):
        r = self.scan_files({"sfmods/testmod/a.scn": b"RSRC\x00\x00"})
        self.assertIn("resource.code", rules_at(r, "warn"))

    def test_dlc_in_json_data(self):
        r = self.scan_files({"sfmods/testmod/unlocks.json": '{"keys": ["phoenix_dlc"]}'})
        self.assertIn("dlc", rules_at(r, "error"))

    def test_layout_game_file_remap_other_mod(self):
        r = self.scan_files({
            "player/player.gd": "extends Node\n",
            "levels/level.gd.remap": "[remap]\npath=\"res://sfmods/testmod/x.gdc\"\n",
            "sfmods/other/x.gd": "extends Node\n",
            "sfboot/boot.gd": "extends Node\n",
            "override.cfg": "[autoload]\n",
            ".godot/global_script_class_cache.cfg": "x",
        })
        lay = [f for f in r["findings"] if f["rule"] == "layout" and f["severity"] == "error"]
        files = {f["file"] for f in lay}
        for p in ("player/player.gd", "levels/level.gd.remap", "sfmods/other/x.gd", "sfboot/boot.gd",
                  "override.cfg", ".godot/global_script_class_cache.cfg"):
            self.assertIn(p, files)
        self.assertTrue(all(not f["allowable"] for f in lay))

    def test_outside_own_folder_is_info(self):
        r = self.scan_files({"addons/mything/a.gd": "extends Node\n"})
        f = [f for f in r["findings"] if f["file"] == "addons/mything/a.gd" and f["rule"] == "layout"]
        self.assertEqual([x["severity"] for x in f], ["info"])
        self.assertEqual(r["errors"], 0)

    def test_core_may_ship_game_files(self):
        r = self.scan_files({"levels/level.gd": "extends Node\n", "levels/level.gd.remap": "[remap]\n"},
                            man=manifest("modapi"))
        self.assertFalse([f for f in r["findings"] if f["rule"] == "layout" and f["severity"] == "error"])


class ZipSafety(unittest.TestCase):
    def raw_zip(self, infos):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            zi = zipfile.ZipInfo("sfmods/testmod/manifest.json", ZIP_TIME)
            z.writestr(zi, json.dumps(manifest()))
            for zi, data in infos:
                z.writestr(zi, data)
        return buf.getvalue()

    def scan_raw(self, data):
        with TempDir() as d:
            p = os.path.join(d, "m.zip")
            with open(p, "wb") as f:
                f.write(data)
            return sfscan.scan_path(p)

    def test_zip_slip_names(self):
        for name in ("../evil.gd", "/abs.gd", "C:/x.gd", "a\\b.gd", "sfmods/testmod/../../x.gd", "a//b.gd"):
            with self.subTest(name=name):
                r = self.scan_raw(self.raw_zip([(zipfile.ZipInfo(name, ZIP_TIME), b"x")]))
                bad = [f for f in r["findings"] if f["rule"] == "layout" and "Unsafe" in f["msg"]]
                self.assertTrue(bad, r["findings"])

    def test_symlink_entry(self):
        zi = zipfile.ZipInfo("sfmods/testmod/link", ZIP_TIME)
        zi.external_attr = (stat.S_IFLNK | 0o777) << 16
        r = self.scan_raw(self.raw_zip([(zi, b"/etc/passwd")]))
        self.assertTrue([f for f in r["findings"] if "symlink" in f["msg"]])

    def test_duplicate_names(self):
        buf = io.BytesIO()
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            with zipfile.ZipFile(buf, "w") as z:
                z.writestr("sfmods/testmod/manifest.json", json.dumps(manifest()))
                z.writestr("sfmods/testmod/a.gd", "extends Node\n")
                z.writestr("sfmods/testmod/A.gd", "extends Node\n")
        r = self.scan_raw(buf.getvalue())
        self.assertTrue([f for f in r["findings"] if "twice" in f["msg"]])

    def test_zip64(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("sfmods/testmod/manifest.json", json.dumps(manifest()))
            with z.open("sfmods/testmod/a.txt", "w", force_zip64=True) as f:
                f.write(b"hello")
        r = self.scan_raw(buf.getvalue())
        self.assertTrue([f for f in r["findings"] if "zip64" in f["text"]])

    def test_no_manifest_is_scan_error(self):
        with TempDir() as d:
            p = os.path.join(d, "m.zip")
            write_zip(p, {"a.gd": "x"}, man=False)
            with self.assertRaises(sfscan.ScanError):
                sfscan.scan_path(p)

    def test_not_a_zip(self):
        with TempDir() as d:
            p = os.path.join(d, "m.zip")
            with open(p, "wb") as f:
                f.write(b"not a zip")
            with self.assertRaises(sfscan.ScanError):
                sfscan.scan_path(p)


class Packs(unittest.TestCase):
    def test_pack_rules(self):
        man = manifest("crimson", type_="pack")
        with TempDir() as d:
            p = os.path.join(d, "p.zip")
            write_zip(p, {
                "sfmods/crimson/preview.png": b"\x89PNG",
                "sfpacks/crimson/assets/knight.png": b"\x89PNG",
                "sfpacks/crimson/assets/hit.ogg": b"OggS",
                "sfpacks/crimson/player/player.gd": "extends Node\n",
                "sfpacks/crimson/sfboot/x.png": b"\x89PNG",
                "sfpacks/crimson/a.tscn": "[gd_scene]\n",
                "sfmods/crimson/extra.json": "{}",
                "assets/loose.png": b"\x89PNG",
            }, man)
            r = sfscan.scan_path(p)
        bad = {f["file"] for f in r["findings"] if f["rule"] == "pack.file"}
        self.assertEqual(bad, {"sfpacks/crimson/player/player.gd", "sfpacks/crimson/sfboot/x.png",
                               "sfpacks/crimson/a.tscn", "sfmods/crimson/extra.json", "assets/loose.png"})

    def test_pack_folder(self):
        man = manifest("crimson", type_="pack")
        with TempDir() as d:
            make_folder(os.path.join(d, "p"), {"assets/knight.png": b"\x89PNG"}, man)
            r = sfscan.scan_path(os.path.join(d, "p"))
        self.assertEqual(r["type"], "pack")
        self.assertEqual(r["errors"], 0, r["findings"])


class AllowList(unittest.TestCase):
    HTTP = "extends Node\nfunc _ready():\n\tvar h = HTTPRequest.new()\n"

    def test_key_format_and_stability(self):
        r1 = scan_gd_text(self.HTTP, name="level_editor/net.gd")
        r2 = scan_gd_text("extends Node\n\n\n# moved\nfunc _ready():\n\t  var h   =  HTTPRequest.new()\n",
                          name="level_editor/net.gd")
        k1 = [f["key"] for f in r1["findings"] if f["rule"] == "net.http"]
        k2 = [f["key"] for f in r2["findings"] if f["rule"] == "net.http"]
        self.assertEqual(k1, k2)
        self.assertRegex(k1[0], r"^net\.http:level_editor/net\.gd:[0-9a-f]{8}$")

    def test_allowable_finding_allowed(self):
        allow = [{"key": "net.http:level_editor/*", "by": "frogorian", "why": "Level server"}]
        r = scan_gd_text(self.HTTP, name="level_editor/net.gd", allow=allow)
        self.assertEqual(r["errors"], 0)
        f = [f for f in r["findings"] if f["rule"] == "net.http"][0]
        self.assertEqual(f["allowed_by"], "frogorian")
        self.assertEqual(r["allowed"], [f["key"]])

    def test_star_crosses_slash_and_colon(self):
        allow = [{"key": "net.http:*", "by": "frogorian", "why": "x"}]
        r = scan_gd_text(self.HTTP, name="a/b/c/net.gd", allow=allow)
        self.assertEqual(r["errors"], 0)

    def test_never_allowable_refused(self):
        allow = [{"key": "dlc:*", "by": "frogorian", "why": "no"}]
        r = scan_gd_text('var k = "phoenix_dlc"\n', allow=allow)
        self.assertGreater(r["errors"], 0)
        f = [f for f in r["findings"] if f["rule"] == "dlc"][0]
        self.assertIsNone(f["allowed_by"])
        self.assertIn("never", f["allow_refused"])

    def test_core_may_allow_anything(self):
        with TempDir() as d:
            make_folder(os.path.join(d, "modapi"), {"sfmods/modapi/guard.gd": 'var k = "phoenix_dlc"\n'},
                        manifest("modapi"))
            r = sfscan.scan_path(os.path.join(d, "modapi"), allow=[{"key": "dlc:sfmods/modapi/*", "by": "frogorian", "why": "guard"}])
        self.assertEqual(r["errors"], 0)

    def test_unused_allow_reported(self):
        r = scan_gd_text("extends Node\n", allow=[{"key": "net.http:nothing/*", "by": "frogorian", "why": "x"}])
        self.assertEqual(r["unused_allow"], ["net.http:nothing/*"])

    def test_author_allow_does_not_count(self):
        with TempDir() as d:
            make_folder(os.path.join(d, "m"), {"sfmods/testmod/n.gd": self.HTTP})
            with open(os.path.join(d, "m", "scan_allow.json"), "w") as f:
                json.dump([{"key": "net.http:*", "by": "author", "why": "my server"}], f)
            r = sfscan.scan_path(os.path.join(d, "m"))
        self.assertGreater(r["errors"], 0)
        self.assertTrue(any(f.get("author_allowed") for f in r["findings"]))


class Cli(unittest.TestCase):
    def run_cli(self, args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = sfscan.main(args)
        return code, out.getvalue(), err.getvalue()

    def test_exit_codes_and_json(self):
        with TempDir() as d:
            make_folder(os.path.join(d, "good"), {"sfmods/testmod/a.gd": "extends Node\n"})
            make_folder(os.path.join(d, "bad"), {"sfmods/testmod/a.gd": "var x = Expression.new()\n"})
            code, out, _ = self.run_cli([os.path.join(d, "good")])
            self.assertEqual(code, 0)
            self.assertIn("0 error(s)", out)
            code, out, _ = self.run_cli([os.path.join(d, "bad"), "--json"])
            self.assertEqual(code, 1)
            r = json.loads(out)
            self.assertEqual(r["scanner"], sfscan.VERSION)
            self.assertEqual(set(r["findings"][0]) >= {"rule", "severity", "allowable", "file", "line", "text", "key",
                                                       "allowed_by"}, True)
            code, _, err = self.run_cli([os.path.join(d, "missing")])
            self.assertEqual(code, 2)
            allow = os.path.join(d, "allow.json")
            with open(allow, "w") as f:
                json.dump({"scan_allow": [{"key": "net.http:*", "by": "frogorian", "why": "x"}]}, f)
            make_folder(os.path.join(d, "net"), {"sfmods/testmod/a.gd": "var h = HTTPRequest.new()\n"})
            code, out, _ = self.run_cli([os.path.join(d, "net"), "--allow", allow])
            self.assertEqual(code, 0, out)

    def test_runs_as_script(self):
        with TempDir() as d:
            make_folder(os.path.join(d, "m"), {"sfmods/testmod/a.gd": "extends Node\n"})
            p = subprocess.run([sys.executable, os.path.join(ROOT, "scanner", "sfscan.py"), os.path.join(d, "m")],
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(p.returncode, 0, p.stderr)


class RulesFile(unittest.TestCase):
    def test_rules_json_shape(self):
        rules = sfscan.load_rules()
        spec_ids = {"exec", "fs.path", "fs.dynamic", "fs.abs", "fs.write_res", "net.http", "net.socket", "dyn.code",
                    "dyn.call", "load.path", "load.user_scene", "engine", "engine.tuning", "sfboot", "steam.write",
                    "steam.global", "dlc", "native", "resource.code", "class_name", "obfuscation", "privacy",
                    "save.game", "pack.file", "layout"}
        self.assertTrue(spec_ids <= set(rules["rules"]))
        never = {"exec", "fs.write_res", "dyn.code", "sfboot", "dlc", "native", "resource.code", "class_name",
                 "pack.file", "layout"}
        for rid, r in rules["rules"].items():
            self.assertIn(r["severity"], ("error", "warn", "info"))
            if rid in never:
                self.assertFalse(r["allowable"], rid)
        self.assertIn("player/player.gd", rules["_game_paths"])


if __name__ == "__main__":
    unittest.main()
