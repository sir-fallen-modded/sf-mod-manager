"""Shared code for validate.py and build_index.py. Stdlib only, Python 3.9+.

- load_json: JSON with duplicate keys refused
- Schema: the subset of JSON Schema the files in schema/ use
- semver: parse, compare, ranges (same syntax as the manager's semver.ts)
- canonical(): the exact index text that gets signed (SPEC 9.1)
- rsa_verify(): RSA PKCS#1 v1.5 + SHA-256 check in pure Python (CI has no key
  and needs no openssl for this)
- openssl_sign(): signing, with the openssl command line (Frogorian, locally)
"""

import base64
import datetime
import hashlib
import json
import os
import re
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA_DIR = os.path.join(ROOT, "schema")

ID_RE = re.compile(r"^[a-z][a-z0-9_]{1,40}$")
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
VER_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")

# Fields of a version object that may change after it is merged (SPEC 10.4 check 2).
MUTABLE_VERSION_FIELDS = {"urls", "scan_allow", "reviewed_by", "reviewed_at"}


class JsonError(Exception):
    pass


def _no_dupes(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise JsonError("duplicate key %r" % k)
        out[k] = v
    return out


def loads_json(text, where="JSON"):
    try:
        return json.loads(text, object_pairs_hook=_no_dupes)
    except JsonError as e:
        raise JsonError("%s: %s" % (where, e))
    except ValueError as e:
        raise JsonError("%s: not valid JSON (%s)" % (where, e))


def load_json(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except OSError as e:
        raise JsonError("%s: can't read (%s)" % (path, e))
    except UnicodeDecodeError:
        raise JsonError("%s: not UTF-8" % path)
    return loads_json(text, path)


def canonical(obj):
    """The signed index text: sorted keys, no spaces, ASCII escapes (SPEC 9.1)."""
    return json.dumps(obj, separators=(",", ":"), sort_keys=True)


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def is_date(s):
    try:
        datetime.date.fromisoformat(s)
        return bool(re.match(r"^\d{4}-\d{2}-\d{2}$", s))
    except (TypeError, ValueError):
        return False


def is_datetime(s):
    return isinstance(s, str) and bool(re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$", s)) \
        and is_date(s[:10])


# ---------------------------------------------------------------------------
# Manifests
# ---------------------------------------------------------------------------

def strip_build_fields(man):
    """A manifest without what `sfmod build` adds (built, vanilla_methods)."""
    if not isinstance(man, dict):
        return man
    out = {k: v for k, v in man.items() if k != "built"}
    if isinstance(out.get("extensions"), list):
        out["extensions"] = [
            {k: v for k, v in e.items() if k != "vanilla_methods"} if isinstance(e, dict) else e
            for e in out["extensions"]
        ]
    return out


def norm_repo(url):
    url = (url or "").strip()
    if url.endswith("/"):
        url = url[:-1]
    if url.endswith(".git"):
        url = url[:-4]
    return url.lower()


# ---------------------------------------------------------------------------
# JSON Schema (the subset used in schema/)
# ---------------------------------------------------------------------------

class Schema:
    """Supports: type, enum, const, pattern, minLength, maxLength, minimum,
    maximum, exclusiveMinimum, minItems, maxItems, uniqueItems, items,
    properties, required, additionalProperties, propertyNames, allOf,
    anyOf, oneOf, not, if/then/else, $ref (same file or another file in
    schema/), $defs, format (date, date-time)."""

    def __init__(self, name, schema_dir=SCHEMA_DIR):
        self.dir = schema_dir
        self._docs = {}
        self.name = name
        self.root = self._doc(name)

    def _doc(self, name):
        if name not in self._docs:
            with open(os.path.join(self.dir, name), "r", encoding="utf-8") as f:
                self._docs[name] = json.load(f)
        return self._docs[name]

    def _resolve(self, ref, doc_name):
        if "#" in ref:
            file, frag = ref.split("#", 1)
        else:
            file, frag = ref, ""
        doc_name = file or doc_name
        node = self._doc(doc_name)
        for part in [p for p in frag.split("/") if p]:
            node = node[part.replace("~1", "/").replace("~0", "~")]
        return node, doc_name

    def errors(self, value):
        out = []
        self._check(value, self.root, self.name, "$", out)
        return out

    def _check(self, v, s, doc, path, out):
        if s is True or s == {}:
            return
        if s is False:
            out.append("%s: not allowed" % path)
            return
        if "$ref" in s:
            sub, d2 = self._resolve(s["$ref"], doc)
            self._check(v, sub, d2, path, out)
        t = s.get("type")
        if t is not None:
            types = t if isinstance(t, list) else [t]
            if not any(_is_type(v, x) for x in types):
                out.append("%s: should be %s" % (path, " or ".join(types)))
                return
        if "const" in s and not _same(v, s["const"]):
            out.append("%s: should be %s" % (path, json.dumps(s["const"])))
        if "enum" in s and not any(_same(v, e) for e in s["enum"]):
            out.append("%s: should be one of %s" % (path, ", ".join(json.dumps(e) for e in s["enum"])))
        if isinstance(v, str):
            if "minLength" in s and len(v) < s["minLength"]:
                out.append("%s: shorter than %d" % (path, s["minLength"]))
            if "maxLength" in s and len(v) > s["maxLength"]:
                out.append("%s: longer than %d" % (path, s["maxLength"]))
            if "pattern" in s and not re.search(s["pattern"], v):
                out.append("%s: %r doesn't match %s" % (path, v[:80], s["pattern"]))
            fmt = s.get("format")
            if fmt == "date" and not is_date(v):
                out.append("%s: not a date (YYYY-MM-DD)" % path)
            if fmt == "date-time" and not is_datetime(v):
                out.append("%s: not a UTC time (YYYY-MM-DDTHH:MM:SSZ)" % path)
        if _is_type(v, "number"):
            if "minimum" in s and v < s["minimum"]:
                out.append("%s: less than %s" % (path, s["minimum"]))
            if "maximum" in s and v > s["maximum"]:
                out.append("%s: more than %s" % (path, s["maximum"]))
            if "exclusiveMinimum" in s and v <= s["exclusiveMinimum"]:
                out.append("%s: must be more than %s" % (path, s["exclusiveMinimum"]))
        if isinstance(v, list):
            if "minItems" in s and len(v) < s["minItems"]:
                out.append("%s: needs at least %d item(s)" % (path, s["minItems"]))
            if "maxItems" in s and len(v) > s["maxItems"]:
                out.append("%s: more than %d items" % (path, s["maxItems"]))
            if s.get("uniqueItems"):
                seen = []
                for x in v:
                    if any(_same(x, y) for y in seen):
                        out.append("%s: repeated item %s" % (path, json.dumps(x)[:60]))
                        break
                    seen.append(x)
            if "items" in s:
                for i, x in enumerate(v):
                    self._check(x, s["items"], doc, "%s[%d]" % (path, i), out)
        if isinstance(v, dict):
            for r in s.get("required", []):
                if r not in v:
                    out.append("%s: missing %r" % (path, r))
            props = s.get("properties", {})
            for k, x in v.items():
                if k in props:
                    self._check(x, props[k], doc, "%s.%s" % (path, k), out)
                elif "additionalProperties" in s:
                    ap = s["additionalProperties"]
                    if ap is False:
                        out.append("%s: unknown field %r" % (path, k))
                    elif isinstance(ap, dict):
                        self._check(x, ap, doc, "%s.%s" % (path, k), out)
                if "propertyNames" in s:
                    self._check(k, s["propertyNames"], doc, "%s (key %r)" % (path, k), out)
        for sub in s.get("allOf", []):
            self._check(v, sub, doc, path, out)
        if "anyOf" in s:
            if not any(not self._sub(v, sub, doc, path) for sub in s["anyOf"]):
                out.append("%s: %s" % (path, s.get("description_anyOf", "doesn't match any allowed shape")))
        if "oneOf" in s:
            n = sum(1 for sub in s["oneOf"] if not self._sub(v, sub, doc, path))
            if n != 1:
                out.append("%s: should match exactly one allowed shape (matches %d)" % (path, n))
        if "not" in s and not self._sub(v, s["not"], doc, path):
            out.append("%s: %s" % (path, s.get("description_not", "has a shape that is not allowed")))
        if "if" in s:
            if not self._sub(v, s["if"], doc, path):
                if "then" in s:
                    self._check(v, s["then"], doc, path, out)
            elif "else" in s:
                self._check(v, s["else"], doc, path, out)

    def _sub(self, v, s, doc, path):
        out = []
        self._check(v, s, doc, path, out)
        return out


def _is_type(v, t):
    if t == "object":
        return isinstance(v, dict)
    if t == "array":
        return isinstance(v, list)
    if t == "string":
        return isinstance(v, str)
    if t == "boolean":
        return isinstance(v, bool)
    if t == "integer":
        return isinstance(v, int) and not isinstance(v, bool)
    if t == "number":
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    if t == "null":
        return v is None
    raise ValueError("unknown type %r" % t)


def _same(a, b):
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    return a == b


# ---------------------------------------------------------------------------
# semver (MAJOR.MINOR.PATCH; ranges as the manager's semver.ts)
# ---------------------------------------------------------------------------

def parse_version(s):
    m = VER_RE.match(s or "")
    if not m:
        raise ValueError("not MAJOR.MINOR.PATCH: %r" % s)
    return tuple(int(x) for x in m.groups())


def _comparators(rng):
    rng = (rng or "").strip()
    if rng in ("", "*"):
        return []
    out = []
    for part in rng.split():
        m = re.match(r"^(>=|<=|>|<|=|\^|~)?(\d+\.\d+\.\d+)$", part)
        if not m:
            raise ValueError("bad version range part %r" % part)
        op, v = m.group(1) or "=", parse_version(m.group(2))
        if op == "^":
            if v[0] > 0:
                hi = (v[0] + 1, 0, 0)
            elif v[1] > 0:
                hi = (0, v[1] + 1, 0)
            else:
                hi = (0, 0, v[2] + 1)
            out += [(">=", v), ("<", hi)]
        elif op == "~":
            out += [(">=", v), ("<", (v[0], v[1] + 1, 0))]
        else:
            out.append((op, v))
    return out


def check_range(rng):
    _comparators(rng)


def satisfies(version, rng):
    v = parse_version(version)
    for op, w in _comparators(rng):
        ok = {"=": v == w, ">=": v >= w, "<=": v <= w, ">": v > w, "<": v < w}[op]
        if not ok:
            return False
    return True


def is_revoked(rev_entries, mod_id, version, sha256):
    """The first revocation entry matching this build, or None (SPEC 9.4)."""
    for r in rev_entries:
        if r.get("sha256") and r["sha256"] == sha256:
            return r
        if r.get("id") == mod_id and "versions" in r:
            try:
                if satisfies(version, r["versions"]):
                    return r
            except ValueError:
                continue
    return None


# ---------------------------------------------------------------------------
# RSA PKCS#1 v1.5 + SHA-256
# ---------------------------------------------------------------------------

_SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


def _der_read(data, pos):
    tag = data[pos]
    pos += 1
    ln = data[pos]
    pos += 1
    if ln & 0x80:
        n = ln & 0x7F
        ln = int.from_bytes(data[pos:pos + n], "big")
        pos += n
    return tag, data[pos:pos + ln], pos + ln


def load_public_key(pem_text):
    """(n, e) from a PEM 'PUBLIC KEY' (SPKI) or 'RSA PUBLIC KEY' (PKCS#1)."""
    m = re.search(r"-----BEGIN (RSA )?PUBLIC KEY-----(.*?)-----END (RSA )?PUBLIC KEY-----", pem_text, re.S)
    if not m:
        raise ValueError("no PEM public key found")
    der = base64.b64decode("".join(m.group(2).split()))
    tag, body, _ = _der_read(der, 0)
    if tag != 0x30:
        raise ValueError("bad key")
    if not m.group(1):
        # SubjectPublicKeyInfo: SEQUENCE { SEQUENCE { OID, NULL }, BIT STRING }
        _, _alg, pos = _der_read(body, 0)
        tag, bits, _ = _der_read(body, pos)
        if tag != 0x03:
            raise ValueError("bad key")
        tag, body, _ = _der_read(bits[1:], 0)
    tag, n_bytes, pos = _der_read(body, 0)
    tag2, e_bytes, _ = _der_read(body, pos)
    if tag != 0x02 or tag2 != 0x02:
        raise ValueError("bad key")
    return int.from_bytes(n_bytes, "big"), int.from_bytes(e_bytes, "big")


def rsa_verify(pem_text, data, sig_b64):
    """True if sig_b64 is a valid RSA PKCS#1 v1.5 SHA-256 signature of data."""
    try:
        n, e = load_public_key(pem_text)
        sig = base64.b64decode(sig_b64, validate=True)
    except (ValueError, IndexError, TypeError):
        return False
    k = (n.bit_length() + 7) // 8
    if len(sig) != k:
        return False
    s = int.from_bytes(sig, "big")
    if s >= n:
        return False
    em = pow(s, e, n).to_bytes(k, "big")
    t = _SHA256_PREFIX + hashlib.sha256(data).digest()
    expected = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return em == expected


def openssl_sign(key_path, data):
    """Base64 signature, made with `openssl dgst -sha256 -sign` (as sfmod does)."""
    p = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key_path], input=data,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode != 0:
        raise RuntimeError("signing failed: " + p.stderr.decode(errors="replace").strip())
    return base64.b64encode(p.stdout).decode("ascii")
