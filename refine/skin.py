"""Real skin: Morpho's last step. The scanned skin of a real person, laid on a face that is already there.

The face is followed once per shot (skin_follow.py), then every picture gets the skin (skin_lay.py). Nothing is drawn by an AI: the person stays the same person,
and outside the face not one dot changes. Choosing happens on one still picture, because following nine pictures takes seconds.

    people()                       whose skin there is
    still(path, frame, ve)         one picture, before and after
    lay(record, clip, ve, ...)     the whole clip -> a new file

Settings live in Morpho's finish block (ve.py): skin, skin_who, skin_sharp (the video's own skin), skin_strength (of the pores), skin_pores (their size), skin_lines, skin_freckles, skin_shine, skin_seed, and skin_own = faces that get something else.
The scans are HSRD-100 (CC BY 4.0): the credit in face/skins/CREDITS.md and CREDIT below has to stay with them.
Importing this file needs no torch, cv2 or numpy."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import threading
import time
from collections import OrderedDict
from pathlib import Path

from . import store

CREDIT = "Skin from HSRD-100, 100 High-Quality 3D Human Scans (Digital Reality Lab), CC BY 4.0"
CREDIT_URL = "https://huggingface.co/datasets/digitalrealitylab/HSRD-100"
FOLDER = Path(__file__).resolve().parent / "face" / "skins"
KEPT = store.CACHE / "skin"
NONE = "none"
# What looked right for each scan at 100 %. white = from how pale a face on there is no extra shine; brow = how much finer the forehead is;
# folds = the scan has the big lines of its own face in it, so they stay in place when the pores change size.
PEOPLE = OrderedDict([                # by age. bumps, colour, pores: how strong this scan has to be made, so that 100 % looks equally strong for everybody
    ("woman-21", {"name": "Woman, 21", "bumps": 3.60, "colour": 1.10, "pores": .50, "shine": .30, "white": .42, "brow": .30}),
    ("woman-22", {"name": "Woman, 22", "bumps": 2.70, "colour": .60, "pores": .25, "shine": .30, "white": .42, "brow": .30}),
    ("woman-23", {"name": "Woman, 23", "bumps": 2.50, "colour": 1.20, "pores": .40, "shine": .30, "white": .42, "brow": .30}),
    ("man-24", {"name": "Man, 24", "bumps": 1.80, "colour": .90, "pores": .22, "shine": .30, "white": .42, "brow": .30}),
    ("person-25", {"name": "Person, 25", "bumps": 2.60, "colour": 1.10, "pores": .42, "shine": .30, "white": .42, "brow": .30}),
    ("woman-41", {"name": "Woman, 41", "bumps": 1.80, "colour": .80, "pores": .17, "shine": .26, "white": .38, "brow": .18}),
    ("man-50", {"name": "Man, 50", "bumps": 2.00, "colour": .90, "pores": .45, "shine": .36, "white": .52, "brow": .40}),
    ("woman-60", {"name": "Woman, 60", "bumps": 1.60, "colour": .80, "pores": .30, "shine": .34, "white": .45, "brow": .50, "folds": True}),
    ("man-62", {"name": "Man, 62", "bumps": 2.00, "colour": .80, "pores": .30, "shine": .30, "white": .42, "brow": .30}),
    ("man-64", {"name": "Man, 64", "bumps": 2.30, "colour": .55, "pores": .24, "shine": .30, "white": .42, "brow": .30}),
])
DEFAULTS = {"skin": False, "skin_who": "woman-41", "skin_sharp": 0.3, "skin_strength": 0.3, "skin_pores": 1.0, "skin_lines": 0.0, "skin_freckles": 0.0, "skin_seed": 0, "skin_shine": 1.0, "skin_own": {}}
# it starts soft (owner, 29 Dec 2026; VE_DEFAULT in app.js has the same numbers). Where the sliders started before 1.16.0:
BEFORE = {"skin_who": "woman-41", "skin_sharp": 0.0, "skin_strength": 1.0, "skin_pores": 1.0, "skin_lines": 0.0, "skin_freckles": 0.0, "skin_seed": 0, "skin_shine": 1.0}
OWN = ("who", "sharp", "strength", "pores", "lines", "freckles", "seed", "shine")
SEEN = 1.6                          # Pores at 100 % have to be seen in the whole picture, at normal size, while the film plays (owner, 28 Dec 2026)
SMALLEST = 90                       # a face lower than this many dots shows no pores anyway
HDR_WORDS = "Real skin works on normal videos, and this one is HDR. Put the skin on first, then make it HDR."
CARD_GB = 2.2                       # free memory the graphics card needs for this, and more for a face of more than a million dots
AROUND = 4                          # pictures before and after the still one, for the light and the position


def people():
    return [{"id": k, "name": v["name"]} for k, v in PEOPLE.items() if (FOLDER / k / "h.webp").is_file()]


# ---- settings ----

def _number(value, low, high, what):
    try:
        value = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{what} needs a number.")
    if not low <= value <= high:
        raise ValueError(f"{what} goes from {low:g} to {high:g}.")
    return value


def _choice(raw, whole=True):
    """who, sharp, strength (of the pores), pores (their size), lines, freckles, seed, shine with every value in range"""
    who = str(raw.get("who") or "woman-41")
    if who not in PEOPLE and not (who == NONE and not whole):
        raise ValueError("Pick a skin: " + ", ".join(v["name"] for v in PEOPLE.values()) + ".")
    return {"who": who, "sharp": round(_number(raw.get("sharp", 0), 0, 2, "Sharpness"), 3), "strength": round(_number(raw.get("strength", 1), 0, 2, "Pores"), 3), "pores": round(_number(raw.get("pores", 1), 0, 2, "Pore size"), 3),
            "lines": round(_number(raw.get("lines", 0), 0, 2, "Fine lines"), 3), "freckles": round(_number(raw.get("freckles", 0), 0, 2, "Freckles"), 3), "seed": int(_number(raw.get("seed", 0), 0, 9999, "Skin seed")),
            "shine": round(_number(raw.get("shine", 1), 0, 2, "Skin shine"), 3)}


def older(block):
    """Settings kept by a Morpho before 1.16.0, when Pores started at 100 % (withVe in app.js does the same)."""
    if not all(k in block for k in ("skin_who", "skin_strength", "skin_shine")):
        return block                                                        # no skin in it, or only a change of one setting
    if not block.get("skin") and all(block.get(k, v) == v for k, v in BEFORE.items()):
        return {**block, **{k: DEFAULTS[k] for k in BEFORE}}                # Real skin was never used here: it starts soft
    return {**{k: v for k, v in BEFORE.items() if k not in block}, **block}   # used before: it keeps the look it had


def clean(block):
    """The skin part of Morpho's finish block, checked."""
    base = _choice({k: block.get("skin_" + k, DEFAULTS["skin_" + k]) for k in OWN})
    out = {"skin": bool(block.get("skin")), **{"skin_" + k: v for k, v in base.items()}}
    own, kept = block.get("skin_own") or {}, []
    if isinstance(own, dict):
        for item in (own.get("list") or [])[:40]:
            try:
                kept.append({"frame": max(int(item["frame"]), 0), "first": max(int(item.get("first", item["frame"])), 0), "last": max(int(item.get("last", item["frame"])), 0), "x": round(_number(item["x"], 0, 1, "x"), 4), "y": round(_number(item["y"], 0, 1, "y"), 4), **_choice({**base, **item}, False)})
            except (KeyError, TypeError):
                continue
    out["skin_own"] = {"of": str(own.get("of") or ""), "list": kept} if kept else {}
    return out


def _pore_size(slider):
    """0 = less than half as wide as scanned, 1 = as scanned, 2 = almost twice as wide"""
    return .45 ** (1 - slider) if slider < 1 else 1.8 ** (slider - 1)


def mix_of(choice):
    """The person's own numbers, turned up or down by the sliders. Every slider moves only its own thing (owner, 29 Dec 2026): strength = the pores, and nothing else."""
    if choice["who"] == NONE or (choice["sharp"] <= 0 and choice["strength"] <= 0 and choice["lines"] <= 0 and choice["freckles"] <= 0 and choice["shine"] <= 1):
        return None
    p, s = PEOPLE[choice["who"]], SEEN * (choice["strength"] if choice["strength"] < 1 else 1 + 1.1 * (choice["strength"] - 1))      # the top is much stronger, and still skin and not leather
    return {"skin": choice["who"], "seed": choice["seed"], "bumps": p["bumps"] * s, "pores": p["pores"] * s, "colour": p["colour"] * min(s, 1.2),
            "sharp": choice["sharp"], "lines": choice["lines"], "freckles": choice["freckles"], "seen": s, "shine": p["shine"] * 1.7 * min(choice["shine"], 1.2), "white": p["white"], "brow": p["brow"], "folds": p.get("folds", False), "size": _pore_size(choice["pores"]), "oil": max(choice["shine"] - 1, 0) * 1.5}                        # oil: above 100 % shine also means oily skin


def _spot(track, i):
    """left, top, right, bottom of the face in one of its pictures, in dots"""
    import numpy as np
    p = (track.P[i][:468, :2] + .5) * track.win[i, 0] + track.win[i, 1:]
    return np.concatenate([p.min(0), p.max(0)])


def _choices(tracks, ve, source, first, w, h):
    """What each face gets: its own skin when the person picked one for it, else the one for every face. first = the picture of the whole video these tracks start at.
    -> [(choice, number in the list or -1)]"""
    import numpy as np
    everyone = {k: ve["skin_" + k] for k in OWN}
    out, own = [(everyone, -1)] * len(tracks), ve.get("skin_own") or {}
    if not tracks or own.get("of") != source:
        return out
    begin, end = first + min(t.start for t in tracks), first + max(t.start + t.n for t in tracks)
    for number, item in enumerate(own["list"]):
        x, y, best = item["x"] * w, item["y"] * h, (1., None)
        for k, t in enumerate(tracks):
            i = item["frame"] - first - t.start
            if item.get("last", item["frame"]) < begin or item.get("first", item["frame"]) >= end:
                continue                                                       # chosen in another shot
            l, u, r, d = _spot(t, min(max(i, 0), t.n - 1))
            far = np.hypot(x - (l + r) / 2, y - (u + d) / 2) / max(d - u, r - l) + (0 if 0 <= i < t.n else .3)
            if far < best[0]:
                best = (far, k)
        if best[1] is not None:
            out[best[1]] = ({k: item[k] for k in OWN}, number)
    return out


# ---- the graphics card, or the processor ----

def _device(still=False, face_dots=1e6):
    """The card when it has room and nobody renders on it, else the processor: the same picture, slower."""
    import torch
    if not torch.cuda.is_available() or os.environ.get("CRISALIDA_SKIN_ON") == "processor":
        return torch.device("cpu")
    if still and _somebody_renders():
        return torch.device("cpu")
    try:
        from ..hub.gpu import free_gb
        return torch.device("cuda" if free_gb() >= CARD_GB + .4 * max(face_dots / 1e6 - 1, 0) else "cpu")
    except Exception:
        return torch.device("cpu")


def _somebody_renders():
    try:
        from shared.api import _GENERATION_LOCK
        if _GENERATION_LOCK.locked():
            return True
    except Exception:
        pass
    from .runner import current
    return current() is not None


# ---- following, kept so that changing a slider never follows again ----

_recent, _recent_lock = OrderedDict(), threading.Lock()


def _stamp(clip):
    s = os.stat(clip)
    return f"{os.path.basename(clip)}|{s.st_size}|{s.st_mtime_ns}"


def _tracks(clip, info, start, count, quick, say, stopped):
    """The faces in these pictures, from memory, from the disk, or followed now. None when stopped."""
    from . import skin_follow
    from .area_refine import _ffmpeg
    key = hashlib.sha1(f"{_stamp(clip)}|{start}|{count}|{quick}|{skin_follow.VERSION}".encode("utf-8")).hexdigest()[:20]
    with _recent_lock:
        if key in _recent:
            _recent.move_to_end(key)
            return _recent[key]
    folder = KEPT / key
    if (folder / "done").is_file():
        tracks = [skin_follow.Track.load(p) for p in sorted(folder.glob("*.npz"))]
    else:
        tracks = skin_follow.follow(_ffmpeg(), clip, info, start, count, quick, say, stopped)
        if tracks is None:
            return None
        if not quick:
            folder.mkdir(parents=True, exist_ok=True)
            for i, track in enumerate(tracks):
                track.save(folder / f"{i}.npz")
            (folder / "done").write_text("ok", encoding="utf-8")
            _tidy()
    with _recent_lock:
        _recent[key] = tracks
        while len(_recent) > 6:
            _recent.popitem(last=False)
    return tracks


def _tidy(keep=40):
    """Only the newest followed shots stay on the disk (a few MB each)."""
    import shutil
    folders = sorted((p for p in KEPT.iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime)
    for old in folders[:-keep]:
        shutil.rmtree(old, ignore_errors=True)


# ---- one still picture ----

_stills, _still_lock = OrderedDict(), threading.Lock()


def still(path, frame, ve, face=None, width=None, source=None, start=0, frames=0):
    """One picture close to the face, before and after. path = the shot on screen, source, start and frames = the whole video, where the shot begins in it and how long it is.
    face = {"x", "y"} (0..1) picks another face than the biggest one; width = how wide the finished video will be.
    -> what the page shows; the two pictures are fetched with picture(id, which)."""
    import cv2
    import numpy as np
    from . import skin_lay, skin_net
    from .area_refine import _ffmpeg, clip_info
    from .runner import RefineError
    from .shots import source_stamp
    from .ve import is_hdr
    began = time.time()
    if is_hdr(path):
        raise RefineError(HDR_WORDS)
    ve, info = clean(ve), clip_info(path)
    n, w, h = min(info["n"], int(frames or info["n"])), info["w"], info["h"]
    frame, start = min(max(int(frame), 0), n - 1), int(start or 0)
    first = max(min(frame - AROUND, n - 2 * AROUND - 1), 0)
    with _still_lock:                                                          # one at a time: a fast slider must not pile up work
        tracks = _tracks(path, info, first, min(2 * AROUND + 1, n - first), True, lambda *_: None, lambda: False)
        i = frame - first
        here = [(t, c) for t, c in zip(tracks, _choices(tracks, ve, source_stamp(source or path), start + first, w, h)) if 0 <= i - t.start < t.n]
        if not here:
            raise RefineError("No face is big enough in this picture. Move to a moment where a face is closer.")
        spots = [_spot(t, i - t.start) for t, _ in here]
        faces = [{"x": float((l + r) / 2 / w), "y": float((u + d) / 2 / h), "w": float((r - l) / w), "h": float((d - u) / h)} for l, u, r, d in spots]
        pick = int(np.argmin([np.hypot(f["x"] - float(face["x"]), f["y"] - float(face["y"])) for f in faces])) if face else 0
        up = max(min(float(width or w) / w, 3840 / w), 1.)                      # the finished video is bigger: show the skin at that size
        W, H = int(round(w * up / 2)) * 2, int(round(h * up / 2)) * 2
        im = next(iter(skin_lay.follow.frames_of(_ffmpeg(), path, w, h, frame, 1, info["fps"]))).astype(np.float32) / 255
        if up > 1:
            im = cv2.resize(im, (W, H), interpolation=cv2.INTER_LANCZOS4).clip(0, 1)
        device, after = _device(True), im.copy()
        for t, (choice, _) in here:
            mix = mix_of(choice)
            if mix:
                after = _one(skin_lay, t, i - t.start, after, mix, device, W / w)
        f, (choice, number) = faces[pick], here[pick][1]
        side = max(f["h"] * H * 1.45, f["w"] * W * 1.25)
        cw, ch = min(int(side * 1.5), W), min(int(side), H)
        x0, y0 = int(min(max(f["x"] * W - cw / 2, 0), W - cw)), int(min(max(f["y"] * H - ch * .55, 0), H - ch))
        cut = lambda a: cv2.imencode(".jpg", (a[y0:y0 + ch, x0:x0 + cw, ::-1] * 255 + .5).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 95, cv2.IMWRITE_JPEG_SAMPLING_FACTOR, 0x111111])[1].tobytes()
        net = [skin_net.of(t, i - t.start, up, x0, y0, cw, ch) for t, _ in here]
        name = hashlib.sha1(f"{_stamp(path)}|{frame}|{json.dumps(ve, sort_keys=True)}|{pick}|{W}".encode("utf-8")).hexdigest()[:16]
        _stills[name] = {"before": cut(im), "after": cut(after)}
        while len(_stills) > 12:
            _stills.popitem(last=False)
        if device.type == "cuda":
            skin_lay.forget()
        else:
            skin_lay.forget_later()
    return {"id": name, "net": net, "faces": faces, "face": pick, "mine": choice, "own": number, "of": source_stamp(source or path), "at": start + frame, "first": start, "last": start + n - 1,
            "w": cw, "h": ch, "x": round((f["x"] * W - x0) / cw, 4), "y": round((f["y"] * H - y0) / ch, 4), "frame": frame, "device": "card" if device.type == "cuda" else "processor", "seconds": round(time.time() - began, 2)}


def _one(skin_lay, track, i, im, mix, device, up):
    import numpy as np
    import torch
    win = track.win
    try:
        track.win = win * up if up != 1 else win
        layer = skin_lay.Layer(track, device)
        geo = layer.geometry(i)
        x0, y0, x1, y1 = layer.box(i, geo, im.shape[1], im.shape[0])
        if x1 - x0 < 16 or y1 - y0 < 16:
            return im
        cut = torch.from_numpy(np.ascontiguousarray(im[y0:y1, x0:x1])).to(device).permute(2, 0, 1)[None]
        im[y0:y1, x0:x1] = layer.paint(cut, i, geo, (x0, y0, x1, y1), mix)[0].permute(1, 2, 0).cpu().numpy()
        return im
    finally:
        track.win = win


def picture(name, which):
    item = _stills.get(str(name))
    if item is None:
        raise FileNotFoundError("That picture is not kept any more. Move a slider to make it again.")
    return item["after" if which == "after" else "before"]


# ---- the whole clip ----

def _colours(path):
    """How this file turns its colours into numbers, so that untouched dots stay exactly the same: ((red share, blue share), full range, a filter that writes the same labels
    on the new file). The labels go through setparams: as output options, ffmpeg would convert the colours to fit them."""
    from .ve import NO_WINDOW, _ffprobe
    got = {}
    try:
        out = subprocess.run([_ffprobe(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_space,color_range,color_primaries,color_transfer,height",
                              "-of", "json", str(path)], capture_output=True, text=True, timeout=30, creationflags=NO_WINDOW)
        got = (json.loads(out.stdout or "{}").get("streams") or [{}])[0]
    except Exception:
        pass
    known = lambda k: "" if str(got.get(k) or "") in ("unknown", "reserved") else str(got.get(k) or "")
    space, full = known("color_space"), known("color_range") == "pc"
    old = space in ("smpte170m", "bt470bg") or (not space and int(got.get("height") or 720) < 577)
    labels = [f"{k}={v}" for k, v in (("colorspace", space), ("color_primaries", known("color_primaries")), ("color_trc", known("color_transfer"))) if v]
    return (.299, .114) if old else (.2126, .0722), full, "setparams=" + ":".join([f"range={'pc' if full else 'tv'}"] + labels)


def _beside(clip):
    """Where the finished file goes: next to the clip, or in WanGP's outputs folder when the clip is one of Morpho's own working files."""
    from ..hub import paths
    folder = Path(os.path.abspath(clip)).parent
    if paths.INSIDE_WANGP and store.DATA.resolve() in [folder.resolve(), *folder.resolve().parents]:
        folder = store.outputs_dirs()[0]
    return str(folder)


def lay(record, clip, ve, prefix="", start=0, source=None, say=None):
    """The skin on every picture of one clip (one shot). -> the new file; the clip itself when there is no face; None when stopped.
    start = where this clip begins in the whole video, source = the whole video (for faces with their own skin)."""
    from ..hub import gpu, paths
    from .area_refine import clip_info
    from .runner import RefineError, _progress
    from .shots import source_stamp
    from .ve import is_hdr
    tell = say or (lambda share, words: _progress(record, share, f"{prefix}Real skin: {words}"))
    stopped = lambda: bool(record.get("_stop"))
    if is_hdr(clip):
        raise RefineError(HDR_WORDS)
    if stopped():
        return None
    info = clip_info(clip)
    tell(0, "looking for faces")                                               # following is the processor's work, so the graphics card stays free for it
    tracks = _tracks(clip, info, 0, info["n"], False, lambda s, words: tell(.4 * s, words), stopped)
    if tracks is None:
        return None
    chosen = _choices(tracks, ve, source_stamp(source or clip), start, info["w"], info["h"])
    wanted = [(t, mix) for t, mix in ((t, mix_of(c)) for t, (c, _) in zip(tracks, chosen)) if mix]
    record["_faces"] = record.get("_faces", 0) + len(wanted)
    if not wanted:
        return clip
    try:
        if not paths.INSIDE_WANGP:
            return _lay(clip, info, wanted, tell, stopped)
        with gpu.turn("crisalida_refine_skin", "Crisalida Morpho real skin", cancelled=stopped, need_gb=CARD_GB):
            return _lay(clip, info, wanted, tell, stopped)
    except gpu.Stopped:
        return None
    except gpu.GpuError as error:
        raise RefineError(str(error))


def _lay(clip, info, wanted, tell, stopped):
    import torch
    device = _device(face_dots=max(float(t.win[:, 0].max()) ** 2 for t, _ in wanted) * 704 ** 2 * .6)
    try:
        return _lay_on(device, clip, info, wanted, tell, stopped)
    except torch.OutOfMemoryError:
        print("[Morpho] real skin: the graphics card ran out of room, so the processor does it")
        torch.cuda.empty_cache()
        return _lay_on(torch.device("cpu"), clip, info, wanted, tell, stopped)


def _lay_on(device, clip, info, wanted, tell, stopped):
    from concurrent.futures import ThreadPoolExecutor

    import numpy as np
    import torch
    from . import skin_lay
    from ..hub.video import as_they_come
    from .area_refine import _ffmpeg
    from .runner import RefineError, _plain_stem
    from .ve import NO_WINDOW
    w, h, n = info["w"] // 2 * 2, info["h"] // 2 * 2, info["n"]
    jobs = []
    for t, mix in wanted:
        ends = np.arange(t.n, dtype=np.float32)                                # a face that comes or goes inside the shot gets its skin slowly
        t.fade = np.minimum(np.clip((ends + 1) / 6, 0, 1) if t.start > 0 else 1, np.clip((t.n - ends) / 6, 0, 1) if t.start + t.n < n - 1 else 1) * np.ones(t.n, np.float32)
        jobs.append((t, skin_lay.Layer(t, device), mix))
    (kr, kb), full, labels = _colours(clip)
    kg = 1 - kr - kb
    ys, yo, cs = (255., 0., 255.) if full else (219., 16., 224.)
    target = os.path.join(_beside(clip), f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{_plain_stem(clip)}_skin.mp4")
    size, chroma = w * h, (w // 2) * (h // 2)
    decode = subprocess.Popen([_ffmpeg(), "-v", "error", "-i", clip, "-vf", f"crop={w}:{h}:0:0", *as_they_come(_ffmpeg()), "-f", "rawvideo", "-pix_fmt", "yuvj420p" if full else "yuv420p", "-"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
    encode = subprocess.Popen([_ffmpeg(), "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "yuvj420p" if full else "yuv420p", "-s", f"{w}x{h}", "-r", f"{info['fps']:.6f}", "-i", "-",
                               "-i", clip, "-map", "0:v", "-map", "1:a?", "-vf", labels, "-c:v", "libx264", "-crf", "10", "-preset", "fast", "-pix_fmt", "yuvj420p" if full else "yuv420p",
                               "-c:a", "copy", target],
                              stdin=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=NO_WINDOW)
    said = []
    threading.Thread(target=lambda: said.extend(encode.stderr.read().decode("utf-8", "replace").strip().splitlines()[-1:]), daemon=True).start()

    def paint(planes, geos):
        """changes only the dots under the skin; everything else in the picture stays the same number"""
        y, u, v = planes
        for (t, layer, mix), geo in zip(jobs, geos):
            if geo is None:
                continue
            i, g = geo
            x0, y0, x1, y1 = layer.box(i, g, w, h)
            if x1 - x0 < 16 or y1 - y0 < 16:
                continue
            put = lambda a: torch.from_numpy(np.ascontiguousarray(a)).to(device).float()[None, None]
            sy, sc = (slice(y0, y1), slice(x0, x1)), (slice(y0 // 2, y1 // 2), slice(x0 // 2, x1 // 2))
            Y = (put(y[sy]) - yo) / ys
            C = torch.nn.functional.interpolate(torch.cat([put(u[sc]), put(v[sc])], 1), scale_factor=2, mode="bilinear", align_corners=False)
            cb, cr = (C[:, :1] - 128) / cs * 2 * (1 - kb), (C[:, 1:] - 128) / cs * 2 * (1 - kr)
            rgb = torch.cat([Y + cr, Y - (kb * cb + kr * cr) / kg, Y + cb], 1)
            inside = rgb.clamp(0, 1)
            d = layer.paint(inside, i, g, (x0, y0, x1, y1), mix) - inside
            dy = kr * d[:, :1] + kg * d[:, 1:2] + kb * d[:, 2:]
            db, dr = (d[:, 2:] - dy) / (2 * (1 - kb)), (d[:, :1] - dy) / (2 * (1 - kr))
            dc = torch.nn.functional.avg_pool2d(torch.cat([db, dr], 1), 2) * cs
            back = lambda old, change: np.clip(np.rint(old + change.cpu().numpy()), 0 if full else 1, 255 if full else 254).astype(np.uint8)
            y[sy] = back(y[sy], dy[0, 0] * ys)
            u[sc], v[sc] = back(u[sc], dc[0, 0]), back(v[sc], dc[0, 1])
        return planes

    done, stop, last, whole = 0, False, 0., False
    painters = 1 if device.type == "cuda" else 2
    try:
        with skin_lay.follow.few_threads(), ThreadPoolExecutor(8) as pool, ThreadPoolExecutor(painters) as hands:
            def read():
                data = decode.stdout.read(size + 2 * chroma)
                if len(data) < size + 2 * chroma:
                    return None
                a = np.frombuffer(bytearray(data), np.uint8)
                return a[:size].reshape(h, w), a[size:size + chroma].reshape(h // 2, w // 2), a[size + chroma:].reshape(h // 2, w // 2)

            def geometry(k):
                return [(k - t.start, layer.geometry(k - t.start)) if 0 <= k - t.start < t.n else None for t, layer, _ in jobs]
            ahead, waiting, k = [], [], 0
            for j in range(min(12, n)):
                ahead.append(pool.submit(geometry, j))
            while True:
                if stopped():
                    stop = True
                    break
                planes = read()
                if planes is not None:
                    geo = ahead.pop(0) if ahead else None
                    if k + 12 < n:
                        ahead.append(pool.submit(geometry, k + 12))
                    waiting.append(hands.submit(lambda p=planes, g=geo: paint(p, g.result()) if g is not None else p))
                    k += 1
                if waiting and (planes is None or len(waiting) > painters + 1):
                    for plane in waiting.pop(0).result():
                        encode.stdin.write(plane.tobytes())
                    done += 1
                    if time.time() - last > .3:
                        last = time.time()
                        tell(.4 + .6 * done / max(n, 1), f"picture {done} of {n}")
                elif planes is None:
                    break
            for f in ahead + waiting:
                f.cancel()
            whole = not stop
    except (BrokenPipeError, OSError) as error:
        raise RefineError(f"Real skin could not write its video: {said[0] if said else error}.")
    finally:
        decode.stdout.close()
        decode.kill()
        try:
            encode.stdin.close()
        except OSError:
            pass
        encode.wait(timeout=600)
        if not whole and os.path.isfile(target):                               # stopped or failed: no half video stays behind
            os.remove(target)
        skin_lay.forget()
    if stop or encode.returncode != 0 or not os.path.isfile(target):
        try:
            os.remove(target)
        except OSError:
            pass
        if stop:
            return None
        raise RefineError(f"Real skin could not write its video: {said[0] if said else 'the video writer stopped'}.")
    print(f"[Morpho] real skin on {len(jobs)} face(s), {done} pictures, on the {'graphics card' if device.type == 'cuda' else 'processor'} -> {target}")
    return target
