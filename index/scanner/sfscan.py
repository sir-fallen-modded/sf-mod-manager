#!/usr/bin/env python3
"""sfscan: the static scanner for Sir Fallen mods (SPEC section 11).

Stdlib only, Python 3.9+. Two files: this one and rules.json next to it.

    python3 sfscan.py PATH [--type code|pack] [--allow FILE] [--json]

PATH is a mod zip or a mod repo folder (manifest.json + res/ or pack/).
Exit 0 = no unallowed errors, 1 = unallowed errors, 2 = usage or IO error.

    from sfscan import scan_path, VERSION
    r = scan_path(path, allow=[{"key": "...", "by": "...", "why": "..."}])

A static scanner can't prove a mod is safe. It finds the usual ways to do
harm and the usual ways to hide them. A person reading the code is the real
check (see REVIEWING.md in the index repo).
"""

import argparse
import base64
import binascii
import fnmatch
import hashlib
import io
import json
import os
import re
import stat
import sys
import zipfile

VERSION = "1.0.0"

HERE = os.path.dirname(os.path.abspath(__file__))
RULES_FILE = os.path.join(HERE, "rules.json")

MAX_ENTRIES = 20000
MAX_TOTAL = 500 * 1024 * 1024
MAX_FILE = 100 * 1024 * 1024

SEVERITY_ORDER = {"error": 0, "warn": 1, "info": 2}

ID_RE = re.compile(r"^[a-z][a-z0-9_]{1,40}$")
MANIFEST_RE = re.compile(r"^sfmods/([^/]+)/manifest\.json$")


class ScanError(Exception):
    """Usage or IO problem: the mod could not be read at all (exit 2)."""


_RULES_CACHE = {}


def load_rules(path=None):
    path = path or RULES_FILE
    if path not in _RULES_CACHE:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        for rule in data["rules"].values():
            pats = []
            for p in rule.get("patterns", []):
                if isinstance(p, str):
                    p = {"re": p}
                pats.append((re.compile(p["re"], re.M), p.get("on", "blank"), p.get("why", "")))
            rule["_patterns"] = pats
            rule["_value_res"] = [re.compile(v) for v in rule.get("value_regex", [])]
            rule["_value_sub"] = [s.lower() for s in rule.get("value_substr", [])]
        data["_game_paths"] = set(data.get("game_paths", []))
        _RULES_CACHE[path] = data
    return _RULES_CACHE[path]


# ---------------------------------------------------------------------------
# Findings
# ---------------------------------------------------------------------------

def _collapse(s):
    return " ".join(s.split())


def line_hash(text):
    """First 8 hex of sha1 of the line with whitespace collapsed (SPEC 11.2)."""
    return hashlib.sha1(_collapse(text).encode("utf-8")).hexdigest()[:8]


class Collector:
    def __init__(self, rules):
        self.rules = rules
        self.findings = []
        self._seen = set()

    def add(self, rule, file, line, text, msg="", severity=None, allowable=None):
        r = self.rules["rules"][rule]
        sev = severity or r["severity"]
        if allowable is not None:
            alw = allowable
        elif sev != "error":
            alw = True
        else:
            alw = r.get("allowable", True)
        text = _collapse(text)[:240]
        dedup = (rule, file, line, sev)
        if dedup in self._seen:
            return
        self._seen.add(dedup)
        self.findings.append({
            "rule": rule,
            "severity": sev,
            "allowable": bool(alw),
            "file": file,
            "line": line,
            "text": text,
            "msg": msg or r.get("summary", ""),
            "key": "%s:%s:%s" % (rule, file, line_hash(text or file)),
            "allowed_by": None,
        })


# ---------------------------------------------------------------------------
# Reading a mod (zip or repo folder) into {res path: bytes}
# ---------------------------------------------------------------------------

class Mod:
    def __init__(self):
        self.id = None
        self.type = "code"
        self.manifest = None
        self.files = []          # [(res path without res://, bytes)]
        self.layout = []         # [(rule, file, text, msg, severity_or_None, allowable_or_None)]
        self.source = ""         # "zip" or "folder"
        self.repo_allow = None   # the repo's scan_allow.json (author's proposal)


def _bad_name(name):
    """Why a zip entry name is unsafe, or ''."""
    if "\\" in name:
        return "has a backslash"
    if name.startswith("/"):
        return "starts with /"
    if re.match(r"^[A-Za-z]:", name):
        return "has a drive letter"
    if any(ord(c) < 32 for c in name):
        return "has a control character"
    parts = name.rstrip("/").split("/")
    if any(p == ".." for p in parts):
        return "has a .. part"
    if any(p in ("", ".") for p in parts):
        return "has an empty or . part"
    return ""


def _has_zip64_extra(extra):
    while len(extra) >= 4:
        hid = int.from_bytes(extra[0:2], "little")
        ln = int.from_bytes(extra[2:4], "little")
        if hid == 0x0001:
            return True
        extra = extra[4 + ln:]
    return False


def _is_zip64(raw, infos):
    """zip64 end records, or a zip64 extra field in the central directory
    or in any local file header."""
    tail = raw[-(1 << 16) - 128:]
    if b"PK\x06\x06" in tail or b"PK\x06\x07" in tail:
        return True
    for i in infos:
        if _has_zip64_extra(i.extra):
            return True
        o = i.header_offset
        head = raw[o:o + 30]
        if len(head) == 30 and head[:4] == b"PK\x03\x04":
            if head[18:26] == b"\xff" * 8:
                return True
            nlen = int.from_bytes(head[26:28], "little")
            elen = int.from_bytes(head[28:30], "little")
            if _has_zip64_extra(raw[o + 30 + nlen:o + 30 + nlen + elen]):
                return True
    return False


def read_zip(path, want_type=None):
    mod = Mod()
    mod.source = "zip"
    try:
        if os.path.getsize(path) > MAX_TOTAL:
            raise ScanError("%s is larger than 500 MB" % path)
        with open(path, "rb") as f:
            raw = f.read()
        zf = zipfile.ZipFile(io.BytesIO(raw))
        infos = zf.infolist()
    except (OSError, zipfile.BadZipFile, zipfile.LargeZipFile) as e:
        raise ScanError("can't read %s as a zip: %s" % (path, e))

    if _is_zip64(raw, infos):
        mod.layout.append(("layout", "", "zip64", "The zip uses zip64. Mod zips must not.", None, None))
    if len(infos) > MAX_ENTRIES:
        mod.layout.append(("layout", "", "%d entries" % len(infos), "More than 20,000 entries.", None, None))
        infos = infos[:MAX_ENTRIES]
    total = sum(i.file_size for i in infos)
    if total > MAX_TOTAL:
        mod.layout.append(("layout", "", "%d bytes" % total, "Unpacked size is over 500 MB.", None, None))

    seen = {}
    for info in infos:
        name = info.filename
        why = _bad_name(name)
        if why:
            mod.layout.append(("layout", name, name, "Unsafe entry name (%s)." % why, None, False))
            continue
        mode = (info.external_attr >> 16) & 0xFFFF
        if stat.S_ISLNK(mode):
            mod.layout.append(("layout", name, name, "Entry is a symlink.", None, False))
            continue
        if info.flag_bits & 0x1:
            mod.layout.append(("layout", name, name, "Entry is encrypted.", None, False))
            continue
        if name.endswith("/"):
            continue
        low = name.lower()
        if low in seen:
            mod.layout.append(("layout", name, name, "Shipped twice in the zip (also as %s)." % seen[low], None, False))
            continue
        seen[low] = name
        if info.file_size > MAX_FILE:
            mod.layout.append(("layout", name, name, "File is over 100 MB; not read.", None, None))
            continue
        try:
            data = zf.read(info)
        except Exception as e:  # bad CRC, unsupported compression, ...
            mod.layout.append(("layout", name, name, "Can't read entry: %s" % e, None, False))
            continue
        mod.files.append((name, data))

    manifests = [(MANIFEST_RE.match(n).group(1), d) for n, d in mod.files if MANIFEST_RE.match(n)]
    if not manifests:
        raise ScanError("%s has no sfmods/<id>/manifest.json" % path)
    if len(manifests) > 1:
        mod.layout.append(("layout", "", ", ".join(m[0] for m in manifests),
                           "More than one sfmods/<id>/manifest.json.", None, False))
    mod.id, mdata = manifests[0]
    try:
        mod.manifest = json.loads(mdata.decode("utf-8"))
    except Exception as e:
        raise ScanError("sfmods/%s/manifest.json is not valid JSON: %s" % (mod.id, e))
    _set_type(mod, want_type)
    return mod


def _set_type(mod, want_type):
    man = mod.manifest if isinstance(mod.manifest, dict) else {}
    mod.type = want_type or man.get("type") or "code"
    if mod.type not in ("code", "pack"):
        raise ScanError("type must be code or pack, not %r" % mod.type)


def _is_junction(p):
    fn = getattr(os.path, "isjunction", None)
    try:
        return bool(fn and fn(p))
    except OSError:
        return False


def read_folder(path, want_type=None):
    mod = Mod()
    mod.source = "folder"
    mpath = os.path.join(path, "manifest.json")
    if not os.path.isfile(mpath):
        raise ScanError("%s has no manifest.json" % path)
    try:
        with open(mpath, "r", encoding="utf-8") as f:
            mod.manifest = json.load(f)
    except (OSError, ValueError) as e:
        raise ScanError("manifest.json can't be read: %s" % e)
    if not isinstance(mod.manifest, dict) or not isinstance(mod.manifest.get("id"), str):
        raise ScanError("manifest.json has no id")
    mod.id = mod.manifest["id"]
    _set_type(mod, want_type)
    allow_path = os.path.join(path, "scan_allow.json")
    if os.path.isfile(allow_path):
        try:
            mod.repo_allow = read_allow_file(allow_path)
        except ScanError:
            mod.repo_allow = None

    with open(mpath, "rb") as f:
        mod.files.append(("sfmods/%s/manifest.json" % mod.id, f.read()))

    count = [0]

    def walk(root, prefix):
        if not os.path.isdir(root):
            return
        for d, dirs, fs in os.walk(root, followlinks=False):
            rel_d = os.path.relpath(d, root).replace("\\", "/")
            rel_d = "" if rel_d == "." else rel_d + "/"
            keep = []
            for x in sorted(dirs):
                full = os.path.join(d, x)
                if os.path.islink(full) or _is_junction(full):
                    mod.layout.append(("layout", prefix + rel_d + x, prefix + rel_d + x,
                                       "Folder is a symlink or junction.", None, False))
                elif x.startswith(".") and not (rel_d == "" and x == ".godot"):
                    continue
                else:
                    keep.append(x)
            dirs[:] = keep
            for x in sorted(fs):
                full = os.path.join(d, x)
                rel = prefix + rel_d + x
                if os.path.islink(full):
                    mod.layout.append(("layout", rel, rel, "File is a symlink.", None, False))
                    continue
                if x.startswith(".") or x.endswith(".uid"):
                    continue
                count[0] += 1
                if count[0] > MAX_ENTRIES:
                    mod.layout.append(("layout", "", rel, "More than 20,000 files.", None, None))
                    return
                if os.path.getsize(full) > MAX_FILE:
                    mod.layout.append(("layout", rel, rel, "File is over 100 MB; not read.", None, None))
                    continue
                with open(full, "rb") as f:
                    mod.files.append((rel, f.read()))

    if mod.type == "pack":
        walk(os.path.join(path, "pack"), "sfpacks/%s/" % mod.id)
        prev = os.path.join(path, "preview.png")
        if os.path.isfile(prev):
            with open(prev, "rb") as f:
                mod.files.append(("sfmods/%s/preview.png" % mod.id, f.read()))
    else:
        walk(os.path.join(path, "res"), "")
    return mod


def read_mod(path, want_type=None):
    if os.path.isdir(path):
        return read_folder(path, want_type)
    if os.path.isfile(path):
        return read_zip(path, want_type)
    raise ScanError("%s doesn't exist" % path)


def read_allow_file(path):
    """An allow file: a JSON list of {key, by, why}, or {"scan_allow": [...]}."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        raise ScanError("can't read allow file %s: %s" % (path, e))
    if isinstance(data, dict):
        data = data.get("scan_allow", [])
    if not isinstance(data, list) or not all(isinstance(a, dict) and isinstance(a.get("key"), str) for a in data):
        raise ScanError("allow file %s must be a list of {key, by, why}" % path)
    return data


# ---------------------------------------------------------------------------
# GDScript: comments out, strings kept, tokens
# ---------------------------------------------------------------------------

_ESC = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f", "v": "\v",
        "0": "\0", "\\": "\\", "\"": "\"", "'": "'", "\n": ""}


class Tok:
    __slots__ = ("kind", "val", "line")

    def __init__(self, kind, val, line):
        self.kind = kind   # "str", "id", "num", "op"
        self.val = val
        self.line = line

    def __repr__(self):
        return "%s(%r)@%d" % (self.kind, self.val, self.line)


class GdSource:
    """One GDScript file, read once.

    code:  the text with comments removed, strings kept (path rules, and the
           finding's text).
    blank: the same with every string's content removed and line
           continuations turned into spaces (identifier rules run on it).
    toks:  tokens; strings are decoded (escapes applied).
    """

    def __init__(self, text):
        self.text = text
        code, blank, toks = [], [], []
        i, n, line = 0, len(text), 1
        while i < n:
            c = text[i]
            if c == "#":
                j = text.find("\n", i)
                i = n if j < 0 else j
                continue
            if c == "\n":
                code.append(c)
                blank.append(c)
                line += 1
                i += 1
                continue
            if c == "\\" and i + 1 < n and text[i + 1] in "\r\n":
                code.append(" ")
                blank.append(" ")
                i += 1
                continue
            prev = text[i - 1] if i > 0 else ""
            is_prefixed = (c in "r&^" and i + 1 < n and text[i + 1] in "\"'"
                           and not (prev.isalnum() or prev == "_"))
            if c in "\"'" or is_prefixed:
                start = i
                raw = False
                if is_prefixed:
                    raw = c == "r"
                    i += 1
                q = text[i]
                triple = text[i:i + 3] == q * 3
                i += 3 if triple else 1
                val = []
                nl = 0
                closed = False
                while i < n:
                    ch = text[i]
                    if triple and text[i:i + 3] == q * 3:
                        i += 3
                        closed = True
                        break
                    if not triple and ch == q:
                        i += 1
                        closed = True
                        break
                    if ch == "\n":
                        if not triple:
                            break
                        nl += 1
                    if ch == "\\" and i + 1 < n:
                        nx = text[i + 1]
                        if raw:
                            val.append(ch)
                            val.append(nx)
                            if nx == "\n":
                                nl += 1
                            i += 2
                            continue
                        if nx == "u" and re.match(r"[0-9a-fA-F]{4}", text[i + 2:i + 6]):
                            val.append(chr(int(text[i + 2:i + 6], 16)))
                            i += 6
                            continue
                        if nx == "U" and re.match(r"[0-9a-fA-F]{6}", text[i + 2:i + 8]):
                            try:
                                val.append(chr(int(text[i + 2:i + 8], 16)))
                            except ValueError:
                                pass
                            i += 8
                            continue
                        if nx == "x" and re.match(r"[0-9a-fA-F]{2}", text[i + 2:i + 4]):
                            val.append(chr(int(text[i + 2:i + 4], 16)))
                            i += 4
                            continue
                        if nx == "\n":
                            nl += 1
                        val.append(_ESC.get(nx, nx))
                        i += 2
                        continue
                    val.append(ch)
                    i += 1
                code.append(text[start:i])
                blank.append(q + "\n" * nl + (q if closed else ""))
                toks.append(Tok("str", "".join(val), line))
                line += nl
                continue
            if c.isalpha() or c == "_":
                j = i + 1
                while j < n and (text[j].isalnum() or text[j] == "_"):
                    j += 1
                word = text[i:j]
                code.append(word)
                blank.append(word)
                toks.append(Tok("id", word, line))
                i = j
                continue
            if c.isdigit():
                m = re.match(r"0[xX][0-9a-fA-F_]+|0[bB][01_]+|[0-9_]*\.?[0-9_]+(?:[eE][-+]?[0-9_]+)?", text[i:])
                j = i + (len(m.group(0)) if m and m.group(0) else 1)
                word = text[i:j]
                code.append(word)
                blank.append(word)
                toks.append(Tok("num", word, line))
                i = j
                continue
            code.append(c)
            blank.append(c)
            if not c.isspace():
                toks.append(Tok("op", c, line))
            i += 1
        self.code = "".join(code)
        self.blank = "".join(blank)
        self.code_lines = self.code.split("\n")
        self.toks = toks
        self._starts = {
            "blank": [0] + [m.end() for m in re.finditer("\n", self.blank)],
            "code": [0] + [m.end() for m in re.finditer("\n", self.code)],
        }
        self.consts = self._find_consts()

    def line_of(self, offset, view="blank"):
        starts = self._starts[view]
        lo, hi = 0, len(starts) - 1
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if starts[mid] <= offset:
                lo = mid
            else:
                hi = mid - 1
        return lo + 1

    def line_text(self, line):
        if 1 <= line <= len(self.code_lines):
            return self.code_lines[line - 1].strip()
        return ""

    def _find_consts(self):
        """const NAME = "text" (or "a" + "b"). Only consts: a var can change."""
        out = {}
        t = self.toks
        for k in range(len(t) - 3):
            if t[k].kind == "id" and t[k].val == "const" and t[k + 1].kind == "id":
                j = k + 2
                if j < len(t) and t[j].val == ":":
                    j += 1
                    if j < len(t) and t[j].kind == "id":
                        j += 1
                if j < len(t) and t[j].val == "=":
                    v = literal_value(t, j + 1, out)
                    if v is not None:
                        out[t[k + 1].val] = v
        return out


def literal_value(t, j, consts=None, allow_load=False):
    """The string value of the expression starting at t[j] if it is literal:
    "a", "a" + "b", a const name, or (allow_load) load("a")/preload("a")."""
    parts = []
    while j < len(t):
        tok = t[j]
        if tok.kind == "str":
            parts.append(tok.val)
        elif tok.kind == "id" and consts is not None and tok.val in consts:
            parts.append(consts[tok.val])
        elif allow_load and tok.kind == "id" and tok.val in ("load", "preload") \
                and j + 1 < len(t) and t[j + 1].val == "(":
            v = literal_value(t, j + 2, consts)
            end = _close_paren(t, j + 1)
            if v is None or end is None:
                return None
            parts.append(v)
            j = end
        else:
            return None
        if j + 1 < len(t) and t[j + 1].val == "+":
            j += 2
            continue
        return "".join(parts)
    return None


def literal_prefix(t, j, consts=None):
    """The literal text an expression starts with (`"user://x/" + name` -> "user://x/")."""
    parts = []
    while j < len(t):
        tok = t[j]
        if tok.kind == "str":
            parts.append(tok.val)
        elif tok.kind == "id" and consts is not None and tok.val in consts:
            parts.append(consts[tok.val])
        else:
            break
        if j + 1 < len(t) and t[j + 1].val == "+":
            j += 2
            continue
        break
    return "".join(parts) if parts else None


def _close_paren(t, open_idx):
    depth = 0
    for k in range(open_idx, len(t)):
        v = t[k].val if t[k].kind == "op" else None
        if v in ("(", "[", "{"):
            depth += 1
        elif v in (")", "]", "}"):
            depth -= 1
            if depth == 0:
                return k
    return None


def call_args(t, open_idx):
    """Token index ranges [(start, end_exclusive)] of a call's arguments."""
    end = _close_paren(t, open_idx)
    if end is None:
        end = len(t)
    args, depth, start = [], 0, open_idx + 1
    for k in range(open_idx + 1, end):
        v = t[k].val if t[k].kind == "op" else None
        if v in ("(", "[", "{"):
            depth += 1
        elif v in (")", "]", "}"):
            depth -= 1
        elif v == "," and depth == 0:
            args.append((start, k))
            start = k + 1
    if start < end:
        args.append((start, end))
    return args


def arg_literal(t, rng, consts):
    """The argument's string value if the whole argument is literal."""
    s, e = rng
    if s >= e:
        return None
    for k in range(s, e):
        tk = t[k]
        if not (tk.kind == "str" or (tk.kind == "id" and tk.val in consts) or tk.val == "+"):
            return None
    return literal_value(t, s, consts)


# ---------------------------------------------------------------------------
# Strings built from pieces (to see through simple hiding)
# ---------------------------------------------------------------------------

_B64_RE = re.compile(r"^[A-Za-z0-9+/_-]{8,}={0,2}$")


def _printable(s):
    if not s:
        return False
    ok = sum(1 for c in s if 32 <= ord(c) < 127 or c in "\n\t\r")
    return ok / len(s) >= 0.9


def try_b64(s):
    s2 = s.strip()
    if len(s2) < 8 or not _B64_RE.match(s2):
        return None
    pad = s2 + "=" * (-len(s2) % 4)
    for dec in (base64.b64decode, base64.urlsafe_b64decode):
        try:
            txt = dec(pad.encode("ascii")).decode("utf-8")
        except (binascii.Error, ValueError, UnicodeDecodeError):
            continue
        if _printable(txt) and txt != s2:
            return txt
    return None


def try_hex(s):
    s2 = s.strip()
    if len(s2) < 8 or len(s2) % 2 or not re.match(r"^[0-9a-fA-F]+$", s2):
        return None
    try:
        txt = bytes.fromhex(s2).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return None
    return txt if _printable(txt) else None


def derived_strings(src):
    """[(line, value, how)] for strings put together in code."""
    t = src.toks
    out = []
    n = len(t)
    k = 0
    while k < n:
        tok = t[k]
        # "a" + "b" (+ CONST ...)
        if tok.kind == "str" and k + 2 < n and t[k + 1].val == "+":
            v = literal_value(t, k, src.consts)
            if v is not None and v != tok.val:
                out.append((tok.line, v, "joined from pieces"))
        # "fmt" % "x" or "fmt" % ["a", "b"]
        if tok.kind == "str" and k + 2 < n and t[k + 1].val == "%":
            args = []
            if t[k + 2].kind == "str":
                args = [t[k + 2].val]
            elif t[k + 2].val == "[":
                end = _close_paren(t, k + 2) or n
                inner = t[k + 3:end]
                if inner and all(x.kind == "str" or x.val == "," for x in inner):
                    args = [x.val for x in inner if x.kind == "str"]
            if args:
                try:
                    out.append((tok.line, tok.val % tuple(args), "formatted with %"))
                except (TypeError, ValueError):
                    pass
        # "sep".join(["a", "b"])
        if tok.kind == "str" and k + 4 < n and t[k + 1].val == "." and t[k + 2].val == "join" \
                and t[k + 3].val == "(":
            end = _close_paren(t, k + 3) or n
            inner = [x for x in t[k + 4:end] if x.val not in ("[", "]", ",", "PackedStringArray", "(", ")")]
            if inner and all(x.kind == "str" for x in inner):
                out.append((tok.line, tok.val.join(x.val for x in inner), "joined with join()"))
        # "a".replace("x", "y")
        if tok.kind == "str" and k + 7 < n and t[k + 1].val == "." and t[k + 2].val in ("replace", "replacen") \
                and t[k + 3].val == "(" and t[k + 4].kind == "str" and t[k + 5].val == "," \
                and t[k + 6].kind == "str":
            out.append((tok.line, tok.val.replace(t[k + 4].val, t[k + 6].val), "changed with replace()"))
        # [112, 104, 111, ...]  (bytes or character codes)
        if tok.kind == "op" and tok.val == "[":
            end = _close_paren(t, k)
            if end is not None:
                inner = t[k + 1:end]
                nums = [x for x in inner if x.kind == "num"]
                if len(nums) >= 4 and all(x.kind == "num" or x.val == "," for x in inner):
                    try:
                        vals = [int(x.val.replace("_", ""), 0) for x in nums]
                    except ValueError:
                        vals = []
                    if vals and all(32 <= v < 127 for v in vals):
                        out.append((tok.line, "".join(chr(v) for v in vals), "made from character codes"))
        # char(112) + char(104) + ...   (also String.chr)
        if tok.kind == "id" and tok.val in ("char", "chr") and k + 3 < n and t[k + 1].val == "(":
            chars, j = [], k
            while j + 3 < n and t[j].kind == "id" and t[j].val in ("char", "chr") and t[j + 1].val == "(" \
                    and t[j + 2].kind == "num" and t[j + 3].val == ")":
                try:
                    chars.append(chr(int(t[j + 2].val.replace("_", ""), 0)))
                except ValueError:
                    break
                j += 4
                if j < n and t[j].val == "+":
                    j += 1
                    if j + 2 < n and t[j].val == "String" and t[j + 1].val == ".":
                        j += 2
                else:
                    break
            if len(chars) >= 3:
                out.append((tok.line, "".join(chars), "made with char()"))
                k = j
                continue
        k += 1
    # Every string in the file, squashed together in order. Catches
    # var a = "phoenix_"; var b = "dlc"; data[a + b]
    lits = [x for x in t if x.kind == "str"]
    if len(lits) >= 2:
        out.append((0, "".join(x.val for x in lits), "all the file's strings put together"))
    return out


# ---------------------------------------------------------------------------
# The rules
# ---------------------------------------------------------------------------

def _value_checks(col, rules, file, line, value, text, how):
    """String-content rules (dlc, sfboot, fs.literal, save.game, ...)."""
    low = value.lower()
    for rid, r in rules["rules"].items():
        matched = None
        for s in r["_value_sub"]:
            if s in low:
                matched = s
                break
        if matched is None:
            for rx in r["_value_res"]:
                if rx.search(value):
                    matched = rx.pattern
                    break
        if matched is not None:
            msg = r.get("summary", "")
            if how:
                msg = "%s (hidden: %s, %r)" % (msg, how, matched)
            col.add(rid, file, line, text, msg)


def _pattern_checks(col, rules, file, src, text_override=None, line_override=None, how=""):
    for rid, r in rules["rules"].items():
        for rx, on, why in r["_patterns"]:
            view = "code" if on == "code" else "blank"
            hay = src.code if view == "code" else src.blank
            for m in rx.finditer(hay):
                line = line_override or src.line_of(m.start(), view)
                text = text_override if text_override is not None else src.line_text(line)
                msg = why or r.get("summary", "")
                if how:
                    msg = "%s (hidden: %s)" % (msg, how)
                col.add(rid, file, line, text, msg)


def _is_res_or_user(p):
    return p.startswith("res://") or p.startswith("user://") or p.startswith("uid://")


def _bad_rel(p):
    return bool(re.search(r"(^|[/\\])\.\.([/\\]|$)", p))


def _looks_like_os_path(p):
    if re.match(r"^([A-Za-z]:[\\/]|\\\\|/|~[/\\]|file://)", p, re.I):
        return True
    return re.search(r"%[A-Za-z_]+%", p) is not None


FILE_STATIC = {"FileAccess", "DirAccess", "ResourceSaver"}
NO_PATH_STATIC = {"get_open_error", "new", "create_temp", "get_drive_count", "get_drive_name"}
INSTANCE_PATH_METHODS = {
    "open", "load", "save", "load_from_file", "save_png", "save_jpg", "save_webp", "save_exr",
    "load_encrypted", "load_encrypted_pass", "save_encrypted", "save_encrypted_pass", "open_compressed",
    "open_encrypted", "open_encrypted_with_pass", "make_dir", "make_dir_recursive", "remove", "rename",
    "copy", "file_exists", "dir_exists", "change_dir",
}
WRITE_METHODS = {"make_dir", "make_dir_recursive", "remove", "rename", "copy", "make_dir_absolute",
                 "make_dir_recursive_absolute", "remove_absolute", "rename_absolute", "copy_absolute",
                 "save", "save_png", "save_jpg", "save_webp", "save_exr", "save_encrypted",
                 "save_encrypted_pass"}
# function name -> index of the argument that is a method or property name
CALL_BY_NAME = {"call": 0, "callv": 0, "call_deferred": 0, "Callable": 1, "has_method": 0,
                "get": 0, "set": 0, "get_indexed": 0, "set_indexed": 0, "set_deferred": 0,
                "call_group": 1, "call_group_flags": 2, "propagate_call": 0}
GETSET = {"get", "set", "get_indexed", "set_indexed", "has_method", "set_deferred"}
DYN_INSTANCE = {"instantiate", "class_call_static", "can_instantiate", "class_exists"}
DANGER_SINGLETONS = {"OS", "ClassDB", "ProjectSettings", "ResourceLoader", "ResourceSaver",
                     "JavaScriptBridge", "Marshalls", "Engine", "IP", "FileAccess", "DirAccess",
                     "GDExtensionManager", "Steam", "GlobalSteam", "SFBoot"}
EXT_PATH_RE = re.compile(r"^res://sfmods/[^/]+/ext/")


def _by_name_rule(rules, name):
    for rid, r in rules["rules"].items():
        if name in r.get("names", []):
            return rid
    return None


def scan_gd(col, rules, mod, file, text, mod_paths, ext_scripts):
    src = GdSource(text)
    t = src.toks
    consts = src.consts

    # 1. identifier and code patterns from rules.json
    _pattern_checks(col, rules, file, src)

    # 2. string contents: literals, then strings put together from pieces
    for tok in t:
        if tok.kind != "str":
            continue
        text_l = src.line_text(tok.line)
        _value_checks(col, rules, file, tok.line, tok.val, text_l, "")
        _hidden_checks(col, rules, file, tok.line, tok.val, text_l, "")
        if len(tok.val) > 200 and re.match(r"^[A-Za-z0-9+/=_\-\s]+$", tok.val):
            col.add("obfuscation", file, tok.line, text_l,
                    "A long base64-looking string (%d chars)." % len(tok.val))
    for line, val, how in derived_strings(src):
        if line == 0:
            # the whole file's strings squashed: only the strong, specific words
            low = val.lower()
            for rid in ("dlc", "sfboot"):
                r = rules["rules"][rid]
                for s in r["_value_sub"]:
                    if s in low and s not in src.code.lower():
                        col.add(rid, file, 0, "strings in %s" % file,
                                "%s (hidden: %s, %r)" % (r.get("summary", ""), how, s))
                        break
            continue
        text_l = src.line_text(line)
        _value_checks(col, rules, file, line, val, text_l, how)
        _hidden_checks(col, rules, file, line, val, text_l, how)
        rid = _by_name_rule(rules, val)
        if rid:
            col.add(rid, file, line, text_l, "Names %r as a string (%s)." % (val, how))

    # 3. calls, by token
    n = len(t)
    for k in range(n):
        tok = t[k]
        if tok.kind != "id" or k + 1 >= n or t[k + 1].val != "(":
            continue
        name = tok.val
        prev = t[k - 1].val if k > 0 else ""
        prev2 = t[k - 2].val if k > 1 else ""
        if prev == "func":
            continue
        line = tok.line
        text_l = src.line_text(line)
        args = call_args(t, k + 1)

        # call / callv / Callable / get / set by name
        if name in CALL_BY_NAME:
            idx = CALL_BY_NAME[name]
            if len(args) > idx:
                lit = arg_literal(t, args[idx], consts)
                if lit is not None:
                    rid = _by_name_rule(rules, lit)
                    if rid:
                        col.add(rid, file, line, text_l, "Calls or names %r by name." % lit)
                elif name in GETSET:
                    col.add("dyn.call", file, line, text_l,
                            "%s() with a name that isn't written in the code." % name, severity="info")
                elif not (name == "Callable" and len(args) < 2):
                    col.add("dyn.call", file, line, text_l,
                            "%s() whose first argument isn't a written name. On an Object this calls a "
                            "method chosen at run time; on a Callable it is a normal call." % name)

        # JSON.to_native(x, true) makes objects (and so can run code)
        if name in ("to_native", "from_native") and prev == "." and prev2 == "JSON" and len(args) > 1:
            s2, e2 = args[1]
            if e2 - s2 == 1 and t[s2].val == "true":
                col.add("dyn.code", file, line, text_l, "JSON.%s(..., true) can make objects with scripts." % name)
            elif not (e2 - s2 == 1 and t[s2].val == "false"):
                col.add("dyn.call", file, line, text_l, "JSON.%s() with allow_objects not plainly false." % name)

        # Engine.get_singleton("OS")
        if name == "get_singleton":
            lit = arg_literal(t, args[0], consts) if args else None
            if lit is not None and lit in DANGER_SINGLETONS:
                col.add("dyn.code", file, line, text_l, "Gets the %s singleton by name." % lit)
            else:
                col.add("dyn.call", file, line, text_l, "Gets an engine singleton by name.")

        # ClassDB.instantiate("HTTPRequest"): also report what it makes
        if name in DYN_INSTANCE and prev == "." and prev2 == "ClassDB" and args:
            lit = arg_literal(t, args[0], consts)
            if lit is not None:
                rid = _by_name_rule(rules, lit)
                if rid:
                    col.add(rid, file, line, text_l, "Makes a %s by name." % lit)

        # load / preload / ResourceLoader.load
        is_global_load = name in ("load", "preload") and prev != "."
        is_rl_load = name in ("load", "load_threaded_request") and prev == "." and prev2 == "ResourceLoader"
        if is_global_load or is_rl_load:
            _check_load(col, file, line, text_l, t, args, consts, mod, mod_paths, ext_scripts)
            continue

        # set_script(...)
        if name == "set_script" and args:
            s, e = args[0]
            lit = literal_value(t, s, consts, allow_load=True)
            if lit is None:
                if not (e - s == 1 and t[s].val == "null"):
                    col.add("dyn.code", file, line, text_l, "set_script() with a script that isn't written in the code.")
            elif _bad_rel(lit) or not lit.startswith("res://"):
                col.add("dyn.code", file, line, text_l, "set_script() with a script from outside the game: %s" % lit)
            elif EXT_PATH_RE.match(lit) or lit in ext_scripts:
                col.add("load.path", file, line, text_l,
                        "Uses an extension script by its path (only the loader may): %s" % lit, allowable=False)

        # globalize_path("user://...") is fine; anything else is fs.abs
        if name == "globalize_path" and args:
            pre = literal_prefix(t, args[0][0], consts)
            if pre is None or not _is_res_or_user(pre):
                col.add("fs.abs", file, line, text_l, "globalize_path() of a path that isn't plainly user:// or res://.")

        # File calls: FileAccess.open(...), DirAccess.remove_absolute(...), x.save(...)
        if prev == "." and (prev2 in FILE_STATIC or (prev2 == "Image" and name == "load_from_file")):
            _check_file_call(col, file, line, text_l, t, args, consts, name, True, prev2)
        elif prev == "." and name in INSTANCE_PATH_METHODS:
            _check_file_call(col, file, line, text_l, t, args, consts, name, False, "")

    # Steam writes and GlobalSteam
    _steam_checks(col, rules, file, src)

    # Long char( chains on one line
    for ln, code_line in enumerate(src.blank.split("\n"), 1):
        if len(re.findall(r"\b(?:char|chr)\s*\(", code_line)) >= 4:
            col.add("obfuscation", file, ln, src.line_text(ln), "A long chain of char() calls.")
    return src


def _hidden_checks(col, rules, file, line, val, text_l, how):
    """Decode base64 / hex strings and run the string and code rules on the result."""
    for dec, label in ((try_b64, "base64"), (try_hex, "hex")):
        out = dec(val)
        if out is None:
            continue
        h = (how + ", then " if how else "") + label
        _value_checks(col, rules, file, line, out, text_l, h)
        rid = _by_name_rule(rules, out.strip())
        if rid:
            col.add(rid, file, line, text_l, "Names %r inside %s text." % (out.strip(), label))
        inner = GdSource(out)
        _pattern_checks(col, rules, file, inner, text_override=text_l, line_override=line, how=h)


def _inside_mod(path, mod_paths):
    return path.startswith("res://") and path[6:] in mod_paths


def _check_load(col, file, line, text_l, t, args, consts, mod, mod_paths, ext_scripts):
    if not args:
        return
    lit = arg_literal(t, args[0], consts)
    if lit is None:
        pre = literal_prefix(t, args[0][0], consts)
        if pre is not None and pre.startswith("user://"):
            return
        if pre is not None and pre.startswith("res://"):
            if EXT_PATH_RE.match(pre):
                col.add("load.path", file, line, text_l,
                        "Loads an extension script by its path (only the loader may).", allowable=False)
            return
        if pre is not None and (_looks_like_os_path(pre) or _bad_rel(pre)):
            col.add("load.path", file, line, text_l, "Loads a path outside res:// and user://: %s..." % pre)
            return
        col.add("load.dynamic", file, line, text_l)
        return
    if _bad_rel(lit) or not _is_res_or_user(lit):
        col.add("load.path", file, line, text_l, "Loads a path outside res:// and user://: %s" % lit)
        if lit.endswith((".gd", ".gdc")):
            col.add("dyn.code", file, line, text_l, "Loads a script from outside the game: %s" % lit)
        return
    if lit in ext_scripts or EXT_PATH_RE.match(lit):
        col.add("load.path", file, line, text_l,
                "Loads an extension script by its path (only the loader may): %s" % lit, allowable=False)
        return
    if lit.endswith((".gd", ".gdc")):
        if lit.startswith("user://"):
            col.add("dyn.code", file, line, text_l, "Loads a script from user://: %s" % lit)
        elif not _inside_mod(lit, mod_paths):
            m = re.match(r"^res://sfmods/([^/]+)/", lit)
            if m and m.group(1) not in ("modapi", mod.id):
                col.add("load.path", file, line, text_l,
                        "Loads another mod's script (%s); the mod must `requires` it." % m.group(1),
                        severity="warn", allowable=True)
        return
    if lit.startswith("user://") and re.search(r"\.(tscn|scn|tres|res)$", lit):
        col.add("load.user_scene", file, line, text_l)


def _check_file_call(col, file, line, text_l, t, args, consts, name, static, owner):
    lits = []
    for rng in args:
        v = arg_literal(t, rng, consts)
        if v is None:
            lits.append((literal_prefix(t, rng[0], consts), False))
        else:
            lits.append((v, True))
    if not lits:
        return
    pidx = 1 if (owner == "ResourceSaver" and name == "save") else 0
    if pidx >= len(lits):
        return
    first, first_full = lits[pidx]
    if static and name not in NO_PATH_STATIC:
        if first is None or (not first_full and not _is_res_or_user(first) and not _looks_like_os_path(first)):
            # built at run time ('*_absolute' calls are already fs.abs)
            if not name.endswith("_absolute"):
                col.add("fs.dynamic", file, line, text_l,
                        "%s.%s() with a path that isn't written in the code." % (owner, name))
        elif _bad_rel(first):
            col.add("fs.path", file, line, text_l, "A file path with '..': %s" % first)
        elif not _is_res_or_user(first):
            col.add("fs.path", file, line, text_l, "A file path outside res:// and user://: %s" % first)
    for v, _full in lits:
        if v is None:
            continue
        # Any file call: absolute OS paths and '..' are always wrong.
        if _bad_rel(v):
            col.add("fs.path", file, line, text_l, "A file path with '..': %s" % v)
        elif _looks_like_os_path(v) and not _is_res_or_user(v):
            col.add("fs.path", file, line, text_l, "A file path outside res:// and user://: %s" % v)
    # Writing to res://
    writes = name in WRITE_METHODS
    if name == "open" and static:
        writes = any(x.kind == "id" and x.val in ("WRITE", "READ_WRITE", "WRITE_READ")
                     for rng in args[1:2] for x in t[rng[0]:rng[1]])
    if writes:
        for v, _full in lits:
            if v is not None and v.startswith("res://"):
                col.add("fs.write_res", file, line, text_l, "Writes to res://: %s" % v)
                break


_STEAM_RE = re.compile(r"\b(Steam|GlobalSteam)\s*\.\s*([A-Za-z_]\w*)")


def _steam_checks(col, rules, file, src):
    r = rules["rules"]["steam.write"]
    write_re = re.compile(r["write_regex"])
    read_re = re.compile(r["read_regex"])
    warn_names = set(r.get("warn_names", []))
    for m in _STEAM_RE.finditer(src.blank):
        who, meth = m.group(1), m.group(2)
        if read_re.match(meth) or not write_re.search(meth):
            continue
        line = src.line_of(m.start())
        text_l = src.line_text(line)
        if who == "Steam":
            if meth in warn_names:
                col.add("steam.write", file, line, text_l, "Steam.%s (shows on the player's Steam profile)." % meth,
                        severity="warn", allowable=True)
            else:
                col.add("steam.write", file, line, text_l, "Steam.%s changes something on Steam." % meth)
        else:
            col.add("steam.global", file, line, text_l,
                    "GlobalSteam.%s: the Steam gate blocks it while modded." % meth)


# ---------------------------------------------------------------------------
# Other files
# ---------------------------------------------------------------------------

TEXT_RES = (".tscn", ".tres")
TEXT_OTHER = (".json", ".cfg", ".ini", ".csv", ".txt", ".gdshader", ".shader", ".xml", ".yml", ".yaml")
MAGIC = [
    (b"MZ", "a Windows program or DLL"),
    (b"\x7fELF", "a Linux program or library"),
    (b"\xcf\xfa\xed\xfe", "a macOS program or library"),
    (b"\xce\xfa\xed\xfe", "a macOS program or library"),
    (b"\xca\xfe\xba\xbe", "a macOS universal binary or Java class"),
    (b"PK\x03\x04", "a zip (nested archive)"),
    (b"GDPC", "a Godot .pck"),
    (b"GDSC", "compiled GDScript"),
]


def scan_text_resource(col, rules, mod, file, text, ext_scripts):
    http_names = set(rules["rules"]["net.http"].get("names", []))
    sock_names = set(rules["rules"]["net.socket"].get("names", []))
    for i, ln in enumerate(text.split("\n"), 1):
        if re.search(r'^\[sub_resource[^\]]*type\s*=\s*"(GDScript|CSharpScript)"', ln) \
                or re.search(r"^\s*script/source\s*=", ln):
            col.add("resource.code", file, i, ln, "Code inside a scene or resource file.")
        m = re.search(r'^\[node[^\]]*\btype\s*=\s*"(\w+)"', ln)
        if m and (m.group(1) in http_names or m.group(1) in sock_names):
            rid = "net.http" if m.group(1) in http_names else "net.socket"
            col.add(rid, file, i, ln, "A %s node in a scene." % m.group(1))
        m = re.search(r'^\[ext_resource[^\]]*\bpath\s*=\s*"([^"]*)"', ln)
        if m:
            p = m.group(1)
            if _bad_rel(p) or not _is_res_or_user(p):
                col.add("load.path", file, i, ln, "Uses a file outside res:// and user://: %s" % p)
            elif p in ext_scripts or EXT_PATH_RE.match(p):
                col.add("load.path", file, i, ln, "Uses an extension script by path: %s" % p, allowable=False)
            elif p.startswith("user://") and re.search(r"\.(gd|gdc)$", p):
                col.add("dyn.code", file, i, ln, "Uses a script from user://: %s" % p)
        for q in re.findall(r'"((?:[^"\\]|\\.)*)"', ln):
            _value_checks(col, rules, file, i, q, ln, "")
        low = ln.lower()
        for rid in ("dlc", "sfboot"):
            if any(s in low for s in rules["rules"][rid]["_value_sub"]):
                col.add(rid, file, i, ln)


def scan_other_text(col, rules, file, text):
    for i, ln in enumerate(text.split("\n"), 1):
        low = ln.lower()
        for rid in ("dlc", "sfboot"):
            if any(s in low for s in rules["rules"][rid]["_value_sub"]):
                col.add(rid, file, i, ln)


def _decode(data):
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1")


def scan_files(col, rules, mod):
    """File-level rules (native, layout, pack.file), then each file's contents."""
    mid = mod.id
    native_ext = tuple(rules["rules"]["native"]["extensions"])
    game_paths = rules["_game_paths"]
    mod_paths = {p for p, _ in mod.files}
    man = mod.manifest if isinstance(mod.manifest, dict) else {}
    exts = man.get("extensions") if isinstance(man.get("extensions"), list) else []
    ext_scripts = {e.get("script") for e in exts if isinstance(e, dict)}
    own = "sfmods/%s/" % mid
    manifest_path = own + "manifest.json"
    is_core = mid == "modapi"

    for rule, f, text, msg, sev, alw in mod.layout:
        col.add(rule, f, 0, text, msg, severity=sev, allowable=alw)

    if not ID_RE.match(mid or ""):
        col.add("layout", manifest_path, 0, str(mid), "Bad mod id (lowercase letters, digits and _).", allowable=False)

    for path, data in mod.files:
        low = path.lower()
        base = low.rsplit("/", 1)[-1]
        # native code and other programs, by name and by content
        if low.endswith(native_ext) or re.search(r"\.so(\.\d+)+$", low) \
                or any(seg.endswith((".framework", ".app", ".bundle")) for seg in low.split("/")[:-1]):
            col.add("native", path, 0, path, "Native code, a program or an archive: not allowed in a mod.")
        else:
            for magic, what in MAGIC:
                if data[:len(magic)] == magic:
                    col.add("native", path, 0, path, "This file is really %s." % what)
                    break

        if mod.type == "pack":
            _pack_file_check(col, rules, mod, path)
        elif path.startswith(".godot/") and not path.startswith(".godot/imported/"):
            col.add("layout", path, 0, path, "Only .godot/imported/ may ship.", allowable=False)
        elif low.startswith("sfmods/") and not path.startswith(own):
            col.add("layout", path, 0, path, "A file in another mod's folder.", allowable=False)
        elif low.startswith(("sfpacks/", "sfboot/")):
            col.add("layout", path, 0, path, "Code mods can't ship files under %s/" % path.split("/")[0],
                    allowable=False)
        elif "/" not in path and base in ("project.godot", "override.cfg", "export_presets.cfg", "project.binary"):
            col.add("layout", path, 0, path, "Game settings file: never in a mod.", allowable=False)
        elif low.endswith(".remap") and not is_core:
            col.add("layout", path, 0, path, ".remap files redirect game files: Mod API only.", allowable=False)
        elif not is_core and path in game_paths:
            col.add("layout", path, 0, path, "Replaces a game file. Extend it instead (SPEC 2).", allowable=False)
        elif not path.startswith(own) and not path.startswith(".godot/imported/"):
            col.add("layout", path, 0, path,
                    "Outside the mod's own folder (sfmods/%s/). Allowed; check the name can't clash." % mid,
                    severity="info", allowable=True)

        if path == manifest_path:
            continue
        if low.endswith(".gd"):
            scan_gd(col, rules, mod, path, _decode(data), mod_paths, ext_scripts)
        elif low.endswith(TEXT_RES):
            scan_text_resource(col, rules, mod, path, _decode(data), ext_scripts)
        elif low.endswith((".scn", ".res")):
            col.add("resource.code", path, 0, path,
                    "Binary scene/resource: the scanner can't read it. Ship it as text (.tscn/.tres).",
                    severity="warn", allowable=True)
        elif low.endswith(TEXT_OTHER) or base in ("license", "credits"):
            scan_other_text(col, rules, path, _decode(data))


def _pack_file_check(col, rules, mod, path):
    r = rules["rules"]["pack.file"]
    own = "sfmods/%s/" % mod.id
    packs = "sfpacks/%s/" % mod.id
    low = path.lower()
    if path.startswith(own):
        if path[len(own):] not in r["mod_folder_files"]:
            col.add("pack.file", path, 0, path, "Only %s may be in %s" % (", ".join(r["mod_folder_files"]), own))
    elif path.startswith(packs):
        rest = path[len(packs):]
        if rest.startswith(("sfmods/", "sfpacks/", "sfboot/", ".godot/")) or rest.startswith("."):
            col.add("pack.file", path, 0, path, "Pack paths can't start with %s" % rest.split("/")[0])
        elif not low.endswith(tuple(r["pack_extensions"])):
            col.add("pack.file", path, 0, path, "Packs may only hold pictures, sounds and fonts.")
    else:
        col.add("pack.file", path, 0, path, "A pack file outside %s and %s" % (own, packs))


# ---------------------------------------------------------------------------
# Entry points
# ---------------------------------------------------------------------------

def apply_allow(result, allow, author_allow=None, mod_id=None):
    """Mark findings allowed by reviewed entries (allow). Entries proposed by
    the author (author_allow) are only shown, never counted as allowed.
    Recounts errors and warnings."""
    allow = allow or []
    author_allow = author_allow or []
    used = set()
    for f in result["findings"]:
        f["allowed_by"] = None
        f.pop("author_allowed", None)
        f.pop("allow_refused", None)
        for a in allow:
            if fnmatch.fnmatchcase(f["key"], a["key"]):
                used.add(a["key"])
                if f["allowable"] or mod_id == "modapi":
                    f["allowed_by"] = a.get("by") or "?"
                    f["allowed_why"] = a.get("why", "")
                else:
                    f["allow_refused"] = "rule %s can never be allowed" % f["rule"]
                break
        if f["allowed_by"] is None:
            for a in author_allow:
                if fnmatch.fnmatchcase(f["key"], a["key"]):
                    f["author_allowed"] = True
                    break
    fs = result["findings"]
    result["errors"] = sum(1 for f in fs if f["severity"] == "error" and f["allowed_by"] is None)
    result["warnings"] = sum(1 for f in fs if f["severity"] == "warn" and f["allowed_by"] is None)
    result["infos"] = sum(1 for f in fs if f["severity"] == "info")
    result["allowed"] = sorted({f["key"] for f in fs if f["allowed_by"] is not None})
    result["unused_allow"] = sorted(a["key"] for a in allow if a["key"] not in used)
    return result


def scan_mod(mod, allow=None, author_allow=None, rules_path=None):
    rules = load_rules(rules_path)
    col = Collector(rules)
    scan_files(col, rules, mod)
    findings = sorted(col.findings, key=lambda f: (SEVERITY_ORDER[f["severity"]], f["rule"], f["file"], f["line"]))
    result = {"scanner": VERSION, "id": mod.id, "type": mod.type, "findings": findings}
    return apply_allow(result, allow, author_allow, mod.id)


def scan_path(path, allow=None, type=None, author_allow=None, rules_path=None):
    """Scan a mod zip or repo folder. Raises ScanError if it can't be read.

    A folder's scan_allow.json is used as author_allow unless one is given.
    """
    mod = read_mod(path, type)
    if author_allow is None and mod.repo_allow is not None:
        author_allow = mod.repo_allow
    return scan_mod(mod, allow, author_allow, rules_path)


def summary_line(r):
    return "sfscan %s: %s (%s): %d error(s), %d warning(s), %d allowed, %d info" % (
        r["scanner"], r.get("id"), r["type"], r["errors"], r["warnings"],
        sum(1 for f in r["findings"] if f["allowed_by"]), r["infos"])


def format_text(r, show_info=False):
    out = [summary_line(r)]
    for f in r["findings"]:
        if f["severity"] == "info" and not show_info:
            continue
        tag = f["severity"].upper()
        if f["allowed_by"]:
            tag = "allowed by %s" % f["allowed_by"]
        elif f.get("author_allowed"):
            tag += " (allowed by author, needs review)"
        elif f["severity"] == "error" and not f["allowable"]:
            tag += " (never allowed)"
        loc = f["file"] + (":%d" % f["line"] if f["line"] else "")
        out.append("  [%s] %s %s\n      %s\n      %s\n      key: %s" % (
            tag, f["rule"], loc, f["msg"], f["text"], f["key"]))
    if r.get("unused_allow"):
        out.append("  Allow entries that matched nothing: " + ", ".join(r["unused_allow"]))
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="sfscan", description="Static scanner for Sir Fallen mods.")
    ap.add_argument("path", help="a mod zip or a mod repo folder")
    ap.add_argument("--type", choices=["code", "pack"])
    ap.add_argument("--allow", help="JSON file: [{key, by, why}] (reviewed allow entries)")
    ap.add_argument("--no-repo-allow", action="store_true", help="ignore the folder's scan_allow.json")
    ap.add_argument("--json", action="store_true", help="print the result as JSON")
    ap.add_argument("--info", action="store_true", help="also print info findings")
    try:
        a = ap.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0
    try:
        allow = read_allow_file(a.allow) if a.allow else None
        mod = read_mod(a.path, a.type)
        author = None if a.no_repo_allow else mod.repo_allow
        r = scan_mod(mod, allow, author)
    except ScanError as e:
        print("sfscan: %s" % e, file=sys.stderr)
        return 2
    if a.json:
        print(json.dumps(r, indent=2, sort_keys=True))
    else:
        print(format_text(r, a.info))
    return 1 if r["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
