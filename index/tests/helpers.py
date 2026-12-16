"""Shared test helpers: paths, temp mods, zips, test keys."""

import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TESTS = os.path.join(ROOT, "tests")
FIXTURES = os.path.join(TESTS, "fixtures")
sys.path.insert(0, os.path.join(ROOT, "scanner"))
sys.path.insert(0, os.path.join(ROOT, "tools"))

ZIP_TIME = (2026, 1, 1, 0, 0, 0)


def manifest(mod_id="testmod", version="1.0.0", type_="code", **extra):
    m = {
        "manifest": 2,
        "id": mod_id,
        "name": "Test Mod",
        "version": version,
        "type": type_,
        "description": "A mod for tests.",
        "authors": ["tester"],
        "licence": "MIT",
        "source": "https://github.com/example/%s" % mod_id,
        "sf_api": 2,
    }
    if type_ == "code":
        m["requires"] = {"modapi": ">=1.0.0"}
    m.update(extra)
    return m


def make_folder(base, files, man=None):
    """A mod repo folder: manifest.json + res/<path> (or pack/<path>)."""
    man = man or manifest()
    os.makedirs(base, exist_ok=True)
    with open(os.path.join(base, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(man, f, indent=2)
    top = "pack" if man.get("type") == "pack" else "res"
    for rel, data in files.items():
        p = os.path.join(base, top, *rel.split("/"))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data.encode("utf-8") if isinstance(data, str) else data)
    return base


def zip_bytes(entries, man=None, mod_id=None):
    """A mod zip. entries: {name: bytes|str}; the manifest is added unless man is False."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        if man is not False:
            man = man or manifest()
            mid = mod_id or man["id"]
            zi = zipfile.ZipInfo("sfmods/%s/manifest.json" % mid, ZIP_TIME)
            zi.external_attr = 0o644 << 16
            z.writestr(zi, json.dumps(man, indent=2))
        for name, data in sorted(entries.items()):
            zi = zipfile.ZipInfo(name, ZIP_TIME)
            zi.external_attr = 0o644 << 16
            z.writestr(zi, data.encode("utf-8") if isinstance(data, str) else data)
    return buf.getvalue()


def write_zip(path, entries, man=None):
    data = zip_bytes(entries, man)
    with open(path, "wb") as f:
        f.write(data)
    return hashlib.sha256(data).hexdigest(), len(data)


class TempDir:
    def __enter__(self):
        self.path = tempfile.mkdtemp(prefix="sfindex-test-")
        return self.path

    def __exit__(self, *a):
        shutil.rmtree(self.path, ignore_errors=True)


def have_openssl():
    return shutil.which("openssl") is not None


def make_test_key(dirpath):
    """A throwaway RSA-3072 key pair for tests (never a real key)."""
    priv = os.path.join(dirpath, "test_private.pem")
    pub = os.path.join(dirpath, "test_public.pem")
    subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", priv],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(["openssl", "pkey", "-in", priv, "-pubout", "-out", pub],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return priv, pub
