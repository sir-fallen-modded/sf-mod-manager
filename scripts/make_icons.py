"""App icons for the manager (src-tauri/icons), from the knight sprite
src/app/assets/knight.png (16x16), scaled up by whole pixels so it stays crisp.
Pure Python (no image libraries).

    python3 scripts/make_icons.py

The icons are baked into the app when Rust compiles, and cargo does not notice
them changing, so this also marks build.rs and src/lib.rs as changed: the next
npm run tauri dev / release.ps1 then builds the new icons in.
"""
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "src", "app", "assets", "knight.png")
OUT = os.path.join(HERE, "..", "src-tauri", "icons")


def read_png(path):
    """(width, height, rows of RGBA tuples) for an 8-bit RGBA, non-interlaced PNG."""
    data = open(path, "rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos, idat = 8, b""
    w = h = 0
    while pos < len(data):
        n, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if kind == b"IHDR":
            w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", body)
            assert depth == 8 and ctype == 6 and interlace == 0, "knight.png must be 8-bit RGBA, not interlaced"
        elif kind == b"IDAT":
            idat += body
        pos += 12 + n
    raw = zlib.decompress(idat)
    stride = w * 4
    rows, prev = [], bytearray(stride)
    for y in range(h):
        f = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - 4] if i >= 4 else 0
            b = prev[i]
            c = prev[i - 4] if i >= 4 else 0
            if f == 1:
                line[i] = (line[i] + a) & 255
            elif f == 2:
                line[i] = (line[i] + b) & 255
            elif f == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append([tuple(line[x * 4:x * 4 + 4]) for x in range(w)])
        prev = line
    return w, h, rows


SW, SH, SPRITE = read_png(SRC)
CLEAR = (0, 0, 0, 0)


def png(n):
    k = max(1, min(n // SW, n // SH))           # whole-pixel scale
    ox, oy = (n - SW * k) // 2, (n - SH * k) // 2

    def px(x, y):
        sx, sy = (x - ox) // k, (y - oy) // k
        return SPRITE[sy][sx] if 0 <= sx < SW and 0 <= sy < SH and x >= ox and y >= oy else CLEAR

    rows = b"".join(b"\x00" + bytes(c for x in range(n) for c in px(x, y)) for y in range(n))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", n, n, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def ico(sizes):
    imgs = [png(s) for s in sizes]
    head = struct.pack("<HHH", 0, 1, len(imgs))
    off = 6 + 16 * len(imgs)
    entries = b""
    for s, data in zip(sizes, imgs):
        entries += struct.pack("<BBBBHHII", s % 256, s % 256, 0, 0, 1, 32, len(data), off)
        off += len(data)
    return head + entries + b"".join(imgs)


os.makedirs(OUT, exist_ok=True)
for name, size in (("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256), ("icon.png", 512)):
    with open(os.path.join(OUT, name), "wb") as f:
        f.write(png(size))
with open(os.path.join(OUT, "icon.ico"), "wb") as f:
    f.write(ico([16, 32, 48, 256]))
print("icons written to", os.path.normpath(OUT), "from", os.path.normpath(SRC))
# make cargo rebuild with the new icons (it does not watch them)
for f in (os.path.join(HERE, "..", "src-tauri", "build.rs"), os.path.join(HERE, "..", "src-tauri", "src", "lib.rs")):
    os.utime(f, None)
