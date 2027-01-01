"""Morpho's REST, mounted by the hub at /api/refine. Imports FastAPI only: cv2, numpy and the engine load inside the routes.

Every error comes back as {"detail": "one plain sentence"} with a 4xx status."""
from __future__ import annotations

import functools
import hashlib
import json
import os
import re
import subprocess
import time
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse

from . import store

router = APIRouter()

VIDEO_EXTENSIONS = (".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi")
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff")
MAX_UPLOAD = 8 * 1024 ** 3


def plain(function):
    """Turn every failure into a 4xx with a sentence a non-programmer can read."""
    @functools.wraps(function)
    def wrapper(*args, **kwargs):
        from .runner import RefineError
        store.ensure_data()
        try:
            return function(*args, **kwargs)
        except HTTPException:
            raise
        except PermissionError as error:
            raise HTTPException(403, str(error))
        except FileNotFoundError as error:
            raise HTTPException(404, str(error) if " " in str(error) else "That file is not there any more.")
        except (RefineError, ValueError, KeyError, TypeError) as error:
            raise HTTPException(400, str(error).strip("'\"") or "That request was not understood.")
        except Exception as error:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            raise HTTPException(500, f"Something went wrong: {error}")
    return wrapper


def _file(path) -> str:
    return str(store.allowed(path)).replace("\\", "/")


def _mode(mode) -> str:
    from .runner import MODES
    if mode not in MODES:
        raise ValueError("The mode must be upscale, objects or hdr.")
    return mode


def _size(size) -> str:
    from .runner import SIZE_CHOICES
    if size not in SIZE_CHOICES:
        raise ValueError("The size must be fullhd or 2k.")
    return SIZE_CHOICES[size]


# ---- status ----

@router.get("/status")
@plain
def get_status():
    from . import VERSION, status
    from .runner import current
    from ..hub import paths
    running = current()
    return dict(status(), version=VERSION, preview=not paths.INSIDE_WANGP, busy=running is not None,
                job=running["id"] if running else None, data=str(store.DATA).replace("\\", "/"))


# ---- videos: recent WanGP renders, uploads ----

@router.get("/videos")
@plain
def videos(limit: int = 60):
    found = []
    folders = [(folder, "WanGP outputs") for folder in store.outputs_dirs()] + [(store.UPLOADS, "Uploaded"), (store.DATA / "_stills", "Stills")]
    for folder, where in folders:
        if not folder.is_dir():
            continue
        for entry in os.scandir(folder):
            if entry.is_file() and entry.name.lower().endswith(VIDEO_EXTENSIONS) and not entry.name.endswith("_video_only.mp4"):
                stat = entry.stat()
                found.append({"name": entry.name, "path": entry.path.replace("\\", "/"), "size": stat.st_size,
                              "modified": int(stat.st_mtime * 1000), "where": where})
    found.sort(key=lambda item: item["modified"], reverse=True)
    return {"videos": found[:max(1, min(int(limit), 300))]}


def _safe_name(name, fallback):
    stem, ext = os.path.splitext(os.path.basename(str(name or "")))
    stem = re.sub(r"[^A-Za-z0-9 ._()-]+", "_", stem).strip(" ._")[:80] or fallback
    return stem, ext.lower()


async def _receive(request: Request, target: Path):
    size = 0
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix(target.suffix + ".part")
    with open(partial, "wb") as handle:
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_UPLOAD:
                handle.close()
                partial.unlink(missing_ok=True)
                raise HTTPException(413, "That file is too big (more than 8 GB).")
            handle.write(chunk)
    if not size:
        partial.unlink(missing_ok=True)
        raise HTTPException(400, "The file arrived empty.")
    os.replace(partial, target)


@router.post("/upload")
async def upload(request: Request, name: str = "video.mp4"):
    """Body = the file. A video is kept in Morpho's uploads; a picture becomes a still clip (Refine a still)."""
    store.ensure_data()
    stem, ext = _safe_name(name, "video")
    if ext not in VIDEO_EXTENSIONS + IMAGE_EXTENSIONS:
        raise HTTPException(400, "Morpho takes a video (mp4, mov, mkv, webm) or a picture (png, jpg, webp).")
    target = store.UPLOADS / f"{stem}{ext}"
    index = 2
    while target.exists():
        target = store.UPLOADS / f"{stem}_{index}{ext}"
        index += 1
    await _receive(request, target)
    if ext in IMAGE_EXTENSIONS:
        from .stills import still_clip
        try:
            clip = await run_in_threadpool(still_clip, str(target))
        except Exception as error:
            raise HTTPException(400, f"Could not turn the picture into a clip: {error}")
        return {"path": clip, "still": True, "name": os.path.basename(clip)}
    return {"path": str(target).replace("\\", "/"), "still": False, "name": target.name}


# ---- a video: its facts, its frames, the file itself ----

_audio_cache: dict[str, bool] = {}


def _has_audio(path) -> bool:
    from .area_refine import _ffmpeg
    from .tile_prompts_ui import clip_stamp
    stamp = clip_stamp(path)
    if stamp not in _audio_cache:
        try:
            probe = subprocess.run([_ffmpeg(), "-hide_banner", "-i", path], capture_output=True, text=True, timeout=20)
            _audio_cache[stamp] = bool(re.search(r"Stream #\S+.*Audio:", probe.stderr))
        except Exception:
            _audio_cache[stamp] = False
    return _audio_cache[stamp]


def _info(path):
    from .area_refine import clip_info
    info = clip_info(path)
    return {"w": info["w"], "h": info["h"], "n": info["n"], "fps": round(info["fps"], 4),
            "seconds": round(info["n"] / info["fps"], 3), "audio": _has_audio(path)}


@router.get("/info")
@plain
def info(path: str):
    path = _file(path)
    return dict(_info(path), path=path, name=os.path.basename(path))


@router.get("/frame")
@plain
def frame(path: str, n: int = 0, w: int = 1280):
    """One frame as a JPEG, w pixels wide at most (cached)."""
    import cv2
    from .area_refine import read_frame
    from .tile_prompts_ui import clip_stamp
    path = _file(path)
    w = max(64, min(int(w), 2048))
    key = hashlib.sha1(f"{clip_stamp(path)}|{os.path.getmtime(path)}|{int(n)}|{w}".encode("utf-8")).hexdigest()[:20]
    folder = store.CACHE / "frames"
    target = folder / f"{key}.jpg"
    if not target.is_file():
        picture = read_frame(path, int(n))
        if picture.shape[1] > w:
            picture = cv2.resize(picture, (w, max(int(round(picture.shape[0] * w / picture.shape[1])), 2)), interpolation=cv2.INTER_AREA)
        folder.mkdir(parents=True, exist_ok=True)
        ok, data = cv2.imencode(".jpg", picture, [cv2.IMWRITE_JPEG_QUALITY, 88])
        if not ok:
            raise ValueError("Could not make a picture of that frame.")
        target.write_bytes(data.tobytes())
        kept = sorted(folder.glob("*.jpg"), key=lambda item: item.stat().st_mtime)
        for old in kept[:-600]:
            old.unlink(missing_ok=True)
    return FileResponse(target, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})


_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
          ".avi": "video/x-msvideo", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}


@router.get("/file")
@plain
def file(path: str, request: Request):
    """A video or picture from the allowed folders, with HTTP Range so the browser can seek."""
    real = store.allowed(path)
    size = real.stat().st_size
    media = _TYPES.get(real.suffix.lower(), "application/octet-stream")
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600"}
    wanted = re.match(r"bytes=(\d*)-(\d*)$", request.headers.get("range", "").strip())
    if not wanted or (not wanted.group(1) and not wanted.group(2)):
        return FileResponse(real, media_type=media, headers=headers)
    if wanted.group(1):
        first = int(wanted.group(1))
        last = min(int(wanted.group(2)) if wanted.group(2) else size - 1, size - 1)
    else:
        first, last = max(size - int(wanted.group(2)), 0), size - 1
    if first >= size or first > last:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})

    def chunks():
        with open(real, "rb") as handle:
            handle.seek(first)
            left = last - first + 1
            while left > 0:
                data = handle.read(min(1 << 20, left))
                if not data:
                    break
                left -= len(data)
                yield data
    headers.update({"Content-Range": f"bytes {first}-{last}/{size}", "Content-Length": str(last - first + 1)})
    return StreamingResponse(chunks(), status_code=206, media_type=media, headers=headers)


# ---- shots ----

def _source_payload(source):
    from .runner import _shots_and_ticks
    from .ve import is_hdr
    source = _file(source)
    shots, total, ticked = _shots_and_ticks(source)
    facts = _info(source)
    return {"source": source, "name": os.path.basename(source), "info": facts, "hdr": is_hdr(source), "total": total,
            "shots": [{"index": index, "start": start, "end": end, "frames": end - start,
                       "seconds": round((end - start) / facts["fps"], 2), "ticked": index in ticked}
                      for index, (start, end) in enumerate(shots)]}


@router.get("/source")
@plain
def source(path: str):
    """A video's shots (cuts found on first look, then kept) and which are ticked."""
    return _source_payload(path)


def _notes_out(notes):
    return {"clip": notes["clip"], "cols": notes["cols"], "rows": notes["rows"],
            "squares": {f"{col},{row}": text for (col, row), text in sorted(notes["squares"].items())},
            "things": [dict(thing, keys={str(frame): [round(spot[0], 2), round(spot[1], 2)] for frame, spot in sorted(thing["keys"].items())})
                       for thing in notes["things"]]}


@router.post("/open")
@plain
def open_shot(body: dict = Body(...)):
    """Put one shot on screen (the old open_shot + on_clip): its file becomes the clip every other step works on."""
    from .runner import store_for
    from .shots import cut_shots
    from .tile_prompts_ui import clip_stamp, grid_of, load_notes, save_notes
    payload = _source_payload(body.get("source"))
    mode = _mode(body.get("mode") or "upscale")
    shots = [(shot["start"], shot["end"]) for shot in payload["shots"]]
    if not shots:
        raise ValueError("Could not read that video.")
    index = min(max(int(body.get("shot") or 0), 0), len(shots) - 1)
    clip = payload["source"] if len(shots) == 1 else cut_shots(payload["source"], shots)[index]
    facts = _info(clip)
    frames = min(facts["n"], shots[index][1] - shots[index][0])
    stamp, store_name = clip_stamp(clip), store_for(mode)
    notes = load_notes(store_name, stamp)
    cols, rows = grid_of(facts["w"], facts["h"])
    if (cols, rows) != (notes["cols"], notes["rows"]):  # a new shot starts empty; one seen before keeps what was set up
        save_notes({"clip": stamp, "cols": cols, "rows": rows, "squares": {}, "things": []}, store_name)
        notes = load_notes(store_name, stamp)
    return dict(payload, shot=index, clip=clip.replace("\\", "/"), frames=frames, clip_info=facts, mode=mode, notes=_notes_out(notes))


@router.post("/shots/cut")
@plain
def cut_here(body: dict = Body(...)):
    """Cut the shot on screen at one of its frames: that frame starts the new shot."""
    from .shots import MIN_SHOT, save_cuts
    payload = _source_payload(body.get("source"))
    shots = [(shot["start"], shot["end"]) for shot in payload["shots"]]
    if not shots:
        raise ValueError("Put your video in step 1 first.")
    shot = min(max(int(body.get("shot") or 0), 0), len(shots) - 1)
    start, end = shots[shot]
    at = start + int(body.get("frame") or 0)
    if at - start < MIN_SHOT or end - at < MIN_SHOT:
        raise ValueError(f"Too close to the start or the end of this shot: each side of a cut needs at least {MIN_SHOT} frames. "
                         "Move to the first frame of the new shot.")
    save_cuts(payload["source"], [first for first, _ in shots] + [at], payload["total"])
    return dict(_source_payload(payload["source"]), shot=shot + 1, message=f"Cut. This is the new shot {shot + 2}.")


@router.post("/shots/join")
@plain
def join_before(body: dict = Body(...)):
    from .shots import save_cuts
    payload = _source_payload(body.get("source"))
    shots = [(shot["start"], shot["end"]) for shot in payload["shots"]]
    shot = min(max(int(body.get("shot") or 0), 0), max(len(shots) - 1, 0))
    if shot <= 0:
        raise ValueError("This is the first shot: there is no shot before it.")
    save_cuts(payload["source"], [first for index, (first, _) in enumerate(shots) if index != shot], payload["total"])
    return dict(_source_payload(payload["source"]), shot=shot - 1, message=f"Joined. Shots {shot} and {shot + 1} are one shot now.")


@router.put("/shots/ticks")
@plain
def ticks(body: dict = Body(...)):
    """Keep which shots are done (ticked) and which are left alone, with the video's cuts."""
    from .shots import save_cuts
    payload = _source_payload(body.get("source"))
    shots = [(shot["start"], shot["end"]) for shot in payload["shots"]]
    if len(shots) > 1:
        ticked = {int(number) for number in body.get("ticked") or []}
        save_cuts(payload["source"], [start for start, _ in shots], payload["total"],
                  off=[start for number, (start, _) in enumerate(shots) if number not in ticked])
    return _source_payload(payload["source"])


# ---- notes: squares and things, per clip ----

def _clip_notes(clip, mode):
    from .runner import store_for
    from .tile_prompts_ui import clip_stamp, load_notes
    clip = _file(clip)
    return clip, store_for(_mode(mode)), load_notes(store_for(mode), clip_stamp(clip))


@router.get("/notes")
@plain
def get_notes(clip: str, mode: str = "upscale"):
    return _notes_out(_clip_notes(clip, mode)[2])


def _photo_ok(photo):
    if not photo:
        return ""
    real = Path(str(photo)).resolve()
    if store.DATA.resolve() not in real.parents or not real.is_file():
        raise ValueError("That photo is not one Morpho kept. Add it again with the photo button.")
    return str(real).replace("\\", "/")


@router.put("/notes")
@plain
def put_notes(body: dict = Body(...)):
    """The whole set-up of one clip: {"clip", "mode", "squares": {"col,row": words}, "things": [...]}."""
    return _save_notes(body.get("clip"), body.get("mode") or "upscale", body)


def _save_notes(clip, mode, body):
    from .tile_prompts_ui import save_notes
    clip, store_name, notes = _clip_notes(clip, mode)
    squares = {}
    for key, text in (body.get("squares") or {}).items():
        col, row = (int(part) for part in str(key).split(","))
        if not (0 <= col < notes["cols"] and 0 <= row < notes["rows"]):
            raise ValueError(f"Square {key} is not on this picture's grid.")
        if str(text or "").strip():
            squares[(col, row)] = str(text)[:2000]
    things, seen = [], set()
    for index, thing in enumerate(body.get("things") or []):
        keys = {int(frame): (float(spot[0]), float(spot[1])) for frame, spot in (thing.get("keys") or {}).items()}
        if not keys:
            raise ValueError(f"{thing.get('name') or 'A thing'} has no place in the picture yet.")
        thing_id = str(thing.get("id") or index + 1)
        if thing_id in seen:
            raise ValueError("Two things have the same number.")
        seen.add(thing_id)
        things.append({"id": thing_id, "name": str(thing.get("name") or "Thing").strip()[:60] or "Thing", "text": str(thing.get("text") or "")[:2000],
                       "photo": _photo_ok(thing.get("photo")), "size": min(max(float(thing.get("size") or 0.2), 0.08), 0.6),
                       "moves": bool(thing.get("moves")), "keys": keys, "trust": min(max(float(thing.get("trust") or 1.0), 0.4), 1.0)})
    save_notes({"clip": notes["clip"], "cols": notes["cols"], "rows": notes["rows"], "squares": squares, "things": things}, store_name)
    return _notes_out(_clip_notes(clip, mode)[2])


# ---- a project (.morpho): the cuts, the ticks and every shot's notes, for one source and one mode ----

def _shot_clips(payload):
    from .shots import shot_path
    shots = payload["shots"]
    if len(shots) == 1:
        return [payload["source"]]
    return [shot_path(payload["source"], shot["start"], shot["end"]) for shot in shots]


@router.get("/project")
@plain
def project(source: str, mode: str = "upscale"):
    """Everything a .morpho file keeps for this video: its cuts, ticks and the notes of every shot cut so far."""
    from .tile_prompts_ui import clip_stamp
    payload = _source_payload(source)
    shots = []
    for shot, clip in zip(payload["shots"], _shot_clips(payload)):
        entry = {"index": shot["index"], "start": shot["start"], "end": shot["end"], "ticked": shot["ticked"]}
        if os.path.isfile(clip):
            entry.update(stamp=clip_stamp(clip), notes=_notes_out(_clip_notes(clip, mode)[2]))
        shots.append(entry)
    return {"source": payload["source"], "total": payload["total"], "mode": _mode(mode), "shots": shots, "taomate": _taomate_notes(payload["source"])}


@router.post("/project/restore")
@plain
def restore(body: dict = Body(...)):
    """Put a .morpho file's cuts, ticks and notes back. A shot whose file changed since is left as it is now."""
    from .shots import cut_shots, save_cuts
    from .tile_prompts_ui import clip_stamp
    payload = _source_payload(body.get("source"))
    mode = _mode(body.get("mode") or "upscale")
    saved = list(body.get("shots") or [])
    if saved and payload["total"]:
        starts = [int(shot["start"]) for shot in saved]
        off = [int(shot["start"]) for shot in saved if not shot.get("ticked", True)]
        save_cuts(payload["source"], starts, payload["total"], off=off)
        payload = _source_payload(payload["source"])
    if isinstance(body.get("taomate"), dict):   # a project from before TaoMate leaves the photos that are there
        from . import taomate
        kept = [item for item in body["taomate"].get("photos") or [] if item.get("photo") and os.path.isfile(item["photo"])]
        taomate.save_notes(clip_stamp(payload["source"]), [dict(item, photo=_photo_ok(item["photo"])) for item in kept], body["taomate"].get("text"))
    clips = _shot_clips(payload)
    if len(clips) > 1:
        cut_shots(payload["source"], [(shot["start"], shot["end"]) for shot in payload["shots"]])
    restored, skipped = 0, 0
    by_start = {int(shot["start"]): shot for shot in saved}
    for shot, clip in zip(payload["shots"], clips):
        old = by_start.get(shot["start"])
        if not old or not old.get("notes"):
            continue
        if old.get("stamp") != clip_stamp(clip):
            skipped += 1
            continue
        _save_notes(clip, mode, old["notes"])
        restored += 1
    return dict(payload, restored=restored, skipped=skipped)


@router.post("/photo")
async def photo(request: Request, name: str = "photo.png"):
    """Body = a thing's photo. Kept next to Morpho's notes (named after what is in it). -> {"photo": path}."""
    store.ensure_data()
    stem, ext = _safe_name(name, "photo")
    if ext not in IMAGE_EXTENSIONS:
        raise HTTPException(400, "A photo must be a png, jpg or webp picture.")
    temp = store.CACHE / "incoming" / f"{int(time.time() * 1000)}{ext}"
    await _receive(request, temp)
    try:
        from .tile_prompts_ui import keep_photo
        kept = await run_in_threadpool(keep_photo, str(temp), "")
    finally:
        temp.unlink(missing_ok=True)
    return {"photo": kept}


@router.get("/known")
@plain
def known():
    """Every thing described before (any video), one per name: to use again without retyping."""
    from .tile_prompts_ui import known_things
    return {"things": known_things()}


@router.get("/layout")
@plain
def layout(clip: str, mode: str = "upscale", frame: int = 0, size: str = "fullhd", engine: str = "ltx"):
    """The squares (the render's windows) and every thing's box on one frame, as shares of the picture (0..1)."""
    from .area_refine import area_box, clip_info
    from .tile_cells import frame_layout
    from .tile_prompts_ui import TILES_MODE, made_size, thing_centre
    clip, _, notes = _clip_notes(clip, mode)
    info = clip_info(clip)
    width, height = made_size(info["w"], info["h"], _size(size))
    windows = frame_layout(width, height, TILES_MODE)
    if engine == "taomate" and mode == "upscale":   # the size only: TaoMate has no squares and no boxes
        from .taomate import sizes
        width, height = sizes(info["w"], info["h"], _size(size))["size"]
    same = windows["cols"] == notes["cols"] and windows["rows"] == notes["rows"]
    even = lambda count: [(index / count, (index + 1) / count) for index in range(count)]
    boxes = []
    for thing in notes["things"]:
        x0, y0, box_w, box_h = area_box(info["w"], info["h"], *thing_centre(thing, int(frame)), thing["size"])
        boxes.append({"id": thing["id"], "name": thing["name"], "x": x0 / info["w"], "y": y0 / info["h"], "w": box_w / info["w"],
                      "h": box_h / info["h"], "key": int(frame) in thing["keys"], "moves": thing["moves"]})
    return {"render": {"w": width, "h": height}, "cols": notes["cols"], "rows": notes["rows"],
            "col_cores": windows["col_cores"] if same else even(notes["cols"]), "row_cores": windows["row_cores"] if same else even(notes["rows"]),
            "col_tiles": windows["col_tiles"], "row_tiles": windows["row_tiles"], "boxes": boxes}


@router.get("/spots")
@plain
def spots(clip: str, mode: str = "objects"):
    """Where each thing is over time, as shares of the picture: the compare view's "Go to" buttons."""
    from .area_refine import clip_info
    from .tile_prompts_ui import spots_for_compare
    clip, _, notes = _clip_notes(clip, mode)
    return {"spots": json.loads(spots_for_compare(clip_info(clip), notes["things"]))}


# ---- settings shared with WanGP's own form (config.json) ----

def _write_config(change):
    from .tile_prompts_ui import _write
    _write(change)


def _settings_out():
    from .ltx_tiled import _load_config
    from .ve import clean_ve
    config = _load_config()
    reference = config.get("reference_image")
    ve = clean_ve(config.get("ve") if isinstance(config.get("ve"), dict) else None)
    if ve["nr_mask"] and not os.path.isfile(ve["nr_mask"]):
        ve["nr_mask"] = ""
    from . import ltx_own, taomate
    from .runner import saved_engine, saved_speed
    return {"speed": saved_speed(), "engine": saved_engine(), "taomate": taomate.saved(), "ltx": ltx_own.saved(), "tiles": config["tiles"], "phase1": "fast" if config.get("phase1_single_window", True) else "tiled",
            "reference": reference if reference and os.path.isfile(reference) else None, "ve": ve}


@router.get("/settings")
@plain
def get_settings():
    return _settings_out()


@router.put("/settings")
@plain
def put_settings(body: dict = Body(...)):
    """{"speed": fast|full}, {"engine": ltx|taomate}, {"taomate": {...}} and {"ltx": {...}} are for Morpho's own renders. {"tiles": quality|balanced|fast, "phase1": fast|tiled} are read by
    every LTX Refine Details render that starts after (phase1 by Morpho's fast renders too)."""
    from . import ltx_own, taomate
    from .runner import ENGINES, SPEEDS
    tiles, phase1, speed, engine = body.get("tiles"), body.get("phase1"), body.get("speed"), body.get("engine")
    if engine is not None and engine not in ENGINES:
        raise ValueError("The engine must be ltx or taomate.")
    tao = body.get("taomate")
    if tao is not None:
        if not isinstance(tao, dict):
            raise ValueError("The TaoMate settings were not understood.")
        tao = taomate.clean(tao, base=taomate.saved())
    own = body.get("ltx")
    if own is not None:
        if not isinstance(own, dict):
            raise ValueError("The LTX settings were not understood.")
        own = ltx_own.clean(own, base=ltx_own.saved())
    if speed is not None and speed not in SPEEDS:
        raise ValueError("Speed must be fast or full.")
    if tiles is not None and tiles not in ("quality", "balanced", "fast"):
        raise ValueError("Tiles must be quality, balanced or fast.")
    if phase1 is not None and phase1 not in ("fast", "tiled"):
        raise ValueError("Phase 1 draft must be fast or tiled.")
    ve_change = body.get("ve")
    cleaned = None
    if ve_change is not None:
        from .ltx_tiled import _load_config
        from .ve import clean_ve
        if not isinstance(ve_change, dict):
            raise ValueError("The finish steps settings were not understood.")
        cleaned = clean_ve(ve_change, base=_load_config().get("ve") if isinstance(_load_config().get("ve"), dict) else None)
        if cleaned["nr_mask"]:
            cleaned["nr_mask"] = _photo_ok(cleaned["nr_mask"])   # kept by Morpho, checked like a thing's photo

    def change(config):
        if speed is not None:
            config["speed"] = speed
        if engine is not None:
            config["engine"] = engine
        if tao is not None:
            config["taomate"] = tao
        if own is not None:
            config["ltx"] = own
        if tiles is not None:
            config["tiles"] = tiles
        if phase1 is not None:
            config["phase1_single_window"] = phase1 != "tiled"
        if cleaned is not None:
            config["ve"] = cleaned
    _write_config(change)
    return _settings_out()


@router.post("/settings/reference")
async def put_reference(request: Request, name: str = "reference.png"):
    """Body = the face reference picture (a grey frame with face crops over each face)."""
    store.ensure_data()
    _, ext = _safe_name(name, "reference")
    if ext not in IMAGE_EXTENSIONS:
        raise HTTPException(400, "The face reference must be a png, jpg or webp picture.")
    target = store.DATA / "_reference" / f"reference{ext}"
    await _receive(request, target)
    _write_config(lambda config: config.update(reference_image=str(target).replace("\\", "/")))
    return await run_in_threadpool(_settings_out)


@router.delete("/settings/reference")
@plain
def remove_reference():
    _write_config(lambda config: config.pop("reference_image", None))
    return _settings_out()


# ---- the person's own models and LoRAs for LTX ----

@router.get("/ltx")
@plain
def get_ltx():
    """Which models and LoRAs LTX Refine Details can use here, what is saved, and what it would use now."""
    from . import ltx_own, own_files
    (listed, others), files, settings = ltx_own.models(), ltx_own.loras(), ltx_own.saved()
    return {"models": listed, "others": others, "loras": files, "folder": own_files.place(own_files.lora_folder(ltx_own.STOCK)),
            "model_folder": own_files.place(own_files.model_folder()), "trouble": own_files.trouble(), "settings": settings, "use": ltx_own.resolved(settings, listed, files)}


# ---- TaoMate: what this PC has for it, and the photos of one video ----

def _taomate_notes(source):
    from . import taomate
    from .tile_prompts_ui import clip_stamp
    return taomate.load_notes(clip_stamp(source))


@router.get("/taomate")
@plain
def get_taomate():
    """Can it run here, which H3 models and LoRAs there are, what it would use now, and what it would download first."""
    from . import own_files, taomate
    why = taomate.why_not()
    settings = taomate.saved()
    if why:
        return {"ok": False, "why": why, "models": [], "others": [], "loras": [], "settings": settings, "use": settings, "download": None, "max_photos": taomate.MAX_PHOTOS}
    (listed, others), files = taomate.all_models(), taomate.loras()
    use = taomate.resolved(settings, listed, files)
    need = taomate.to_download(use, listed)
    return {"ok": True, "why": "", "models": listed, "others": others, "loras": files, "folder": own_files.place(taomate.lora_folder()),
            "model_folder": own_files.place(own_files.model_folder()), "trouble": own_files.trouble(), "settings": settings, "use": use, "max_photos": taomate.MAX_PHOTOS,
            "download": {"gb": round(sum(item["gb"] for item in need), 2), "words": taomate.download_words(need)} if need else None}


@router.get("/taomate/photos")
@plain
def get_taomate_photos(source: str):
    from . import taomate
    notes = _taomate_notes(_file(source))
    return dict(notes, sentence=taomate.sentence([item["text"] for item in notes["photos"]], notes["text"]))


@router.put("/taomate/photos")
@plain
def put_taomate_photos(body: dict = Body(...)):
    """{"source", "photos": [{"photo", "text", "only"}], "text"}: the photos TaoMate copies detail from, in order, for the whole video."""
    from . import taomate
    from .tile_prompts_ui import clip_stamp
    source, photos = _file(body.get("source")), []
    for item in body.get("photos") or []:
        photo = _photo_ok(item.get("photo"))
        if photo:
            photos.append({"id": item.get("id"), "photo": photo, "text": item.get("text"), "only": item.get("only")})
    notes = taomate.save_notes(clip_stamp(source), photos, body.get("text"))
    return dict(notes, sentence=taomate.sentence([item["text"] for item in notes["photos"]], notes["text"]))


# ---- the three finish steps: what is downloaded, and downloading it (only on the person's press) ----

_ve_download_state = {"running": False, "report": None, "error": None, "share": 0.0, "step": ""}


@router.get("/ve/status")
@plain
def ve_status(refresh: int = 0):
    from .ve import download_status
    return dict(download_status(refresh=bool(refresh)), download=dict(_ve_download_state))


@router.post("/ve/download")
@plain
def ve_download(body: dict = Body(default={})):
    """Start the one-time download of NVIDIA's files into Morpho's own folder. Needs {"agree": true}:
    the person has read the consent sentence on the page first. Nothing downloads without it."""
    import threading
    from .ve import CONSENT, download_all
    if not (body or {}).get("agree"):
        raise ValueError(CONSENT)
    if _ve_download_state["running"]:
        return {"started": False, "download": dict(_ve_download_state)}
    _ve_download_state.update(running=True, report=None, error=None, share=0.0, step="Starting")

    def run():
        try:
            _ve_download_state["report"] = download_all(
                tell=lambda share, text: _ve_download_state.update(share=round(float(share), 3), step=text))
        except Exception as error:  # one plain sentence for the page; the trace stays in the console
            import traceback
            traceback.print_exc()
            _ve_download_state["error"] = f"The download did not finish: {error}"
        finally:
            _ve_download_state["running"] = False

    threading.Thread(target=run, name="morpho-ve-download", daemon=True).start()
    return {"started": True, "download": dict(_ve_download_state)}


# ---- Real skin: one still picture to choose on (the whole clip is put on by the render) ----

@router.get("/skin/people")
@plain
def skin_people():
    from . import skin
    from . import skin_net
    return {"people": skin.people(), "credit": skin.CREDIT, "url": skin.CREDIT_URL, "lines": skin_net.lines()}


@router.post("/skin/still")
@plain
def skin_still(body: dict = Body(...)):
    """{"clip": the shot on screen, "n": its picture, "ve": {...}, "face": {"x", "y"} or left out for the biggest one, "width": how wide the finished video will be,
    "source", "start" and "frames": the whole video, the picture this shot begins at and how many it has} -> the faces, and an id for the before and after pictures."""
    from . import skin
    source = body.get("source")
    return skin.still(_file(body.get("clip")), int(body.get("n") or 0), body.get("ve") or {}, body.get("face"), body.get("width"), _file(source) if source else None, body.get("start") or 0, body.get("frames") or 0)


@router.post("/skin/net")
@plain
def skin_net_ask(body: dict = Body(...)):
    """{"clip"} -> the face net of the whole clip: how far it is, and when it is ready the faces and the id for the points. Ask again until it is ready."""
    from . import skin_net
    return skin_net.ask(_file(body.get("clip")))


@router.get("/skin/net/{name}")
@plain
def skin_net_points(name: str):
    from . import skin_net
    return Response(skin_net.points(name), media_type="application/octet-stream", headers={"Cache-Control": "private, max-age=3600"})


@router.get("/skin/picture/{name}/{which}")
@plain
def skin_picture(name: str, which: str):
    from . import skin
    return Response(skin.picture(name, which), media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})


# ---- render ----

@router.post("/render")
@plain
def render(body: dict = Body(...)):
    """{"source", "mode": upscale|objects|hdr, "size": fullhd|2k, "how": one|apart, "speed": fast|full (left out: the saved one), "ve": {...},
    "engine": ltx|taomate and "taomate": {...} or "ltx": {...} (left out: the saved ones), "agree": true = the first-time download is fine} -> the job."""
    from .runner import start
    return start(_file(body.get("source")), body.get("mode") or "upscale", body.get("size") or "fullhd",
                 body.get("how") or "one", ve=body.get("ve"), speed=body.get("speed"), engine=body.get("engine"),
                 taomate=body.get("taomate"), ltx=body.get("ltx"), agree=bool(body.get("agree")))


@router.get("/job")
@plain
def last_job():
    from .runner import job
    return {"job": job()}


@router.get("/job/{job_id}")
@plain
def one_job(job_id: str):
    from .runner import job
    record = job(job_id)
    if record is None:
        raise FileNotFoundError("That render is not known (Morpho forgets renders when WanGP restarts).")
    return {"job": record}


@router.post("/stop")
@plain
def stop(body: dict = Body(default={})):
    from .runner import job, stop as stop_job
    stopped = stop_job((body or {}).get("id"))
    return {"stopping": stopped, "job": job((body or {}).get("id"))}


@router.get("/results")
@plain
def results():
    from .runner import results as kept
    return {"results": [item for item in kept() if item.get("file") and os.path.isfile(item["file"])]}
