"""Mask and depth bundles: one file per finished mask or depth pass, named by its own sha256, kept in ~/.crisalida/grade/mattes.

numpy and zlib only (no torch, no cv2). The page reads the same files (web/grade/js/mattes.js).

File layout (all numbers little-endian):

    "CRMATTE1"                 8 bytes
    header length              uint32
    header                     JSON, utf-8
    frame table                frames x (uint32 offset, uint32 length), offsets counted from the start of the data
    data                       one zlib stream per frame (frames with the same bytes share one stream)

header = {v:1, kind:"mask"|"depth", width, height, frames, fps, format:"u8"|"f16", predictor:"up",
          clip:{name,frames,width,height}, covers:[[s,e],...], boxes:[[x0,y0,x1,y1]|null per frame], made:{model,seconds,date}, norm?}

covers: [start, end) pairs, end not included (the same way the page counts shots).
A frame's stream inflates to height rows of width samples (u8: 1 byte, f16: 2 bytes, little-endian) after the "up" predictor:
each row is stored minus the row above it, wrapping (mod 256 for u8; on the 16-bit patterns, mod 65536, for f16). Row 0 is stored as it is.
A frame that is not covered inflates to 0 bytes: it reads as all zero, and the page gives it no effect.
boxes: where the mask is (u8 only, value above the box threshold), in the bundle's own pixels, x1 / y1 not included."""
from __future__ import annotations

import hashlib
import json
import os
import struct
import time
import uuid
import zlib

MAGIC = b"CRMATTE1"
VERSION = 1
KINDS = ("mask", "depth")
FORMATS = {"u8": ("<u1", 1), "f16": ("<f2", 2)}
EMPTY = zlib.compress(b"", 9)


class BundleError(Exception):
    """A plain sentence for the person using the page."""


# ---- the "up" predictor ----

def _bits(frame, fmt):
    """The frame as unsigned integers the predictor can wrap: u8 as it is, f16 as its 16-bit patterns."""
    import numpy as np
    if fmt == "u8":
        return np.ascontiguousarray(frame, dtype=np.uint8)
    return np.ascontiguousarray(frame, dtype="<f2").view("<u2")


def encode_frame(frame, fmt):
    """2-D array -> one zlib stream (row minus the row above, wrapping)."""
    import numpy as np
    bits = _bits(frame, fmt)
    up = bits.copy()
    up[1:] = bits[1:] - bits[:-1]          # unsigned arithmetic wraps by itself
    return zlib.compress(up.tobytes(), 6)


def decode_frame(chunk, fmt, width, height):
    """One zlib stream -> 2-D array (uint8 or float16). An empty stream gives zeros."""
    import numpy as np
    raw = zlib.decompress(chunk)
    kind = "<u1" if fmt == "u8" else "<u2"
    if not raw:
        return np.zeros((height, width), dtype=np.uint8 if fmt == "u8" else np.float16)
    if len(raw) != width * height * FORMATS[fmt][1]:
        raise BundleError("A frame of this mask file has the wrong size. The file is damaged.")
    bits = np.frombuffer(raw, dtype=kind).reshape(height, width).copy()
    np.cumsum(bits, axis=0, dtype=bits.dtype, out=bits)   # undo the predictor; wraps the same way
    return bits if fmt == "u8" else bits.view("<f2").astype(np.float16)


def box_of(frame, threshold=8):
    """[x0, y0, x1, y1] (x1 / y1 not included) of the samples above threshold, or None."""
    import numpy as np
    on = np.asarray(frame) > threshold
    rows, cols = np.flatnonzero(on.any(axis=1)), np.flatnonzero(on.any(axis=0))
    if not len(rows):
        return None
    return [int(cols[0]), int(rows[0]), int(cols[-1]) + 1, int(rows[-1]) + 1]


def fit(width, height, long_side):
    """The clip's shape with its long side at most long_side (never larger than the clip), both sides even and at least 2."""
    scale = min(1.0, float(long_side) / max(width, height))
    w = max(2, int(round(width * scale / 2.0)) * 2)
    h = max(2, int(round(height * scale / 2.0)) * 2)
    return w, h


def join_covers(covers):
    """Sorted, touching or overlapping [s, e) spans joined."""
    spans = sorted([int(s), int(e)] for s, e in covers if int(e) > int(s))
    out = []
    for s, e in spans:
        if out and s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return out


def covered(covers, index):
    return any(s <= index < e for s, e in covers)


# ---- writing ----

def _check_header(header):
    if header.get("kind") not in KINDS:
        raise BundleError("Internal: a mask file must be a mask or a depth pass.")
    if header.get("format") not in FORMATS:
        raise BundleError("Internal: unknown sample format.")
    for key in ("width", "height", "frames"):
        if not isinstance(header.get(key), int) or header[key] < 1:
            raise BundleError(f"Internal: the mask file needs a whole number {key}.")


def write_bundle(folder, header, frames, box_threshold=8):
    """header: the fields above (v, predictor, boxes and covers are filled in when missing).
    frames: an iterable of exactly header["frames"] items, each a 2-D array (height x width) or None (not covered).
    Written to a .part file, then renamed to its sha256. -> (digest, path)"""
    import numpy as np
    header = dict(header)
    _check_header(header)
    width, height, count, fmt = header["width"], header["height"], header["frames"], header["format"]
    header.setdefault("v", VERSION)
    header["predictor"] = "up"
    if "covers" in header:
        header["covers"] = join_covers(header["covers"])
    os.makedirs(folder, exist_ok=True)
    part = os.path.join(str(folder), f".{uuid.uuid4().hex}.part")
    body = os.path.join(str(folder), f".{uuid.uuid4().hex}.body")
    table, boxes, seen, found_covers = [], [], {}, []
    size = 0
    try:
        with open(body, "wb") as out:
            def put(chunk):
                nonlocal size
                if chunk in seen:          # identical frames (and every frame that is not covered) share one stream
                    return seen[chunk]
                seen[chunk] = (size, len(chunk))
                out.write(chunk)
                size += len(chunk)
                return seen[chunk]
            index = 0
            for frame in frames:
                if index >= count:
                    raise BundleError("Internal: more frames than the mask file says.")
                if frame is None:
                    table.append(put(EMPTY))
                    boxes.append(None)
                else:
                    frame = np.asarray(frame)
                    if frame.shape != (height, width):
                        raise BundleError(f"Internal: frame {index} is {frame.shape[1]}x{frame.shape[0]}, the mask file is {width}x{height}.")
                    table.append(put(encode_frame(frame, fmt)))
                    boxes.append(box_of(frame, box_threshold) if fmt == "u8" else None)
                    if found_covers and found_covers[-1][1] == index:
                        found_covers[-1][1] = index + 1
                    else:
                        found_covers.append([index, index + 1])
                index += 1
            if index != count:
                raise BundleError(f"Internal: {index} frames were made, the mask file says {count}.")
        header.setdefault("covers", found_covers)
        header["boxes"] = header.get("boxes") or boxes
        if len(header["boxes"]) != count:
            raise BundleError("Internal: one box per frame is needed.")
        head = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        digest = hashlib.sha256()
        with open(part, "wb") as out:
            for piece in (MAGIC, struct.pack("<I", len(head)), head, b"".join(struct.pack("<II", o, n) for o, n in table)):
                out.write(piece)
                digest.update(piece)
            with open(body, "rb") as data:
                while True:
                    block = data.read(1 << 20)
                    if not block:
                        break
                    out.write(block)
                    digest.update(block)
        name = digest.hexdigest()
        target = os.path.join(str(folder), name)
        if os.path.exists(target):
            os.unlink(part)
        else:
            os.replace(part, target)
        return name, target
    finally:
        for leftover in (part, body):
            if os.path.exists(leftover):
                try:
                    os.unlink(leftover)
                except OSError:
                    pass


# ---- reading ----

class Bundle:
    """An open bundle: .header, .frame(i) (2-D array), .chunk(i) (the stored bytes)."""

    def __init__(self, path):
        self.path = str(path)
        with open(self.path, "rb") as f:
            if f.read(8) != MAGIC:
                raise BundleError("That is not a mask file.")
            (length,) = struct.unpack("<I", f.read(4))
            if not 2 <= length <= 64 * 1024 * 1024:
                raise BundleError("That mask file is damaged.")
            try:
                self.header = json.loads(f.read(length).decode("utf-8"))
            except ValueError:
                raise BundleError("That mask file is damaged.")
            _check_header(self.header)
            count = self.header["frames"]
            raw = f.read(8 * count)
            if len(raw) != 8 * count:
                raise BundleError("That mask file is cut short.")
            self.table = [struct.unpack_from("<II", raw, 8 * i) for i in range(count)]
            self.data_start = 12 + length + 8 * count
        size = os.path.getsize(self.path)
        if any(self.data_start + o + n > size for o, n in self.table):
            raise BundleError("That mask file is cut short.")

    def chunk(self, index):
        offset, length = self.table[index]
        with open(self.path, "rb") as f:
            f.seek(self.data_start + offset)
            return f.read(length)

    def frame(self, index):
        h = self.header
        return decode_frame(self.chunk(index), h["format"], h["width"], h["height"])

    def empty(self, index):
        return self.chunk(index) == EMPTY


def read_header(path):
    return Bundle(path).header


def read_frame(path, index):
    return Bundle(path).frame(index)


def merge(folder, base_path, new_path, made=None):
    """Two bundles of the same clip, kind and size -> a new one: the new bundle's covered frames, the base's everywhere else.
    covers = both joined. Stored streams are copied as they are (nothing is decoded). -> (digest, path)"""
    base, new = Bundle(base_path), Bundle(new_path)
    a, b = base.header, new.header
    for key in ("kind", "format", "width", "height", "frames"):
        if a.get(key) != b.get(key):
            raise BundleError("These two masks were made at different sizes or on different clips, so they cannot be joined.")
    if (a.get("clip") or {}) != (b.get("clip") or {}):
        raise BundleError("These two masks were made on different clips, so they cannot be joined.")
    new_covers = join_covers(b.get("covers") or [])
    header = dict(a)
    header["covers"] = join_covers((a.get("covers") or []) + new_covers)
    header["boxes"] = [(b["boxes"][i] if covered(new_covers, i) else a["boxes"][i]) for i in range(a["frames"])]
    header["made"] = made or b.get("made") or a.get("made")
    if a.get("norm") or b.get("norm"):   # depth: one entry per shot, {shot:[s,e], low, high}; the new shots replace the old ones
        header["norm"] = [n for n in (a.get("norm") or []) if not any(covered(new_covers, i) for i in range(*n["shot"]))] + list(b.get("norm") or [])
    chunks = [new.chunk(i) if covered(new_covers, i) else base.chunk(i) for i in range(a["frames"])]
    return write_chunks(folder, header, chunks)


def write_chunks(folder, header, chunks):
    """Like write_bundle, for streams that are already compressed (encode_frame, or EMPTY for a frame that is not covered).
    header must be complete (boxes, covers). -> (digest, path)"""
    header = dict(header, v=header.get("v", VERSION), predictor="up")
    _check_header(header)
    if len(chunks) != header["frames"] or len(header.get("boxes") or []) != header["frames"]:
        raise BundleError("Internal: one stream and one box per frame are needed.")
    table, seen, body = [], {}, []
    size = 0
    for chunk in chunks:
        if chunk not in seen:
            seen[chunk] = (size, len(chunk))
            body.append(chunk)
            size += len(chunk)
        table.append(seen[chunk])
    head = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    blob = MAGIC + struct.pack("<I", len(head)) + head + b"".join(struct.pack("<II", o, n) for o, n in table) + b"".join(body)
    name = hashlib.sha256(blob).hexdigest()
    os.makedirs(folder, exist_ok=True)
    target = os.path.join(str(folder), name)
    if not os.path.exists(target):
        part = os.path.join(str(folder), f".{uuid.uuid4().hex}.part")
        with open(part, "wb") as out:
            out.write(blob)
        os.replace(part, target)
    return name, target


def made(model, seconds):
    return {"model": str(model), "seconds": round(float(seconds), 2), "date": time.strftime("%Y-%m-%dT%H:%M:%S")}


def check_digest(path, digest):
    """True when the file's sha256 is its name."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            block = f.read(1 << 20)
            if not block:
                break
            h.update(block)
    return h.hexdigest() == digest
