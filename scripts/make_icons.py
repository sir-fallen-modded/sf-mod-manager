"""App icons for the manager (src-tauri/icons): the window, taskbar, exe and
installer icon. Made from src-tauri/icons/icon_source.png (512x512, 8-bit RGBA,
transparent outside the rounded square), scaled down by area averaging.
Pure Python (no image libraries).

    python3 scripts/make_icons.py

To change the icon: save the new picture as icon_source.png (512x512 RGBA PNG,
not interlaced) and run this again.

The icons are baked into the app when Rust compiles, and cargo does not notice
them changing, so this also marks build.rs and src/lib.rs as changed: the next
npm run tauri dev / release.ps1 then builds the new icons in.
"""
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "src-tauri", "icons")
SRC = os.path.join(OUT, "icon_source.png")
ICO_SIZES = [16, 24, 32, 48, 64, 256]   # Windows picks per DPI: 24 and 64 keep 125%/150% sharp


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
            assert depth == 8 and ctype == 6 and interlace == 0, "icon_source.png must be 8-bit RGBA, not interlaced"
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


SW, SH, SRC_ROWS = read_png(SRC)
assert SW == SH, "icon_source.png must be square"
# premultiplied alpha, so transparent pixels don't bleed their colour into the edge
PRE = [[(r * a / 255.0, g * a / 255.0, b * a / 255.0, float(a)) for (r, g, b, a) in row] for row in SRC_ROWS]


def weights(src, dst):
    """For each output pixel: [(source index, weight)] covering its area."""
    s = src / dst
    out = []
    for i in range(dst):
        lo, hi = i * s, (i + 1) * s
        ws = []
        for j in range(int(lo), min(src, int(hi) + 1)):
            w = min(hi, j + 1) - max(lo, j)
            if w > 1e-9:
                ws.append((j, w / s))
        out.append(ws)
    return out


def pixels(n):
    """n x n rows of 8-bit RGBA tuples, area-averaged from the source."""
    if n == SW:
        return SRC_ROWS
    wx = weights(SW, n)
    horiz = [[tuple(sum(row[j][k] * w for j, w in ws) for k in range(4)) for ws in wx] for row in PRE]
    out = []
    for ws in weights(SH, n):
        line = []
        for x in range(n):
            r, g, b, a = (sum(horiz[j][x][k] * w for j, w in ws) for k in range(4))
            if a < 0.5:
                line.append((0, 0, 0, 0))
            else:
                line.append(tuple(min(255, round(c * 255.0 / a)) for c in (r, g, b)) + (min(255, round(a)),))
        out.append(line)
    return out


def png(n):
    rows = b"".join(b"\x00" + bytes(c for px in line for c in px) for line in pixels(n))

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
    f.write(ico(ICO_SIZES))
print("icons written to", os.path.normpath(OUT), "from", os.path.normpath(SRC))
# make cargo rebuild with the new icons (it does not watch them)
for f in (os.path.join(HERE, "..", "src-tauri", "build.rs"), os.path.join(HERE, "..", "src-tauri", "src", "lib.rs")):
    os.utime(f, None)
